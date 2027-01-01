import type { ThreadView } from './contracts.ts';
import { count, shortModel, tokens, usd } from './src/format.ts';
import { sumTokens, type ThreadCost, type Unit } from './src/report.ts';

const categories = [
  ['cacheRead', 'Cache read'], ['cacheWrite', 'Cache write'], ['input', 'Input'], ['output', 'Output'], ['other', 'Other'],
] as const;

export function subThreadUsage(sub: ThreadCost, unit: Unit) {
  if (unit === 'tokens') return `+ ${tokens(sumTokens(sub.tokens))} tokens in sub-threads`;
  if (!sub.usd) return sub.unpricedTokens ? 'Sub-threads unpriced' : 'No cost in sub-threads';
  const note = sub.unpricedTokens ? ` · ${count(sub.unpricedTokens)} unpriced tokens` : '';
  return `+ ${usd(sub.usd)} in sub-threads${note}`;
}

export function threadSpend(view: ThreadView) {
  const sub = view.subThreads;
  const total = view.usd + (sub?.usd ?? 0);
  const requests = view.requests + (sub?.requests ?? 0);
  const unpriced = view.unpricedTokens + (sub?.unpricedTokens ?? 0);
  const amount = total > 0 ? usd(total) : unpriced ? 'no price' : 'free';
  const headline = total > 0 ? `${amount} at API prices` : unpriced ? 'No list price' : 'No cost';
  const workers = sub && share(sub, 'sub-threads');
  const split = workers ? [share(view, 'this thread'), workers].filter(Boolean).join(' · ') : null;
  const parts = categories.flatMap(([key, label]) => {
    const value = view.parts[key] + (sub?.parts[key] ?? 0);
    return value > 0 ? [{ label, amount: usd(value) }] : [];
  });
  const note = total > 0 && unpriced > 0 ? `${count(unpriced)} tokens without a list price` : null;
  return { amount, headline, split, parts, note, requests: `${count(requests)} ${requests === 1 ? 'request' : 'requests'}` };
}

function share(cost: ThreadCost, label: string) {
  if (cost.usd > 0) return `${usd(cost.usd)} ${label}`;
  return cost.unpricedTokens ? `${label} unpriced` : null;
}

function modelLines(cost: ThreadCost, scope: string) {
  return cost.models.filter(model => !model.priced || model.usd > 0).slice(0, 4)
    .map(model => `${scope}${shortModel(model.model)}: ${model.priced ? usd(model.usd) : 'no list price'}`);
}

export function describeThread(view: ThreadView, spend = threadSpend(view)): string {
  const { headline, requests, split, parts, note } = spend;
  return [
    `${headline} · ${requests}`,
    split,
    note,
    parts.map(part => `${part.label} ${part.amount}`).join(' · '),
    ...modelLines(view, split ? 'This thread · ' : ''),
    ...(view.subThreads ? modelLines(view.subThreads, 'Sub-threads · ') : []),
    'Click for the breakdown',
  ].filter(Boolean).join('\n');
}

export function ThreadCostSummary({ spend, stale, onOpenUsage }: {
  spend: ReturnType<typeof threadSpend>; stale: string | null; onOpenUsage: () => void;
}) {
  const { headline, requests, split, parts, note } = spend;
  return <div className="cost-thread-summary">
    <div className="cost-thread-total"><strong>{headline}</strong><span>{requests}</span></div>
    {stale && <span className="cost-stale">{stale}</span>}
    <div>{split}</div>
    {note && <span>{note}</span>}
    {parts.length > 0 && <dl>{parts.map(part => <div key={part.label}><dt>{part.label}</dt><dd>{part.amount}</dd></div>)}</dl>}
    <button type="button" onClick={onOpenUsage}>Open Usage</button>
  </div>;
}
