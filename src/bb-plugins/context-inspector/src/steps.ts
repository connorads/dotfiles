import { z } from 'zod';
import { bucketIds, type BucketId } from './taxonomy';

export const stepSchema = z.object({
  /** Counts from 1 over the session, also when older steps are dropped. */
  index: z.number(),
  at: z.number(), prompt: z.number(), added: z.number(),
  /** Null when the provider reports no cache counters. */
  cacheRead: z.number().nullable(),
  model: z.string().nullable(),
  /** What broke the run of requests just before this one. */
  boundary: z.enum(['compaction', 'clear', 'model']).nullable(),
  /** The largest kind of material sent since the previous request. Null when the source does not say, and for the first request, which also carries the whole setup. */
  bucket: z.enum(bucketIds).nullable(),
});
export type Step = z.infer<typeof stepSchema>;
export const stepStateSchema = z.object({
  steps: z.array(stepSchema), count: z.number(),
  previous: z.object({ prompt: z.number(), model: z.string().nullable() }).nullable(),
  boundary: z.enum(['compaction', 'clear']).nullable(),
  material: z.partialRecord(z.enum(bucketIds), z.number()),
});
export type StepState = z.infer<typeof stepStateSchema>;
export const stepObservation = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('request'), at: z.number(), prompt: z.number(), cacheRead: z.number().nullable(), model: z.string().nullable() }),
  z.object({ kind: z.literal('boundary'), reason: z.enum(['compaction', 'clear']) }),
  z.object({ kind: z.literal('material'), bucket: z.enum(bucketIds), chars: z.number() }),
]);
export type StepObservation = z.infer<typeof stepObservation>;

const stepLimit = 240;
export const initialSteps = (): StepState => ({ steps: [], count: 0, previous: null, boundary: null, material: {} });

function largest(material: StepState['material']): BucketId | null {
  let best: BucketId | null = null;
  for (const id of bucketIds) if ((material[id] ?? 0) > (best ? material[best] ?? 0 : 0)) best = id;
  return best;
}

export function foldSteps(state: StepState, observations: readonly StepObservation[]): StepState {
  let { count, previous, boundary, material } = state;
  const steps = [...state.steps];
  for (const observation of observations) {
    if (observation.kind === 'material') { material = { ...material, [observation.bucket]: (material[observation.bucket] ?? 0) + observation.chars }; continue; }
    if (observation.kind === 'boundary') { boundary = observation.reason; continue; }
    const { at, prompt, cacheRead, model } = observation;
    if (!(prompt > 0)) continue;
    // Agents that report only the window repeat it when nothing was sent.
    if (cacheRead === null && !boundary && prompt === previous?.prompt) continue;
    const switched = !!model && !!previous?.model && model !== previous.model;
    // After a reset the smaller prompt is a summary of old material, not growth.
    const added = boundary && previous ? 0 : Math.max(0, prompt - (previous?.prompt ?? 0));
    steps.push({ index: ++count, at, prompt, added, cacheRead, model, boundary: previous ? boundary ?? (switched ? 'model' : null) : null, bucket: previous ? largest(material) : null });
    previous = { prompt, model: model ?? previous?.model ?? null };
    boundary = null;
    material = {};
  }
  return { steps: steps.slice(-stepLimit), count, previous, boundary, material };
}

export const usageEventTypes = ['thread/tokenUsage/updated', 'thread/contextWindowUsage/updated', 'thread/compacted', 'thread/context/cleared'] as const;
interface RequestUsage { inputTokens: number; cachedInputTokens: number; cacheReadInputTokens?: number; cacheWriteInputTokens?: number }
/** The part of BB's usage events this reads. */
export type UsageEvent =
  | { type: 'thread/tokenUsage/updated'; createdAt: number; data: { tokenUsage: { last: RequestUsage } } }
  | { type: 'thread/contextWindowUsage/updated'; createdAt: number; data: { contextWindowUsage: { usedTokens: number | null } } }
  | { type: 'thread/compacted' | 'thread/context/cleared'; createdAt: number; data: object };

/** Providers whose token usage event covers one request. Claude Code sums a whole turn; ACP agents send none. */
const perRequestUsage = new Set(['codex', 'pi']);
export const reportsRequests = (providerId: string) => perRequestUsage.has(providerId);

export function bbObservations(providerId: string, events: readonly UsageEvent[]): StepObservation[] {
  return events.flatMap((event): StepObservation[] => {
    switch (event.type) {
      case 'thread/compacted': return [{ kind: 'boundary', reason: 'compaction' }];
      case 'thread/context/cleared': return [{ kind: 'boundary', reason: 'clear' }];
      case 'thread/tokenUsage/updated': {
        if (!reportsRequests(providerId)) return [];
        const { last } = event.data.tokenUsage;
        // Codex counts cached tokens inside inputTokens; Pi reports them beside it.
        const prompt = providerId === 'codex' ? last.inputTokens : last.inputTokens + last.cachedInputTokens;
        const cacheRead = last.cacheReadInputTokens ?? Math.max(0, last.cachedInputTokens - (last.cacheWriteInputTokens ?? 0));
        return [{ kind: 'request', at: event.createdAt, prompt, cacheRead, model: null }];
      }
      case 'thread/contextWindowUsage/updated': {
        const { usedTokens } = event.data.contextWindowUsage;
        return reportsRequests(providerId) || usedTokens === null ? [] : [{ kind: 'request', at: event.createdAt, prompt: usedTokens, cacheRead: null, model: null }];
      }
    }
  });
}
