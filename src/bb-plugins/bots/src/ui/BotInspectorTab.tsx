import { useRef, useState } from 'react';
import {
  Markdown,
  experimental_DetailRow as DetailRow,
  experimental_Icon as Icon,
  experimental_InfoList as InfoList,
  experimental_InfoListRow as InfoListRow,
  experimental_InfoSection as InfoSection,
  experimental_ProviderIcon as ProviderIcon,
  experimental_ProviderModelPicker as ProviderModelPicker,
  experimental_useProviders as useProviders,
  experimental_useSidebarThreads as useSidebarThreads,
  useBbNavigate,
  useComposers,
  useRpc,
  type ExperimentalProviderModelPickerValue,
  type PluginNavPanelProps,
} from '@get-bb/plugin-sdk/app';
import { toast } from 'sonner';
import type { BotRunView, rpcContract } from '../../contracts.ts';
import { ExecutorPicker } from './ExecutorPicker.tsx';
import {
  errorMessage,
  formatDuration,
  formatRelativeTime,
  formatUnifiedSchedule,
  parseBotId,
  useBotDetail,
  useBotsBootstrap,
  useNow,
} from './useBotsState.ts';

function runIconName(status: BotRunView['status']): string {
  if (status === 'done' || status === 'ran') return 'Check';
  if (status === 'failed') return 'AlertTriangle';
  if (status === 'running' || status === 'skipped_busy') return 'Clock';
  return 'Minus';
}

function runLineText(run: BotRunView): string {
  if (run.summary?.trim()) return run.summary.trim();
  if (run.status === 'nothing_to_do') return 'Nothing new';
  if (run.status === 'failed') return 'Check failed';
  if (run.status === 'skipped_busy') return 'Skipped (thread busy)';
  return run.status === 'running' ? 'Checking…' : 'Checked';
}

export function BotInspectorTab({ subPath }: PluginNavPanelProps) {
  const botId = parseBotId(subPath);
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const composers = useComposers();
  const { providers } = useProviders();
  const { projects } = useSidebarThreads();
  const nowMs = useNow();

  const { data: bootstrap } = useBotsBootstrap();
  const { data, loading, error, refresh } = useBotDetail(botId);

  const [execOpen, setExecOpen] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [pendingRotation, setPendingRotation] =
    useState<ExperimentalProviderModelPickerValue | null>(null);
  const execBtnRef = useRef<HTMLButtonElement>(null);

  if (!botId) return <div className="bots-surface bots-inspector-empty"><p className="bots-muted-text">Select a bot to inspect its schedule, access, and activity.</p></div>;
  if (loading && !data) return <div className="bots-surface bots-inspector-empty"><p className="bots-muted-text">Loading bot details…</p></div>;
  if (error && !data) {
    return (
      <div className="bots-surface bots-inspector-empty">
        <p className="bots-inline-error" role="alert">{error}</p>
        <button type="button" className="bots-btn" onClick={() => void refresh()}>Retry</button>
      </div>
    );
  }
  if (!data) return <div className="bots-surface bots-inspector-empty"><p className="bots-muted-text">Bot not found.</p></div>;

  const { bot, runs, threads, model, reasoningLevel } = data;
  const connections = bootstrap?.executorConnections ?? [];
  const execChoice = bot.executorChoice;
  const activeConn =
    execChoice.kind === 'connection'
      ? (connections.find(c => c.id === execChoice.id) ?? null)
      : null;
  const executorLabel =
    execChoice.kind === 'off'
      ? 'Off'
      : (bot.executorConnectionName ?? activeConn?.name ?? 'Default');
  const connectedApps = activeConn?.health.apps.map(a => a.app) ?? [];
  const targetProviderName = pendingRotation
    ? (providers.find(p => p.id === pendingRotation.providerId)?.displayName ?? pendingRotation.providerId)
    : null;
  const projectName = projects.find(p => p.id === bot.projectId)?.name ?? bot.projectId;
  const originProjectName = bot.originProjectId
    ? (projects.find(p => p.id === bot.originProjectId)?.name ?? bot.originProjectId)
    : null;
  const displayProjectLabel =
    originProjectName && bot.originProjectId !== bot.projectId
      ? `${originProjectName} (${projectName})`
      : projectName;
  const retiredThreads = threads.filter(t => t.retiredAt !== null);
  const canPause =
    bot.status === 'watching' || bot.status === 'checking' || bot.status === 'blocked';
  const pickerValue: ExperimentalProviderModelPickerValue = {
    providerId: bot.providerId,
    model: model ?? '',
    reasoningLevel:
      (reasoningLevel as ExperimentalProviderModelPickerValue['reasoningLevel']) ?? 'medium',
  };

  async function runBusy(key: string, work: () => Promise<void>) {
    if (busyKey !== null) return;
    setBusyKey(key);
    try {
      await work();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusyKey(null);
    }
  }

  function handleEditInChat() {
    const target =
      composers.find(c => c.scope.kind === 'thread' && c.scope.threadId === bot.threadId) ??
      composers[0];
    if (!target) {
      toast('Open the bot chat to edit its agreement.');
      return;
    }
    target.insert('Change the agreement: ');
    target.focus();
  }

  function handleModelChange(next: ExperimentalProviderModelPickerValue) {
    if (next.providerId !== bot.providerId) {
      setPendingRotation(next);
      return;
    }
    setPendingRotation(null);
    void runBusy('model', async () => {
      await rpc.call('updateBot', {
        botId: bot.id,
        ...(next.model ? { model: next.model } : {}),
        ...(next.reasoningLevel ? { reasoningLevel: next.reasoningLevel } : {}),
      });
      await refresh();
      toast.success('Model updated');
    });
  }

  return (
    <div className="bots-surface bots-inspector bots-scroll" data-testid="bots-inspector">
      <InfoSection
        label="Schedule & Agreement"
        trailing={
          <div className="bots-inspector-inline-actions">
            <button type="button" className="bots-inline-btn" onClick={handleEditInChat}>
              Edit in chat
            </button>
            <button
              type="button"
              className="bots-inline-btn"
              disabled={busyKey === 'pause'}
              onClick={() =>
                void runBusy('pause', async () => {
                  const status = canPause ? 'paused' : 'watching';
                  await rpc.call('setBotStatus', { botId: bot.id, status });
                  await refresh();
                  toast.success(status === 'paused' ? 'Bot paused' : 'Bot resumed');
                })
              }
            >
              {canPause ? 'Pause' : 'Resume'}
            </button>
          </div>
        }
      >
        <dl className="bots-details-list">
          <DetailRow label="Schedule" icon="Clock" align={bot.wakeups.length > 0 ? 'start' : undefined}>
            <div className="bots-inspector-cell">
              <span>{formatUnifiedSchedule(bot)}</span>
              {bot.wakeups.map(w => (
                <span key={w.id} className="bots-meta">
                  {w.label}
                </span>
              ))}
            </div>
          </DetailRow>
          {bot.reviewAt !== null && (
            <DetailRow label={bot.onReview === 'done' ? 'Ends' : 'Check-in'} icon="Calendar">
              <span className="bots-muted-text">
                {new Date(bot.reviewAt).toLocaleDateString(undefined, {
                  month: 'short',
                  day: 'numeric',
                })}
              </span>
            </DetailRow>
          )}
        </dl>
        <div className="bots-agreement-box">
          <Markdown content={bot.agreement.trim() || '_No agreement recorded yet._'} className="bots-markdown" />
        </div>
      </InfoSection>

      <InfoSection label="Access & Runtime">
        <dl className="bots-details-list">
          <DetailRow label="Executor" icon="Zap" align="start">
            <div className="bots-inspector-cell">
              <button ref={execBtnRef} type="button" className="bots-row-trigger" aria-haspopup="dialog" aria-expanded={execOpen} onClick={() => setExecOpen(true)}>
                <span>{executorLabel}</span>
                <Icon name="ChevronRight" className="bots-btn-icon" aria-hidden="true" />
              </button>
              {connectedApps.length > 0 && <span className="bots-meta">{connectedApps.join(' · ')}</span>}
            </div>
          </DetailRow>

          <DetailRow label="Connectors" icon="Layers">
            <span className="bots-muted-text">{bot.originThreadId ? 'Inherited from origin' : 'Project defaults'}</span>
          </DetailRow>

          <DetailRow label="Project" icon="Folder" align="start">
            <div className="bots-inspector-cell">
              <span>{displayProjectLabel}</span>
              {bot.originThreadId && (
                <button type="button" className="bots-inline-link" onClick={() => navigate.toThread(bot.originThreadId!)}>
                  Open origin thread ↗
                </button>
              )}
            </div>
          </DetailRow>

          <DetailRow label="Model" align="start">
            <div className="bots-inspector-cell">
              <div className="bots-model-row">
                <ProviderModelPicker value={pickerValue} onChange={handleModelChange} allowProviderChange={true} align="end" disabled={busyKey === 'model' || busyKey === 'rotate'} />
              </div>
              {pendingRotation && (
                <div className="bots-rotate-confirm" role="region" aria-label="Confirm provider switch">
                  <span className="bots-rotate-copy">
                    Switch to {targetProviderName}? Starts a fresh thread keeping state and history.
                  </span>
                  <div className="bots-rotate-actions">
                    <button
                      type="button"
                      className="bots-btn bots-btn-primary"
                      disabled={busyKey === 'rotate'}
                      onClick={() =>
                        void runBusy('rotate', async () => {
                          await rpc.call('rotateProvider', {
                            botId: bot.id,
                            providerId: pendingRotation.providerId,
                            ...(pendingRotation.model ? { model: pendingRotation.model } : {}),
                            ...(pendingRotation.reasoningLevel ? { reasoningLevel: pendingRotation.reasoningLevel } : {}),
                          });
                          setPendingRotation(null);
                          await refresh();
                          toast.success(`Switched to ${targetProviderName ?? pendingRotation.providerId}`);
                        })
                      }
                    >
                      {busyKey === 'rotate' ? 'Switching…' : 'Switch'}
                    </button>
                    <button type="button" className="bots-btn bots-btn-ghost" disabled={busyKey === 'rotate'} onClick={() => setPendingRotation(null)}>
                      Cancel
                    </button>
                  </div>
                </div>
              )}
            </div>
          </DetailRow>
        </dl>
      </InfoSection>

      <InfoSection label="Activity & Alerts" count={runs.length}>
        <dl className="bots-details-list">
          <DetailRow label="Notifications" icon="Notification">
            <button
              type="button"
              role="switch"
              aria-checked={bot.pushEnabled}
              aria-label="Notifications"
              className="bots-switch"
              data-checked={bot.pushEnabled ? 'true' : 'false'}
              disabled={busyKey === 'push'}
              onClick={() =>
                void runBusy('push', async () => {
                  const pushEnabled = !bot.pushEnabled;
                  await rpc.call('updateBot', { botId: bot.id, pushEnabled });
                  await refresh();
                  toast.success(pushEnabled ? 'Notifications enabled' : 'Notifications muted');
                })
              }
            >
              <span className="bots-switch-thumb" aria-hidden="true" />
            </button>
          </DetailRow>
          <DetailRow label="Runs (7d)" icon="Activity">
            <span className="bots-muted-text">
              {bot.admissions7d} {bot.admissions7d === 1 ? 'check' : 'checks'}
            </span>
          </DetailRow>
        </dl>

        {runs.length === 0 ? (
          <p className="bots-muted-text">No checks recorded yet.</p>
        ) : (
          <InfoList
            items={runs}
            getKey={run => run.id}
            limit={6}
            renderItem={run => (
              <div className="bots-run-item">
                <InfoListRow
                  leading={<Icon name={runIconName(run.status)} className="bots-run-icon" aria-hidden="true" />}
                  name={runLineText(run)}
                  trailing={<span className="bots-meta">{formatRelativeTime(run.startedAt, nowMs)} · {formatDuration(run.startedAt, run.finishedAt)}</span>}
                />
                {run.error && (
                  <details className="bots-disclosure">
                    <summary>Error details</summary>
                    <pre className="bots-code-block">{run.error}</pre>
                  </details>
                )}
              </div>
            )}
          />
        )}

        {retiredThreads.length > 0 && (
          <div className="bots-sub-block">
            <span className="bots-section-head">Previous threads</span>
            <InfoList
              items={retiredThreads}
              getKey={t => t.threadId}
              limit={4}
              renderItem={t => (
                <InfoListRow
                  leading={<ProviderIcon providerKind="agent" provider={{ id: t.providerId }} fallback="Bot" className="bots-provider-icon" aria-hidden="true" />}
                  name={`Generation ${t.generation} (${t.providerId})`}
                  trailing={<span className="bots-meta">{formatRelativeTime(t.retiredAt, nowMs)}</span>}
                  onSelect={() => navigate.toThread(t.threadId)}
                />
              )}
            />
          </div>
        )}

        <details className="bots-disclosure">
          <summary>Advanced (Memory)</summary>
          <pre className="bots-code-block">{JSON.stringify(bot.state, null, 2)}</pre>
        </details>
      </InfoSection>

      {execOpen && (
        <ExecutorPicker
          botId={bot.id}
          currentChoice={bot.executorChoice}
          connections={connections}
          available={bootstrap?.executorAvailable ?? false}
          trigger={() => execBtnRef.current}
          anchor={execBtnRef.current?.getBoundingClientRect() ?? null}
          onClose={() => setExecOpen(false)}
          onUpdated={refresh}
        />
      )}
    </div>
  );
}
