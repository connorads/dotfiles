import type { NativeReport } from '../native-contract';
import type { DescribedObservation, MeasuredRequest } from '../observation';
import { reportsRequests, type Step } from './steps';
import type { Attribution, ContextInput } from './view-model';

interface Sources {
  observation: DescribedObservation;
  sessionId: string | undefined;
  providerId: string;
  model: string | null;
  report: NativeReport | null;
  steps?: readonly Step[];
}

const missingText = (providerId: string) => providerId === 'codex' ? 'Codex reports its total only. Turn on "Record future Codex requests" under Native diagnostics to see what fills it.'
  : providerId === 'claude-code' ? 'Claude Code has not reported its categories yet. They arrive when a turn ends.'
    : 'This agent reports the size of its context, but not what fills it.';

/**
 * The measured prompt of the request that started at `startedAt`. Usage arrives when a request ends, so its request is
 * the last one that started before it and after the usage of the request before. Null when BB measured another request.
 */
export function measuredPrompt(measured: MeasuredRequest | null | undefined, steps: readonly Step[], startedAt: string): number | null {
  if (!measured) return null;
  // Codex can repeat its last usage when a session resumes. A step of the same size does not separate two requests.
  const before = steps.filter(step => step.at < measured.at && step.prompt !== measured.prompt).at(-1)?.at ?? 0;
  const started = Date.parse(startedAt);
  return started > before && started <= measured.at ? measured.prompt : null;
}

/** Chooses the best attribution BB has for this session. Nothing is ever joined across provider sessions. */
export function contextInput({ observation, sessionId, providerId, model, report, steps = [] }: Sources): ContextInput {
  const base = { model, used: null, prompt: null, window: null, estimated: false, boundary: null, autoCompactAt: null, attribution: null, missing: observation.message };
  if (observation.kind === 'unmeasured') return { ...base, boundary: observation.boundary ?? null, window: observation.window ?? null };
  const { usage, snapshot, request } = observation;
  if (!usage) return base;
  const own = report && sessionId !== undefined && report.providerSessionId === sessionId ? report : null;
  const recorded: Attribution | null = snapshot ? { source: 'snapshot', capturedAt: snapshot.capturedAt, categories: snapshot.categories, measured: usage.usedTokens, request: null } : null;
  const native: Attribution | null = own ? { source: own.provider === 'codex' ? 'codex-trace' : 'claude-report', capturedAt: own.capturedAt, categories: own.categories,
    measured: own.provider === 'codex' ? measuredPrompt(request, steps, own.capturedAt) : usage.usedTokens,
    request: own.requestId === null ? null : { requestId: own.requestId, sessionId: own.providerSessionId } } : null;
  const newerNative = native && (!recorded || own?.provider === 'codex' || Date.parse(native.capturedAt ?? '') >= Date.parse(recorded.capturedAt ?? ''));
  return { ...base, model: snapshot?.model ?? model, used: usage.usedTokens, prompt: reportsRequests(providerId) ? request?.prompt ?? null : usage.usedTokens,
    window: usage.modelContextWindow, estimated: usage.estimated, autoCompactAt: snapshot?.autoCompactAtTokens ?? null,
    attribution: newerNative ? native : recorded, missing: usage.snapshot ? observation.message : missingText(providerId) };
}
