import { DatabaseSync } from 'node:sqlite';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { buildSearchSnippet, buildThreadChunks, findHighlightRanges } from './chunks.ts';
import type { ThreadDocument, ThreadTurn } from './domain.ts';
import {
  cosineSimilarity,
  fuseRankings,
  isRecurringAutomation,
  normalizeVector,
  packFloat32,
  unpackFloat32,
} from './ranking.ts';
import { buildFtsExpressions, tokenizeQuery } from './tokenizer.ts';

function makeTurn(
  role: 'user' | 'assistant',
  text: string,
  messageSeq: number,
): ThreadTurn {
  return {
    role,
    text,
    messageSeq,
    createdAt: 1_700_000_000_000 + messageSeq * 1000,
  };
}

function makeDoc(turns: readonly ThreadTurn[], overrides?: Partial<ThreadDocument>): ThreadDocument {
  return {
    threadId: 'thr_1',
    projectId: 'proj_1',
    projectName: 'thread-search',
    title: 'Hybrid Search Design',
    archivedAt: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_010_000,
    turns,
    bodyText: turns.map((t) => t.text).join('\n'),
    ...overrides,
  };
}

function assertBalancedFtsExpression(expr: string, joiner: ' AND ' | ' OR '): void {
  let i = 0;
  let termCount = 0;

  while (i < expr.length) {
    // Each term must open with a double quote.
    expect(expr[i]).toBe('"');
    i += 1;

    let innerLen = 0;
    let closed = false;
    while (i < expr.length) {
      if (expr[i] === '"') {
        if (expr[i + 1] === '"') {
          innerLen += 1;
          i += 2;
        } else {
          i += 1;
          closed = true;
          break;
        }
      } else {
        innerLen += 1;
        i += 1;
      }
    }

    expect(closed).toBe(true);
    expect(innerLen).toBeGreaterThan(0);
    expect(expr[i]).toBe('*');
    i += 1;
    termCount += 1;

    if (i < expr.length) {
      expect(expr.slice(i, i + joiner.length)).toBe(joiner);
      i += joiner.length;
      expect(i).toBeLessThan(expr.length);
    }
  }

  expect(termCount).toBeGreaterThan(0);
}

function assertValidFtsPair(
  stmt: ReturnType<DatabaseSync['prepare']>,
  exprs: { andExpr: string; orExpr: string },
): void {
  assertBalancedFtsExpression(exprs.andExpr, ' AND ');
  assertBalancedFtsExpression(exprs.orExpr, ' OR ');
  expect(() => stmt.all(exprs.andExpr)).not.toThrow();
  expect(() => stmt.all(exprs.orExpr)).not.toThrow();
}

function hasNonZeroElement(values: readonly number[]): boolean {
  for (const value of values) {
    if (value !== 0) {
      return true;
    }
  }
  return false;
}

describe('tokenizer and FTS5 expression builder', () => {
  it('lowercases, deduplicates, strips stopwords when content words exist, and caps at 16 tokens', () => {
    expect(tokenizeQuery('The Quick, brown fox AND the quick FOX!')).toEqual([
      'quick',
      'brown',
      'fox',
    ]);
    expect(tokenizeQuery('to be or not to be')).toEqual(['to', 'be', 'or', 'not']);
    expect(tokenizeQuery('Café naïve über 東京 2026')).toEqual([
      'café',
      'naïve',
      'über',
      '東京',
      '2026',
    ]);

    const manyWords = Array.from({ length: 25 }, (_, i) => `word${i}`).join(' ');
    expect(tokenizeQuery(manyWords)).toHaveLength(16);
  });

  it('drops single-character possessive fragments when longer tokens exist', () => {
    expect(tokenizeQuery("Lucian's contract")).toEqual(['lucian', 'contract']);
    expect(tokenizeQuery("Connor's advisor's terms")).toEqual(['connor', 'advisor', 'terms']);
    expect(
      findHighlightRanges('Technical Advisor Agreement signed', tokenizeQuery("Lucian's contract")),
    ).toEqual([]);
    expect(tokenizeQuery('x')).toEqual(['x']);
  });

  it('quotes FTS5 operators and punctuation safely and validates against SQLite FTS5', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE VIRTUAL TABLE docs USING fts5(content);');
    const stmt = db.prepare('SELECT rowid FROM docs WHERE docs MATCH ?');

    const adversarialInputs = [
      'AND OR NOT NEAR',
      'foo:bar* (baz) "quoted" ^caret',
      '"""""',
      'title:secret OR 1=1 --',
      'cafe\u0301 *** ((( )))',
      'a\u0000b',
    ];

    for (const raw of adversarialInputs) {
      const tokens = tokenizeQuery(raw);
      const exprs = buildFtsExpressions(tokens);
      if (exprs !== null) {
        assertBalancedFtsExpression(exprs.andExpr, ' AND ');
        assertBalancedFtsExpression(exprs.orExpr, ' OR ');
        expect(() => stmt.all(exprs.andExpr)).not.toThrow();
        expect(() => stmt.all(exprs.orExpr)).not.toThrow();
      }
    }

    const directSpecial = buildFtsExpressions(['AND', 'OR', 'NOT', 'NEAR', 'a"b:c*', 'x AND y']);
    expect(directSpecial).not.toBeNull();
    if (directSpecial !== null) {
      assertBalancedFtsExpression(directSpecial.andExpr, ' AND ');
      assertBalancedFtsExpression(directSpecial.orExpr, ' OR ');
      expect(() => stmt.all(directSpecial.andExpr)).not.toThrow();
      expect(() => stmt.all(directSpecial.orExpr)).not.toThrow();
    }

    expect(buildFtsExpressions([])).toBeNull();
    expect(buildFtsExpressions(['', '   ', '\u0000'])).toBeNull();
    db.close();
  });

  it('property: never emits unbalanced quotes or invalid FTS5 syntax for arbitrary strings', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE VIRTUAL TABLE docs USING fts5(content);');
    const stmt = db.prepare('SELECT rowid FROM docs WHERE docs MATCH ?');

    try {
      fc.assert(
        fc.property(fc.string({ maxLength: 120 }), (query) => {
          const tokens = tokenizeQuery(query);
          expect(tokens.length).toBeLessThanOrEqual(16);
          const exprs = buildFtsExpressions(tokens);
          if (tokens.length === 0) {
            expect(exprs).toBeNull();
            return;
          }
          expect(exprs).not.toBeNull();
          if (exprs !== null) {
            assertValidFtsPair(stmt, exprs);
          }
        }),
        { numRuns: 150 },
      );

      fc.assert(
        fc.property(fc.array(fc.string({ maxLength: 24 }), { maxLength: 12 }), (rawTokens) => {
          const exprs = buildFtsExpressions(rawTokens);
          if (exprs === null) {
            return;
          }
          assertValidFtsPair(stmt, exprs);
        }),
        { numRuns: 150 },
      );
    } finally {
      db.close();
    }
  });
});

describe('chunks, highlights, and snippets', () => {
  it('produces 1-3 EmbeddingGemma chunks matching turn counts and truncation limits', () => {
    const singleDoc = makeDoc([
      makeTurn('user', 'a'.repeat(1200), 1),
      makeTurn('assistant', 'b'.repeat(700), 2),
    ]);
    const singleChunks = buildThreadChunks(singleDoc);
    expect(singleChunks).toHaveLength(1);
    expect(singleChunks[0]?.kind).toBe('opening');
    expect(singleChunks[0]?.text.startsWith('title: Hybrid Search Design | text: ')).toBe(true);
    expect(singleChunks[0]?.text).toContain('Project: thread-search');
    expect(singleChunks[0]?.text).not.toContain('a'.repeat(901));
    expect(singleChunks[0]?.text).not.toContain('b'.repeat(401));

    const conclusionOnlyDoc = makeDoc([
      makeTurn('user', 'first question', 1),
      makeTurn('assistant', 'first answer', 2),
      makeTurn('user', 'second question', 3),
      makeTurn('assistant', 'c'.repeat(1500), 4),
    ]);
    const twoChunks = buildThreadChunks(conclusionOnlyDoc);
    expect(twoChunks.map((chunk) => chunk.kind)).toEqual(['opening', 'conclusion']);
    expect(twoChunks[1]?.messageSeq).toBe(4);
    expect(twoChunks[1]?.text).not.toContain('c'.repeat(1201));

    const followupsOnlyDoc = makeDoc([
      makeTurn('user', 'q1', 1),
      makeTurn('assistant', 'a1', 2),
      makeTurn('user', 'q2 follow-up', 3),
      makeTurn('user', 'q3 follow-up', 4),
    ]);
    expect(buildThreadChunks(followupsOnlyDoc).map((chunk) => chunk.kind)).toEqual([
      'opening',
      'followups',
    ]);

    const fullDoc = makeDoc([
      makeTurn('user', 'q1', 1),
      makeTurn('assistant', 'a1', 2),
      makeTurn('user', 'd'.repeat(450), 3),
      makeTurn('assistant', 'a2', 4),
      makeTurn('user', 'e'.repeat(450), 5),
      makeTurn('user', 'f'.repeat(450), 6),
      makeTurn('user', 'g'.repeat(450), 7),
      makeTurn('user', 'h'.repeat(450), 8),
      makeTurn('assistant', 'final conclusion', 9),
    ]);
    const fullChunks = buildThreadChunks(fullDoc);
    expect(fullChunks.map((chunk) => chunk.kind)).toEqual([
      'opening',
      'followups',
      'conclusion',
    ]);
    const followupsBody = fullChunks[1]?.text.split(' | text: ')[1] ?? '';
    expect(followupsBody.length).toBeLessThanOrEqual(1300);
    expect(followupsBody).not.toContain('d'.repeat(301));
    expect(fullChunks[2]?.text).toContain('final conclusion');
    expect(fullChunks[2]?.messageSeq).toBe(9);
  });

  it('finds diacritic-insensitive, case-insensitive, merged highlight ranges capped at 8', () => {
    const text = 'Café and cafe\u0301 serve naïve résumé espresso';
    const ranges = findHighlightRanges(text, ['cafe', 'resume']);
    expect(ranges).toHaveLength(3);
    expect(ranges.map((r) => text.slice(r.start, r.end))).toEqual([
      'Café',
      'cafe\u0301',
      'résumé',
    ]);

    const many = Array.from({ length: 12 }, () => 'hit').join(' ');
    expect(findHighlightRanges(many, ['hit'])).toHaveLength(8);
  });

  it('property: findHighlightRanges always returns strictly bounded, sorted, non-overlapping ranges', () => {
    fc.assert(
      fc.property(
        fc.string({ maxLength: 100 }),
        fc.array(fc.string({ maxLength: 16 }), { maxLength: 8 }),
        (text, tokens) => {
          const ranges = findHighlightRanges(text, tokens);
          expect(ranges.length).toBeLessThanOrEqual(8);
          for (let i = 0; i < ranges.length; i += 1) {
            const current = ranges[i];
            expect(current).toBeDefined();
            if (current === undefined) {
              continue;
            }
            expect(current.start).toBeGreaterThanOrEqual(0);
            expect(current.start).toBeLessThan(current.end);
            expect(current.end).toBeLessThanOrEqual(text.length);
            const prev = ranges[i - 1];
            if (prev !== undefined) {
              expect(prev.end).toBeLessThan(current.start);
            }
          }
        },
      ),
      { numRuns: 200 },
    );
  });

  it('builds snippets preferring highest distinct overlap, user ties, fallbacks, and clean ellipsis', () => {
    const doc = makeDoc([
      makeTurn('assistant', 'SQLite vector index overview', 1),
      makeTurn('user', 'How does SQLite vector ranking work?', 2),
      makeTurn('assistant', 'SQLite vector ranking with hybrid RRF', 3),
    ]);

    // Tie on ['sqlite', 'vector']: user turn (seq 2) beats assistant turn (seq 1).
    const tieResult = buildSearchSnippet({
      doc,
      tokens: ['sqlite', 'vector'],
      maxChars: 180,
    });
    expect(tieResult.messageSeq).toBe(2);
    expect(tieResult.highlightRanges.length).toBe(2);

    // Assistant turn (seq 3) wins when it matches an extra distinct token ('hybrid').
    const higherOverlap = buildSearchSnippet({
      doc,
      tokens: ['sqlite', 'vector', 'hybrid'],
      maxChars: 180,
    });
    expect(higherOverlap.messageSeq).toBe(3);

    // No match falls back to first user turn.
    const fallbackUser = buildSearchSnippet({
      doc,
      tokens: ['nonexistent'],
      maxChars: 180,
    });
    expect(fallbackUser.messageSeq).toBe(2);
    expect(fallbackUser.highlightRanges).toEqual([]);

    // No user turns falls back to first assistant turn.
    const assistantOnly = makeDoc([makeTurn('assistant', 'Only assistant reply', 7)]);
    const fallbackAssistant = buildSearchSnippet({
      doc: assistantOnly,
      tokens: [],
      maxChars: 180,
    });
    expect(fallbackAssistant.messageSeq).toBe(7);
    expect(fallbackAssistant.snippet).toBe('Only assistant reply');

    // Long text trims around a mid-text match with leading and trailing ellipses.
    const longText = `${'preamble word '.repeat(25)}targetterm${' trailing word'.repeat(25)}`;
    const trimmed = buildSearchSnippet({
      doc: makeDoc([makeTurn('user', longText, 5)]),
      tokens: ['targetterm'],
      maxChars: 80,
    });
    expect(trimmed.snippet.length).toBeLessThanOrEqual(80);
    expect(trimmed.snippet.startsWith('…')).toBe(true);
    expect(trimmed.snippet.endsWith('…')).toBe(true);
    expect(trimmed.highlightRanges).toHaveLength(1);
    const hit = trimmed.highlightRanges[0];
    expect(hit).toBeDefined();
    if (hit !== undefined) {
      expect(trimmed.snippet.slice(hit.start, hit.end)).toBe('targetterm');
    }
  });
});

describe('vectors, similarity, automations, and RRF fusion', () => {
  it('identifies recurring automations by title count or origin plugin', () => {
    expect(isRecurringAutomation({ titleCount: 5, originPluginId: null })).toBe(true);
    expect(isRecurringAutomation({ titleCount: 4, originPluginId: 'automations' })).toBe(true);
    expect(isRecurringAutomation({ titleCount: 4, originPluginId: 'thread-search' })).toBe(false);
    expect(isRecurringAutomation({ titleCount: 1, originPluginId: null })).toBe(false);
  });

  it('handles zero vectors and mismatched lengths gracefully', () => {
    const zero = normalizeVector([0, 0, 0]);
    expect(Array.from(zero)).toEqual([0, 0, 0]);
    expect(cosineSimilarity(zero, new Float32Array([1, 0, 0]))).toBe(0);
    expect(cosineSimilarity(new Float32Array([1, 2]), new Float32Array([1]))).toBe(0);
  });

  it('property: packFloat32/unpackFloat32 round-trips and normalizeVector has unit norm', () => {
    const finiteFloat = fc.float({ noNaN: true, noDefaultInfinity: true });

    fc.assert(
      fc.property(fc.array(finiteFloat, { minLength: 1, maxLength: 64 }), (values) => {
        const vec = new Float32Array(values);
        const unpacked = unpackFloat32(packFloat32(vec));
        expect(unpacked.length).toBe(vec.length);
        for (let i = 0; i < vec.length; i += 1) {
          expect(Object.is(unpacked[i], vec[i])).toBe(true);
        }

        const norm = normalizeVector(vec);
        const hasNonZero = hasNonZeroElement(values);
        let sumSq = 0;
        for (const v of norm) {
          sumSq += v * v;
        }
        if (hasNonZero) {
          expect(Math.sqrt(sumSq)).toBeCloseTo(1, 4);
        } else {
          expect(sumSq).toBe(0);
        }
      }),
      { numRuns: 150 },
    );
  });

  it('property: cosineSimilarity stays within [-1, 1] and self-similarity is ~1', () => {
    const finiteFloat = fc.float({ noNaN: true, noDefaultInfinity: true });

    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 32 }).chain((len) =>
          fc.tuple(
            fc.array(finiteFloat, { minLength: len, maxLength: len }),
            fc.array(finiteFloat, { minLength: len, maxLength: len }),
          ),
        ),
        ([rawA, rawB]) => {
          const a = new Float32Array(rawA);
          const b = new Float32Array(rawB);
          const sim = cosineSimilarity(a, b);
          expect(sim).toBeGreaterThanOrEqual(-1);
          expect(sim).toBeLessThanOrEqual(1);

          const hasNonZeroA = hasNonZeroElement(rawA);
          const selfSim = cosineSimilarity(a, a);
          if (hasNonZeroA) {
            expect(selfSim).toBeCloseTo(1, 4);
          } else {
            expect(selfSim).toBe(0);
          }
        },
      ),
      { numRuns: 150 },
    );
  });

  it('fuses BM25 and vector rankings with RRF, boosting hybrid matches and respecting limit', () => {
    const fused = fuseRankings({
      bm25Ids: ['only-bm25', 'both'],
      vectorIds: ['only-vec', 'both'],
      limit: 10,
    });

    expect(fused.map((item) => item.threadId)).toEqual(['both', 'only-vec', 'only-bm25']);
    expect(fused.map((item) => item.matchKind)).toEqual(['hybrid', 'vector', 'bm25']);
    expect(fused[0]?.score).toBeGreaterThan(fused[1]?.score ?? 0);
    expect(fused[1]?.score).toBeGreaterThan(fused[2]?.score ?? 0);

    expect(
      fuseRankings({
        bm25Ids: ['a', 'b', 'c'],
        vectorIds: ['d', 'e', 'f'],
        limit: 2,
      }),
    ).toHaveLength(2);
  });

  it('property: fuseRankings boosts shared items over equal-rank single-list items and respects limit', () => {
    const idArb = fc.stringMatching(/^t[0-9]{1,2}$/);
    fc.assert(
      fc.property(
        fc.uniqueArray(idArb, { maxLength: 15 }),
        fc.uniqueArray(idArb, { maxLength: 15 }),
        fc.integer({ min: 0, max: 20 }),
        (bm25Ids, vectorIds, limit) => {
          const results = fuseRankings({ bm25Ids, vectorIds, limit });
          expect(results.length).toBeLessThanOrEqual(limit);

          const bm25Set = new Set(bm25Ids);
          const vecSet = new Set(vectorIds);
          for (let i = 0; i < results.length; i += 1) {
            const item = results[i];
            expect(item).toBeDefined();
            if (item === undefined) {
              continue;
            }
            const inBm25 = bm25Set.has(item.threadId);
            const inVec = vecSet.has(item.threadId);
            const expectedKind = inBm25 && inVec ? 'hybrid' : inBm25 ? 'bm25' : 'vector';
            expect(item.matchKind).toBe(expectedKind);

            const prev = results[i - 1];
            if (prev !== undefined) {
              expect(prev.score).toBeGreaterThanOrEqual(item.score);
            }
          }
        },
      ),
      { numRuns: 120 },
    );
  });
});
