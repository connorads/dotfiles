import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { experimental_ProviderIcon as ProviderIcon, experimental_useProviders as useProviders, useBbNavigate, useRealtime, useRpc }
  from '@get-bb/plugin-sdk/app';
import type { PluginNavPanelProps } from '@get-bb/plugin-sdk';
import type { Progress, rpcContract, SeriesView, SummaryView, ThreadView } from './contracts.ts';
import { DailyChart } from './chart.tsx';
import { Insights } from './insights-view.tsx';
import { Retry } from './retry.tsx';
import { sumTokens, type Cost, type ModelCost, type ProjectLine, type ThreadLine, type Unit } from './src/report.ts';
import { ago, count, dateLabel, dayLabel, folder, percent, providerName, shortModel, tokens, usd } from './src/format.ts';
import { periods, setGrouped, setPeriod, setUnit, useGrouped, usePeriod, useUnit, type Days } from './src/period.ts';
import { providers } from './src/records.ts';

type Tab = 'threads' | 'projects' | 'models' | 'insights' | 'days';
const tabs: { id: Tab; label: string }[] = [
  { id: 'threads', label: 'Threads' }, { id: 'projects', label: 'Projects' }, { id: 'models', label: 'Models' },
  { id: 'insights', label: 'Insights' }, { id: 'days', label: 'Days' }];

const amountOf = (cost: Cost, unit: Unit) => unit === 'tokens' ? sumTokens(cost.tokens) : cost.usd;

/** The page header's controls. The body follows them through the shared store. */
export function PeriodSwitch() {
  const days = usePeriod();
  return <div className="cost-header-controls">
    <GroupSwitch />
    <UnitSwitch />
    <div className="cost-segmented" role="radiogroup" aria-label="Period">
      {periods.map(value => <button key={value} type="button" role="radio" aria-checked={days === value}
        onClick={() => setPeriod(value)}>{value} days</button>)}
    </div>
  </div>;
}

function GroupSwitch() {
  const grouped = useGrouped();
  return <div className="cost-segmented" role="radiogroup" aria-label="Sub-threads"
    title="Grouped counts each sub-thread's usage toward the thread that started it">
    <button type="button" role="radio" aria-checked={!grouped} onClick={() => setGrouped(false)}>Each thread</button>
    <button type="button" role="radio" aria-checked={grouped} onClick={() => setGrouped(true)}>With sub-threads</button>
  </div>;
}

function UnitSwitch() {
  const unit = useUnit();
  return <div className="cost-segmented" role="radiogroup" aria-label="Measure">
    <button type="button" role="radio" aria-checked={unit === 'cost'} onClick={() => setUnit('cost')}>Cost</button>
    <button type="button" role="radio" aria-checked={unit === 'tokens'} onClick={() => setUnit('tokens')}>Tokens</button>
  </div>;
}

/** A summary window: the period and whether sub-threads fold into their parents. */
type UsageWindow = { days: Days; grouped: boolean };

const sameWindow = (a: UsageWindow, b: UsageWindow) => a.days === b.days && a.grouped === b.grouped;

/** "the last 7 days", naming the grouping too when two windows differ only by it. */
const describe = (span: UsageWindow, withGrouping: boolean) =>
  `the last ${span.days} days${withGrouping ? span.grouped ? ' with sub-threads' : ' for each thread' : ''}`;

const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

export function UsagePage({ subPath }: PluginNavPanelProps) {
  const rpc = useRpc<typeof rpcContract>();
  const days = usePeriod();
  const grouped = useGrouped();
  const unit = useUnit();
  const wanted: UsageWindow = { days, grouped };
  const [tab, setTab] = useState<Tab>('threads');
  // The summary on screen and the window it covers: a newer period's reply replaces it only when it lands.
  const [shown, setShown] = useState<UsageWindow & { view: SummaryView } | null>(null);
  const [progress, setProgress] = useState<Progress | null>(null);
  // A failure belongs to the window it asked for, so it never speaks for a window picked after it.
  const [error, setError] = useState<UsageWindow & { message: string } | null>(null);
  const latest = useRef(0);
  const focus = decodeURIComponent(/^thread\/([^/]+)$/.exec(subPath)?.[1] ?? '') || null;
  const load = useCallback(() => {
    // Only the newest request may change the page, so a slow reply for an earlier period never lands last.
    const request = ++latest.current;
    setError(current => current && sameWindow(current, { days, grouped }) ? current : null);
    rpc.call('progress', {}).then(setProgress, () => {});
    return rpc.call('summary', { days, group: grouped }).then(
      view => { if (request === latest.current) { setShown({ days, grouped, view }); setError(null); } return false; },
      (reason: unknown) => {
        if (request !== latest.current) return false;
        const message = (reason instanceof Error ? reason.message : String(reason)).replace(/\.+$/, '');
        setError({ days, grouped, message });
        return true;
      });
  }, [rpc, days, grouped]);
  useEffect(() => { void load(); }, [load]);
  useRealtime('usage-changed', load);

  const failed = error && sameWindow(error, wanted) ? error : null;
  if (!shown) return <Shell>{failed
    ? <div className="cost-blank" role="alert">{sentence(describe(failed, failed.grouped))} could not load: {failed.message}. <Retry onRetry={load} /></div>
    : <Loading />}</Shell>;
  const data = shown.view;
  const pending = !failed && !sameWindow(shown, wanted);
  const banner = failed
    ? <LoadError wanted={failed} showing={shown} error={failed.message} onRetry={load} />
    : pending && <p className="cost-status" role="status">
      {sentence(describe(wanted, shown.grouped !== grouped))} are loading. Showing {describe(shown, shown.grouped !== grouped)} until then.</p>;
  if (!data.firstAt) return <Shell pending={pending}>{banner}<Empty progress={progress} /></Shell>;
  return <Shell pending={pending}>
    {banner}
    {focus && <FocusedThread threadId={focus} unit={unit} />}
    <Summary data={data} days={shown.days} grouped={shown.grouped} unit={unit} />
    <section className="cost-card cost-reveal" style={{ '--i': 2 } as React.CSSProperties}>
      <DailyChart days={data.days} today={data.lastDay} unit={unit} />
    </section>
    <section className="cost-card cost-reveal" style={{ '--i': 3 } as React.CSSProperties} data-retry-home>
      <div className="cost-tabs" role="tablist" aria-label="Breakdown">
        {tabs.map(value => <button key={value.id} type="button" role="tab" aria-selected={tab === value.id}
          onClick={() => setTab(value.id)}>{value.label}</button>)}
      </div>
      {tab === 'threads' && <ThreadTable lines={data.threads} data={data} focus={focus} grouped={shown.grouped} unit={unit} />}
      {tab === 'projects' && <ProjectTable lines={data.projects} unit={unit} />}
      {tab === 'models' && <ModelTable models={data.models} unit={unit} />}
      {tab === 'insights' && <Insights days={shown.days} grouped={shown.grouped} unit={unit} />}
      {tab === 'days' && <DayTable data={data} unit={unit} />}
    </section>
    <Footer data={data} progress={progress} unit={unit} />
  </Shell>;
}

// A narrow page header has no room for the extra switches, so the body carries them at those widths.
const Shell = ({ children, pending = false }: { children: ReactNode; pending?: boolean }) =>
  <div className="cost-page"><div className="cost-column" aria-busy={pending || undefined} data-pending={pending || undefined}
    data-retry-home>
    <div className="cost-body-controls">
      <div className="cost-group-body"><GroupSwitch /></div>
      <div className="cost-unit-body"><UnitSwitch /></div>
    </div>
    {children}
  </div></div>;

/** A failed load over data that stays on screen: says which window failed and which one is still shown. */
function LoadError({ wanted, showing, error, onRetry }: { wanted: UsageWindow; showing: UsageWindow; error: string; onRetry: () => Promise<boolean> }) {
  const same = sameWindow(wanted, showing);
  const withGrouping = wanted.grouped !== showing.grouped;
  return <div className="cost-alert" role="alert">
    <span>{same ? 'Usage could not refresh' : `${sentence(describe(wanted, withGrouping))} could not load`}: {error}.
      {!same && ` Showing ${describe(showing, withGrouping)}.`}</span>
    <Retry onRetry={onRetry} />
  </div>;
}

function Summary({ data, days, grouped, unit }: { data: SummaryView; days: number; grouped: boolean; unit: Unit }) {
  const plans = data.plans.reduce((sum, plan) => sum + plan.usd, 0);
  const { tokens: tokenCounts } = data.total;
  const allTokens = sumTokens(tokenCounts);
  const promptTokens = tokenCounts.input + tokenCounts.cacheRead + tokenCounts.cacheWrite;
  const nonCached = tokenCounts.input + tokenCounts.cacheWrite + tokenCounts.output;
  const cacheShare = promptTokens ? tokenCounts.cacheRead / promptTokens : 0;
  const unpriced = allTokens ? data.total.unpricedTokens / allTokens : 0;
  const dayCount = data.days.length;
  const tokenBreakdown = parts.map(part => `${partName[part]} ${tokens(tokenCounts[part])}`).join(' · ');
  return <section className="cost-summary cost-reveal" style={{ '--i': 1 } as React.CSSProperties}>
    <div className="cost-hero">
      <span className="cost-eyebrow">Last {days} days{grouped && ' with sub-threads'}{unit === 'cost' && ' at API prices'}</span>
      <strong>{unit === 'tokens' ? tokens(allTokens) : usd(data.total.usd)}</strong>
      <ProviderSplit byProvider={unit === 'tokens' ? data.tokensByProvider : data.byProvider}
        total={unit === 'tokens' ? allTokens : data.total.usd} />
    </div>
    <dl className="cost-tiles">
      <div>
        <dt>This month</dt>
        <dd>{unit === 'tokens' ? tokens(data.monthTokens) : usd(data.monthUsd)}</dd>
        <dd className="cost-sub">{unit === 'tokens'
          ? `${usd(data.monthUsd)} at API prices`
          : plans > 0
            ? <><b>{(data.monthUsd / plans).toFixed(1)}×</b> your {usd(plans)} of plans</>
            : 'Add plan prices in settings to compare'}</dd>
      </div>
      <div>
        <dt>Daily average</dt>
        <dd>{unit === 'tokens' ? tokens(allTokens / dayCount) : usd(data.total.usd / dayCount)}</dd>
        <dd className="cost-sub">over {dayCount} days</dd>
      </div>
      <div>
        <dt>Requests</dt>
        <dd>{count(data.total.requests)}</dd>
        <dd className="cost-sub">{unit === 'tokens'
          ? `${data.total.requests ? tokens(allTokens / data.total.requests) : '0'} per request`
          : `${tokens(allTokens)} tokens`}</dd>
      </div>
      {unit === 'tokens'
        ? <div title={tokenBreakdown}>
          <dt>Cached</dt>
          <dd>{percent(cacheShare)}</dd>
          <dd className="cost-sub">{tokens(nonCached)} non-cached</dd>
        </div>
        : <div title={data.models.filter(model => !model.priced).map(model => model.model).join(', ') || undefined}>
          <dt>Unpriced</dt>
          <dd>{percent(unpriced)}</dd>
          <dd className="cost-sub">of tokens have no list price</dd>
        </div>}
    </dl>
  </section>;
}

function ProviderSplit({ byProvider, total }: { byProvider: SummaryView['byProvider']; total: number }) {
  const present = providers.filter(provider => (byProvider[provider] ?? 0) > 0);
  if (!total || present.length < 2) return null;
  return <div className="cost-split">
    <span className="cost-split-bar" aria-hidden>
      {present.map(provider => <i key={provider} data-provider={provider} style={{ flexGrow: byProvider[provider]! / total }} />)}
    </span>
    <span className="cost-split-legend">
      {present.map(provider => <span key={provider} data-provider={provider}>
        {providerName[provider]} <b>{percent(byProvider[provider]! / total)}</b>
      </span>)}
    </span>
  </div>;
}

function useProviderRecord() {
  const { providers: known } = useProviders();
  return (id: string) => known.find(provider => provider.id === id) ?? { id };
}

function ThreadTable({ lines, data, focus, grouped, unit }: { lines: readonly ThreadLine[]; data: SummaryView; focus: string | null; grouped: boolean; unit: Unit }) {
  const navigate = useBbNavigate();
  const provider = useProviderRecord();
  const [all, setAll] = useState(false);
  // Server sends the union of top 200 by cost and top 200 by tokens; sort and slice to 200 for the active measure.
  const ranked = [...lines].sort((a, b) => amountOf(b, unit) - amountOf(a, unit) || b.lastAt - a.lastAt).slice(0, 200);
  const max = Math.max(unit === 'tokens' ? 1 : 0.01, ...ranked.map(line => amountOf(line, unit)));
  const visible = all ? ranked : ranked.slice(0, 25);
  if (!ranked.length) return <p className="cost-blank">No usage in this period.</p>;
  return <>
    <table className="cost-table">
      <thead><tr><th>Thread</th><th className="cost-hide-narrow">Last active</th><th className="cost-hide-narrow">Share</th><th className="cost-num">{unit === 'tokens' ? 'Tokens' : 'Cost'}</th></tr></thead>
      <tbody>
        {visible.map((line, index) => {
          const info = line.threadId ? data.threadInfo[line.threadId] : undefined;
          const outside = !line.threadId;
          return <tr key={line.threadId ?? `cwd:${line.cwd}`} data-focus={(focus !== null && line.threadId === focus) || undefined}
            className="cost-row" style={{ '--i': Math.min(index, 12) } as React.CSSProperties}
            onClick={line.threadId ? () => navigate.toThread(line.threadId!) : undefined}>
            <td>
              <span className="cost-entity">
                <span className="cost-glyph">{outside ? <FolderGlyph /> :
                  <ProviderIcon providerKind="agent" provider={provider(info?.provider ?? line.providers[0] ?? 'claude-code')} aria-hidden />}</span>
                <span className="cost-entity-text">
                  {line.threadId
                    ? <button type="button" className="cost-title" onClick={event => { event.stopPropagation(); navigate.toThread(line.threadId!); }}>
                        {info?.title ?? 'Untitled thread'}</button>
                    : <span className="cost-title" title={line.cwd ?? undefined}>{line.cwd ? folder(line.cwd) : 'Unknown directory'}</span>}
                  <span className="cost-meta">{outside
                    ? <><span className="cost-tag">Outside BB</span>{line.providers.map(value => providerName[value]).join(', ')}</>
                    : [info?.projectName, line.providers.map(value => providerName[value]).join(', ')].filter(Boolean).join(' · ')}</span>
                </span>
              </span>
            </td>
            <td className="cost-muted cost-hide-narrow">{ago(line.lastAt)}</td>
            <td className="cost-hide-narrow"><Share value={amountOf(line, unit) / max} /></td>
            <td className="cost-num"><Amount cost={line} unit={unit} /></td>
          </tr>;
        })}
      </tbody>
    </table>
    {ranked.length > 25 && <button type="button" className="cost-more" onClick={() => setAll(!all)}>
      {all ? 'Show top 25' : ranked.length < data.threadCount ? `Show top ${ranked.length}` : `Show all ${ranked.length}`}</button>}
    {all && ranked.length < data.threadCount && <p className="cost-note cost-centre">
      {count(data.threadCount - ranked.length)} more {grouped ? 'thread groups' : 'threads'} each {unit === 'tokens'
        ? `used ${tokens(sumTokens(ranked[ranked.length - 1]!.tokens))} tokens`
        : `cost ${usd(ranked[ranked.length - 1]!.usd)}`} or less.</p>}
  </>;
}

function ProjectTable({ lines, unit }: { lines: readonly ProjectLine[]; unit: Unit }) {
  const navigate = useBbNavigate();
  const sorted = [...lines].sort((a, b) => amountOf(b, unit) - amountOf(a, unit) || b.lastAt - a.lastAt);
  const max = Math.max(unit === 'tokens' ? 1 : 0.01, ...sorted.map(line => amountOf(line, unit)));
  if (!sorted.length) return <p className="cost-blank">No usage in this period.</p>;
  return <table className="cost-table">
    <thead><tr><th>Project</th><th className="cost-hide-narrow">Last active</th><th className="cost-hide-narrow">Share</th><th className="cost-num">{unit === 'tokens' ? 'Tokens' : 'Cost'}</th></tr></thead>
    <tbody>
      {sorted.map((line, index) => {
        const threads = line.threads ? `${line.threads} thread${line.threads === 1 ? '' : 's'}` : null;
        const outside = unit === 'tokens'
          ? line.outsideTokens > 0 ? `${tokens(line.outsideTokens)} outside BB` : null
          : line.outsideUsd > 0 ? `${usd(line.outsideUsd)} outside BB` : null;
        return <tr key={line.key} className="cost-row" style={{ '--i': Math.min(index, 12) } as React.CSSProperties}
          onClick={line.projectId ? () => navigate.toProject(line.projectId!) : undefined}>
          <td>
            <span className="cost-entity">
              <span className="cost-glyph">{line.projectId ? <span className="cost-initial">{line.name.slice(0, 1).toUpperCase()}</span> : <FolderGlyph />}</span>
              <span className="cost-entity-text">
                {line.projectId
                  ? <button type="button" className="cost-title" onClick={event => { event.stopPropagation(); navigate.toProject(line.projectId!); }}>{line.name}</button>
                  : <span className="cost-title">{line.name}</span>}
                <span className="cost-meta">{!line.projectId && line.name !== 'No project' && <span className="cost-tag">Not a BB project</span>}
                  {[threads, outside, line.providers.map(value => providerName[value]).join(', ')].filter(Boolean).join(' · ')}</span>
              </span>
            </span>
          </td>
          <td className="cost-muted cost-hide-narrow">{ago(line.lastAt)}</td>
          <td className="cost-hide-narrow"><Share value={amountOf(line, unit) / max} /></td>
          <td className="cost-num"><Amount cost={line} unit={unit} /></td>
        </tr>;
      })}
    </tbody>
  </table>;
}

function ModelTable({ models, unit }: { models: readonly ModelCost[]; unit: Unit }) {
  const sorted = [...models].sort((a, b) => amountOf(b, unit) - amountOf(a, unit) || b.requests - a.requests);
  return <>
    <div className="cost-mix-legend cost-hide-narrow" aria-hidden>
      <span data-part="cacheRead">Cache read</span><span data-part="cacheWrite">Cache write</span>
      <span data-part="input">Input</span><span data-part="output">Output</span>
    </div>
    <table className="cost-table">
      <thead><tr><th>Model</th><th className="cost-hide-narrow">Where the {unit === 'tokens' ? 'tokens' : 'dollars'} go</th>
        <th className="cost-num cost-hide-narrow">Requests</th><th className="cost-num">{unit === 'tokens' ? 'Tokens' : 'Cost'}</th></tr></thead>
      <tbody>
        {sorted.map((model, index) => <tr key={`${model.provider}:${model.model}`} className="cost-row" style={{ '--i': Math.min(index, 12) } as React.CSSProperties}>
          <td>
            <span className="cost-entity-text">
              <span className="cost-title cost-mono" title={model.model}>{shortModel(model.model)}</span>
              <span className="cost-meta">{providerName[model.provider]} · {unit === 'tokens'
                ? model.priced ? usd(model.usd) : 'no price'
                : `${tokens(sumTokens(model.tokens))} tokens`}</span>
            </span>
          </td>
          <td className="cost-hide-narrow">{unit === 'tokens' || model.priced
            ? <Mix cost={model} unit={unit} />
            : <span className="cost-muted">Not in the price file</span>}</td>
          <td className="cost-num cost-muted cost-hide-narrow">{count(model.requests)}</td>
          <td className="cost-num">{unit === 'tokens'
            ? tokens(sumTokens(model.tokens))
            : model.priced ? usd(model.usd) : <span className="cost-muted">no price</span>}</td>
        </tr>)}
      </tbody>
    </table>
  </>;
}

function DayTable({ data, unit }: { data: SummaryView; unit: Unit }) {
  const providerTotals = unit === 'tokens' ? data.tokensByProvider : data.byProvider;
  const present = providers.filter(provider => (providerTotals[provider] ?? 0) > 0);
  const format = unit === 'tokens' ? tokens : usd;
  return <table className="cost-table">
    <thead><tr><th>Day</th>{present.map(provider => <th key={provider} className="cost-num cost-hide-narrow">{providerName[provider]}</th>)}<th className="cost-num">Total</th></tr></thead>
    <tbody>
      {[...data.days].reverse().map(day => {
        const split = unit === 'tokens' ? day.tokensByProvider : day.byProvider;
        const total = unit === 'tokens' ? day.tokens : day.usd;
        return <tr key={day.day} className="cost-row-static">
          <td>{day.day === data.lastDay ? 'Today' : dayLabel(day.day)}</td>
          {present.map(provider => <td key={provider} className="cost-num cost-muted cost-hide-narrow">{split[provider] ? format(split[provider]!) : '-'}</td>)}
          <td className="cost-num">{total ? format(total) : <span className="cost-muted">-</span>}</td>
        </tr>;
      })}
    </tbody>
  </table>;
}

/** The thread the header chip opened: its total, breakdown by token type and models used. */
function FocusedThread({ threadId, unit }: { threadId: string; unit: Unit }) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const [view, setView] = useState<ThreadView | null | undefined>(undefined);
  const [failed, setFailed] = useState(false);
  const latest = useRef(0);
  // Only the newest request may land, so a slow reply for the previous thread never shows under this one.
  const load = useCallback(() => {
    const request = ++latest.current;
    return rpc.call('thread', { threadId }).then(
      value => { if (request === latest.current) { setView(value); setFailed(false); } return false; },
      () => { if (request !== latest.current) return false; setFailed(true); return true; });
  }, [rpc, threadId]);
  useEffect(() => { setView(undefined); setFailed(false); void load(); }, [load]);
  useRealtime('usage-changed', load);
  if (view === undefined && !failed) return null;
  const models = view ? [...view.models].sort((a, b) => amountOf(b, unit) - amountOf(a, unit) || b.requests - a.requests) : [];
  return <section className="cost-card cost-focus cost-reveal" style={{ '--i': 0 } as React.CSSProperties} data-retry-home>
    <header>
      <span className="cost-eyebrow">This thread, all time</span>
      <button type="button" className="cost-close" aria-label="Show all usage" onClick={() => navigate.toPluginPanel('usage', { subPath: '' })}>×</button>
    </header>
    {view ? <>
      <div className="cost-focus-head">
        <button type="button" className="cost-title" onClick={() => navigate.toThread(threadId)}>{view.title ?? 'Untitled thread'}</button>
        <strong>{unit === 'tokens' ? tokens(sumTokens(view.tokens)) : usd(view.usd)}</strong>
      </div>
      <Mix cost={view} unit={unit} labelled />
      <Growth threadId={threadId} unit={unit} />
      <ul className="cost-focus-models">
        {models.map(model => <li key={`${model.provider}:${model.model}`}>
          <span className="cost-mono" title={model.model}>{shortModel(model.model)}</span>
          <span className="cost-muted">{count(model.requests)} {model.requests === 1 ? 'request' : 'requests'}</span>
          <b>{unit === 'tokens' ? tokens(sumTokens(model.tokens)) : model.priced ? usd(model.usd) : 'no price'}</b>
        </li>)}
      </ul>
    </> : failed
      ? <div className="cost-blank" role="alert">This thread's usage could not load. <Retry onRetry={load} /></div>
      : <p className="cost-blank">No usage recorded for this thread yet.</p>}
  </section>;
}

const growthHeight = 96;

/** Each request's cost or tokens over the thread's life: context grows, so later requests usually run larger. */
function Growth({ threadId, unit }: { threadId: string; unit: Unit }) {
  const rpc = useRpc<typeof rpcContract>();
  const [series, setSeries] = useState<SeriesView | null>(null);
  const load = useCallback(() => { rpc.call('series', { threadId }).then(setSeries, () => setSeries(null)); }, [rpc, threadId]);
  useEffect(load, [load]);
  useRealtime('usage-changed', load);
  if (!series || series.points.length < 2) return null;
  const value = (point: SeriesView['points'][number]) => unit === 'tokens' ? point.tokens : point.usd;
  const ratio = unit === 'tokens' ? series.tokenGrowth : series.growth;
  const max = Math.max(...series.points.map(value), unit === 'tokens' ? 1 : 0.0001);
  const last = series.points[series.points.length - 1]!.index;
  // A viewBox in data units with a non-scaling stroke keeps the line 2px at any width; labels stay in HTML.
  const path = series.points.map((point, index) =>
    `${index ? 'L' : 'M'}${(point.index - 1) / Math.max(1, last - 1) * 1000},${growthHeight - value(point) / max * (growthHeight - 4)}`).join(' ');
  const verb = unit === 'tokens' ? 'used' : 'cost';
  return <figure className="cost-growth">
    <figcaption>
      <span>{unit === 'tokens' ? 'Tokens' : 'Cost'} per request across {count(series.requests)} requests</span>
      {ratio !== null && <b>{ratio >= 1.15 ? `The last tenth ${verb} ${ratio.toFixed(1)}× the first`
        : ratio <= 0.87 ? `The last tenth ${verb} ${percent(ratio)} of the first` : `Steady ${unit === 'tokens' ? 'tokens' : 'cost'} per request`}</b>}
    </figcaption>
    <div className="cost-growth-plot">
      <span className="cost-growth-max">{unit === 'tokens' ? tokens(max) : usd(max)}</span>
      <svg viewBox={`0 0 1000 ${growthHeight}`} preserveAspectRatio="none" height={growthHeight} width="100%" aria-hidden>
        <path d={`${path} L1000,${growthHeight} L0,${growthHeight} Z`} className="cost-growth-area" />
        <path d={path} className="cost-growth-line" vectorEffect="non-scaling-stroke" />
      </svg>
    </div>
    <div className="cost-growth-axis"><span>Request 1</span><span>Request {count(last)}</span></div>
  </figure>;
}

const parts = ['cacheRead', 'cacheWrite', 'input', 'output'] as const;
const partName = { cacheRead: 'Cache read', cacheWrite: 'Cache write', input: 'Input', output: 'Output' };

/** A usage figure's split by token type, as one bar; `labelled` adds the amounts beneath. */
function Mix({ cost, unit, labelled = false }: { cost: Cost; unit: Unit; labelled?: boolean }) {
  const source = unit === 'tokens' ? cost.tokens : cost.parts;
  const format = unit === 'tokens' ? tokens : usd;
  const total = parts.reduce((sum, part) => sum + source[part], 0);
  if (!total) return null;
  const title = parts.map(part => `${partName[part]} ${format(source[part])}`).join(' · ');
  return <div className="cost-mix" title={title}>
    <span className="cost-mix-bar" aria-label={title} role="img">
      {parts.filter(part => source[part] > 0).map(part => <i key={part} data-part={part} style={{ flexGrow: source[part] / total }} />)}
    </span>
    {labelled && <span className="cost-mix-labels">
      {parts.map(part => <span key={part} data-part={part}>{partName[part]} <b>{format(source[part])}</b></span>)}
    </span>}
  </div>;
}

const Share = ({ value }: { value: number }) =>
  <span className="cost-share" aria-hidden><i style={{ width: `${Math.max(1.5, value * 100)}%` }} /></span>;

function Amount({ cost, unit }: { cost: Cost; unit: Unit }) {
  if (unit === 'tokens') return <>{tokens(sumTokens(cost.tokens))}</>;
  if (cost.usd === 0 && cost.unpricedTokens > 0) return <span className="cost-muted" title="These models have no list price">no price</span>;
  return <>{usd(cost.usd)}</>;
}

function Footer({ data, progress, unit }: { data: SummaryView; progress: Progress | null; unit: Unit }) {
  return <footer className="cost-footer cost-reveal" style={{ '--i': 4 } as React.CSSProperties}>
    <span>{unit === 'tokens'
      ? 'Counts from provider session logs. Includes input, cache read, cache write and output tokens.'
      : `Estimates at LiteLLM list prices${data.pricesAt ? `, updated ${ago(data.pricesAt)}` : ''}. Subscriptions do not bill these amounts.`}</span>
    <span>{progress?.state === 'running'
      ? `Backfill ${progress.bytes ? percent(progress.bytesDone / progress.bytes) : '0%'} · ${count(progress.records)} requests read`
      : data.firstAt ? `History since ${dateLabel(data.firstAt)}` : ''}</span>
  </footer>;
}

function Empty({ progress }: { progress: Progress | null }) {
  return <div className="cost-empty">
    <strong>No usage recorded yet</strong>
    {progress?.state === 'running'
      ? <p>Reading session logs: {progress.bytes ? percent(progress.bytesDone / progress.bytes) : '0%'} done.</p>
      : <p>New turns appear here as threads finish. To read past sessions, run <code>bb cost backfill</code>.</p>}
  </div>;
}

const Loading = () => <div className="cost-loading" aria-busy aria-label="Loading usage">
  <span style={{ height: 84 }} /><span style={{ height: 220 }} /><span style={{ height: 320 }} />
</div>;

const FolderGlyph = () => <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.75"
  strokeLinecap="round" strokeLinejoin="round" aria-hidden>
  <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
</svg>;
