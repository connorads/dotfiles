import { z } from 'zod';
import type { SlotExperiment, TranscriptItem } from './transcript.ts';

export const experimentHitSchema = z.object({
  atis: z.string().min(1),
  latches: z.number().int().positive(),
  requests: z.number().int().nonnegative(),
  firstSeenAt: z.number().nullable(),
  lastSeenAt: z.number().nullable(),
  models: z.array(z.string()),
  experimentKey: z.string().nullable(),
});
export type ExperimentHit = z.infer<typeof experimentHitSchema>;

export const experimentStateSchema = z.object({
  /** Currently latched non-empty experiment token, or null when the latest latch was baseline `""`. */
  active: z.string().nullable(),
  totalLatches: z.number().int().nonnegative(),
  experimentLatches: z.number().int().nonnegative(),
  lastModel: z.string().nullable(),
  lastEffort: z.string().nullable(),
  lastSeenAt: z.number().nullable(),
  experiments: z.array(experimentHitSchema),
});
export type ExperimentState = z.infer<typeof experimentStateSchema>;

export function initialState(): ExperimentState {
  return {
    active: null,
    totalLatches: 0,
    experimentLatches: 0,
    lastModel: null,
    lastEffort: null,
    lastSeenAt: null,
    experiments: [],
  };
}

function addModel(models: string[], model: string | null): string[] {
  if (!model || models.includes(model)) return models;
  return [...models, model];
}

function stampHit(hit: ExperimentHit, at: number | null, model: string | null): ExperimentHit {
  return {
    ...hit,
    firstSeenAt: hit.firstSeenAt ?? at,
    lastSeenAt: at ?? hit.lastSeenAt,
    models: addModel(hit.models, model),
  };
}

export function observe(state: ExperimentState, item: TranscriptItem, seenAssistantIds?: Set<string>): ExperimentState {
  if (item.kind === 'latch') {
    const at = item.at ?? state.lastSeenAt;
    if (!item.atis) {
      return {
        ...state,
        active: null,
        totalLatches: state.totalLatches + 1,
        lastSeenAt: at ?? state.lastSeenAt,
      };
    }
    const existingIndex = state.experiments.findIndex(hit => hit.atis === item.atis);
    const experiments = existingIndex === -1
      ? [...state.experiments, {
          atis: item.atis,
          latches: 1,
          requests: 0,
          firstSeenAt: item.at,
          lastSeenAt: item.at ?? state.lastSeenAt,
          models: state.lastModel ? [state.lastModel] : [],
          experimentKey: null,
        }]
      : state.experiments.map((hit, index) => index === existingIndex
          ? {
              ...hit,
              latches: hit.latches + 1,
              firstSeenAt: hit.firstSeenAt ?? item.at,
              lastSeenAt: item.at ?? hit.lastSeenAt,
            }
          : hit);
    return {
      ...state,
      active: item.atis,
      totalLatches: state.totalLatches + 1,
      experimentLatches: state.experimentLatches + 1,
      lastSeenAt: item.at ?? state.lastSeenAt,
      experiments,
    };
  }

  if (item.kind === 'request') {
    const lastModel = item.model ?? state.lastModel;
    const lastEffort = item.effort ?? state.lastEffort;
    const lastSeenAt = item.at ?? state.lastSeenAt;
    const experiments = state.active
      ? state.experiments.map(hit => hit.atis === state.active ? stampHit(hit, item.at, item.model) : hit)
      : state.experiments;
    return { ...state, lastModel, lastEffort, lastSeenAt, experiments };
  }

  // Assistant replies repeat once per content block; count each message id once.
  const isNewMessage = !seenAssistantIds || !seenAssistantIds.has(item.id);
  if (seenAssistantIds) seenAssistantIds.add(item.id);
  const lastModel = item.model ?? state.lastModel;
  const lastSeenAt = item.at ?? state.lastSeenAt;
  const experiments = state.active
    ? state.experiments.map(hit => hit.atis === state.active
        ? { ...stampHit(hit, item.at, item.model), requests: hit.requests + (isNewMessage ? 1 : 0) }
        : hit)
    : state.experiments;
  return { ...state, lastModel, lastSeenAt, experiments };
}

export function applySlotExperiments(state: ExperimentState, slots: SlotExperiment[]): ExperimentState {
  if (slots.length === 0 || state.experiments.length === 0) return state;
  const byAtis = new Map(slots.map(slot => [slot.atis, slot]));
  let changed = false;
  const experiments = state.experiments.map(hit => {
    const match = byAtis.get(hit.atis);
    if (!match?.experimentKey || hit.experimentKey === match.experimentKey) return hit;
    changed = true;
    return { ...hit, experimentKey: match.experimentKey };
  });
  return changed ? { ...state, experiments } : state;
}

/** Short label for the compact header chip (6 hex chars or a trimmed word slug). */
export function shortToken(atis: string): string {
  if (/^[0-9a-f]{8,}$/i.test(atis)) return atis.slice(0, 6);
  if (atis.length <= 12) return atis;
  return `${atis.slice(0, 11)}…`;
}

export function formatModel(model: string | null): string {
  if (!model) return 'Unknown';
  return model.replace(/^claude-/, '');
}

export function formatTimeRange(firstSeenAt: number | null, lastSeenAt: number | null): string | null {
  const fmt = (ms: number) => new Date(ms).toLocaleString('en-GB', {
    day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false,
  });
  if (firstSeenAt === null && lastSeenAt === null) return null;
  if (firstSeenAt === null) return fmt(lastSeenAt!);
  if (lastSeenAt === null || Math.abs(lastSeenAt - firstSeenAt) < 60_000) return fmt(firstSeenAt);
  return `${fmt(firstSeenAt)} - ${fmt(lastSeenAt)}`;
}
