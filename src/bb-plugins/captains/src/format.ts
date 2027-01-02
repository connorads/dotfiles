import type {
  BridgeBucket,
  DecisionAuthor,
  DecisionEffect,
  DecisionStatus,
  GoalKind,
  GoalStatus,
  InternalStanding,
  PrRegionState,
  ThreadRegionState,
  WorkIsolation,
  WorkRegionState,
} from './domain.ts';

export interface ProviderBadge {
  readonly id: string;
  readonly name: string;
  readonly logoUrl: string | null;
  readonly glyph: string | null;
}

export interface ThreadRuntimeDetail {
  readonly provider: ProviderBadge | null;
  readonly model: string | null;
  readonly reasoning: string | null;
  readonly account: string | null;
}

export interface RelayedInteractionView {
  readonly interactionId: string;
  readonly threadId: string;
  readonly workKey: string;
  readonly workTitle: string;
  readonly kind: 'approval' | 'question' | 'plugin' | 'other';
  readonly questionId: string | null;
  readonly title: string;
  readonly description: string | null;
  readonly options: { readonly id: string; readonly label: string; readonly description: string | null }[];
  readonly allowFreeText: boolean;
  readonly createdAt: number;
}

export interface WorkItemView {
  readonly key: string;
  readonly title: string;
  readonly doneWhen: string;
  readonly isolation: WorkIsolation;
  readonly baseBranch: string | null;
  readonly threadId: string | null;
  readonly threadState: ThreadRegionState;
  readonly workState: WorkRegionState;
  readonly standing: InternalStanding;
  readonly bucket: BridgeBucket;
  readonly needsYou: boolean;
  readonly quietMs: number | null;
  readonly lastSummary: string | null;
  readonly proof: string | null;
  readonly lastError: string | null;
  readonly reviewRounds: number;
  readonly prState: PrRegionState;
  readonly prUrl: string | null;
  readonly prNumber: number | null;
  readonly prIsDraft: boolean;
  readonly prChecksStatus: 'unknown' | 'pending' | 'passing' | 'failing';
  readonly prMergeable: 'unknown' | 'mergeable' | 'conflicting';
  readonly provider: ProviderBadge | null;
  readonly model: string | null;
  readonly reasoning: string | null;
  readonly account: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface DecisionOptionView {
  readonly id: string;
  readonly label: string;
  readonly follows: string;
  readonly recommended: boolean;
  readonly danger: boolean;
  readonly declines: boolean;
  readonly effectKind: DecisionEffect['kind'] | null;
}

export interface DecisionView {
  readonly id: string;
  readonly revision: number;
  readonly status: DecisionStatus;
  readonly author: DecisionAuthor;
  readonly workKey: string | null;
  readonly prUrl: string | null;
  readonly title: string;
  readonly summary: string;
  readonly recommendation: string | null;
  readonly proof: string | null;
  readonly risks: string | null;
  readonly options: DecisionOptionView[];
  readonly answeredOptionId: string | null;
  readonly answeredNote: string | null;
  readonly answeredAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface GoalView {
  readonly id: string;
  readonly key: string;
  readonly kind: GoalKind;
  readonly title: string;
  readonly baseline: number | null;
  readonly currentValue: number | null;
  readonly targetValue: number | null;
  readonly unit: string | null;
  readonly guardrailLabel: string | null;
  readonly guardrailMin: number | null;
  readonly guardrailMax: number | null;
  readonly guardrailValue: number | null;
  readonly guardrailBreached: boolean;
  readonly constraints: string | null;
  readonly doneWhen: string;
  readonly status: GoalStatus;
  readonly updatedAt: number;
}

export interface EventView {
  readonly seq: number;
  readonly kind: string;
  readonly workKey: string | null;
  readonly urgent: boolean;
  readonly summary: string;
  readonly at: number;
}

export interface EffectView {
  readonly id: string;
  readonly decisionId: string | null;
  readonly workKey: string | null;
  readonly kind: string;
  readonly state: 'intended' | 'executing' | 'succeeded' | 'failed' | 'unknown';
  readonly error: string | null;
  readonly updatedAt: number;
}

export interface CaptainBridgeView {
  readonly id: string;
  readonly threadId: string;
  readonly title: string;
  readonly statusLine: string | null;
  readonly demoted: boolean;
  readonly maxCrew: number;
  readonly liveCrewCount: number;
  readonly needsYouCount: number;
  readonly viewerRole: 'captain' | 'crew' | 'other';
  readonly viewerWorkKey: string | null;
  readonly sharedModel: string | null;
  readonly items: WorkItemView[];
  readonly decisions: DecisionView[];
  readonly interactions: RelayedInteractionView[];
  readonly goals: GoalView[];
  readonly recentEvents: EventView[];
  readonly recentEffects: EffectView[];
  readonly rulesCaptain: string;
  readonly rulesCrew: string;
  readonly rulesRevision: number;
  readonly memory: string;
  readonly memoryRevision: number;
  readonly memoryMaxChars: number;
}

export function age(at: number, now: number): string {
  const diff = Math.max(0, now - at);
  if (diff < 45_000) return 'now';
  const mins = Math.round(diff / 60_000);
  if (mins < 60) return `${mins}m`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

/** Deduplicates the model name into the panel header when every live crew thread shares one model (T3 Code pattern). */
export function resolveSharedModel(items: readonly Pick<WorkItemView, 'model' | 'workState'>[]): string | null {
  const models = items
    .filter(i => i.workState !== 'dropped' && i.model)
    .map(i => i.model!);
  if (models.length < 2) return null;
  const first = models[0]!;
  return models.every(m => m === first) ? first : null;
}

export function summariseBridge(view: Pick<CaptainBridgeView, 'needsYouCount' | 'items'>): string {
  const working = view.items.filter(i => i.standing === 'working').length;
  const failed = view.items.filter(i => i.standing === 'failed').length;
  const ready = view.items.filter(i => i.standing === 'ready').length;
  const parts: string[] = [];
  if (view.needsYouCount > 0) parts.push(`${view.needsYouCount} need you`);
  if (failed > 0) parts.push(`${failed} failed`);
  if (working > 0) parts.push(`${working} working`);
  if (ready > 0) parts.push(`${ready} ready`);
  return parts.length > 0 ? parts.join(' · ') : `${view.items.length} ${view.items.length === 1 ? 'item' : 'items'}`;
}

export function metricProgressRatio(goal: Pick<GoalView, 'kind' | 'baseline' | 'currentValue' | 'targetValue'>): number | null {
  if (goal.kind !== 'metric' || goal.baseline === null || goal.currentValue === null || goal.targetValue === null) {
    return null;
  }
  const span = goal.targetValue - goal.baseline;
  if (span === 0) return goal.currentValue === goal.targetValue ? 1 : 0;
  return Math.max(0, Math.min(1, (goal.currentValue - goal.baseline) / span));
}
