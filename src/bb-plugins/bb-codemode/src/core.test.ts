import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { CallDurability, CallStatus, PermissionMode, RunStatus } from '../contracts.ts';
import {
  assertResumeSafe,
  auditOwnershipDiff,
  breakerKey,
  checkOwnershipConflict,
  clampPermissionMode,
  DEFAULT_RETURN_BUDGET_BYTES,
  enforceReturnBudget,
  extractInputBlocks,
  initialRunMachineState,
  isBreakerOpen,
  parseModelSpec,
  PERMISSION_RANK,
  recordRateLimit,
  reduceRunMachine,
  validateCoverage,
  type BreakerState,
  type RunMachineEvent,
  type RunMachineState,
} from './core.ts';
import {
  compileStructuredSchema,
  ownsPatternsSchema,
  parseThreadMetadata,
  stripRegexPatterns,
  workerIsolationSchema,
} from './schema.ts';

const MODES: ReadonlyArray<PermissionMode> = ['accept-edits', 'auto', 'full'];
const modeArb = fc.constantFrom(...MODES);
const supportedArb = fc.subarray([...MODES]);
const utf8Bytes = (text: string): number => new TextEncoder().encode(text).byteLength;

// ---------------------------------------------------------------------------
// Permission modes
// ---------------------------------------------------------------------------

describe('clampPermissionMode', () => {
  it('ranks modes in escalation order', () => {
    expect(PERMISSION_RANK).toEqual({ 'accept-edits': 0, auto: 1, full: 2 });
  });

  it('defaults requested to origin', () => {
    expect(clampPermissionMode({ origin: 'auto', supported: MODES, providerId: 'codex' })).toEqual({
      kind: 'allowed',
      mode: 'auto',
      clampedFull: false,
    });
  });

  it('rejects escalation above origin', () => {
    const result = clampPermissionMode({
      requested: 'full',
      origin: 'auto',
      supported: MODES,
      providerId: 'codex',
    });
    expect(result.kind).toBe('rejected');
  });

  it('adapts auto to full for providers without auto, and flags it', () => {
    expect(
      clampPermissionMode({ requested: 'auto', origin: 'auto', supported: ['full'], providerId: 'acp-x' }),
    ).toEqual({ kind: 'allowed', mode: 'full', clampedFull: true });
  });

  it('rejects accept-edits on a provider that only supports full', () => {
    const result = clampPermissionMode({
      requested: 'accept-edits',
      origin: 'full',
      supported: ['full'],
      providerId: 'acp-x',
    });
    expect(result.kind).toBe('rejected');
    if (result.kind === 'rejected') expect(result.reason).toContain('acp-x');
  });

  it('never escalates unless flagged clampedFull from auto, and never returns an unsupported mode', () => {
    fc.assert(
      fc.property(fc.option(modeArb, { nil: undefined }), modeArb, supportedArb, (requested, origin, supported) => {
        const result = clampPermissionMode({ requested, origin, supported, providerId: 'p' });
        if (result.kind === 'rejected') return;
        const effectiveRequest = requested ?? origin;
        expect(supported).toContain(result.mode);
        if (result.clampedFull) {
          expect(effectiveRequest).toBe('auto');
          expect(result.mode).toBe('full');
          expect(PERMISSION_RANK[origin]).toBeGreaterThanOrEqual(PERMISSION_RANK.auto);
        } else {
          expect(result.mode).toBe(effectiveRequest);
          expect(PERMISSION_RANK[result.mode]).toBeLessThanOrEqual(PERMISSION_RANK[origin]);
        }
      }),
    );
  });

  it('allows any supported mode at or below origin', () => {
    fc.assert(
      fc.property(modeArb, modeArb, supportedArb, (requested, origin, supported) => {
        fc.pre(PERMISSION_RANK[requested] <= PERMISSION_RANK[origin] && supported.includes(requested));
        expect(clampPermissionMode({ requested, origin, supported, providerId: 'p' })).toEqual({
          kind: 'allowed',
          mode: requested,
          clampedFull: false,
        });
      }),
    );
  });
});

// ---------------------------------------------------------------------------
// Model specs
// ---------------------------------------------------------------------------

describe('parseModelSpec', () => {
  it.each([
    ['codex/gpt-5#high', { providerId: 'codex', model: 'gpt-5', reasoningLevel: 'high' }],
    ['codex/gpt-5', { providerId: 'codex', model: 'gpt-5' }],
    ['gpt-5#low', { model: 'gpt-5', reasoningLevel: 'low' }],
    ['#medium', { reasoningLevel: 'medium' }],
    ['claude-opus', { model: 'claude-opus' }],
    ['  codex / gpt-5 # high  ', { providerId: 'codex', model: 'gpt-5', reasoningLevel: 'high' }],
    ['openrouter/anthropic/claude#a#b', { providerId: 'openrouter', model: 'anthropic/claude#a', reasoningLevel: 'b' }],
    ['codex/', { providerId: 'codex' }],
    ['/gpt-5#', { model: 'gpt-5' }],
    ['', {}],
    ['#', {}],
  ])('parses %j', (raw, expected) => {
    expect(parseModelSpec(raw)).toEqual(expected);
  });

  it('expands aliases before parsing', () => {
    expect(parseModelSpec('smart', { smart: 'claude-code/opus#max' })).toEqual({
      providerId: 'claude-code',
      model: 'opus',
      reasoningLevel: 'max',
    });
  });

  it('ignores inherited object keys as aliases', () => {
    expect(parseModelSpec('toString', {})).toEqual({ model: 'toString' });
  });

  it('never returns empty or untrimmed segments', () => {
    fc.assert(
      fc.property(fc.string(), (raw) => {
        const spec = parseModelSpec(raw);
        for (const segment of Object.values(spec)) {
          expect(segment).not.toBe('');
          expect(segment).toBe(segment.trim());
        }
      }),
    );
  });
});

// ---------------------------------------------------------------------------
// Ownership
// ---------------------------------------------------------------------------

const segmentArb = fc.constantFrom('src', 'foo', 'bar', 'lib', 'a.ts', 'b.ts', 'foobar');
const pathArb = fc
  .tuple(fc.array(segmentArb, { minLength: 1, maxLength: 4 }), fc.constantFrom('', '/', '/**', '/*'), fc.boolean())
  .map(([segments, suffix, dotSlash]) => `${dotSlash ? './' : ''}${segments.join('/')}${suffix}`);

describe('checkOwnershipConflict', () => {
  it.each([
    ['src/foo.ts', 'src/foo.ts', true],
    ['./src/foo/', 'src/foo', true],
    ['src/foo', 'src/foo/bar.ts', true],
    ['src/foo/**', 'src/foo/bar.ts', true],
    ['src/foo/**', 'src/foo', true],
    ['src/*.ts', 'src/deep/x.ts', true],
    ['**', 'anything/at/all', true],
    ['src/foo', 'src/foobar', false],
    ['src/foo/**', 'src/foobar/x.ts', false],
    ['src/a.ts', 'src/b.ts', false],
  ])('%s vs %s conflicts=%s', (owned, requested, conflicts) => {
    const result = checkOwnershipConflict([{ ownerLabel: 'worker-a', owns: [owned] }], [requested]);
    expect(result.ok).toBe(!conflicts);
    if (!result.ok) {
      expect(result.ownerLabel).toBe('worker-a');
      expect(result.conflicting).toEqual([owned]);
    }
  });

  it('reports the first conflicting owner only', () => {
    const result = checkOwnershipConflict(
      [
        { ownerLabel: 'a', owns: ['docs'] },
        { ownerLabel: 'b', owns: ['src/x.ts', 'src/y.ts', 'lib'] },
        { ownerLabel: 'c', owns: ['src'] },
      ],
      ['src/**'],
    );
    expect(result).toEqual({ ok: false, conflicting: ['src/x.ts', 'src/y.ts'], ownerLabel: 'b' });
  });

  it('is symmetric', () => {
    fc.assert(
      fc.property(fc.array(pathArb, { maxLength: 3 }), fc.array(pathArb, { maxLength: 3 }), (x, y) => {
        const xy = checkOwnershipConflict([{ ownerLabel: 'X', owns: x }], y).ok;
        const yx = checkOwnershipConflict([{ ownerLabel: 'Y', owns: y }], x).ok;
        expect(xy).toBe(yx);
      }),
    );
  });

  it('always conflicts with an identical claim', () => {
    fc.assert(
      fc.property(fc.array(pathArb, { minLength: 1, maxLength: 3 }), (owns) => {
        expect(checkOwnershipConflict([{ ownerLabel: 'X', owns }], owns).ok).toBe(false);
      }),
    );
  });
});

describe('auditOwnershipDiff', () => {
  it('flags files outside declared ownership', () => {
    expect(
      auditOwnershipDiff(
        ['src/foo/**', './docs/', 'README.md', 'lib/*.ts'],
        ['src/foo/a.ts', 'src/foo/deep/b.ts', 'docs/x.md', 'README.md', 'lib/c.ts', 'lib/sub/d.ts', 'src/foobar.ts', 'package.json'],
      ),
    ).toEqual({ violations: ['lib/sub/d.ts', 'src/foobar.ts', 'package.json'] });
  });

  it('treats ** as owning everything and no ownership as owning nothing', () => {
    expect(auditOwnershipDiff(['**'], ['a', 'b/c']).violations).toEqual([]);
    expect(auditOwnershipDiff([], ['a', 'b/c']).violations).toEqual(['a', 'b/c']);
  });

  it('never flags a file that is declared explicitly', () => {
    fc.assert(
      fc.property(fc.array(fc.array(segmentArb, { minLength: 1, maxLength: 4 }).map((s) => s.join('/'))), (files) => {
        expect(auditOwnershipDiff(files, files).violations).toEqual([]);
      }),
    );
  });

  it('every covered file conflicts with its declared owner', () => {
    fc.assert(
      fc.property(
        fc.array(pathArb, { maxLength: 3 }),
        fc.array(fc.array(segmentArb, { minLength: 1, maxLength: 4 }).map((s) => s.join('/')), { maxLength: 5 }),
        (declared, changed) => {
          const { violations } = auditOwnershipDiff(declared, changed);
          for (const file of changed) {
            const covered = !violations.includes(file);
            if (covered) {
              expect(checkOwnershipConflict([{ ownerLabel: 'd', owns: declared }], [file]).ok).toBe(false);
            }
          }
        },
      ),
    );
  });
});

// ---------------------------------------------------------------------------
// Circuit breaker
// ---------------------------------------------------------------------------

describe('circuit breaker', () => {
  it('keys cannot collide through separators', () => {
    expect(breakerKey('a/b', 'c')).not.toBe(breakerKey('a', 'b/c'));
    expect(breakerKey('a:b', 'c')).not.toBe(breakerKey('a', 'b:c'));
  });

  it('opens with an explicit reset and closes at resetAtMs', () => {
    const state = recordRateLimit({}, { providerId: 'p', model: 'm', nowMs: 1000, resetAtMs: 5000, reason: '429' });
    expect(isBreakerOpen(state, 'p', 'm', 4999)).toEqual({ open: true, resetAtMs: 5000, reason: '429' });
    expect(isBreakerOpen(state, 'p', 'm', 5000)).toEqual({ open: false });
  });

  it('uses the default cooldown when no reset is known', () => {
    const state = recordRateLimit({}, { providerId: 'p', model: 'm', nowMs: 1000, resetAtMs: null, reason: 'r' });
    expect(isBreakerOpen(state, 'p', 'm', 1000)).toMatchObject({ open: true, resetAtMs: 61_000 });
    const custom = recordRateLimit({}, {
      providerId: 'p',
      model: 'm',
      nowMs: 1000,
      resetAtMs: null,
      reason: 'r',
      defaultCooldownMs: 10,
    });
    expect(isBreakerOpen(custom, 'p', 'm', 1010)).toEqual({ open: false });
  });

  it('keeps the later reset when tripped twice and prunes expired entries', () => {
    let state: BreakerState = recordRateLimit({}, { providerId: 'p', model: 'm', nowMs: 0, resetAtMs: 9000, reason: 'first' });
    state = recordRateLimit(state, { providerId: 'p', model: 'm', nowMs: 10, resetAtMs: 2000, reason: 'second' });
    expect(isBreakerOpen(state, 'p', 'm', 5000)).toEqual({ open: true, resetAtMs: 9000, reason: 'first' });
    state = recordRateLimit(state, { providerId: 'q', model: 'm', nowMs: 9000, resetAtMs: 9500, reason: 'q' });
    expect(Object.keys(state)).toEqual([breakerKey('q', 'm')]);
  });

  it('does not mutate the input state', () => {
    const before: BreakerState = Object.freeze({});
    recordRateLimit(before, { providerId: 'p', model: 'm', nowMs: 0, resetAtMs: 10, reason: 'r' });
    expect(before).toEqual({});
  });

  it('isolates pairs and expires cleanly', () => {
    fc.assert(
      fc.property(
        fc.record({
          providerA: fc.string(),
          providerB: fc.string(),
          model1: fc.string(),
          model2: fc.string(),
          nowMs: fc.nat({ max: 1_000_000 }),
          cooldown: fc.integer({ min: 1, max: 1_000_000 }),
        }),
        ({ providerA, providerB, model1, model2, nowMs, cooldown }) => {
          fc.pre(providerA !== providerB && model1 !== model2);
          const resetAtMs = nowMs + cooldown;
          const state = recordRateLimit({}, { providerId: providerA, model: model1, nowMs, resetAtMs, reason: 'r' });
          expect(isBreakerOpen(state, providerA, model1, nowMs).open).toBe(true);
          expect(isBreakerOpen(state, providerA, model1, resetAtMs - 1).open).toBe(true);
          expect(isBreakerOpen(state, providerB, model1, nowMs).open).toBe(false);
          expect(isBreakerOpen(state, providerA, model2, nowMs).open).toBe(false);
          expect(isBreakerOpen(state, providerB, model2, nowMs).open).toBe(false);
          expect(isBreakerOpen(state, providerA, model1, resetAtMs).open).toBe(false);
          expect(isBreakerOpen(state, providerA, model1, resetAtMs + cooldown).open).toBe(false);
        },
      ),
    );
  });
});

// ---------------------------------------------------------------------------
// Input heredocs
// ---------------------------------------------------------------------------

describe('extractInputBlocks', () => {
  it('extracts heredocs and blanks consumed lines', () => {
    const code = [
      "const a = 1;",
      "// @input: brief <<'EOF'",
      'Line one',
      '  indented `backticks` ${notInterpolated}',
      'EOF',
      '// @input: other <<END',
      'x',
      'END',
      'return inputs.brief;',
    ].join('\n');
    const result = extractInputBlocks(code);
    expect(result.inputs).toEqual({
      brief: 'Line one\n  indented `backticks` ${notInterpolated}',
      other: 'x',
    });
    expect(result.code.split('\n')).toEqual(['const a = 1;', '', '', '', '', '', '', '', 'return inputs.brief;']);
  });

  it('supports empty bodies, CRLF and double-quoted tags', () => {
    const result = extractInputBlocks('// @input: e <<"T"\r\nT\r\n// @input: f <<T\r\na\r\nb\r\nT\r\ncode();');
    expect(result.inputs).toEqual({ e: '', f: 'a\nb' });
    expect(result.code.split('\n')).toHaveLength(7);
    expect(result.code.endsWith('code();')).toBe(true);
  });

  it('leaves unterminated blocks untouched', () => {
    const code = "// @input: x <<'EOF'\nbody\nmore";
    expect(extractInputBlocks(code)).toEqual({ code, inputs: {} });
  });

  it('always preserves the line count and every unconsumed line', () => {
    const lineArb = fc.oneof(
      fc.string({ maxLength: 20 }).filter((s) => !s.includes('\n')),
      fc.constantFrom("// @input: a <<'EOF'", '// @input: b <<T', 'EOF', 'T', '  EOF  '),
    );
    fc.assert(
      fc.property(fc.array(lineArb, { maxLength: 30 }), (lines) => {
        const code = lines.join('\n');
        const result = extractInputBlocks(code);
        const out = result.code.split('\n');
        const original = code.split('\n');
        expect(out).toHaveLength(original.length);
        for (const [i, line] of out.entries()) {
          if (line !== '') expect(line).toBe(original[i]);
        }
      }),
    );
  });
});

// ---------------------------------------------------------------------------
// Return budget
// ---------------------------------------------------------------------------

describe('enforceReturnBudget', () => {
  it('defaults to 8 KiB and maps undefined to null', () => {
    expect(DEFAULT_RETURN_BUDGET_BYTES).toBe(8192);
    expect(enforceReturnBudget(undefined)).toEqual({ kind: 'inline', json: 'null', bytes: 4 });
  });

  it('spills large values with a preview and an llm() hint', () => {
    const result = enforceReturnBudget({ text: 'é'.repeat(10_000) });
    expect(result.kind).toBe('spilled');
    if (result.kind !== 'spilled') return;
    expect(result.bytes).toBe(utf8Bytes(result.json));
    expect(utf8Bytes(result.preview)).toBeLessThanOrEqual(DEFAULT_RETURN_BUDGET_BYTES);
    expect(result.json.startsWith(result.preview)).toBe(true);
    expect(result.hint).toContain('llm(');
  });

  it('inline is always within budget and spilled always exceeds it', () => {
    fc.assert(
      fc.property(fc.jsonValue(), fc.integer({ min: 1, max: 4096 }), (value, maxBytes) => {
        const result = enforceReturnBudget(value, maxBytes);
        expect(result.bytes).toBe(utf8Bytes(result.json));
        expect(JSON.parse(result.json)).toEqual(JSON.parse(JSON.stringify(value)));
        if (result.kind === 'inline') {
          expect(result.bytes).toBeLessThanOrEqual(maxBytes);
        } else {
          expect(result.bytes).toBeGreaterThan(maxBytes);
          expect(utf8Bytes(result.preview)).toBeLessThanOrEqual(maxBytes);
          expect(result.json.startsWith(result.preview)).toBe(true);
        }
      }),
    );
  });
});

// ---------------------------------------------------------------------------
// Run machine: examples
// ---------------------------------------------------------------------------

const dispatch = (seq: number, durability: CallDurability, label = `call-${seq}`): RunMachineEvent => ({
  type: 'dispatch',
  seq,
  label,
  durability,
  at: seq,
});

const reduceAll = (events: ReadonlyArray<RunMachineEvent>): RunMachineState =>
  events.reduce(reduceRunMachine, initialRunMachineState('run-1', 0));

describe('reduceRunMachine', () => {
  it('marks in-flight mutations unknown and other in-flight calls cancelled on crash', () => {
    const state = reduceAll([
      dispatch(0, 'mutation', 'write'),
      dispatch(1, 'read'),
      dispatch(2, 'agent'),
      dispatch(3, 'mutation', 'settled-write'),
      { type: 'settle', seq: 3, at: 5 },
      { type: 'retrying', seq: 2, at: 6, reason: '529' },
      { type: 'crash', at: 10, reason: 'host restart' },
    ]);
    expect(state.status).toBe('interrupted');
    expect(state.calls.map((c) => c.status)).toEqual(['unknown', 'cancelled', 'cancelled', 'succeeded']);
    expect(state.calls[2]!.attempts).toBe(2);
    expect(assertResumeSafe(state)).toEqual({ safe: false, unknownCalls: [{ seq: 0, label: 'write' }] });
  });

  it('is resume-safe when no mutation was in flight', () => {
    const state = reduceAll([dispatch(0, 'read'), { type: 'crash', at: 1, reason: 'x' }]);
    expect(assertResumeSafe(state)).toEqual({ safe: true });
  });

  it('completes as succeeded or failed', () => {
    expect(reduceAll([{ type: 'complete', at: 1, error: null }]).status).toBe('succeeded');
    const failed = reduceAll([{ type: 'complete', at: 1, error: 'boom' }]);
    expect(failed).toMatchObject({ status: 'failed', error: 'boom', finishedAt: 1 });
  });

  it('ignores duplicate dispatches, unknown seqs and events after termination', () => {
    const base = reduceAll([dispatch(0, 'read', 'first'), dispatch(0, 'mutation', 'dupe')]);
    expect(base.calls).toHaveLength(1);
    expect(base.calls[0]!.label).toBe('first');
    expect(reduceRunMachine(base, { type: 'settle', seq: 99, at: 1 })).toBe(base);
    const stopped = reduceRunMachine(base, { type: 'stop', at: 2 });
    expect(reduceRunMachine(stopped, dispatch(5, 'read'))).toBe(stopped);
    expect(reduceRunMachine(stopped, { type: 'crash', at: 3, reason: 'late' })).toBe(stopped);
  });

  it('does not reopen settled calls', () => {
    const settled = reduceAll([dispatch(0, 'agent'), { type: 'fail', seq: 0, at: 1, error: 'bad' }]);
    expect(reduceRunMachine(settled, { type: 'retrying', seq: 0, at: 2, reason: 'r' })).toBe(settled);
    expect(reduceRunMachine(settled, { type: 'settle', seq: 0, at: 2 })).toBe(settled);
  });
});

// ---------------------------------------------------------------------------
// Run machine: stateful model-based test
// ---------------------------------------------------------------------------

type ModelCall = { durability: CallDurability; status: CallStatus };
type Model = { runStatus: RunStatus; calls: Map<number, ModelCall> };
type Real = { state: RunMachineState };

const TERMINAL_CALL: ReadonlySet<CallStatus> = new Set(['succeeded', 'failed', 'cancelled', 'unknown']);

const checkAgainstModel = (model: Model, real: Real): void => {
  expect(real.state.status).toBe(model.runStatus);
  expect(real.state.calls.map((c) => [c.seq, c.durability, c.status])).toEqual(
    [...model.calls.entries()].map(([seq, c]) => [seq, c.durability, c.status]),
  );
  if (model.runStatus !== 'running') {
    expect(real.state.calls.some((c) => c.status === 'running' || c.status === 'retrying')).toBe(false);
    expect(real.state.finishedAt).not.toBeNull();
  }
};

const callEvent = (type: 'settle' | 'fail' | 'cancel' | 'retrying', seq: number): RunMachineEvent => {
  switch (type) {
    case 'settle':
      return { type, seq, at: 1 };
    case 'cancel':
      return { type, seq, at: 1 };
    case 'fail':
      return { type, seq, at: 1, error: 'failed' };
    case 'retrying':
      return { type, seq, at: 1, reason: 'rate limited' };
  }
};

const CALL_EVENT_STATUS: Record<'settle' | 'fail' | 'cancel' | 'retrying', CallStatus> = {
  settle: 'succeeded',
  fail: 'failed',
  cancel: 'cancelled',
  retrying: 'retrying',
};

const END_RUN_STATUS: Record<'crash' | 'stop' | 'complete', RunStatus> = {
  crash: 'interrupted',
  stop: 'stopped',
  complete: 'succeeded',
};

class DispatchCommand implements fc.Command<Model, Real> {
  constructor(readonly seq: number, readonly durability: CallDurability) {}
  check = (): boolean => true;
  run(model: Model, real: Real): void {
    if (model.runStatus === 'running' && !model.calls.has(this.seq)) {
      model.calls.set(this.seq, { durability: this.durability, status: 'running' });
    }
    real.state = reduceRunMachine(real.state, dispatch(this.seq, this.durability));
    checkAgainstModel(model, real);
  }
  toString = (): string => `dispatch(${this.seq}, ${this.durability})`;
}

class CallCommand implements fc.Command<Model, Real> {
  constructor(readonly type: 'settle' | 'fail' | 'cancel' | 'retrying', readonly seq: number) {}
  check = (): boolean => true;
  run(model: Model, real: Real): void {
    const call = model.calls.get(this.seq);
    if (model.runStatus === 'running' && call !== undefined && !TERMINAL_CALL.has(call.status)) {
      call.status = CALL_EVENT_STATUS[this.type];
    }
    real.state = reduceRunMachine(real.state, callEvent(this.type, this.seq));
    checkAgainstModel(model, real);
  }
  toString = (): string => `${this.type}(${this.seq})`;
}

class EndCommand implements fc.Command<Model, Real> {
  constructor(readonly type: 'crash' | 'stop' | 'complete') {}
  check = (): boolean => true;
  run(model: Model, real: Real): void {
    const before = real.state;
    const wasRunning = model.runStatus === 'running';
    const inFlightMutations = before.calls.filter(
      (c) => c.durability === 'mutation' && (c.status === 'running' || c.status === 'retrying'),
    );
    if (wasRunning) {
      model.runStatus = END_RUN_STATUS[this.type];
      for (const call of model.calls.values()) {
        if (!TERMINAL_CALL.has(call.status)) call.status = call.durability === 'mutation' ? 'unknown' : 'cancelled';
      }
    }
    const event: RunMachineEvent =
      this.type === 'crash'
        ? { type: 'crash', at: 2, reason: 'crash' }
        : this.type === 'stop'
          ? { type: 'stop', at: 2 }
          : { type: 'complete', at: 2, error: null };
    real.state = reduceRunMachine(real.state, event);
    checkAgainstModel(model, real);

    if (!wasRunning) {
      expect(real.state).toBe(before);
      return;
    }
    for (const prior of before.calls) {
      const after = real.state.calls.find((c) => c.seq === prior.seq)!;
      if (TERMINAL_CALL.has(prior.status)) expect(after).toEqual(prior);
    }
    if (inFlightMutations.length > 0) {
      for (const mutation of inFlightMutations) {
        expect(real.state.calls.find((c) => c.seq === mutation.seq)!.status).toBe('unknown');
      }
      expect(assertResumeSafe(real.state).safe).toBe(false);
    }
  }
  toString = (): string => this.type;
}

const unknownStatusCalls = <T extends { readonly status: CallStatus }>(calls: ReadonlyArray<T>): T[] =>
  calls.filter((call) => call.status === 'unknown');

describe('reduceRunMachine model-based', () => {
  it('matches the model over arbitrary interleavings', () => {
    const seqArb = fc.nat({ max: 5 });
    const commands = [
      fc.tuple(seqArb, fc.constantFrom<CallDurability>('read', 'agent', 'mutation')).map(([s, d]) => new DispatchCommand(s, d)),
      fc.tuple(fc.constantFrom('settle', 'fail', 'cancel', 'retrying' as const), seqArb).map(([t, s]) => new CallCommand(t, s)),
      fc.constantFrom('crash', 'stop', 'complete' as const).map((t) => new EndCommand(t)),
    ];
    fc.assert(
      fc.property(fc.commands(commands, { maxCommands: 40 }), (cmds) => {
        const model: Model = { runStatus: 'running', calls: new Map() };
        const real: Real = { state: initialRunMachineState('run-mbt', 0) };
        const setup = () => ({ model, real });
        fc.modelRun(setup, cmds);
        const unknown = unknownStatusCalls(real.state.calls);
        expect(assertResumeSafe(real.state).safe).toBe(unknown.length === 0);
      }),
      { numRuns: 500 },
    );
  });
});

// ---------------------------------------------------------------------------
// Coverage
// ---------------------------------------------------------------------------

describe('validateCoverage', () => {
  it('counts successes and failures', () => {
    expect(
      validateCoverage([
        { label: 'a', ok: true, value: 1 },
        { label: 'b', ok: false, error: 'boom' },
        { label: 'c', ok: false },
      ]),
    ).toEqual({
      requested: 3,
      succeeded: 1,
      failed: 2,
      complete: false,
      failures: [
        { label: 'b', error: 'boom' },
        { label: 'c', error: 'Unknown error' },
      ],
    });
    expect(validateCoverage([]).complete).toBe(true);
  });

  it('always balances', () => {
    fc.assert(
      fc.property(fc.array(fc.record({ label: fc.string(), ok: fc.boolean() })), (entries) => {
        const report = validateCoverage(entries);
        expect(report.succeeded + report.failed).toBe(report.requested);
        expect(report.complete).toBe(report.failed === 0);
        expect(report.failures).toHaveLength(report.failed);
      }),
    );
  });
});

// ---------------------------------------------------------------------------
// Structured schemas
// ---------------------------------------------------------------------------

describe('stripRegexPatterns', () => {
  it('drops regex keywords at every depth but keeps property names called pattern', () => {
    const schema = {
      type: 'object',
      pattern: '^(a+)+$',
      patternProperties: { '^x': { type: 'string' } },
      properties: {
        pattern: { type: 'string', pattern: '(a|a)*' },
        list: { type: 'array', items: { type: 'string', pattern: '.*' } },
        tuple: { type: 'array', items: [{ type: 'string', pattern: 'x' }] },
        choice: { anyOf: [{ type: 'string', pattern: 'y' }, { type: 'number' }] },
      },
      additionalProperties: { type: 'string', pattern: 'z' },
      $defs: { thing: { type: 'string', pattern: 'w' } },
      enum: [{ pattern: 'kept-as-data' }],
    };
    expect(stripRegexPatterns(schema)).toEqual({
      type: 'object',
      properties: {
        pattern: { type: 'string' },
        list: { type: 'array', items: { type: 'string' } },
        tuple: { type: 'array', items: [{ type: 'string' }] },
        choice: { anyOf: [{ type: 'string' }, { type: 'number' }] },
      },
      additionalProperties: { type: 'string' },
      $defs: { thing: { type: 'string' } },
      enum: [{ pattern: 'kept-as-data' }],
    });
  });
});

describe('compileStructuredSchema', () => {
  it('keeps object roots unwrapped', () => {
    const compiled = compileStructuredSchema({
      type: 'object',
      properties: { n: { type: 'number' } },
      required: ['n'],
    });
    expect(compiled.wrapped).toBe(false);
    expect(compiled.validate({ n: 1 })).toEqual({ ok: true, value: { n: 1 } });
    const bad = compiled.validate({ n: 'x' });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.issues).toEqual(['/n: must be number']);
  });

  it('wraps non-object roots and accepts wrapped or direct values', () => {
    const compiled = compileStructuredSchema({ type: 'array', items: { type: 'string' } });
    expect(compiled.wrapped).toBe(true);
    expect(compiled.toolSchema).toEqual({
      type: 'object',
      properties: { value: { type: 'array', items: { type: 'string' } } },
      required: ['value'],
      additionalProperties: false,
    });
    expect(compiled.validate({ value: ['a'] })).toEqual({ ok: true, value: ['a'] });
    expect(compiled.validate(['b'])).toEqual({ ok: true, value: ['b'] });
    const bad = compiled.validate({ value: ['a', 2] });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.issues).toEqual(['/1: must be string']);
  });

  it('wraps schemas without an object type, such as anyOf roots', () => {
    const compiled = compileStructuredSchema({ anyOf: [{ type: 'string' }, { type: 'object' }] });
    expect(compiled.wrapped).toBe(true);
    expect(compiled.validate({ value: 'x' })).toEqual({ ok: true, value: 'x' });
    expect(compiled.validate({ other: 1 })).toEqual({ ok: true, value: { other: 1 } });
  });

  it('reports missing and extra properties readably', () => {
    const compiled = compileStructuredSchema({
      type: 'object',
      properties: { a: { type: 'string' } },
      required: ['a'],
      additionalProperties: false,
    });
    const bad = compiled.validate({ b: 1 });
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.issues).toContain("(root): must have required property 'a'");
      expect(bad.issues).toContain("(root): must NOT have additional properties 'b'");
    }
  });

  it('strips ReDoS patterns before compiling', () => {
    const compiled = compileStructuredSchema({ type: 'string', pattern: '^(a+)+$' });
    expect(JSON.stringify(compiled.toolSchema)).not.toContain('pattern');
    const evil = `${'a'.repeat(50)}!`;
    const started = performance.now();
    expect(compiled.validate(evil)).toEqual({ ok: true, value: evil });
    expect(performance.now() - started).toBeLessThan(100);
  });

  it('tolerates unknown formats and keywords', () => {
    const compiled = compileStructuredSchema({ type: 'string', format: 'made-up', 'x-hint': 1 });
    expect(compiled.validate('anything').ok).toBe(true);
  });

  it('throws a typed error for invalid schemas', () => {
    expect(() => compileStructuredSchema({ type: 'not-a-type' })).toThrow(/Invalid JSON Schema/);
  });

  it('never leaves a pattern keyword in generated tool schemas', () => {
    const leaf = fc.record({ type: fc.constant('string'), pattern: fc.constant('(a+)+') });
    const schemaArb = fc.letrec<{ node: Record<string, unknown> }>((tie) => ({
      node: fc.oneof(
        { depthSize: 'small', withCrossShrink: true },
        leaf,
        fc.record({ type: fc.constant('array'), items: tie('node'), pattern: fc.constant('x') }),
        fc.record({ anyOf: fc.array(tie('node'), { minLength: 1, maxLength: 3 }) }),
        fc.record({ type: fc.constant('object'), properties: fc.dictionary(fc.constantFrom('a', 'b', 'pattern'), tie('node')) }),
      ),
    })).node;
    const hasPatternKeyword = (node: unknown, inPropertyMap: boolean): boolean => {
      if (Array.isArray(node)) return node.some((n) => hasPatternKeyword(n, false));
      if (typeof node !== 'object' || node === null) return false;
      return Object.entries(node).some(
        ([k, v]) => (!inPropertyMap && (k === 'pattern' || k === 'patternProperties')) || hasPatternKeyword(v, k === 'properties'),
      );
    };
    fc.assert(
      fc.property(schemaArb, (schema) => {
        const compiled = compileStructuredSchema(schema);
        expect(hasPatternKeyword(compiled.toolSchema, false)).toBe(false);
        expect(compiled.toolSchema['type']).toBe('object');
      }),
    );
  });
});

// ---------------------------------------------------------------------------
// Boundary schemas
// ---------------------------------------------------------------------------

describe('parseThreadMetadata', () => {
  const worker = { bbCodemodeWorker: 1, runId: 'run_1', callId: 'call_1', depth: 1, structured: true };

  it('treats missing or empty metadata as an origin thread', () => {
    expect(parseThreadMetadata(null)).toStrictEqual({ kind: 'origin' });
    expect(parseThreadMetadata(undefined)).toStrictEqual({ kind: 'origin' });
    expect(parseThreadMetadata({})).toStrictEqual({ kind: 'origin' });
  });

  it('decodes worker metadata as spawned by agent() and session()', () => {
    expect(parseThreadMetadata(worker)).toStrictEqual({ kind: 'worker', meta: worker });
    const full = { ...worker, toolSchema: { type: 'object' }, wrapped: false, label: 'review' };
    expect(parseThreadMetadata(full)).toStrictEqual({ kind: 'worker', meta: full });
  });

  it('decodes synth metadata', () => {
    const synth = { bbCodemodeSynth: 1, runId: 'run_1', depth: 2 };
    expect(parseThreadMetadata(synth)).toStrictEqual({ kind: 'synth', meta: synth });
  });

  it.each([
    ['a non-object', 'worker'],
    ['an array', []],
    ['a worker without depth', { bbCodemodeWorker: 1, runId: 'run_1' }],
    ['a worker at depth 0', { ...worker, depth: 0 }],
    ['a fractional depth', { ...worker, depth: 1.5 }],
    ['a string depth', { ...worker, depth: '1' }],
    ['a wrong marker value', { ...worker, bbCodemodeWorker: true }],
    ['an unknown worker key', { ...worker, extra: 1 }],
    ['a synth without depth', { bbCodemodeSynth: 1, runId: 'run_1' }],
    ['both markers', { ...worker, bbCodemodeSynth: 1 }],
    ['keys without a marker', { depth: 3 }],
  ])('fails closed on %s', (_name, raw) => {
    const parsed = parseThreadMetadata(raw);
    expect(parsed.kind).toBe('invalid');
    if (parsed.kind === 'invalid') expect(parsed.reason).not.toBe('');
  });

  it('never classifies a marked object as origin', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('bbCodemodeWorker', 'bbCodemodeSynth'),
        fc.dictionary(fc.string(), fc.jsonValue(), { maxKeys: 4 }),
        fc.jsonValue(),
        (marker, rest, value) => {
          const raw: Record<string, unknown> = { ...rest };
          Object.defineProperty(raw, marker, { value, enumerable: true, configurable: true, writable: true });
          expect(parseThreadMetadata(raw).kind).not.toBe('origin');
        },
      ),
    );
  });
});

describe('workerIsolationSchema', () => {
  it('accepts shared and worktree only', () => {
    expect(workerIsolationSchema.parse('shared')).toBe('shared');
    expect(workerIsolationSchema.parse('worktree')).toBe('worktree');
    for (const bad of ['Worktree', 'none', '', 1, null, undefined]) {
      expect(workerIsolationSchema.safeParse(bad).success).toBe(false);
    }
  });
});

describe('ownsPatternsSchema', () => {
  it('accepts arrays of non-empty globs', () => {
    expect(ownsPatternsSchema.parse([])).toStrictEqual([]);
    expect(ownsPatternsSchema.parse(['src/auth/**', 'README.md'])).toStrictEqual(['src/auth/**', 'README.md']);
  });

  it('rejects a bare string, empty globs and non-string entries', () => {
    for (const bad of ['src/**', [''], ['src/**', 3], [null], null, undefined, { 0: 'src/**' }]) {
      expect(ownsPatternsSchema.safeParse(bad).success).toBe(false);
    }
  });
});
