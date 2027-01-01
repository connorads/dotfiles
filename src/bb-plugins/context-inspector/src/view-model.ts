import { reconcileParts, type Reconcile } from './reconcile';
import { toBuckets, type Bucket, type CategoryInput } from './taxonomy';
import { thresholdMarks, type ThresholdMark } from './thresholds';

/** The provider request that numbered parts belong to. Another request numbers its parts differently. */
export interface RequestIdentity { requestId: string; sessionId: string }
export interface Attribution {
  source: 'snapshot' | 'claude-report' | 'codex-trace';
  capturedAt: string | null;
  categories: readonly CategoryInput[];
  /** The measured total these parts should add up to. Null when BB has not measured the request they come from. */
  measured: number | null;
  request: RequestIdentity | null;
}
export interface ContextInput {
  model: string | null;
  /** What the window holds now, which can include the last response. Null when BB has no reading for this session. */
  used: number | null;
  /** The size of the last request, which sets its price. Null when unknown. */
  prompt: number | null;
  window: number | null;
  estimated: boolean;
  boundary: 'compacted' | 'cleared' | null;
  autoCompactAt: number | null;
  attribution: Attribution | null;
  /** Why there is no attribution. */
  missing: string;
}
export interface MeasuredContext {
  kind: 'measured';
  used: number;
  window: number | null;
  estimated: boolean;
  segments: Bucket[];
  /** What segment shares are out of: the measured total of the parts, or their own sum while that is unmeasured. */
  whole: number;
  /** Measured tokens that no segment explains. */
  unattributed: number;
  /** Null when nothing was attributed or its request is unmeasured. */
  reconcile: Reconcile | null;
  /** Whether segments may be drawn as shares of `whole`. */
  barsShown: boolean;
  marks: ThresholdMark[];
  source: Attribution['source'] | null;
  request: RequestIdentity | null;
  capturedAt: string | null;
  note: string | null;
}
export type ContextView =
  | { kind: 'unavailable'; reason: string }
  | { kind: 'unmeasured'; boundary: 'compacted' | 'cleared'; window: number | null }
  | MeasuredContext;

const unmeasuredNote = 'These parts are estimates. The provider has not reported a size for the request they come from, so nothing compares them with a total.';

export function buildContextView(input: ContextInput): ContextView {
  const window = input.window !== null && Number.isFinite(input.window) && input.window > 0 ? input.window : null;
  if (input.boundary) return { kind: 'unmeasured', boundary: input.boundary, window };
  const { used, attribution } = input;
  if (used === null || !Number.isFinite(used) || used < 0) return { kind: 'unavailable', reason: 'No context reading for this session yet.' };
  const base = { kind: 'measured', used, window, estimated: input.estimated, unattributed: 0, reconcile: null,
    marks: window ? thresholdMarks({ model: input.model, window, autoCompactAt: input.autoCompactAt, prompt: input.prompt }) : [] } as const;
  const buckets = attribution ? toBuckets(attribution.categories) : [];
  if (!attribution || !buckets.length) return { ...base, segments: [], whole: used, barsShown: false, source: null, request: null, capturedAt: null, note: input.missing };
  const { source, request, capturedAt, measured } = attribution;
  const sizes = buckets.map(bucket => bucket.tokens);
  if (measured === null) return { ...base, segments: buckets, whole: sizes.reduce((sum, size) => sum + size, 0), barsShown: true, source, request, capturedAt, note: unmeasuredNote };
  const { reconcile, tokens } = reconcileParts(sizes, measured);
  const scale = 'scale' in reconcile ? reconcile.scale : 1;
  const segments = buckets.map((bucket, index) => ({ ...bucket, tokens: tokens[index], items: bucket.items.map(item => ({ ...item, tokens: Math.round(item.tokens * scale) })),
    split: bucket.split && { input: Math.round(bucket.split.input * scale), output: Math.round(bucket.split.output * scale) } }));
  return { ...base, segments, whole: measured, unattributed: reconcile.kind === 'under' ? reconcile.residual : 0, reconcile,
    barsShown: reconcile.kind !== 'mismatch' && reconcile.kind !== 'no_request', source, request, capturedAt, note: null };
}
