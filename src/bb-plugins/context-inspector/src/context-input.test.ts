import { describe, expect, it } from 'vitest';
import type { NativeReport } from '../native-contract';
import { fixtures, fixtureTarget } from '../fixtures';
import { describeObservation, type ObservationState } from '../observation';
import { contextInput, measuredPrompt } from './context-input';
import type { Step } from './steps';

const report = (extra: Partial<NativeReport> = {}): NativeReport => ({ kind: 'available', provider: 'codex', scope: 'last-request', capturedAt: '2026-01-01T12:00:30Z', providerSessionId: 'session-demo', requestId: null, method: '', totalTokens: 5, categories: [], notes: [], ...extra });
const target = { ...fixtureTarget, providerSessionId: 'session-demo' };
function state(name: keyof typeof fixtures) {
  const value: ObservationState = structuredClone(fixtures[name]);
  if (value.kind !== 'recorded') throw new Error('Expected a recorded fixture');
  value.observation.target = target;
  return value;
}
const fromState = (value: ObservationState, extra: Partial<Parameters<typeof contextInput>[0]> = {}) => contextInput({ observation: describeObservation(target, value), sessionId: target.providerSessionId, providerId: 'claude-code', model: null, report: null, ...extra });
const input = (name: keyof typeof fixtures, extra: Partial<Parameters<typeof contextInput>[0]> = {}) => fromState(state(name), { providerId: 'codex', model: 'gpt-6-demo', report: null, ...extra });

describe('contextInput', () => {
  it('attributes from the Codex trace of this session', () => {
    expect(input('Count only', { report: report() }).attribution?.source).toBe('codex-trace');
    expect(input('Count only', { report: report({ providerSessionId: 'session-other' }) }).attribution).toBeNull();
  });
  it('prefers whichever Claude reading is newer', () => {
    const claude = (capturedAt: string) => input('Categories', { providerId: 'claude-code', report: report({ provider: 'claude-code', capturedAt }) }).attribution?.source;
    expect(claude('2026-01-01T12:00:30Z')).toBe('claude-report');
    expect(claude('2026-01-01T11:00:00Z')).toBe('snapshot');
  });
  it('withholds categories only for another provider session', () => {
    const other = state('Categories');
    if (other.observation.context.usage?.snapshot) other.observation.context.usage.snapshot.providerSessionId = 'session-other';
    expect(fromState(other)).toMatchObject({ attribution: null, used: 12000, missing: expect.stringContaining('session conflict') });
  });
  it('tells a Codex thread how to get attribution', () => {
    expect(input('Count only').missing).toContain('Record future Codex requests');
    expect(input('Count only', { providerId: 'acp-demo' }).missing).toContain('not what fills it');
  });
  it('has no reading while unmeasured or unavailable', () => {
    const compacted = state('Categories');
    compacted.observation.boundary = 'compacted';
    expect(fromState(compacted, { providerId: 'codex' })).toMatchObject({ boundary: 'compacted', used: null, window: 100000 });
    expect(input('Unavailable').used).toBeNull();
  });
});

describe('Codex prompt size', () => {
  const at = Date.parse('2026-01-01T12:01:00Z');
  const step = (prompt: number, offset: number): Step => ({ index: 1, at: at + offset, prompt, added: 0, cacheRead: 0, model: null, boundary: null, bucket: null });
  function codex(request: { prompt: number; at: number } | null, capturedAt = '2026-01-01T12:00:30Z') {
    const value = state('Count only');
    value.observation.request = request;
    return fromState(value, { providerId: 'codex', report: report({ capturedAt, requestId: 'request-demo' }) });
  }
  it('uses the request input and keeps the window reading apart', () => {
    expect(codex({ prompt: 11_000, at })).toMatchObject({ used: 12_000, prompt: 11_000, attribution: { measured: 11_000, request: { requestId: 'request-demo', sessionId: 'session-demo' } } });
  });
  it('leaves the comparison and the price state open without per-request usage', () => {
    expect(codex(null)).toMatchObject({ used: 12_000, prompt: null, attribution: { measured: null } });
  });
  it('compares nothing with a request that started after the measured one ended', () => {
    expect(codex({ prompt: 11_000, at }, '2026-01-01T12:01:01Z')).toMatchObject({ prompt: 11_000, attribution: { measured: null } });
  });
  it('compares nothing with a request before the measured one', () => {
    const steps = [step(9_000, -20_000), step(11_000, 0)];
    expect(measuredPrompt({ prompt: 11_000, at }, steps, new Date(at - 10_000).toISOString())).toBe(11_000);
    expect(measuredPrompt({ prompt: 11_000, at }, steps, new Date(at - 30_000).toISOString())).toBeNull();
  });
  it('is not confused by usage that Codex repeats when a session resumes', () => {
    expect(measuredPrompt({ prompt: 11_000, at }, [step(9_000, -90_000), step(11_000, -50_000), step(11_000, 0)], new Date(at - 60_000).toISOString())).toBe(11_000);
  });
  it('measures the window of an agent that reports no requests', () => {
    expect(input('Count only', { providerId: 'acp-demo' }).prompt).toBe(12_000);
  });
});
