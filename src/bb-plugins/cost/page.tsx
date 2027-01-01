import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { experimental_ProviderIcon as ProviderIcon, experimental_useProviders as useProviders, useBbNavigate, useRealtime, useRpc }
  from '@get-bb/plugin-sdk/app';
import type { PluginNavPanelProps } from '@get-bb/plugin-sdk';
import type { Progress, rpcContract, SeriesView, SummaryView, ThreadView } from './contracts.ts';
import { DailyChart, moveRoving } from './chart.tsx';
import { Insights } from './insights-view.tsx';
import { subThreadUsage } from './thread-summary.tsx';
import { Retry } from './retry.tsx';
import { LastUpdated } from './stale.tsx';
import { localDay, sumTokens, type Cost, type ModelCost, type ProjectLine, type ThreadLine, type Unit } from './src/report.ts';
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
    <div className="cost-segmented" role="radiogroup" aria-label="Period"
      onKeyDown={event => moveRoving(event, { values: periods, current: periods.indexOf(days), select: setPeriod })}>
      {periods.map(value => <button key={value} type="button" role="radio" aria-checked={days === value}
        tabIndex={days === value ? 0 : -1} onClick={() => setPeriod(value)}>{value} days</button>)}
    </div>
  </div>;
}

const groupOptions = [false, true] as const;
function GroupSwitch() {
  const grouped = useGrouped();
  return <div className="cost-segmented" role="radiogroup" aria-label="Sub-threads"
    title="With sub-threads counts each sub-thread's usage toward the thread that started it"
    onKeyDown={event => moveRoving(event, { values: groupOptions, current: grouped ? 1 : 0, select: setGrouped })}>
    <button type="button" role="radio" aria-checked={!grouped} tabIndex={!grouped ? 0 : -1} onClick={() => setGrouped(false)}>Each thread</button>
    <button type="button" role="radio" aria-checked={grouped} tabIndex={grouped ? 0 : -1} onClick={() => setGrouped(true)}>With sub-threads</button>
  </div>;
}

const unitOptions: readonly Unit[] = ['cost', 'tokens'];
function UnitSwitch() {
  const unit = useUnit();
  return <div className="cost-segmented" role="radiogroup" aria-label="Measure"
    onKeyDown={event => moveRoving(event, { values: unitOptions, current: unitOptions.indexOf(unit), select: setUnit })}>
    <button type="button" role="radio" aria-checked={unit === 'cost'} tabIndex={unit === 'cost' ? 0 : -1} onClick={() => setUnit('cost')}>Cost</button>
    <button type="button" role="radio" aria-checked={unit === 'tokens'} tabIndex={unit === 'tokens' ? 0 : -1} onClick={() => setUnit('tokens')}>Tokens</button>
  </div>;
}

/** A summary window: the period and whether sub-threads fold into their parents. */
type UsageWindow = { days: Days; grouped: boolean };

const sameWindow = (a: UsageWindow, b: UsageWindow) => a.days === b.days && a.grouped === b.grouped;

/** "the last 7 days", naming the grouping too when two windows differ only by it. */
const describe = (span: UsageWindow, withGrouping: boolean) =>
  `the last ${span.days} days${withGrouping ? span.grouped ? ' with sub-threads' : ' for each thread' : ''}`;

const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

const sameProgress = (a: Progress | null, b: Progress | null) =>
  a === b || (a !== null && b !== null
    && a.state === b.state && a.bytesDone === b.bytesDone && a.bytes === b.bytes
    && a.records === b.records && a.error === b.error && a.finishedAt === b.finishedAt);

/** Polls backfill progress locally so only the footer or empty state re-renders while a backfill runs. */
function useBackfillProgress(): Progress | null {
  const rpc = useRpc<typeof rpcContract>();
  const [progress, setProgress] = useState<Progress | null>(null);
  const poll = useCallback(() => {
    rpc.call('progress', {}).then(
      next => setProgress(prev => sameProgress(prev, next) ? prev : next),
      () => {});
  }, [rpc]);
  useEffect(() => { poll(); }, [poll]);
  useRealtime('usage-changed', poll);
  const running = progress?.state === 'running';
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(poll, 2000);
    return () => clearInterval(timer);
  }, [poll, running]);
  return progress;
}

export function UsagePage({ subPath }: PluginNavPanelProps) {
  const rpc = useRpc<typeof rpcContract>();
  const days = usePeriod();
  const grouped = useGrouped();
  const unit = useUnit();
  const wanted: UsageWindow = { days, grouped };
  const [tab, setTab] = useState<Tab>('threads');
  // The summary on screen, when it loaded and the window it covers: a newer period's reply replaces it only when it lands.
  const [shown, setShown] = useState<UsageWindow & { view: SummaryView; at: number } | null>(null);
  // A failure belongs to the window it asked for, so it never speaks for a window picked after it.
  const [error, setError] = useState<UsageWindow & { message: string } | null>(null);
  const latest = useRef(0);
  const focus = decodeURIComponent(/^thread\/([^/]+)$/.exec(subPath)?.[1] ?? '') || null;
  const load = useCallback(() => {
    // Only the newest request may change the page, so a slow reply for an earlier period never lands last.
    const request = ++latest.current;
    setError(current => current && sameWindow(current, { days, grouped }) ? current : null);
    return rpc.call('summary', { days, group: grouped }).then(
      view => { if (request === latest.current) { setShown({ days, grouped, view, at: Date.now() }); setError(null); } return false; },
      (reason: unknown) => {
        if (request !== latest.current) return false;
        const message = (reason instanceof Error ? reason.message : String(reason)).replace(/\.+$/, '');
        setError({ days, grouped, message });
        return true;
      });
  }, [rpc, days, grouped]);
  useEffect(() => { void load(); }, [load]);
  useRealtime('usage-changed', load);

  const focused = focus && <FocusedThread threadId={focus} unit={unit} />;
  const failed = error && sameWindow(error, wanted) ? error : null;
  if (!shown) return <Shell>
    {focused}
    {failed
      ? <div className="cost-blank" role="alert">{sentence(describe(failed, failed.grouped))} could not load: {failed.message}. <Retry onRetry={load} /></div>
      : <Loading />}
  </Shell>;
  const data = shown.view;
  const pending = !failed && !sameWindow(shown, wanted);
  const banner = failed
    ? <LoadError wanted={failed} showing={shown} error={failed.message} onRetry={load} />
    : pending && <p className="cost-status" role="status">
      Loading {wanted.days} days{shown.grouped !== grouped ? (wanted.grouped ? ' with sub-threads' : ' for each thread') : ''}…</p>;
  if (!data.firstAt) return <Shell pending={pending}>{banner}{focused}<Empty /></Shell>;
  const periodTotal = amountOf(data.total, unit);
  const tabIndex = tabs.findIndex(value => value.id === tab);
  return <Shell pending={pending}>
    {banner}
    {focused}
    <Summary data={data} days={shown.days} grouped={shown.grouped} unit={unit} staleSince={failed ? shown.at : null} />
    <section className="cost-card cost-reveal" style={{ '--i': 2 } as React.CSSProperties}>
      <DailyChart days={data.days} today={data.lastDay} unit={unit}
        byProvider={unit === 'tokens' ? data.tokensByProvider : data.byProvider}
        total={periodTotal} />
    </section>
    <section className="cost-card cost-reveal" style={{ '--i': 3 } as React.CSSProperties} data-retry-home>
      <div className="cost-tabs" role="tablist" aria-label="Breakdown"
        onKeyDown={event => moveRoving(event, { values: tabs.map(value => value.id), current: tabIndex, select: setTab, axes: 'horizontal' })}>
        {tabs.map(value => <button key={value.id} id={`cost-tab-${value.id}`} type="button" role="tab"
          aria-selected={tab === value.id} aria-controls={tab === value.id ? `cost-panel-${value.id}` : undefined}
          tabIndex={tab === value.id ? 0 : -1} onClick={() => setTab(value.id)}>{value.label}</button>)}
      </div>
      <div role="tabpanel" id={`cost-panel-${tab}`} aria-labelledby={`cost-tab-${tab}`}>
        {tab === 'threads' && <ThreadTable lines={data.threads} data={data} total={periodTotal} focus={focus} grouped={shown.grouped} unit={unit} />}
        {tab === 'projects' && <ProjectTable lines={data.projects} total={periodTotal} unit={unit} />}
        {tab === 'models' && <ModelTable models={data.models} unit={unit} />}
        {tab === 'insights' && <Insights days={shown.days} grouped={shown.grouped} unit={unit} />}
        {tab === 'days' && <DayTable data={data} unit={unit} />}
      </div>
    </section>
    <Footer data={data} unit={unit} />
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
    <div className="cost-content">{children}</div>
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

/** `staleSince` is when the figures loaded, set while the newest load has failed. */
function Summary({ data, days, grouped, unit, staleSince }: {
  data: SummaryView; days: number; grouped: boolean; unit: Unit; staleSince: number | null;
}) {
  const plans = data.plans.reduce((sum, plan) => sum + plan.usd, 0);
  const { tokens: tokenCounts } = data.total;
  const allTokens = sumTokens(tokenCounts);
  const promptTokens = tokenCounts.input + tokenCounts.cacheRead + tokenCounts.cacheWrite;
  const nonCached = tokenCounts.input + tokenCounts.cacheWrite + tokenCounts.output;
  const cacheShare = promptTokens ? tokenCounts.cacheRead / promptTokens : 0;
  const unpriced = allTokens ? data.total.unpricedTokens / allTokens : 0;
  const periodUnpriced = unit === 'cost' && data.total.usd === 0 && data.total.unpricedTokens > 0;
  const monthUnpriced = data.monthUsd === 0 && data.monthTokens > 0;
  // One model can run under several providers, so names count once.
  const unpricedModels = [...new Set(data.models.filter(model => model.unpricedTokens > 0).map(model => model.model))];
  // The unpriced line covers only the period, and Tokens mode has no such line. Both windows end today, so a month
  // with more unpriced tokens than the period holds some from before it.
  const monthPartial = data.monthUnpricedTokens > (unit === 'tokens' ? 0 : data.total.unpricedTokens) && ' (partial pricing)';
  // Divide only by days since recorded history began, using the server's day boundary when provided.
  const historyDay = data.historyDay ?? (data.firstAt ? localDay(new Date(data.firstAt)) : null);
  const dayCount = Math.max(1, historyDay ? data.days.filter(day => day.day >= historyDay).length : data.days.length);
  const tokenBreakdown = parts.map(part => `${partName[part]} ${tokens(tokenCounts[part])}`).join(' · ');
  const planTotal = Number.isInteger(plans) ? `$${count(plans)}` : usd(plans);
  const requestWord = data.total.requests === 1 ? 'request' : 'requests';
  const showCostPlanLine = unit === 'cost' && !monthUnpriced && !(periodUnpriced && data.monthUsd === 0);
  return <section className="cost-summary cost-reveal" style={{ '--i': 1 } as React.CSSProperties}>
    <div className="cost-hero">
      <span className="cost-eyebrow">Last {days} days{grouped && ' with sub-threads'}{unit === 'cost' && ' at API prices'}</span>
      <strong><Amount cost={data.total} unit={unit} /></strong>
      {staleSince !== null && <LastUpdated at={staleSince} />}
      <p className="cost-summary-line">
        {unit === 'tokens'
          ? <>
            <span className="cost-fig">{tokens(allTokens / dayCount)}</span> a day
            {' · '}<span className="cost-fig">{count(data.total.requests)}</span> {requestWord}
            {' · '}<span title={tokenBreakdown}><span className="cost-fig">{percent(cacheShare)}</span> prompt cached · <span className="cost-fig">{tokens(nonCached)}</span> non-cached</span>
          </>
          : <>
            {!periodUnpriced && <><span className="cost-fig">{usd(data.total.usd / dayCount)}</span> a day{' · '}</>}
            <span className="cost-fig">{count(data.total.requests)}</span> {requestWord}
            {' · '}<span className="cost-fig">{tokens(allTokens)}</span> tokens
          </>}
      </p>
      {unit === 'tokens'
        ? <p className="cost-summary-plan">
          This month <b>{tokens(data.monthTokens)}</b>
          {!monthUnpriced && <> · <span className="cost-fig">{usd(data.monthUsd)}</span> at API prices{monthPartial}</>}
        </p>
        : showCostPlanLine && <p className="cost-summary-plan">
          {plans > 0
            ? <>This month <b>{usd(data.monthUsd)}</b>{monthPartial} · <b>{(data.monthUsd / plans).toFixed(1)}×</b> your <span className="cost-fig">{planTotal}</span> of plans</>
            : <>This month <b>{usd(data.monthUsd)}</b>{monthPartial}</>}
        </p>}
      {unit === 'cost' && data.total.unpricedTokens > 0 && <p className="cost-unpriced">
        <WarningGlyph />
        <span>
          {/* With no priced usage there is no total to exclude anything from. */}
          {periodUnpriced ? 'Unpriced ' : `Excludes ${count(unpricedModels.length)} unpriced ${unpricedModels.length === 1 ? 'model' : 'models'} · `}
          <b className="cost-fig">{percent(unpriced)}</b> of tokens
          {' · '}<span className="cost-mono">{unpricedModels.map(shortModel).join(', ')}</span>
        </span>
      </p>}
    </div>
  </section>;
}

function useProviderRecord() {
  const { providers: known } = useProviders();
  return (id: string) => known.find(provider => provider.id === id) ?? { id };
}

function ThreadTable({ lines, data, total, focus, grouped, unit }: {
  lines: readonly ThreadLine[]; data: SummaryView; total: number; focus: string | null; grouped: boolean; unit: Unit;
}) {
  const navigate = useBbNavigate();
  const provider = useProviderRecord();
  const [all, setAll] = useState(false);
  // Server sends the union of top 200 by cost and top 200 by tokens; sort and slice to 200 for the active measure.
  const ranked = useMemo(
    () => [...lines].sort((a, b) => amountOf(b, unit) - amountOf(a, unit) || b.lastAt - a.lastAt).slice(0, 200),
    [lines, unit]);
  const visible = all ? ranked : ranked.slice(0, 25);
  if (!ranked.length) return <p className="cost-blank">No usage in this period.</p>;
  return <>
    <table className="cost-table">
      <thead><tr><th>Thread</th><th className="cost-hide-narrow">Last active</th><th className="cost-hide-narrow">Share</th><th className="cost-num">{unit === 'tokens' ? 'Tokens' : 'Cost'}</th></tr></thead>
      <tbody>
        {visible.map((line, index) => {
          const info = line.threadId ? data.threadInfo[line.threadId] : undefined;
          const outside = !line.threadId;
          const share = total > 0 ? amountOf(line, unit) / total : 0;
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
            <td className="cost-hide-narrow"><Share value={share} /></td>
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

function ProjectTable({ lines, total, unit }: { lines: readonly ProjectLine[]; total: number; unit: Unit }) {
  const navigate = useBbNavigate();
  const [all, setAll] = useState(false);
  const sorted = useMemo(
    () => [...lines].sort((a, b) => amountOf(b, unit) - amountOf(a, unit) || b.lastAt - a.lastAt),
    [lines, unit]);
  const visible = all ? sorted : sorted.slice(0, 25);
  if (!sorted.length) return <p className="cost-blank">No usage in this period.</p>;
  return <>
    <table className="cost-table">
      <thead><tr><th>Project</th><th className="cost-hide-narrow">Last active</th><th className="cost-hide-narrow">Share</th><th className="cost-num">{unit === 'tokens' ? 'Tokens' : 'Cost'}</th></tr></thead>
      <tbody>
        {visible.map((line, index) => {
          const threads = line.threads ? `${line.threads} thread${line.threads === 1 ? '' : 's'}` : null;
          const outside = unit === 'tokens'
            ? line.outsideTokens > 0 ? `${tokens(line.outsideTokens)} outside BB` : null
            : line.outsideUsd > 0 ? `${usd(line.outsideUsd)} outside BB` : null;
          const share = total > 0 ? amountOf(line, unit) / total : 0;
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
            <td className="cost-hide-narrow"><Share value={share} /></td>
            <td className="cost-num"><Amount cost={line} unit={unit} /></td>
          </tr>;
        })}
      </tbody>
    </table>
    {sorted.length > 25 && <button type="button" className="cost-more" onClick={() => setAll(!all)}>
      {all ? 'Show top 25' : `Show all ${sorted.length}`}</button>}
  </>;
}

function ModelTable({ models, unit }: { models: readonly ModelCost[]; unit: Unit }) {
  const sorted = useMemo(
    () => [...models].sort((a, b) => amountOf(b, unit) - amountOf(a, unit) || b.requests - a.requests),
    [models, unit]);
  if (!sorted.length) return <p className="cost-blank">No usage in this period.</p>;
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
            ? <Mix cost={model} unit={unit} compact />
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
  const [loaded, setLoaded] = useState<{ view: ThreadView | null; at: number } | null>(null);
  const [series, setSeries] = useState<{ view: SeriesView; at: number } | null>(null);
  const [failed, setFailed] = useState(false);
  const [seriesFailed, setSeriesFailed] = useState(false);
  const latest = useRef(0);
  // Fetch thread summary and per-request series in parallel; only the newest reply may land.
  const load = useCallback(() => {
    const request = ++latest.current;
    rpc.call('series', { threadId }).then(
      view => { if (request === latest.current) { setSeries({ view, at: Date.now() }); setSeriesFailed(false); } },
      () => { if (request === latest.current) setSeriesFailed(true); });
    return rpc.call('thread', { threadId }).then(
      view => { if (request === latest.current) { setLoaded({ view, at: Date.now() }); setFailed(false); } return false; },
      () => { if (request !== latest.current) return false; setFailed(true); return true; });
  }, [rpc, threadId]);
  useEffect(() => { setLoaded(null); setSeries(null); setFailed(false); setSeriesFailed(false); void load(); }, [load]);
  useRealtime('usage-changed', load);
  const view = loaded?.view;
  const models = useMemo(
    () => view ? [...view.models].sort((a, b) => amountOf(b, unit) - amountOf(a, unit) || b.requests - a.requests) : [],
    [view, unit]);
  const singleModel = models.length === 1 ? models[0]! : null;
  const sub = view?.subThreads;
  const unpricedHeadline = view ? unit === 'cost' && view.usd === 0 && view.unpricedTokens > 0 : false;
  return <section className="cost-card cost-focus cost-reveal" style={{ '--i': 0 } as React.CSSProperties} data-retry-home>
    <header>
      <span className="cost-eyebrow">This thread, all time</span>
      {failed && view && <LastUpdated at={loaded.at} />}
      <button type="button" className="bbp-icon-button" aria-label="Show all usage" title="Show all usage"
        onClick={() => navigate.toPluginPanel('usage', { subPath: '' })}>
        <CloseGlyph />
      </button>
    </header>
    {view ? <>
      {failed && <div className="cost-alert" role="alert"><span>This thread's usage could not refresh.</span><Retry onRetry={load} /></div>}
      <div className="cost-focus-head">
        <div className="cost-focus-title">
          <button type="button" className="cost-title" onClick={() => navigate.toThread(threadId)}>{view.title ?? 'Untitled thread'}</button>
          {singleModel && <span className="cost-focus-model">
            <span className="cost-mono" title={singleModel.model}>{shortModel(singleModel.model)}</span>
            {' · '}
            <span className="cost-fig">{count(singleModel.requests)} {singleModel.requests === 1 ? 'request' : 'requests'}</span>
            {unit === 'cost' && !singleModel.priced && !unpricedHeadline && ' · no price'}
          </span>}
        </div>
        <div className="cost-focus-amount">
          {view.requests ? <strong><Amount cost={view} unit={unit} /></strong> : <span>No requests in this thread</span>}
          {sub && <span className="cost-muted cost-fig">{subThreadUsage(sub, unit)}</span>}
        </div>
      </div>
      <Mix cost={view} unit={unit} labelled />
      <Growth series={series?.view ?? null} unit={unit} showCount={models.length > 1} staleSince={series && seriesFailed ? series.at : null} />
      {models.length > 1 && <ul className="cost-focus-models">
        {models.map(model => <li key={`${model.provider}:${model.model}`}>
          <span className="cost-mono" title={model.model}>{shortModel(model.model)}</span>
          <span className="cost-muted cost-fig">{count(model.requests)} {model.requests === 1 ? 'request' : 'requests'}</span>
          <b>{unit === 'tokens' ? tokens(sumTokens(model.tokens)) : model.priced ? usd(model.usd) : 'no price'}</b>
        </li>)}
      </ul>}
    </> : failed
      ? <div className="cost-blank" role="alert">This thread's usage could not load. <Retry onRetry={load} /></div>
      : loaded === null
        ? <div className="cost-focus-loading" aria-busy="true" aria-label="Loading thread usage" />
        : <p className="cost-blank">No usage recorded for this thread yet.</p>}
  </section>;
}

const growthHeight = 96;

/** Each request's cost or tokens over the thread's life: context grows, so later requests usually run larger. */
function Growth({ series, unit, showCount, staleSince }: { series: SeriesView | null; unit: Unit; showCount: boolean; staleSince: number | null }) {
  if (!series || series.points.length < 2) return null;
  const value = (point: SeriesView['points'][number]) => unit === 'tokens' ? point.tokens : point.usd;
  const peak = Math.max(0, ...series.points.map(value));
  // Hide the chart in Cost mode when no request has a price, instead of drawing a flat $0 line with an invented peak.
  if (peak <= 0) return null;
  const ratio = unit === 'tokens' ? series.tokenGrowth : series.growth;
  const last = series.points[series.points.length - 1]!.index;
  // A viewBox in data units with a non-scaling stroke keeps the line 2px at any width; labels stay in HTML.
  const path = series.points.map((point, index) =>
    `${index ? 'L' : 'M'}${(point.index - 1) / Math.max(1, last - 1) * 1000},${growthHeight - value(point) / peak * (growthHeight - 4)}`).join(' ');
  const verb = unit === 'tokens' ? 'used' : 'cost';
  const measureLabel = `${unit === 'tokens' ? 'Tokens' : 'Cost'} per request`;
  const steady = ratio !== null && ratio > 0.87 && ratio < 1.15;
  const rightCaption = steady
    ? (showCount ? `${count(series.requests)} requests` : null)
    : (showCount ? `${measureLabel} across ${count(series.requests)} requests` : measureLabel);
  return <figure className="cost-growth">
    <figcaption>
      {ratio !== null && <b className="cost-fig">{ratio >= 1.15 ? `The last tenth ${verb} ${ratio.toFixed(1)}× the first`
        : ratio <= 0.87 ? `The last tenth ${verb} ${percent(ratio)} of the first` : `Steady ${unit === 'tokens' ? 'tokens' : 'cost'} per request`}</b>}
      {rightCaption && <span className="cost-fig">{rightCaption}</span>}
      {staleSince !== null && <LastUpdated at={staleSince} />}
    </figcaption>
    <div className="cost-growth-plot">
      <span className="cost-growth-max">Peak {unit === 'tokens' ? tokens(peak) : usd(peak)}</span>
      <svg viewBox={`0 0 1000 ${growthHeight}`} preserveAspectRatio="none" height={growthHeight} width="100%" aria-hidden>
        <path d={`${path} L1000,${growthHeight} L0,${growthHeight} Z`} className="cost-growth-area" />
        <path d={path} className="cost-growth-line" vectorEffect="non-scaling-stroke" />
      </svg>
    </div>
  </figure>;
}

const parts = ['cacheRead', 'cacheWrite', 'input', 'output'] as const;
const partName = { cacheRead: 'Cache read', cacheWrite: 'Cache write', input: 'Input', output: 'Output' };

/** A usage figure's split by token type, as one bar; `labelled` adds swatches and amounts, `compact` lists non-zero amounts. */
function Mix({ cost, unit, labelled = false, compact = false }: { cost: Cost; unit: Unit; labelled?: boolean; compact?: boolean }) {
  const source = unit === 'tokens' ? cost.tokens : cost.parts;
  const format = unit === 'tokens' ? tokens : usd;
  const total = parts.reduce((sum, part) => sum + source[part], 0);
  if (!total) return null;
  const active = parts.filter(part => source[part] > 0);
  const title = parts.map(part => `${partName[part]} ${format(source[part])}`).join(' · ');
  return <div className="cost-mix" title={title}>
    <span className="cost-mix-bar" aria-label={title} role="img">
      {active.map(part => <i key={part} data-part={part} style={{ flexGrow: source[part] / total }} />)}
    </span>
    {labelled && <span className="cost-mix-labels">
      {parts.map(part => <span key={part} data-part={part}>{partName[part]} <b>{format(source[part])}</b></span>)}
    </span>}
    {compact && !labelled && <span className="cost-mix-values">
      {active.map(part => `${partName[part]} ${format(source[part])}`).join(' · ')}
    </span>}
  </div>;
}

function Share({ value }: { value: number }) {
  const clamped = Math.max(0, Math.min(1, value));
  const width = clamped > 0 ? `${Math.max(1.5, clamped * 100)}%` : '0%';
  return <span className="cost-share-cell">
    <span className="bbp-meter cost-share" data-size="sm" aria-hidden="true"><i style={{ width }} /></span>
    <span className="cost-share-pct">{clamped > 0 ? percent(clamped) : '0%'}</span>
  </span>;
}

function Amount({ cost, unit }: { cost: Cost; unit: Unit }) {
  if (unit === 'tokens') return <>{tokens(sumTokens(cost.tokens))}</>;
  if (cost.usd === 0 && cost.unpricedTokens > 0) return <span className="cost-muted" title="These models have no list price">no price</span>;
  return <>{usd(cost.usd)}</>;
}

function Footer({ data, unit }: { data: SummaryView; unit: Unit }) {
  const progress = useBackfillProgress();
  const source = unit === 'tokens'
    ? 'Provider session logs'
    : data.pricesAt ? `LiteLLM prices · updated ${ago(data.pricesAt)}` : 'No price file yet';
  const history = data.firstAt ? `History since ${dateLabel(data.firstAt)}` : '';
  const running = progress?.state === 'running'
    ? `Backfill ${progress.bytes ? percent(progress.bytesDone / progress.bytes) : '0%'} · ${count(progress.records)} requests`
    : '';
  const failedAt = progress?.state === 'failed' && progress.finishedAt ? ` ${ago(progress.finishedAt)}` : '';
  const failedError = progress?.state === 'failed' && progress.error ? `: ${progress.error.replace(/\.+$/, '')}` : '';
  const right = [history, running].filter(Boolean).join(' · ');
  return <footer className="cost-footer cost-reveal" style={{ '--i': 4 } as React.CSSProperties}>
    <span>{source}</span>
    <span className="cost-footer-right">
      {right && <span className="cost-fig">{right}</span>}
      {progress?.state === 'failed' && <span className="cost-footer-failed">
        Last backfill failed{failedAt}{failedError}. Run <code>bb cost backfill</code> to try again.
      </span>}
    </span>
  </footer>;
}

function Empty() {
  const progress = useBackfillProgress();
  return <div className="cost-empty">
    <strong>No usage recorded yet</strong>
    {progress?.state === 'running'
      ? <p>Reading session logs: {progress.bytes ? percent(progress.bytesDone / progress.bytes) : '0%'} done.</p>
      : progress?.state === 'failed'
        ? <p role="alert">Last backfill failed{progress.finishedAt ? ` ${ago(progress.finishedAt)}` : ''}{progress.error ? `: ${progress.error.replace(/\.+$/, '')}` : ''}. Run <code>bb cost backfill</code> to try again.</p>
        : <p>New turns appear here as threads finish. To read past sessions, run <code>bb cost backfill</code>.</p>}
  </div>;
}

const Loading = () => <div className="cost-loading" aria-busy aria-label="Loading usage">
  <span style={{ height: 84 }} /><span style={{ height: 220 }} /><span style={{ height: 320 }} />
</div>;

const FolderGlyph = () => <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.75"
  strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
  <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
</svg>;

const CloseGlyph = () => <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.75"
  strokeLinecap="round" aria-hidden="true">
  <path d="M4 4l8 8M12 4l-8 8" />
</svg>;

const WarningGlyph = () => <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.75"
  strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
  <path d="M8 2.2 14 13H2L8 2.2Z" /><path d="M8 6.5v3" /><circle cx="8" cy="11.3" r=".5" fill="currentColor" stroke="none" />
</svg>;
