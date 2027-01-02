import type {
  CaptainBridgeView,
  ChangeFactsView,
  DecisionOptionView,
  DecisionView,
  EffectView,
  EventView,
  GoalView,
  ProviderBadge,
  RelayedInteractionView,
  WorkItemView,
} from '../contracts.ts';

export type {
  CaptainBridgeView,
  ChangeFactsView,
  DecisionOptionView,
  DecisionView,
  EffectView,
  EventView,
  GoalView,
  ProviderBadge,
  RelayedInteractionView,
  WorkItemView,
};

export interface ThreadRuntimeDetail {
  readonly provider: ProviderBadge | null;
  readonly model: string | null;
  readonly reasoning: string | null;
  readonly account: string | null;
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
