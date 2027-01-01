import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { formatShare, formatTokens } from './src/format';
import { reconcileParts, type Reconcile } from './src/reconcile';

/** Same-response SDK data only. No independent snapshot joins. */
export type RecordedContext = Awaited<ReturnType<BbPluginApi['sdk']['threads']['context']>>;
export interface Target {
  threadId: string;
  hostId: string;
  providerSessionId?: string;
}
export interface MeasuredRequest { prompt: number; at: number }
export interface Observation {
  target: Target;
  receivedAt: string;
  context: RecordedContext;
  /**
   * The last request this usage reading came from. The reading itself is occupancy, and for Codex that includes the
   * response. Null when BB holds no per-request usage that belongs to the reading.
   */
  request: MeasuredRequest | null;
  /** Set when the session was compacted or cleared after its last measurement. */
  boundary?: 'compacted' | 'cleared';
}
export type ObservationState =
  | { kind: 'loading' }
  | { kind: 'unavailable'; reason: string }
  | { kind: 'recorded'; observation: Observation };

/** Names one provider session of one thread on one host. State that belongs to it is keyed by this. */
export const targetKey = ({ threadId, hostId, providerSessionId }: Target) => JSON.stringify([threadId, hostId, providerSessionId ?? null]);

/** How the parts compare with the measured total, in a sentence. Null when they agree closely enough to say nothing. */
export function reconcileMessage(reconcile: Reconcile): string | null {
  switch (reconcile.kind) {
    case 'no_request':
    case 'tolerance': return null;
    case 'under': return `${formatTokens(reconcile.residual)} tokens (${formatShare(reconcile.share)}) have no known source.`;
    case 'drift': return `Parts scaled to the measured total. The estimate ran ${formatShare(reconcile.over)} high, which is usual tokenizer drift.`;
    case 'mismatch': return `The parts add up to ${formatShare(reconcile.over)} more than the measured total, so they are shown unscaled and without bars.`;
  }
}

export type DescribedObservation = ReturnType<typeof describeObservation>;
export function describeObservation(target: Target, state: ObservationState) {
  if (state.kind !== 'recorded') return { kind: state.kind, message: state.kind === 'loading' ? 'Loading recorded context.' : state.reason };
  const observation = state.observation;
  if (targetKey(target) !== targetKey(observation.target)) return { kind: 'loading', message: 'Waiting for the selected target.' };
  const usage = observation.context.usage;
  if (observation.boundary) return { kind: 'unmeasured', boundary: observation.boundary, window: usage && usage.modelContextWindow > 0 ? usage.modelContextWindow : null,
    message: observation.boundary === 'compacted' ? 'Compacted. The next request will measure the new context.' : 'Cleared. The next request will measure the new context.' };
  if (!usage) return { kind: 'unavailable', message: 'Recorded context is unavailable.' };
  const snapshot = usage.snapshot;
  // Categories of another session describe other material, whatever their total.
  if (snapshot && target.providerSessionId !== undefined && snapshot.providerSessionId !== target.providerSessionId) return { kind: 'recorded', usage, request: observation.request, message: 'Category detail withheld: provider session conflict.' };
  if (!snapshot) return { kind: 'recorded', usage, request: observation.request, message: 'Attribution unavailable: no category detail recorded.' };
  const used = snapshot.categories.filter(category => category.kind === 'used');
  const { reconcile, tokens } = reconcileParts(used.map(category => category.tokens), usage.usedTokens);
  // A used category shows its share of the measured total. Entries keep the counts they were reported with.
  const categories = snapshot.categories.map(category => ({ ...category, shown: category.kind === 'used' ? tokens[used.indexOf(category)] : category.tokens }));
  return { kind: 'recorded', usage, request: observation.request, snapshot, categories, reconcile,
    message: !target.providerSessionId ? 'Same-response categories. Provider identity is unverified.' : 'Same-response categories. Provider session matches the selected target.' };
}
