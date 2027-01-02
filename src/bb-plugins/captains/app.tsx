import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import {
  definePluginApp,
  experimental_Icon as Icon,
  experimental_ProviderIcon as ProviderIcon,
  experimental_useAppPanel as useAppPanel,
  Markdown,
  ThreadChat,
  useBbNavigate,
  useComposer,
  useRealtime,
  useRpc,
} from '@get-bb/plugin-sdk/app';
import { Chip, ChipDot, ChipValue } from '@bb-plugins/chip';
import { registerThreadHeaderChip } from '@bb-plugins/chip/header';
import type { rpcContract } from './contracts.ts';
import {
  age,
  metricProgressRatio,
  summariseBridge,
  type CaptainBridgeView,
  type DecisionOptionView,
  type DecisionView,
  type EffectView,
  type GoalView,
  type RelayedInteractionView,
  type WorkItemView,
} from './src/format.ts';
import './app.css';

// Kept equal to contracts.ts (app bundle cannot import server contracts at runtime).
const changedChannel = 'captains-changed';
const bridgeDirective = 'captain-bridge';
const bridgeTab = { id: 'bridge', context: { kind: 'thread' as const }, availability: 'action' as const };
const captainIdPattern = /^cap_[0-9a-f]{12}$/;

type Source = { threadId: string } | { captainId: string; viewerThreadId?: string };

type ActionItem =
  | { readonly kind: 'decision'; readonly key: string; readonly decision: DecisionView }
  | { readonly kind: 'interaction'; readonly key: string; readonly interaction: RelayedInteractionView };

function isDestructiveOption(opt: DecisionOptionView): boolean {
  return opt.danger || opt.effectKind === 'merge_pr' || opt.effectKind === 'stop_work' || opt.effectKind === 'apply_rule';
}

/* ---------------------------------- hooks --------------------------------- */

function useBridge(source: Source) {
  const rpc = useRpc<typeof rpcContract>();
  const [bridge, setBridge] = useState<CaptainBridgeView | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(0);
  const key =
    'captainId' in source
      ? `captain:${source.captainId}:${source.viewerThreadId ?? ''}`
      : `thread:${source.threadId}`;

  const load = useCallback(() => {
    const call = ++latest.current;
    const req =
      'captainId' in source
        ? rpc.call('bridgeById', {
            captainId: source.captainId,
            ...(source.viewerThreadId ? { viewerThreadId: source.viewerThreadId } : {}),
          })
        : rpc.call('bridgeForThread', { threadId: source.threadId });
    req.then(
      res => {
        if (call !== latest.current) return;
        setBridge(res.bridge);
        setError(null);
      },
      cause => {
        if (call === latest.current) setError(cause instanceof Error ? cause.message : String(cause));
      },
    );
  }, [rpc, key]);

  useEffect(() => {
    setBridge(undefined);
    load();
  }, [load]);

  useRealtime(changedChannel, load);
  return { bridge, error, rpc, reload: load };
}

function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

/** Two-click inline confirmation for destructive actions with 4-second auto-reset. */
function useConfirmAction(timeoutMs = 4_000) {
  const [armedKey, setArmedKey] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const cancel = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setArmedKey(null);
  }, []);

  useEffect(() => cancel, [cancel]);

  const run = useCallback(
    (key: string, action: () => void | Promise<void>) => {
      if (armedKey === key) {
        cancel();
        void action();
        return;
      }
      cancel();
      setArmedKey(key);
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        setArmedKey(null);
      }, timeoutMs);
    },
    [armedKey, cancel, timeoutMs],
  );

  return { armedKey, run, cancel };
}

/** Shared async RPC runner keeping per-button busy keys, feedback notices, and error isolation. */
function useAsyncAction() {
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ readonly text: string; readonly isError: boolean } | null>(null);

  const run = useCallback(
    async (
      key: string,
      fn: () => Promise<{ readonly ok: boolean; readonly text: string }>,
      opts?: { readonly showSuccess?: boolean; readonly onSuccess?: () => void },
    ) => {
      if (busyKey !== null) return;
      setBusyKey(key);
      setFeedback(null);
      try {
        const res = await fn();
        if (!res.ok) {
          setFeedback({ text: res.text, isError: true });
        } else {
          if (opts?.showSuccess) setFeedback({ text: res.text, isError: false });
          opts?.onSuccess?.();
        }
      } catch (err) {
        setFeedback({ text: err instanceof Error ? err.message : String(err), isError: true });
      } finally {
        setBusyKey(null);
      }
    },
    [busyKey],
  );

  return { busyKey, feedback, setFeedback, run };
}

/** Phase-locks every active spinner/pulse to the document timeline (interface-taste). */
function usePhaseLock(active: boolean) {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!active) return;
    const frame = requestAnimationFrame(() => {
      for (const anim of ref.current?.getAnimations({ subtree: true }) ?? []) anim.startTime = 0;
    });
    return () => cancelAnimationFrame(frame);
  }, [active]);
  return ref;
}

/**
 * Slot-locked ordering for Needs-You items (T3 Code CaptainRequests pattern):
 * items already visible keep their position while newly arriving items append behind them,
 * so a new interruption never yanks away the card the user is reading.
 */
function useStableActionItems(bridge: CaptainBridgeView | null | undefined): readonly ActionItem[] {
  const orderRef = useRef<string[]>([]);
  return useMemo(() => {
    if (!bridge) return [];
    const current: ActionItem[] = [
      ...bridge.decisions
        .filter(d => d.status === 'open')
        .map<ActionItem>(decision => ({ kind: 'decision', key: `dec:${decision.id}`, decision })),
      ...bridge.interactions.map<ActionItem>(interaction => ({
        kind: 'interaction',
        key: `int:${interaction.interactionId}`,
        interaction,
      })),
    ];
    const byKey = new Map(current.map(item => [item.key, item] as const));
    const ordered: ActionItem[] = [];
    for (const k of orderRef.current) {
      const hit = byKey.get(k);
      if (hit) {
        ordered.push(hit);
        byKey.delete(k);
      }
    }
    for (const rest of byKey.values()) ordered.push(rest);
    orderRef.current = ordered.map(i => i.key);
    return ordered;
  }, [bridge]);
}

function useOpenBridge(captainId: string | null) {
  const panel = useAppPanel();
  return (workKey?: string) =>
    panel.openTab({
      tab: bridgeTab,
      title: 'Captain',
      params: { ...(captainId ? { captainId } : {}), ...(workKey ? { workKey } : {}) },
    });
}

/* ------------------------------- small parts ------------------------------ */

function StatusMark({ standing }: { standing: WorkItemView['standing'] }) {
  const ref = usePhaseLock(standing === 'working');
  return (
    <span ref={ref} className="cap-mark" data-standing={standing} aria-hidden="true">
      {standing === 'working' && <span className="cap-mark-ring" />}
      <span className="cap-mark-core" />
    </span>
  );
}

function RuntimeBadge({ item, hideModel }: { item: WorkItemView; hideModel: boolean }) {
  const parts = [hideModel ? null : (item.model ?? item.provider?.name ?? null), item.reasoning, item.account].filter(Boolean);
  if (!item.provider && parts.length === 0) return null;
  return (
    <span className="cap-runtime" title={item.model ?? item.provider?.name ?? ''}>
      {item.provider && (
        <ProviderIcon
          providerKind="agent"
          provider={{
            id: item.provider.id,
            logoUrl: item.provider.logoUrl,
            icon: item.provider.glyph ? { glyph: item.provider.glyph } : null,
          }}
          fallback="Compass"
          className="cap-runtime-icon"
          aria-hidden
        />
      )}
      {parts.map((part, i) => (
        <span key={i} className="cap-runtime-part">{part}</span>
      ))}
    </span>
  );
}

function PrPill({ item }: { item: WorkItemView }) {
  if (!item.prUrl || !item.prNumber) return null;
  const tone =
    item.prState === 'merged'
      ? 'ok'
      : item.prChecksStatus === 'failing' || item.prMergeable === 'conflicting'
        ? 'danger'
        : item.prChecksStatus === 'passing'
          ? 'ok'
          : 'muted';
  return (
    <a
      href={item.prUrl}
      target="_blank"
      rel="noreferrer"
      className="cap-pr-pill"
      data-tone={tone}
      aria-label={`Open PR #${item.prNumber} for ${item.title} (${item.prState}, checks ${item.prChecksStatus})`}
      title={`PR #${item.prNumber} · ${item.prState} · checks: ${item.prChecksStatus}`}
    >
      #{item.prNumber}
    </a>
  );
}

/* ----------------------------- Decision Cards ----------------------------- */

function ChangeFactsStrip({ facts }: { facts: NonNullable<DecisionView['changeFacts']> }) {
  const showObservedPr = facts.shaMatches && facts.prUrl !== null;
  const checksTone =
    facts.prChecksStatus === 'passing'
      ? 'ok'
      : facts.prChecksStatus === 'failing'
        ? 'danger'
        : facts.prChecksStatus === 'pending'
          ? 'warn'
          : undefined;
  const mergeableTone =
    facts.prMergeable === 'mergeable'
      ? 'ok'
      : facts.prMergeable === 'conflicting'
        ? 'danger'
        : undefined;
  const shaToShow = facts.expectedHeadSha ?? facts.prHeadSha;

  return (
    <div className="cap-facts" aria-label="Host-observed change facts">
      {(facts.prUrl || shaToShow) && (
        <div className="cap-facts-row">
          <span className="cap-facts-source">Observed</span>
          {facts.prUrl && (
            <a
              href={facts.prUrl}
              target="_blank"
              rel="noreferrer"
              className="cap-facts-link cap-break"
              title={facts.prUrl}
            >
              {facts.repo && facts.prNumber ? `${facts.repo} #${facts.prNumber}` : 'PR'}
            </a>
          )}
          {shaToShow && (
            <span className="cap-mono" title={`Commit ${shaToShow}`}>
              @{shaToShow.slice(0, 7)}
            </span>
          )}
          {!facts.shaMatches && (
            <span className="cap-tag" data-tone="warn">
              head moved{facts.prHeadSha ? ` (${facts.prHeadSha.slice(0, 7)})` : ''}
            </span>
          )}
          {showObservedPr && facts.prState === 'merged' && (
            <span className="cap-tag" data-tone="ok">merged</span>
          )}
          {showObservedPr && facts.prState === 'closed' && (
            <span className="cap-tag" data-tone="danger">closed</span>
          )}
          {showObservedPr && facts.prState !== 'merged' && facts.prState !== 'closed' && (
            <>
              <span className="cap-tag" data-tone={checksTone}>
                checks {facts.prChecksStatus}
              </span>
              {facts.prIsDraft && <span className="cap-tag" data-tone="warn">draft</span>}
              <span className="cap-tag" data-tone={mergeableTone}>
                {facts.prMergeable === 'conflicting'
                  ? 'conflicts'
                  : facts.prMergeable === 'mergeable'
                    ? 'mergeable'
                    : 'mergeability unknown'}
              </span>
            </>
          )}
          {facts.prDiffUrl && (
            <a
              href={facts.prDiffUrl}
              target="_blank"
              rel="noreferrer"
              className="cap-pr-pill"
              title="Open live PR diff on GitHub"
            >
              Live PR diff ↗
            </a>
          )}
        </div>
      )}
      {facts.doneWhen && (
        <div className="cap-facts-done">
          <span className="cap-facts-source">Done when</span>
          <span className="cap-break">{facts.doneWhen}</span>
        </div>
      )}
    </div>
  );
}

function DecisionCardBody({
  captainId,
  decision,
  rpc,
  draft,
  onDraftChange,
  onResolved,
  allowWithdraw,
}: {
  captainId: string;
  decision: DecisionView;
  rpc: ReturnType<typeof useBridge>['rpc'];
  draft?: string;
  onDraftChange?: (next: string) => void;
  onResolved?: () => void;
  allowWithdraw?: boolean;
}) {
  const [localNote, setLocalNote] = useState('');
  const note = draft !== undefined ? draft : localNote;
  const setNote = onDraftChange ?? setLocalNote;

  const action = useAsyncAction();
  const [hoveredOptionId, setHoveredOptionId] = useState<string | null>(null);
  const confirm = useConfirmAction();

  const recommended = decision.options.find(o => o.recommended) ?? decision.options[0];
  const activeOption =
    decision.options.find(o => o.id === hoveredOptionId)
    ?? decision.options.find(o => confirm.armedKey === `${decision.id}:${decision.revision}:${o.id}`)
    ?? recommended;
  const activeFollows = activeOption?.follows ?? null;
  const activeHostEffect = activeOption?.effectSummary ?? null;

  const executeOption = (optionId: string) =>
    action.run(
      optionId,
      () =>
        rpc.call('answerDecision', {
          captainId,
          decisionId: decision.id,
          expectedRevision: decision.revision,
          optionId,
          ...(note.trim() ? { note: note.trim() } : {}),
        }),
      {
        onSuccess: () => {
          setNote('');
          onResolved?.();
        },
      },
    );

  const executeWithdraw = () =>
    action.run(
      '__withdraw__',
      () =>
        rpc.call('withdrawDecision', {
          captainId,
          decisionId: decision.id,
          ...(note.trim() ? { reason: note.trim() } : {}),
        }),
      {
        onSuccess: () => {
          setNote('');
          onResolved?.();
        },
      },
    );

  const isRuleProposal = decision.options.some(o => o.effectKind === 'apply_rule');

  return (
    <div className="cap-decision-body">
      <div className="cap-decision-head">
        <span className="cap-decision-title">{decision.title}</span>
        {decision.workKey && <span className="cap-tag cap-break">{decision.workKey}</span>}
        {decision.prUrl && !decision.changeFacts?.prUrl && (
          <a href={decision.prUrl} target="_blank" rel="noreferrer" className="cap-pr-pill" title={decision.prUrl}>
            PR ↗
          </a>
        )}
        {decision.author === 'host' && <span className="cap-tag" data-tone="warn">host</span>}
      </div>

      {decision.changeFacts && <ChangeFactsStrip facts={decision.changeFacts} />}

      {decision.recommendation && (
        <p className="cap-decision-rec">
          <strong>Recommended:</strong> {decision.recommendation}
        </p>
      )}

      <p className="cap-decision-summary">{decision.summary}</p>

      {(decision.proof || decision.risks) && (
        <details className="cap-details" open={isRuleProposal}>
          <summary>{isRuleProposal ? 'Proposed rule & risks' : 'Crew says (proof & risks)'}</summary>
          {decision.proof && (
            <div className="cap-details-block">
              <div className="cap-details-label">{isRuleProposal ? 'Proposed rule' : 'Crew says'}</div>
              <Markdown content={decision.proof} className="cap-markdown" />
            </div>
          )}
          {decision.risks && (
            <div className="cap-details-block">
              <div className="cap-details-label">Risks</div>
              <Markdown content={decision.risks} className="cap-markdown" />
            </div>
          )}
        </details>
      )}

      <div className="cap-decision-actions">
        {decision.options.map(opt => {
          const needsConfirm = isDestructiveOption(opt);
          const confirmKey = `${decision.id}:${decision.revision}:${opt.id}`;
          const isArmed = confirm.armedKey === confirmKey;
          return (
            <button
              key={opt.id}
              type="button"
              className="cap-btn"
              data-variant={
                isArmed || opt.danger
                  ? 'danger'
                  : opt.recommended
                    ? 'primary'
                    : opt.declines
                      ? 'quiet'
                      : 'secondary'
              }
              disabled={action.busyKey !== null}
              aria-label={isArmed ? `Confirm ${opt.label}: ${opt.effectSummary ?? opt.follows}` : opt.label}
              onMouseEnter={() => setHoveredOptionId(opt.id)}
              onMouseLeave={() => setHoveredOptionId(null)}
              onFocus={() => setHoveredOptionId(opt.id)}
              onBlur={() => setHoveredOptionId(null)}
              onClick={() => {
                if (needsConfirm) {
                  confirm.run(confirmKey, () => executeOption(opt.id));
                } else {
                  confirm.cancel();
                  void executeOption(opt.id);
                }
              }}
            >
              {action.busyKey === opt.id ? 'Applying…' : isArmed ? `Confirm: ${opt.label}` : opt.label}
            </button>
          );
        })}

        {allowWithdraw && (
          <button
            type="button"
            className="cap-btn cap-btn-xs"
            data-variant={confirm.armedKey === 'withdraw' ? 'danger' : 'quiet'}
            disabled={action.busyKey !== null}
            aria-label={`Withdraw decision ${decision.title}`}
            onClick={() => confirm.run('withdraw', executeWithdraw)}
          >
            {action.busyKey === '__withdraw__'
              ? 'Withdrawing…'
              : confirm.armedKey === 'withdraw'
                ? 'Confirm withdraw'
                : 'Withdraw'}
          </button>
        )}
      </div>

      {activeHostEffect && <p className="cap-follows cap-break"><strong>{activeHostEffect}</strong></p>}
      {activeFollows && <p className="cap-follows">{activeFollows}</p>}

      <input
        type="text"
        className="cap-input cap-note-input"
        value={note}
        onChange={e => setNote(e.target.value)}
        placeholder="Optional note for the Captain…"
        aria-label={`Optional note for ${decision.title}`}
      />

      {action.feedback && <p className="cap-alert" role="alert">{action.feedback.text}</p>}
    </div>
  );
}

function RelayedInteractionBody({
  captainId,
  interaction,
  rpc,
  draft,
  onDraftChange,
  onResolved,
  onOpenThread,
}: {
  captainId: string;
  interaction: RelayedInteractionView;
  rpc: ReturnType<typeof useBridge>['rpc'];
  draft?: string;
  onDraftChange?: (next: string) => void;
  onResolved?: () => void;
  onOpenThread: (threadId: string) => void;
}) {
  const [localText, setLocalText] = useState('');
  const text = draft !== undefined ? draft : localText;
  const setText = onDraftChange ?? setLocalText;

  const action = useAsyncAction();
  const busy = action.busyKey !== null;

  const submit = (payload: { optionId?: string; text?: string; approve?: boolean }) =>
    action.run(
      'submit',
      () =>
        rpc.call('answerInteraction', {
          captainId,
          threadId: interaction.threadId,
          interactionId: interaction.interactionId,
          kind: interaction.kind,
          questionId: interaction.questionId,
          ...payload,
        }),
      {
        onSuccess: () => {
          setText('');
          onResolved?.();
        },
      },
    );

  const onFormSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!text.trim()) return;
    void submit({ text: text.trim() });
  };

  return (
    <div className="cap-decision-body">
      <div className="cap-decision-head">
        <span className="cap-decision-title cap-break">{interaction.title}</span>
        <button
          type="button"
          className="cap-link-inline"
          onClick={() => onOpenThread(interaction.threadId)}
        >
          {interaction.workTitle}
        </button>
      </div>
      {interaction.description && (
        interaction.kind === 'approval' ? (
          <pre className="cap-decision-pre">{interaction.description}</pre>
        ) : (
          <p className="cap-decision-summary cap-break">{interaction.description}</p>
        )
      )}
      <div className="cap-decision-actions">
        {interaction.kind === 'approval' ? (
          <>
            <button
              type="button"
              className="cap-btn"
              data-variant="primary"
              disabled={busy}
              onClick={() => void submit({ approve: true })}
            >
              Approve once
            </button>
            <button
              type="button"
              className="cap-btn"
              data-variant="danger"
              disabled={busy}
              onClick={() => void submit({ approve: false })}
            >
              Deny
            </button>
          </>
        ) : (
          interaction.options.map(opt => (
            <button
              key={opt.id}
              type="button"
              className="cap-btn"
              data-variant="secondary"
              disabled={busy}
              title={opt.description ?? opt.label}
              onClick={() => void submit({ optionId: opt.id })}
            >
              {opt.label}
            </button>
          ))
        )}
      </div>
      {interaction.allowFreeText && interaction.kind !== 'approval' && (
        <form className="cap-inline-form" onSubmit={onFormSubmit}>
          <input
            type="text"
            className="cap-input"
            value={text}
            onChange={e => setText(e.target.value)}
            placeholder="Reply directly to crew thread…"
            aria-label={`Reply to ${interaction.workTitle}`}
          />
          <button type="submit" className="cap-btn" data-variant="primary" disabled={busy || !text.trim()}>
            Send
          </button>
        </form>
      )}
      {action.feedback && <p className="cap-alert" role="alert">{action.feedback.text}</p>}
    </div>
  );
}

/* ----------------------------- Composer Banner ---------------------------- */

function ComposerCaptainBanner({ threadId }: { threadId: string }) {
  const { bridge, rpc } = useBridge({ threadId });
  const navigate = useBbNavigate();
  const openBridge = useOpenBridge(bridge?.id ?? null);
  const items = useStableActionItems(bridge);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [folded, setFolded] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const workerAction = useAsyncAction();
  const bannerRef = useRef<HTMLElement>(null);
  const confirm = useConfirmAction();

  // Keep selectedKey valid when active item disappears
  const idx = items.length === 0 ? 0 : Math.max(0, items.findIndex(i => i.key === selectedKey));
  const active = items[idx] ?? items[0] ?? null;

  const setDraftFor = (key: string, value: string) => {
    setDrafts(prev => {
      if (!value) {
        const { [key]: _, ...rest } = prev;
        return rest;
      }
      return { ...prev, [key]: value };
    });
  };

  if (!bridge || bridge.demoted) return null;

  // On a crew thread: show a quiet Worker Bar (T3 Code CaptainWorkerBar pattern)
  if (bridge.viewerRole === 'crew' && bridge.viewerWorkKey) {
    const workKey = bridge.viewerWorkKey;
    const release = () => workerAction.run('release', () => rpc.call('releaseWork', { captainId: bridge.id, workKey }));

    return (
      <div className="cap-worker-bar-wrap">
        <div className="cap-worker-bar">
          <span className="cap-worker-bar-main">
            <Icon name="Compass" aria-hidden />
            <span className="cap-worker-bar-title">{bridge.title}</span>
            <span className="cap-muted cap-break">Runs this thread · {workKey}</span>
          </span>
          <span className="cap-worker-bar-actions">
            <button
              type="button"
              className="cap-btn"
              data-variant={confirm.armedKey === 'release' ? 'danger' : 'quiet'}
              disabled={workerAction.busyKey !== null}
              title="Stop Captain management and PR watch; keeps this thread intact."
              onClick={() => confirm.run('release', release)}
            >
              {workerAction.busyKey === 'release' ? 'Releasing…' : confirm.armedKey === 'release' ? 'Confirm release' : 'Release'}
            </button>
            <button
              type="button"
              className="cap-btn"
              data-variant="quiet"
              onClick={() => navigate.toThread(bridge.threadId)}
            >
              Open Captain
            </button>
          </span>
        </div>
        {workerAction.feedback && <p className="cap-alert" role="alert">{workerAction.feedback.text}</p>}
      </div>
    );
  }

  // On a Captain thread: ONLY render above composer when an actionable interruption needs the human (zero chrome clutter!)
  if (bridge.viewerRole !== 'captain' || !active) return null;

  const activeTitle = active.kind === 'decision' ? active.decision.title : active.interaction.title;

  const onBannerKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    const target = e.target;
    if (
      target instanceof HTMLElement
      && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)
    ) {
      return;
    }
    if (e.key === 'ArrowLeft' && idx > 0) {
      e.preventDefault();
      setSelectedKey(items[idx - 1]!.key);
    } else if (e.key === 'ArrowRight' && idx < items.length - 1) {
      e.preventDefault();
      setSelectedKey(items[idx + 1]!.key);
    }
  };

  const handleResolved = () => {
    setDraftFor(active.key, '');
    const nextItem = items[idx + 1] ?? items[idx - 1] ?? null;
    if (nextItem) {
      setSelectedKey(nextItem.key);
      requestAnimationFrame(() => bannerRef.current?.focus());
    } else {
      setSelectedKey(null);
      requestAnimationFrame(() => {
        const composer = document.querySelector<HTMLElement>('textarea, [contenteditable="true"]');
        composer?.focus();
      });
    }
  };

  return (
    <section
      ref={bannerRef}
      tabIndex={-1}
      className="cap-needs-banner"
      aria-label="Captain needs you"
      onKeyDown={onBannerKeyDown}
    >
      <span className="cap-sr-only" aria-live="polite">
        {items.length > 1 ? `Request ${idx + 1} of ${items.length}: ${activeTitle}` : `Request: ${activeTitle}`}
      </span>
      <header className="cap-needs-head">
        <span className="cap-needs-badge">
          <span className="cap-dot-warn" aria-hidden="true" />
          Needs you
        </span>
        {items.length > 1 && (
          <span className="cap-pager">
            <button
              type="button"
              className="cap-icon-btn"
              aria-label="Previous request"
              disabled={idx === 0}
              onClick={() => setSelectedKey(items[idx - 1]!.key)}
            >
              ‹
            </button>
            <span>
              {idx + 1} of {items.length}
            </span>
            <button
              type="button"
              className="cap-icon-btn"
              aria-label="Next request"
              disabled={idx >= items.length - 1}
              onClick={() => setSelectedKey(items[idx + 1]!.key)}
            >
              ›
            </button>
          </span>
        )}
        <button type="button" className="cap-btn cap-btn-xs" data-variant="quiet" onClick={() => openBridge()}>
          Bridge
        </button>
        <button
          type="button"
          className="cap-icon-btn"
          aria-expanded={!folded}
          aria-label={folded ? 'Expand request' : 'Collapse request'}
          onClick={() => setFolded(f => !f)}
        >
          {folded ? '▴' : '▾'}
        </button>
      </header>
      {!folded && (
        <div className="cap-needs-scroll">
          {active.kind === 'decision' ? (
            <DecisionCardBody
              key={active.key}
              captainId={bridge.id}
              decision={active.decision}
              rpc={rpc}
              draft={drafts[active.key] ?? ''}
              onDraftChange={v => setDraftFor(active.key, v)}
              onResolved={handleResolved}
            />
          ) : (
            <RelayedInteractionBody
              key={active.key}
              captainId={bridge.id}
              interaction={active.interaction}
              rpc={rpc}
              draft={drafts[active.key] ?? ''}
              onDraftChange={v => setDraftFor(active.key, v)}
              onResolved={handleResolved}
              onOpenThread={id => navigate.toThread(id)}
            />
          )}
        </div>
      )}
    </section>
  );
}

function ComposerBannerSlot() {
  const { scope } = useComposer();
  return scope.kind === 'thread' ? <ComposerCaptainBanner threadId={scope.threadId} /> : null;
}

/* ------------------------------ Header Chip ------------------------------- */

function CaptainHeaderChip({ threadId }: { threadId: string }) {
  const { bridge } = useBridge({ threadId });
  const openBridge = useOpenBridge(bridge?.id ?? null);
  const navigate = useBbNavigate();

  if (!bridge || bridge.demoted) return null;

  if (bridge.viewerRole === 'crew') {
    return (
      <Chip
        icon={<Icon name="Compass" />}
        aria-label={`Crew thread managed by Captain ${bridge.title}`}
        title={`Managed by Captain ${bridge.title} (${bridge.viewerWorkKey ?? 'crew'})`}
        onClick={() => navigate.toThread(bridge.threadId)}
      >
        <ChipValue>Crew</ChipValue>
      </Chip>
    );
  }

  return (
    <Chip
      icon={<Icon name="Compass" />}
      tone={bridge.needsYouCount > 0 ? 'warn' : undefined}
      aria-label={`Captain ${bridge.title} · ${summariseBridge(bridge)}`}
      title={bridge.statusLine ? `${bridge.title}: ${bridge.statusLine}` : summariseBridge(bridge)}
      onClick={() => openBridge()}
    >
      <ChipValue>Captain</ChipValue>
      {bridge.needsYouCount > 0 && <ChipDot tone="warn">{bridge.needsYouCount}</ChipDot>}
    </Chip>
  );
}

/* ------------------------------ Bridge Panel ------------------------------ */

function CrewRow({
  item,
  hideModel,
  now,
  onSelect,
}: {
  item: WorkItemView;
  hideModel: boolean;
  now: number;
  onSelect: () => void;
}) {
  return (
    <li className="cap-crew-item" data-standing={item.standing}>
      <button type="button" className="cap-crew-row" onClick={onSelect}>
        <StatusMark standing={item.standing} />
        <span className="cap-crew-body">
          <span className="cap-crew-top">
            <span className="cap-crew-title">{item.title}</span>
          </span>
          <span className="cap-crew-meta">
            <span className="cap-mono cap-break">{item.key}</span>
            {item.isolation === 'worktree' && <span className="cap-muted">· worktree</span>}
            <RuntimeBadge item={item} hideModel={hideModel} />
            {item.quietMs !== null && (
              <span className="cap-quiet">· quiet {Math.round(item.quietMs / 60_000)}m</span>
            )}
            <span className="cap-time">{age(item.updatedAt, now)}</span>
          </span>
          {(item.lastError || item.lastSummary) && (
            <span className="cap-crew-sub cap-break">{item.lastError ?? item.lastSummary}</span>
          )}
        </span>
      </button>
      {item.prUrl && item.prNumber && (
        <div className="cap-crew-aside">
          <PrPill item={item} />
        </div>
      )}
    </li>
  );
}

function CrewBucket({
  label,
  items,
  tone,
  collapsible,
  defaultOpen,
  hideModel,
  now,
  onSelect,
}: {
  label: string;
  items: readonly WorkItemView[];
  tone?: 'warn';
  collapsible?: boolean;
  defaultOpen?: boolean;
  hideModel: boolean;
  now: number;
  onSelect: (workKey: string) => void;
}) {
  if (items.length === 0) return null;
  const list = (
    <ul className="cap-crew-list">
      {items.map(item => (
        <CrewRow
          key={item.key}
          item={item}
          hideModel={hideModel}
          now={now}
          onSelect={() => onSelect(item.key)}
        />
      ))}
    </ul>
  );
  if (collapsible) {
    return (
      <details className="cap-bucket" open={defaultOpen}>
        <summary className="cap-bucket-label" data-tone={tone}>
          {label} · {items.length}
        </summary>
        {list}
      </details>
    );
  }
  return (
    <div className="cap-bucket">
      <div className="cap-bucket-label" data-tone={tone}>
        {label} · {items.length}
      </div>
      {list}
    </div>
  );
}

function CrewInspector({
  bridge,
  item,
  rpc,
  onBack,
}: {
  bridge: CaptainBridgeView;
  item: WorkItemView;
  rpc: ReturnType<typeof useBridge>['rpc'];
  onBack: () => void;
}) {
  const navigate = useBbNavigate();
  const action = useAsyncAction();
  const confirm = useConfirmAction();
  const busy = action.busyKey;
  const notice = action.feedback?.text ?? null;
  const act = (key: string, fn: () => Promise<{ ok: boolean; text: string }>) => action.run(key, fn);

  return (
    <div className="cap-inspector">
      <header className="cap-inspector-head">
        <button type="button" className="cap-btn cap-btn-xs" data-variant="quiet" onClick={onBack}>
          ← Crew
        </button>
        <StatusMark standing={item.standing} />
        <span className="cap-inspector-title">{item.title}</span>
        {item.threadId && (
          <button
            type="button"
            className="cap-link-inline"
            onClick={() => navigate.toThread(item.threadId!)}
          >
            Open thread ↗
          </button>
        )}
      </header>

      <div className="cap-inspector-meta">
        <div>
          <span className="cap-details-label">Done when</span>
          <p className="cap-inspector-text cap-break">{item.doneWhen}</p>
        </div>
        {item.proof && (
          <div>
            <span className="cap-details-label">Proof</span>
            <Markdown content={item.proof} className="cap-markdown" />
          </div>
        )}
        <div className="cap-inspector-controls">
          <PrPill item={item} />
          {item.workState !== 'settled' && (
            <button
              type="button"
              className="cap-btn cap-btn-xs"
              data-variant="secondary"
              disabled={busy !== null}
              aria-label={`Mark ${item.title} resolved`}
              onClick={() =>
                void act('settle', () =>
                  rpc.call('settleWork', { captainId: bridge.id, workKey: item.key, standing: 'resolved' }),
                )
              }
            >
              {busy === 'settle' ? 'Saving…' : 'Mark resolved'}
            </button>
          )}
          {item.threadState === 'active' && (
            <button
              type="button"
              className="cap-btn cap-btn-xs"
              data-variant={confirm.armedKey === 'stop' ? 'danger' : 'quiet'}
              disabled={busy !== null}
              aria-label={`Stop active thread for ${item.title}`}
              title="Stops the active crew turn immediately."
              onClick={() =>
                confirm.run('stop', () =>
                  act('stop', () => rpc.call('stopWork', { captainId: bridge.id, workKey: item.key })),
                )
              }
            >
              {busy === 'stop' ? 'Stopping…' : confirm.armedKey === 'stop' ? 'Confirm stop' : 'Stop'}
            </button>
          )}
          <button
            type="button"
            className="cap-btn cap-btn-xs"
            data-variant={confirm.armedKey === 'release' ? 'danger' : 'quiet'}
            disabled={busy !== null}
            aria-label={`Release ${item.title} back to ordinary threads`}
            title="Removes this work item from Captain management and stops its PR watch. The thread stays intact."
            onClick={() =>
              confirm.run('release', () =>
                act('release', () => rpc.call('releaseWork', { captainId: bridge.id, workKey: item.key })),
              )
            }
          >
            {busy === 'release' ? 'Releasing…' : confirm.armedKey === 'release' ? 'Confirm release' : 'Release'}
          </button>
        </div>
        {notice && <p className="cap-alert" role="alert">{notice}</p>}
      </div>

      {item.threadId ? (
        <div className="cap-inspector-chat">
          <ThreadChat threadId={item.threadId} variant="compact" />
        </div>
      ) : (
        <p className="cap-empty">No live thread attached to this work item.</p>
      )}
    </div>
  );
}

function GoalCard({
  captainId,
  goal,
  rpc,
  onFeedback,
}: {
  captainId: string;
  goal: GoalView;
  rpc: ReturnType<typeof useBridge>['rpc'];
  onFeedback: (msg: string, isError?: boolean) => void;
}) {
  const ratio = metricProgressRatio(goal);
  const [busy, setBusy] = useState(false);
  const [measureOpen, setMeasureOpen] = useState(false);
  const [measureVal, setMeasureVal] = useState(goal.currentValue !== null ? String(goal.currentValue) : '');

  const runGoalOp = async (
    op: 'pause' | 'resume' | 'close' | 'measure',
    currentValue?: number,
  ) => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await rpc.call('goalAction', {
        captainId,
        op,
        goalKey: goal.key,
        ...(currentValue !== undefined ? { currentValue } : {}),
      });
      onFeedback(res.text, !res.ok);
      if (res.ok && op === 'measure') setMeasureOpen(false);
    } catch (err) {
      onFeedback(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <li className="cap-goal-card" data-status={goal.status}>
      <div className="cap-goal-head">
        <span className="cap-goal-title cap-break">{goal.title}</span>
        <span className="cap-tag">{goal.status}</span>
      </div>
      {goal.kind === 'metric' && (
        <div className="cap-goal-metric">
          <span className="cap-tabular">
            {goal.currentValue ?? '-'} / {goal.targetValue ?? '-'}
            {goal.unit ?? ''}
          </span>
          {ratio !== null && (
            <div className="cap-progress">
              <div className="cap-progress-fill" style={{ width: `${Math.round(ratio * 100)}%` }} />
            </div>
          )}
          {goal.guardrailLabel && (
            <span className="cap-tag" data-tone={goal.guardrailBreached ? 'danger' : 'ok'}>
              {goal.guardrailLabel}: {goal.guardrailValue ?? '-'}
            </span>
          )}
        </div>
      )}
      <p className="cap-muted cap-break">{goal.doneWhen}</p>
      {goal.constraints && <p className="cap-follows cap-break">Constraints: {goal.constraints}</p>}

      {goal.status !== 'closed' && (
        <div className="cap-goal-actions">
          {goal.kind === 'metric' && (
            <button
              type="button"
              className="cap-btn cap-btn-xs"
              data-variant="quiet"
              disabled={busy}
              aria-label={`Record measurement for goal ${goal.title}`}
              onClick={() => setMeasureOpen(v => !v)}
            >
              Measure
            </button>
          )}
          {goal.status === 'active' ? (
            <button
              type="button"
              className="cap-btn cap-btn-xs"
              data-variant="quiet"
              disabled={busy}
              aria-label={`Pause goal ${goal.title}`}
              onClick={() => void runGoalOp('pause')}
            >
              Pause
            </button>
          ) : (
            <button
              type="button"
              className="cap-btn cap-btn-xs"
              data-variant="quiet"
              disabled={busy}
              aria-label={`Resume goal ${goal.title}`}
              onClick={() => void runGoalOp('resume')}
            >
              Resume
            </button>
          )}
          <button
            type="button"
            className="cap-btn cap-btn-xs"
            data-variant="quiet"
            disabled={busy}
            aria-label={`Close goal ${goal.title}`}
            onClick={() => void runGoalOp('close')}
          >
            Close
          </button>
        </div>
      )}

      {measureOpen && (
        <form
          className="cap-inline-form"
          onSubmit={e => {
            e.preventDefault();
            const parsed = Number(measureVal);
            if (!Number.isFinite(parsed)) {
              onFeedback('Enter a valid number.', true);
              return;
            }
            void runGoalOp('measure', parsed);
          }}
        >
          <input
            type="number"
            step="any"
            className="cap-input"
            value={measureVal}
            onChange={e => setMeasureVal(e.target.value)}
            placeholder={`Current value${goal.unit ? ` (${goal.unit})` : ''}`}
            aria-label={`New value for ${goal.title}`}
          />
          <button type="submit" className="cap-btn cap-btn-xs" data-variant="primary" disabled={busy}>
            Save
          </button>
        </form>
      )}
    </li>
  );
}

function RulesAndGoalsPane({
  bridge,
  rpc,
}: {
  bridge: CaptainBridgeView;
  rpc: ReturnType<typeof useBridge>['rpc'];
}) {
  const [rulesCaptain, setRulesCaptain] = useState(bridge.rulesCaptain);
  const [rulesCrew, setRulesCrew] = useState(bridge.rulesCrew);
  const [rulesBaseRev, setRulesBaseRev] = useState(bridge.rulesRevision);
  const [rulesDirty, setRulesDirty] = useState(false);

  const [memory, setMemory] = useState(bridge.memory);
  const [memoryBaseRev, setMemoryBaseRev] = useState(bridge.memoryRevision);
  const [memoryDirty, setMemoryDirty] = useState(false);

  const action = useAsyncAction();
  const savingRules = action.busyKey === 'rules';
  const savingMemory = action.busyKey === 'memory';
  const creatingGoal = action.busyKey === 'goal';
  const feedback = action.feedback;
  const setFeedback = action.setFeedback;

  // New goal form state
  const [newGoalOpen, setNewGoalOpen] = useState(false);
  const [goalKind, setGoalKind] = useState<'outcome' | 'metric'>('outcome');
  const [goalKey, setGoalKey] = useState('');
  const [goalTitle, setGoalTitle] = useState('');
  const [goalDoneWhen, setGoalDoneWhen] = useState('');
  const [goalBaseline, setGoalBaseline] = useState('');
  const [goalTarget, setGoalTarget] = useState('');
  const [goalUnit, setGoalUnit] = useState('');

  // Sync from server ONLY when local draft is clean - never clobber unsaved edits!
  useEffect(() => {
    if (!rulesDirty) {
      setRulesCaptain(bridge.rulesCaptain);
      setRulesCrew(bridge.rulesCrew);
      setRulesBaseRev(bridge.rulesRevision);
    }
  }, [bridge.rulesRevision, bridge.rulesCaptain, bridge.rulesCrew, rulesDirty]);

  useEffect(() => {
    if (!memoryDirty) {
      setMemory(bridge.memory);
      setMemoryBaseRev(bridge.memoryRevision);
    }
  }, [bridge.memoryRevision, bridge.memory, memoryDirty]);

  const rulesStale = rulesDirty && bridge.rulesRevision !== rulesBaseRev;
  const memoryStale = memoryDirty && bridge.memoryRevision !== memoryBaseRev;

  const saveRules = () =>
    action.run(
      'rules',
      () =>
        rpc.call('saveRules', {
          captainId: bridge.id,
          expectedRevision: rulesBaseRev,
          rulesCaptain,
          rulesCrew,
        }),
      { showSuccess: true, onSuccess: () => setRulesDirty(false) },
    );

  const saveMemory = () =>
    action.run(
      'memory',
      () =>
        rpc.call('saveMemory', {
          captainId: bridge.id,
          expectedRevision: memoryBaseRev,
          memory,
        }),
      { showSuccess: true, onSuccess: () => setMemoryDirty(false) },
    );

  const createGoal = (e: FormEvent) => {
    e.preventDefault();
    const trimmedKey = goalKey.trim() || goalTitle.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 32);
    if (!trimmedKey || !goalTitle.trim() || !goalDoneWhen.trim()) {
      setFeedback({ text: 'Goal title and doneWhen are required.', isError: true });
      return;
    }
    const baselineNum = goalBaseline.trim() ? Number(goalBaseline) : undefined;
    const targetNum = goalTarget.trim() ? Number(goalTarget) : undefined;
    void action.run(
      'goal',
      () =>
        rpc.call('goalAction', {
          captainId: bridge.id,
          op: 'create',
          goalKey: trimmedKey,
          goalKind,
          title: goalTitle.trim(),
          doneWhen: goalDoneWhen.trim(),
          ...(goalKind === 'metric' && baselineNum !== undefined && Number.isFinite(baselineNum) ? { baseline: baselineNum } : {}),
          ...(goalKind === 'metric' && targetNum !== undefined && Number.isFinite(targetNum) ? { targetValue: targetNum } : {}),
          ...(goalKind === 'metric' && goalUnit.trim() ? { unit: goalUnit.trim() } : {}),
        }),
      {
        showSuccess: true,
        onSuccess: () => {
          setGoalKey('');
          setGoalTitle('');
          setGoalDoneWhen('');
          setGoalBaseline('');
          setGoalTarget('');
          setGoalUnit('');
          setNewGoalOpen(false);
        },
      },
    );
  };

  return (
    <div className="cap-scroll cap-settings-pane">
      {feedback && (
        <p className={feedback.isError ? 'cap-alert' : 'cap-status-note'} role={feedback.isError ? 'alert' : 'status'}>
          {feedback.text}
        </p>
      )}

      <section className="cap-section">
        <div className="cap-section-head">
          <h4 className="cap-section-title">Goals ({bridge.goals.length})</h4>
          <button
            type="button"
            className="cap-btn cap-btn-xs"
            data-variant="quiet"
            onClick={() => setNewGoalOpen(v => !v)}
          >
            {newGoalOpen ? 'Cancel' : '+ New goal'}
          </button>
        </div>

        {newGoalOpen && (
          <form className="cap-form-card" onSubmit={createGoal}>
            <div className="cap-form-row">
              <button
                type="button"
                className="cap-btn cap-btn-xs"
                data-variant={goalKind === 'outcome' ? 'primary' : 'secondary'}
                onClick={() => setGoalKind('outcome')}
              >
                Outcome
              </button>
              <button
                type="button"
                className="cap-btn cap-btn-xs"
                data-variant={goalKind === 'metric' ? 'primary' : 'secondary'}
                onClick={() => setGoalKind('metric')}
              >
                Metric
              </button>
            </div>
            <input
              type="text"
              className="cap-input"
              value={goalTitle}
              onChange={e => setGoalTitle(e.target.value)}
              placeholder="Goal title (e.g. Raise checkout conversion)"
              aria-label="Goal title"
            />
            <input
              type="text"
              className="cap-input"
              value={goalDoneWhen}
              onChange={e => setGoalDoneWhen(e.target.value)}
              placeholder="Done when (acceptance criteria)"
              aria-label="Goal acceptance criteria"
            />
            {goalKind === 'metric' && (
              <div className="cap-form-row">
                <input
                  type="number"
                  step="any"
                  className="cap-input"
                  value={goalBaseline}
                  onChange={e => setGoalBaseline(e.target.value)}
                  placeholder="Baseline"
                  aria-label="Baseline"
                />
                <input
                  type="number"
                  step="any"
                  className="cap-input"
                  value={goalTarget}
                  onChange={e => setGoalTarget(e.target.value)}
                  placeholder="Target"
                  aria-label="Target"
                />
                <input
                  type="text"
                  className="cap-input"
                  value={goalUnit}
                  onChange={e => setGoalUnit(e.target.value)}
                  placeholder="Unit (%, ms)"
                  aria-label="Unit"
                />
              </div>
            )}
            <input
              type="text"
              className="cap-input"
              value={goalKey}
              onChange={e => setGoalKey(e.target.value)}
              placeholder="Optional key (auto-generated from title)"
              aria-label="Goal key"
            />
            <button type="submit" className="cap-btn cap-btn-xs" data-variant="primary" disabled={creatingGoal}>
              {creatingGoal ? 'Creating…' : 'Create goal'}
            </button>
          </form>
        )}

        {bridge.goals.length === 0 ? (
          <p className="cap-muted">No goals yet. Add one here or ask the Captain in chat.</p>
        ) : (
          <ul className="cap-goal-list">
            {bridge.goals.map(g => (
              <GoalCard
                key={g.id}
                captainId={bridge.id}
                goal={g}
                rpc={rpc}
                onFeedback={(text, isError = false) => setFeedback({ text, isError })}
              />
            ))}
          </ul>
        )}
      </section>

      <section className="cap-section">
        <div className="cap-section-head">
          <h4 className="cap-section-title">CAPTAIN.md &amp; CREW.md (rev {bridge.rulesRevision})</h4>
          <button
            type="button"
            className="cap-btn cap-btn-xs"
            data-variant="primary"
            disabled={savingRules || !rulesDirty}
            onClick={() => void saveRules()}
          >
            {savingRules ? 'Saving…' : 'Save rules'}
          </button>
        </div>
        {rulesStale && (
          <div className="cap-conflict-bar" role="status">
            <span>Updated remotely to rev {bridge.rulesRevision}. Your draft is preserved.</span>
            <button
              type="button"
              className="cap-btn cap-btn-xs"
              data-variant="secondary"
              onClick={() => {
                setRulesCaptain(bridge.rulesCaptain);
                setRulesCrew(bridge.rulesCrew);
                setRulesBaseRev(bridge.rulesRevision);
                setRulesDirty(false);
              }}
            >
              Reload
            </button>
          </div>
        )}
        <label className="cap-field">
          <span className="cap-details-label">CAPTAIN.md (Captain only)</span>
          <textarea
            className="cap-textarea"
            rows={6}
            value={rulesCaptain}
            onChange={e => {
              setRulesCaptain(e.target.value);
              setRulesDirty(true);
            }}
          />
        </label>
        <label className="cap-field">
          <span className="cap-details-label">CREW.md (every crew thread)</span>
          <textarea
            className="cap-textarea"
            rows={5}
            value={rulesCrew}
            onChange={e => {
              setRulesCrew(e.target.value);
              setRulesDirty(true);
            }}
          />
        </label>
      </section>

      <section className="cap-section">
        <div className="cap-section-head">
          <h4 className="cap-section-title">
            Shared Memory ({memory.length} / {bridge.memoryMaxChars})
          </h4>
          <button
            type="button"
            className="cap-btn cap-btn-xs"
            data-variant="secondary"
            disabled={savingMemory || !memoryDirty}
            onClick={() => void saveMemory()}
          >
            {savingMemory ? 'Saving…' : 'Save memory'}
          </button>
        </div>
        {memoryStale && (
          <div className="cap-conflict-bar" role="status">
            <span>Memory updated remotely to rev {bridge.memoryRevision}. Your draft is preserved.</span>
            <button
              type="button"
              className="cap-btn cap-btn-xs"
              data-variant="secondary"
              onClick={() => {
                setMemory(bridge.memory);
                setMemoryBaseRev(bridge.memoryRevision);
                setMemoryDirty(false);
              }}
            >
              Reload
            </button>
          </div>
        )}
        <textarea
          className="cap-textarea"
          rows={6}
          value={memory}
          onChange={e => {
            setMemory(e.target.value);
            setMemoryDirty(true);
          }}
          placeholder="Durable project facts, decisions, and pitfalls (never overrides rules)."
        />
      </section>

      <section className="cap-section">
        <details className="cap-details">
          <summary>Recent bridge events ({bridge.recentEvents.length})</summary>
          <ul className="cap-event-list">
            {bridge.recentEvents.map(ev => (
              <li key={ev.seq} className="cap-event-row">
                <span className="cap-mono">#{ev.seq}</span>
                <span className="cap-break">{ev.summary}</span>
              </li>
            ))}
          </ul>
        </details>
      </section>
    </div>
  );
}

function DecisionHistory({
  decisions,
  effects,
  now,
}: {
  decisions: readonly DecisionView[];
  effects: readonly EffectView[];
  now: number;
}) {
  const closed = decisions.filter(d => d.status !== 'open');
  if (closed.length === 0) return null;

  const effectsByDecision = new Map<string, EffectView[]>();
  for (const eff of effects) {
    if (!eff.decisionId) continue;
    const list = effectsByDecision.get(eff.decisionId) ?? [];
    list.push(eff);
    effectsByDecision.set(eff.decisionId, list);
  }

  return (
    <section className="cap-section">
      <details className="cap-details">
        <summary>Decision history ({closed.length})</summary>
        <ul className="cap-history-list">
          {closed.map(d => {
            const chosen = d.options.find(o => o.id === d.answeredOptionId);
            const linkedEffects = effectsByDecision.get(d.id) ?? [];
            return (
              <li key={d.id} className="cap-history-row">
                <div className="cap-history-top">
                  <span className="cap-history-title">{d.title}</span>
                  <span className="cap-tag" data-tone={d.status === 'answered' ? 'ok' : undefined}>
                    {d.status}
                  </span>
                  <span className="cap-time">{age(d.answeredAt ?? d.updatedAt, now)}</span>
                </div>
                {chosen && <div className="cap-muted">Chose: {chosen.label}</div>}
                {d.answeredNote && <div className="cap-muted cap-break">Note: {d.answeredNote}</div>}
                {linkedEffects.map(eff => (
                  <div key={eff.id} className="cap-history-effect">
                    <span
                      className="cap-tag"
                      data-tone={
                        eff.state === 'succeeded' ? 'ok' : eff.state === 'failed' || eff.state === 'unknown' ? 'danger' : undefined
                      }
                    >
                      {eff.kind}: {eff.state}
                    </span>
                    {eff.error && <span className="cap-alert cap-break">{eff.error}</span>}
                  </div>
                ))}
              </li>
            );
          })}
        </ul>
      </details>
    </section>
  );
}

function BridgePanel({ threadId, params }: { threadId: string; params?: unknown }) {
  const paramRecord = typeof params === 'object' && params !== null ? params : null;
  const reqCaptainId = paramRecord && 'captainId' in paramRecord ? paramRecord.captainId : undefined;
  const reqWorkKey = paramRecord && 'workKey' in paramRecord ? paramRecord.workKey : undefined;
  const source: Source =
    typeof reqCaptainId === 'string' && captainIdPattern.test(reqCaptainId)
      ? { captainId: reqCaptainId, viewerThreadId: threadId }
      : { threadId };

  const { bridge, error, rpc, reload } = useBridge(source);
  const navigate = useBbNavigate();
  const now = useNow();
  const actionItems = useStableActionItems(bridge);
  const confirm = useConfirmAction();

  const [tab, setTab] = useState<'bridge' | 'settings'>('bridge');
  const [selectedWorkKey, setSelectedWorkKey] = useState<string | null>(
    typeof reqWorkKey === 'string' ? reqWorkKey : null,
  );
  const [query, setQuery] = useState('');
  const panelAction = useAsyncAction();
  const promoting = panelAction.busyKey === 'promote';
  const pollingPrs = panelAction.busyKey === 'poll';
  const demoting = panelAction.busyKey === 'demote';
  const adopting = panelAction.busyKey === 'adopt';
  const toolbarNote = panelAction.feedback;

  const [adoptOpen, setAdoptOpen] = useState(false);
  const [adoptThreadId, setAdoptThreadId] = useState('');
  const [dismissedEffects, setDismissedEffects] = useState<string[]>([]);

  const bridgeTabRef = useRef<HTMLButtonElement>(null);
  const settingsTabRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (typeof reqWorkKey === 'string') setSelectedWorkKey(reqWorkKey);
  }, [reqWorkKey]);

  if (error) {
    return (
      <div className="cap-empty" role="alert">
        <p>Could not load Captain Bridge: {error}</p>
        <button type="button" className="cap-btn cap-btn-xs" data-variant="secondary" onClick={reload}>
          Retry
        </button>
      </div>
    );
  }
  if (bridge === undefined) return <p className="cap-empty">Loading Captain Bridge…</p>;

  if (bridge === null || bridge.demoted) {
    const handlePromote = () => panelAction.run('promote', () => rpc.call('promote', { threadId }));

    return (
      <section className="cap-panel cap-empty-state" aria-label="Captain Bridge">
        <Icon name="Compass" className="cap-empty-icon" aria-hidden />
        <h3 className="cap-empty-title">Promote this thread to a Captain</h3>
        <p className="cap-muted">
          A Captain stays long-lived, dispatches isolated worktree crew threads, tracks a durable work ledger, and
          surfaces only real decisions here.
        </p>
        <button
          type="button"
          className="cap-btn"
          data-variant="primary"
          disabled={promoting}
          onClick={() => void handlePromote()}
        >
          {promoting ? 'Promoting…' : 'Promote to Captain'}
        </button>
        {panelAction.feedback?.isError && <p className="cap-alert" role="alert">{panelAction.feedback.text}</p>}
      </section>
    );
  }

  const inspected = selectedWorkKey ? bridge.items.find(i => i.key === selectedWorkKey) ?? null : null;
  const q = query.trim().toLowerCase();
  const filtered = q
    ? bridge.items.filter(i => i.title.toLowerCase().includes(q) || i.key.toLowerCase().includes(q))
    : bridge.items;

  const attention = filtered.filter(i => i.bucket === 'attention');
  const inProgress = filtered.filter(i => i.bucket === 'in_progress');
  const done = filtered.filter(i => i.bucket === 'done');
  const failedEffects = bridge.recentEffects
    .filter(e => (e.state === 'failed' || e.state === 'unknown') && !dismissedEffects.includes(e.id))
    .slice(0, 3);

  const handlePollPrs = () => panelAction.run('poll', () => rpc.call('pollPrs', {}), { showSuccess: true });
  const handleDemote = () => panelAction.run('demote', () => rpc.call('demote', { captainId: bridge.id }));
  const handleAdopt = (e: FormEvent) => {
    e.preventDefault();
    const target = adoptThreadId.trim();
    if (!target) return;
    void panelAction.run('adopt', () => rpc.call('adoptThread', { captainId: bridge.id, threadId: target }), {
      showSuccess: true,
      onSuccess: () => {
        setAdoptThreadId('');
        setAdoptOpen(false);
      },
    });
  };

  const onTabKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      const next = tab === 'bridge' ? 'settings' : 'bridge';
      setTab(next);
      setSelectedWorkKey(null);
      (next === 'bridge' ? bridgeTabRef : settingsTabRef).current?.focus();
    }
  };

  return (
    <section className="cap-panel" aria-label="Captain Bridge">
      <header className="cap-panel-head">
        <div className="cap-panel-title-row">
          <span className="cap-panel-title">{bridge.title}</span>
          {bridge.sharedModel && <span className="cap-tag">{bridge.sharedModel}</span>}
          <span className="cap-muted cap-tabular">
            {bridge.liveCrewCount}/{bridge.maxCrew} crew
          </span>
        </div>
        {bridge.statusLine && <p className="cap-status-line cap-break">{bridge.statusLine}</p>}
        <div className="cap-tabs-bar">
          <div className="cap-tabs" role="tablist" aria-label="Captain views" onKeyDown={onTabKeyDown}>
            <button
              ref={bridgeTabRef}
              type="button"
              role="tab"
              aria-selected={tab === 'bridge'}
              tabIndex={tab === 'bridge' ? 0 : -1}
              className="cap-tab"
              onClick={() => {
                setTab('bridge');
                setSelectedWorkKey(null);
              }}
            >
              Bridge
              {bridge.needsYouCount > 0 && <span className="cap-count" data-tone="warn">{bridge.needsYouCount}</span>}
            </button>
            <button
              ref={settingsTabRef}
              type="button"
              role="tab"
              aria-selected={tab === 'settings'}
              tabIndex={tab === 'settings' ? 0 : -1}
              className="cap-tab"
              onClick={() => {
                setTab('settings');
                setSelectedWorkKey(null);
              }}
            >
              Goals &amp; Rules
            </button>
          </div>
          <div className="cap-tabs-actions">
            <button
              type="button"
              className="cap-btn cap-btn-xs"
              data-variant="quiet"
              disabled={pollingPrs}
              title="Check watched GitHub PRs now"
              onClick={() => void handlePollPrs()}
            >
              {pollingPrs ? 'Polling…' : 'Poll PRs'}
            </button>
            <button
              type="button"
              className="cap-btn cap-btn-xs"
              data-variant={confirm.armedKey === 'demote' ? 'danger' : 'quiet'}
              disabled={demoting}
              aria-label={confirm.armedKey === 'demote' ? 'Confirm demote Captain' : 'Demote Captain'}
              title="Turn back into an ordinary thread and pause PR polling. Crew threads remain intact."
              onClick={() => confirm.run('demote', handleDemote)}
            >
              {demoting ? 'Demoting…' : confirm.armedKey === 'demote' ? 'Demote?' : 'Demote'}
            </button>
          </div>
        </div>
      </header>

      {toolbarNote && (
        <p
          className={toolbarNote.isError ? 'cap-toolbar-alert' : 'cap-toolbar-note'}
          role={toolbarNote.isError ? 'alert' : 'status'}
        >
          {toolbarNote.text}
        </p>
      )}

      {tab === 'settings' ? (
        <RulesAndGoalsPane bridge={bridge} rpc={rpc} />
      ) : inspected ? (
        <CrewInspector bridge={bridge} item={inspected} rpc={rpc} onBack={() => setSelectedWorkKey(null)} />
      ) : (
        <div className="cap-scroll">
          {bridge.interactionsError && (
            <section className="cap-section" aria-label="Pending request load error">
              <div className="cap-receipt-banner" role="alert">
                <span className="cap-break">{bridge.interactionsError}</span>
              </div>
            </section>
          )}

          {failedEffects.length > 0 && (
            <section className="cap-section" aria-label="Recent host action failures">
              <div className="cap-receipt-banner" role="alert">
                <div className="cap-section-head">
                  <span className="cap-details-label">Host action receipt</span>
                  <button
                    type="button"
                    className="cap-btn cap-btn-xs"
                    data-variant="quiet"
                    onClick={() => setDismissedEffects(prev => [...prev, ...failedEffects.map(e => e.id)])}
                  >
                    Dismiss
                  </button>
                </div>
                {failedEffects.map(eff => (
                  <div key={eff.id} className="cap-history-effect">
                    <span className="cap-tag" data-tone="danger">
                      {eff.kind}: {eff.state}
                    </span>
                    <span className="cap-break">{eff.error ?? 'Inspect before retrying.'}</span>
                  </div>
                ))}
              </div>
            </section>
          )}

          {actionItems.length > 0 && (
            <section className="cap-section">
              <h4 className="cap-section-title">Needs you ({actionItems.length})</h4>
              <div className="cap-card-stack">
                {actionItems.map(entry => (
                  <article key={entry.key} className="cap-card">
                    {entry.kind === 'decision' ? (
                      <DecisionCardBody
                        captainId={bridge.id}
                        decision={entry.decision}
                        rpc={rpc}
                        allowWithdraw
                      />
                    ) : (
                      <RelayedInteractionBody
                        captainId={bridge.id}
                        interaction={entry.interaction}
                        rpc={rpc}
                        onOpenThread={id => navigate.toThread(id)}
                      />
                    )}
                  </article>
                ))}
              </div>
            </section>
          )}

          <section className="cap-section">
            <div className="cap-section-head">
              <h4 className="cap-section-title">Crew ({bridge.items.length})</h4>
              <div className="cap-section-controls">
                {bridge.items.length >= 8 && (
                  <input
                    type="search"
                    className="cap-input cap-search"
                    value={query}
                    onChange={e => setQuery(e.target.value)}
                    placeholder="Filter crew…"
                    aria-label="Filter crew"
                  />
                )}
                <button
                  type="button"
                  className="cap-btn cap-btn-xs"
                  data-variant="quiet"
                  onClick={() => setAdoptOpen(v => !v)}
                >
                  {adoptOpen ? 'Cancel' : '+ Adopt'}
                </button>
              </div>
            </div>

            {adoptOpen && (
              <form className="cap-inline-form" onSubmit={handleAdopt}>
                <input
                  type="text"
                  className="cap-input"
                  value={adoptThreadId}
                  onChange={e => setAdoptThreadId(e.target.value)}
                  placeholder="Thread ID (e.g. thr_...)"
                  aria-label="Existing thread ID to adopt"
                />
                <button
                  type="submit"
                  className="cap-btn cap-btn-xs"
                  data-variant="primary"
                  disabled={adopting || !adoptThreadId.trim()}
                >
                  {adopting ? 'Adopting…' : 'Adopt'}
                </button>
              </form>
            )}

            {bridge.items.length === 0 ? (
              <p className="cap-muted">
                No crew dispatched yet. Give this Captain a goal in chat and it will dispatch isolated worktree threads
                here.
              </p>
            ) : (
              <>
                <CrewBucket
                  label="Needs attention"
                  items={attention}
                  tone="warn"
                  hideModel={bridge.sharedModel !== null}
                  now={now}
                  onSelect={setSelectedWorkKey}
                />
                <CrewBucket
                  label="In progress"
                  items={inProgress}
                  collapsible
                  defaultOpen
                  hideModel={bridge.sharedModel !== null}
                  now={now}
                  onSelect={setSelectedWorkKey}
                />
                <CrewBucket
                  label="Ready & done"
                  items={done}
                  collapsible
                  defaultOpen={inProgress.length === 0 && attention.length === 0}
                  hideModel={bridge.sharedModel !== null}
                  now={now}
                  onSelect={setSelectedWorkKey}
                />
              </>
            )}
          </section>

          <DecisionHistory decisions={bridge.decisions} effects={bridge.recentEffects} now={now} />
        </div>
      )}
    </section>
  );
}

/* ------------------------------- Chat Card ------------------------------- */

function ChatBridgeCard({ attributes, source }: { attributes: Readonly<Record<string, string>>; source: string }) {
  const id = attributes.id ?? '';
  if (!captainIdPattern.test(id)) return <code>{source}</code>;
  return <LoadedChatBridgeCard captainId={id} />;
}

function LoadedChatBridgeCard({ captainId }: { captainId: string }) {
  const { bridge } = useBridge({ captainId });
  const openBridge = useOpenBridge(captainId);
  if (!bridge) return null;
  return (
    <section className="cap-chat-card" aria-label="Captain bridge summary">
      <div className="cap-chat-card-left">
        <Icon name="Compass" aria-hidden />
        <span className="cap-panel-title">{bridge.title}</span>
        <span className="cap-muted cap-break">{bridge.statusLine ?? summariseBridge(bridge)}</span>
      </div>
      <button type="button" className="cap-btn cap-btn-xs" data-variant="secondary" onClick={() => openBridge()}>
        Open bridge →
      </button>
    </section>
  );
}

/* ----------------------------- Registration ----------------------------- */

export default definePluginApp(app => {
  app.slots.experimental_tab({
    ...bridgeTab,
    title: 'Captain',
    icon: 'Compass',
    layout: 'flush',
    component: BridgePanel,
  });

  app.slots.messageDirective({ id: bridgeDirective, component: ChatBridgeCard });

  registerThreadHeaderChip(app, {
    id: 'captain-chip',
    title: 'Captain',
    component: CaptainHeaderChip,
  });

  app.composer.customize({
    id: 'captains',
    scopes: ['thread'],
    banners: [{ id: 'needs-you', chrome: 'bare', component: ComposerBannerSlot }],
  });

  app.commands.register({
    id: 'toggle-bridge',
    title: 'Toggle Captain bridge',
    isAvailable: ({ threadId }) => threadId !== null,
    run: ({ panel }) => {
      panel.toggleTab({ tab: bridgeTab, title: 'Captain' });
    },
  });

  app.commands.register({
    id: 'promote-thread',
    title: 'Promote thread to Captain',
    isAvailable: ({ threadId }) => threadId !== null,
    run: ({ panel }) => {
      panel.openTab({ tab: bridgeTab, title: 'Captain' });
    },
  });
});
