const MAX_QUERY_TOKENS = 16;

const ENGLISH_STOPWORDS: ReadonlySet<string> = new Set([
  'a',
  'an',
  'and',
  'are',
  'as',
  'at',
  'be',
  'been',
  'being',
  'but',
  'by',
  'can',
  'could',
  'did',
  'do',
  'does',
  'doing',
  'for',
  'from',
  'had',
  'has',
  'have',
  'having',
  'he',
  'her',
  'here',
  'hers',
  'him',
  'his',
  'how',
  'i',
  'if',
  'in',
  'into',
  'is',
  'it',
  'its',
  'just',
  'me',
  'more',
  'most',
  'my',
  'no',
  'nor',
  'not',
  'of',
  'off',
  'on',
  'once',
  'only',
  'or',
  'other',
  'our',
  'out',
  'over',
  'own',
  'same',
  'she',
  'should',
  'so',
  'some',
  'such',
  'than',
  'that',
  'the',
  'their',
  'them',
  'then',
  'there',
  'these',
  'they',
  'this',
  'those',
  'through',
  'to',
  'too',
  'under',
  'until',
  'up',
  'very',
  'was',
  'we',
  'were',
  'what',
  'when',
  'where',
  'which',
  'while',
  'who',
  'whom',
  'why',
  'will',
  'with',
  'would',
  'you',
  'your',
]);

export function tokenizeQuery(query: string): string[] {
  // Normalise to NFKC before matching so decomposed accents stay attached to base letters.
  const matches = query.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu);
  if (!matches || matches.length === 0) {
    return [];
  }

  const seen = new Set<string>();
  const deduplicated: string[] = [];
  for (const token of matches) {
    if (!seen.has(token)) {
      seen.add(token);
      deduplicated.push(token);
    }
  }

  const meaningful = deduplicated.filter(
    (token) => token.length >= 2 && !ENGLISH_STOPWORDS.has(token),
  );
  if (meaningful.length > 0) {
    return meaningful.slice(0, MAX_QUERY_TOKENS);
  }
  const withoutStopwords = deduplicated.filter((token) => !ENGLISH_STOPWORDS.has(token));
  const selected = withoutStopwords.length > 0 ? withoutStopwords : deduplicated;
  return selected.slice(0, MAX_QUERY_TOKENS);
}

function escapeFtsToken(rawToken: string): string | null {
  // Strip NUL bytes because SQLite C-string APIs truncate at NUL.
  const cleaned = rawToken.replaceAll('\0', '').trim();
  if (cleaned.length === 0) {
    return null;
  }
  const escaped = cleaned.replace(/"/g, '""');
  return `"${escaped}"*`;
}

export function buildFtsExpressions(
  tokens: readonly string[],
): { andExpr: string; orExpr: string } | null {
  const quotedTerms: string[] = [];
  for (const token of tokens) {
    const term = escapeFtsToken(token);
    if (term !== null) {
      quotedTerms.push(term);
    }
  }

  if (quotedTerms.length === 0) {
    return null;
  }

  return {
    andExpr: quotedTerms.join(' AND '),
    orExpr: quotedTerms.join(' OR '),
  };
}
