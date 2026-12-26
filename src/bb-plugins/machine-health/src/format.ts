import type { Gap, Gauge } from './gauge.ts';

/** Whole MB below 1 G, else one decimal of G: `512M`, `2.6G`. */
export function humanMb(mb: number): string {
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)}G` : `${Math.trunc(mb)}M`;
}

export function gapText(gap: Gap): string {
  return `${gap.points} ${gap.to}`;
}

/** The same distance in words, for the dialog's first line. */
export function gapPhrase({ points, to }: Gap): string {
  if (to === 'over red' && points === 0) return 'at the red line';
  return `${points} ${points === 1 ? 'point' : 'points'} ${to}`;
}

/** Chip label: what the number is, how far from the next line, as plain text. */
export function gaugeLabel(gauge: Gauge): string {
  const pressure = gauge.pressure === 4 ? ', pressure critical' : gauge.pressure === 2 ? ', pressure warn' : '';
  return `Memory ${gauge.state}${pressure}: slots ${gauge.slots.pct}% (${gapText(gauge.slots.gap)}), `
    + `segments ${gauge.segments.pct}% (${gapText(gauge.segments.gap)})`;
}

export interface ThreadRow { threadId: string; title: string; mb: number; refusal: string | null }

/** Safe threads first, heaviest first within each group. */
export function rankThreads(rows: ThreadRow[]): ThreadRow[] {
  return [...rows].sort((a, b) => Number(a.refusal !== null) - Number(b.refusal !== null) || b.mb - a.mb);
}

/** The one-click Hibernate: the server ranks safe threads first, heaviest first. */
export function hibernateOffer<Row extends ThreadRow>(rows: Row[]): Row | null {
  return rows.find(row => row.refusal === null) ?? null;
}

/** Ticks that Hibernate may still act on. A thread that has started work, or gone, loses its tick. */
export function safeTicks(ticked: ReadonlySet<string>, rows: ThreadRow[]): ReadonlySet<string> {
  const safe = new Set(rows.filter(row => row.refusal === null && ticked.has(row.threadId)).map(row => row.threadId));
  return safe.size === ticked.size ? ticked : safe;
}

/** The lever: the heaviest idle thread a stop would free, else the app fallback. */
export function actionText(rows: ThreadRow[], hasGauge = true): string {
  const first = rankThreads(rows)[0];
  const freed = hasGauge ? 'pages from both arms' : 'memory';
  if (!first || first.refusal) return `No idle agent runtime here. Ending an app frees ${freed}.`;
  return `Hibernate “${first.title}” (${humanMb(first.mb)}) to free ${hasGauge ? 'its pages from both arms' : 'memory'}.`;
}
