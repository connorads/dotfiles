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
  summariseBridge,
  type CaptainBridgeView,
  type DecisionOptionView,
  type DecisionView,
  type EffectView,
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
  return opt.danger || opt.effectKind === 'merge_pr' || opt.effectKind === 'stop_work';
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

/** Two-click inline confirmation for destructive actions with 8-second auto-reset. */
function useConfirmAction(timeoutMs = 8_000) {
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

/** Phase-locks active status pulses to the document timeline. */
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
 * Slot-locked ordering for Needs-You items: existing items keep their slot while
 * newly arriving items append behind them so active reading never jumps.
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

function PrLink({ item }: { item: WorkItemView }) {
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
      className="cap-pr-link"
      data-tone={tone}
      aria-label={`Open PR #${item.prNumber} for ${item.title} (${item.prState}, checks ${item.prChecksStatus})`}
      title={`PR #${item.prNumber} · ${item.prState} · checks: ${item.prChecksStatus}`}
    >
      #{item.prNumber}
    </a>
  );
}

/* ----------------------------- Decision Cards ----------------------------- */

/** Quiet inline PR facts row rendered only when a PR is attached (zero nested boxes). */
function PrFactsLine({ facts }: { facts: NonNullable<DecisionView['changeFacts']> }) {
  if (!facts.prUrl) return null;
  const sha = facts.expectedHeadSha ?? facts.prHeadSha;
  const checksTone =
    facts.prChecksStatus === 'passing'
      ? 'ok'
      : facts.prChecksStatus === 'failing'
        ? 'danger'
        : facts.prChecksStatus === 'pending'
          ? 'warn'
          : 'muted';

  return (
    <div className="cap-pr-line" aria-label="Observed pull request status">
      <a href={facts.prUrl} target="_blank" rel="noreferrer" className="cap-pr-ref cap-break" title={facts.prUrl}>
        {facts.repo && facts.prNumber ? `${facts.repo} #${facts.prNumber}` : 'Pull request'}
      </a>
      {sha && (
        <span className="cap-mono" title={`Commit ${sha}`}>
          {sha.slice(0, 7)}
        </span>
      )}
      {!facts.shaMatches ? (
        <span className="cap-stat" data-tone="warn">
          <i aria-hidden="true" />
          Head moved{facts.prHeadSha ? ` (${facts.prHeadSha.slice(0, 7)})` : ''}
        </span>
      ) : facts.prState === 'merged' ? (
        <span className="cap-stat" data-tone="ok">
          <i aria-hidden="true" />
          Merged
        </span>
      ) : facts.prState === 'closed' ? (
        <span className="cap-stat" data-tone="danger">
          <i aria-hidden="true" />
          Closed
        </span>
      ) : (
        <>
          <span className="cap-stat" data-tone={checksTone}>
            <i aria-hidden="true" />
            Checks {facts.prChecksStatus}
          </span>
          {facts.prIsDraft && (
            <span className="cap-stat" data-tone="warn">
              <i aria-hidden="true" />
              Draft
            </span>
          )}
          {facts.prMergeable === 'conflicting' && (
            <span className="cap-stat" data-tone="danger">
              <i aria-hidden="true" />
              Conflicts
            </span>
          )}
          {facts.prMergeable === 'mergeable' && !facts.prIsDraft && facts.prChecksStatus === 'passing' && (
            <span className="cap-stat" data-tone="ok">
              <i aria-hidden="true" />
              Mergeable
            </span>
          )}
        </>
      )}
      {facts.prDiffUrl && (
        <a
          href={facts.prDiffUrl}
          target="_blank"
          rel="noreferrer"
          className="cap-pr-diff-link"
          title="Open live PR diff on GitHub"
        >
          Diff ↗
        </a>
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
  hideWorkTag,
}: {
  captainId: string;
  decision: DecisionView;
  rpc: ReturnType<typeof useBridge>['rpc'];
  draft?: string;
  onDraftChange?: (next: string) => void;
  onResolved?: () => void;
  allowWithdraw?: boolean;
  hideWorkTag?: boolean;
}) {
  const [localNote, setLocalNote] = useState('');
  const note = draft !== undefined ? draft : localNote;
  const setNote = onDraftChange ?? setLocalNote;

  const isRuleProposal = decision.options.some(o => o.effectKind === 'apply_rule');
  const [detailsOpen, setDetailsOpen] = useState(isRuleProposal);
  const [noteOpen, setNoteOpen] = useState(note.length > 0);
  const noteInputRef = useRef<HTMLInputElement>(null);

  const action = useAsyncAction();
  const confirm = useConfirmAction();

  useEffect(() => {
    if (note.length > 0) setNoteOpen(true);
  }, [note]);

  const hasDetails = Boolean(
    decision.proof || decision.risks || decision.changeFacts?.doneWhen || decision.recommendation,
  );

  const armedOption =
    decision.options.find(o => confirm.armedKey === `${decision.id}:${decision.revision}:${o.id}`) ?? null;
  const withdrawConfirmKey = `${decision.id}:${decision.revision}:withdraw`;
  const armedWithdraw = confirm.armedKey === withdrawConfirmKey;
  const mergeBlocked = Boolean(
    decision.changeFacts
    && (
      !decision.changeFacts.shaMatches
      || decision.changeFacts.prChecksStatus === 'failing'
      || decision.changeFacts.prIsDraft
      || decision.changeFacts.prMergeable === 'conflicting'
    ),
  );

  const executeOption = (optionId: string) =>
    action.run(
      optionId,
      () =>
        rpc.call('answerDecision', {
          captainId,
          decisionId: decision.id,
          expectedRevision: decision.revision,
          optionId,
          ...(noteOpen && note.trim() ? { note: note.trim() } : {}),
        }),
      {
        onSuccess: () => {
          setNote('');
          setNoteOpen(false);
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
          ...(noteOpen && note.trim() ? { reason: note.trim() } : {}),
        }),
      {
        onSuccess: () => {
          setNote('');
          setNoteOpen(false);
          onResolved?.();
        },
      },
    );

  const toggleNote = () => {
    if (noteOpen) {
      // Never leave hidden note text queued for silent submission.
      setNote('');
      setNoteOpen(false);
      return;
    }
    setNoteOpen(true);
    requestAnimationFrame(() => noteInputRef.current?.focus());
  };

  return (
    <div className="cap-decision-body">
      <div className="cap-decision-head">
        <span className="cap-decision-title cap-break">{decision.title}</span>
        {!hideWorkTag && decision.workKey && <span className="cap-meta-label cap-break">{decision.workKey}</span>}
        {decision.author === 'host' && <span className="cap-meta-label" data-tone="warn">System</span>}
        {decision.prUrl && !decision.changeFacts?.prUrl && (
          <a href={decision.prUrl} target="_blank" rel="noreferrer" className="cap-pr-diff-link" title={decision.prUrl}>
            PR ↗
          </a>
        )}
      </div>

      <p className="cap-decision-summary">{decision.summary}</p>

      {decision.changeFacts?.prUrl && <PrFactsLine facts={decision.changeFacts} />}

      {detailsOpen && hasDetails && (
        <div className="cap-drawer">
          {decision.proof && (
            <div className="cap-drawer-item">
              <div className="cap-drawer-label">{isRuleProposal ? 'Proposed instructions' : 'Worker report'}</div>
              <Markdown content={decision.proof} className="cap-markdown" />
            </div>
          )}
          {decision.risks && (
            <div className="cap-drawer-item">
              <div className="cap-drawer-label">Risks</div>
              <Markdown content={decision.risks} className="cap-markdown" />
            </div>
          )}
          {decision.changeFacts?.doneWhen && (
            <div className="cap-drawer-item">
              <div className="cap-drawer-label">Goal</div>
              <p className="cap-drawer-text cap-break">{decision.changeFacts.doneWhen}</p>
            </div>
          )}
          {decision.recommendation && (
            <div className="cap-drawer-item">
              <div className="cap-drawer-label">Recommendation</div>
              <p className="cap-drawer-text cap-break">{decision.recommendation}</p>
            </div>
          )}
        </div>
      )}

      {noteOpen && (
        <input
          ref={noteInputRef}
          type="text"
          className="cap-input"
          value={note}
          onChange={e => setNote(e.target.value)}
          placeholder="Add a note for the Captain…"
          aria-label={`Optional note for ${decision.title}`}
        />
      )}

      {armedOption || armedWithdraw ? (
        <div className="cap-decision-bar cap-confirm-bar" role="group" aria-label="Confirm action">
          <span className="cap-confirm-text cap-break">
            {armedOption ? (armedOption.effectSummary ?? armedOption.follows) : `Dismiss "${decision.title}"?`}
          </span>
          <div className="cap-decision-actions">
            <button
              type="button"
              className="cap-btn"
              data-variant="quiet"
              disabled={action.busyKey !== null}
              onClick={() => confirm.cancel()}
            >
              Cancel
            </button>
            <button
              type="button"
              className="cap-btn"
              data-variant="danger"
              disabled={action.busyKey !== null}
              onClick={() => {
                if (armedOption) {
                  confirm.cancel();
                  void executeOption(armedOption.id);
                } else {
                  confirm.cancel();
                  void executeWithdraw();
                }
              }}
            >
              {action.busyKey !== null
                ? 'Applying…'
                : armedOption
                  ? armedOption.label
                  : 'Dismiss'}
            </button>
          </div>
        </div>
      ) : (
        <div className="cap-decision-bar">
          <div className="cap-decision-actions">
            {decision.options.map(opt => {
              const needsConfirm = isDestructiveOption(opt);
              const confirmKey = `${decision.id}:${decision.revision}:${opt.id}`;
              const demoteMerge = opt.effectKind === 'merge_pr' && mergeBlocked;
              const variant = opt.recommended && !demoteMerge ? 'primary' : 'secondary';
              return (
                <button
                  key={opt.id}
                  type="button"
                  className="cap-btn"
                  data-variant={variant}
                  disabled={action.busyKey !== null}
                  title={opt.effectSummary ?? opt.follows}
                  aria-label={opt.label}
                  onClick={() => {
                    if (needsConfirm) {
                      confirm.run(confirmKey, () => executeOption(opt.id));
                    } else {
                      confirm.cancel();
                      void executeOption(opt.id);
                    }
                  }}
                >
                  {action.busyKey === opt.id ? 'Applying…' : opt.label}
                </button>
              );
            })}

            {allowWithdraw && (
              <button
                type="button"
                className="cap-btn cap-btn-xs"
                data-variant="quiet"
                disabled={action.busyKey !== null}
                aria-label={`Dismiss ${decision.title}`}
                onClick={() => confirm.run(withdrawConfirmKey, executeWithdraw)}
              >
                {action.busyKey === '__withdraw__' ? 'Dismissing…' : 'Dismiss'}
              </button>
            )}
          </div>

          <div className="cap-decision-aux">
            {hasDetails && (
              <button
                type="button"
                className="cap-ghost-link"
                aria-expanded={detailsOpen}
                onClick={() => setDetailsOpen(v => !v)}
              >
                <span>Details</span>
                <Icon name={detailsOpen ? 'ChevronUp' : 'ChevronDown'} className="cap-inline-icon" aria-hidden />
              </button>
            )}
            <button
              type="button"
              className="cap-ghost-link"
              aria-expanded={noteOpen}
              onClick={toggleNote}
            >
              {noteOpen ? (note.trim() ? 'Clear note' : 'Hide note') : '+ Note'}
            </button>
          </div>
        </div>
      )}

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
          className="cap-ghost-link"
          onClick={() => onOpenThread(interaction.threadId)}
        >
          {interaction.workTitle} ↗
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
              data-variant="secondary"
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
            placeholder="Reply to crew thread…"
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

function ComposerCaptainBanner({
  threadId,
  onFocusComposer,
}: {
  threadId: string;
  onFocusComposer: () => void;
}) {
  const { bridge, rpc } = useBridge({ threadId });
  const navigate = useBbNavigate();
  const openBridge = useOpenBridge(bridge?.id ?? null);
  const items = useStableActionItems(bridge);
  const [resolvedKeys, setResolvedKeys] = useState<readonly string[]>([]);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [folded, setFolded] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const workerAction = useAsyncAction();
  const bannerRef = useRef<HTMLElement>(null);
  const confirm = useConfirmAction();

  // Drop optimistic keys once the server reload removes them.
  useEffect(() => {
    const liveKeys = new Set(items.map(i => i.key));
    setResolvedKeys(prev => {
      const next = prev.filter(k => liveKeys.has(k));
      return next.length === prev.length ? prev : next;
    });
  }, [items]);

  const visibleItems = items.filter(i => !resolvedKeys.includes(i.key));
  const idx = visibleItems.length === 0 ? 0 : Math.max(0, visibleItems.findIndex(i => i.key === selectedKey));
  const active = visibleItems[idx] ?? visibleItems[0] ?? null;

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

  if (bridge.viewerRole === 'crew' && bridge.viewerWorkKey) {
    const workKey = bridge.viewerWorkKey;
    const release = () => workerAction.run('release', () => rpc.call('releaseWork', { captainId: bridge.id, workKey }));

    return (
      <div className="cap-worker-bar-wrap">
        <div className="cap-worker-bar">
          <span className="cap-worker-bar-main">
            <Icon name="Compass" aria-hidden />
            <span className="cap-worker-bar-title">{bridge.title}</span>
            <span className="cap-muted cap-break">· {workKey}</span>
          </span>
          <span className="cap-worker-bar-actions">
            <button
              type="button"
              className="cap-btn cap-btn-xs"
              data-variant={confirm.armedKey === 'release' ? 'danger' : 'quiet'}
              disabled={workerAction.busyKey !== null}
              title="Stop Captain management and PR watch; keeps this thread intact."
              onClick={() => confirm.run('release', release)}
            >
              {workerAction.busyKey === 'release' ? 'Releasing…' : confirm.armedKey === 'release' ? 'Confirm release' : 'Release'}
            </button>
            <button
              type="button"
              className="cap-btn cap-btn-xs"
              data-variant="quiet"
              onClick={() => navigate.toThread(bridge.threadId)}
            >
              Captain ↗
            </button>
          </span>
        </div>
        {workerAction.feedback && <p className="cap-alert" role="alert">{workerAction.feedback.text}</p>}
      </div>
    );
  }

  // On a Captain thread: stay invisible until an actionable decision or crew prompt needs input.
  if (bridge.viewerRole !== 'captain' || !active) return null;

  const activeTitle = active.kind === 'decision' ? active.decision.title : active.interaction.title;
  const activeWorkKey = active.kind === 'decision' ? active.decision.workKey : active.interaction.workKey;

  const onBannerKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    const target = e.target;
    if (
      target instanceof HTMLElement
      && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)
    ) {
      return;
    }
    if (visibleItems.length > 1 && e.key === 'ArrowLeft') {
      e.preventDefault();
      setSelectedKey(visibleItems[(idx - 1 + visibleItems.length) % visibleItems.length]!.key);
    } else if (visibleItems.length > 1 && e.key === 'ArrowRight') {
      e.preventDefault();
      setSelectedKey(visibleItems[(idx + 1) % visibleItems.length]!.key);
    }
  };

  const handleResolved = () => {
    setDraftFor(active.key, '');
    setResolvedKeys(prev => (prev.includes(active.key) ? prev : [...prev, active.key]));
    const nextItem = visibleItems[idx + 1] ?? visibleItems[idx - 1] ?? null;
    if (nextItem) {
      setSelectedKey(nextItem.key);
      requestAnimationFrame(() => bannerRef.current?.focus());
    } else {
      setSelectedKey(null);
      requestAnimationFrame(() => onFocusComposer());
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
        {visibleItems.length > 1 ? `Request ${idx + 1} of ${visibleItems.length}: ${activeTitle}` : `Request: ${activeTitle}`}
      </span>
      <header className="cap-needs-head">
        <span className="cap-needs-badge">
          <span className="cap-dot-warn" aria-hidden="true" />
          <span>Needs you</span>
          {activeWorkKey && <span className="cap-muted cap-break">· {activeWorkKey}</span>}
        </span>
        {visibleItems.length > 1 && (
          <span className="cap-pager">
            <button
              type="button"
              className="cap-icon-btn"
              aria-label="Previous request"
              onClick={() => setSelectedKey(visibleItems[(idx - 1 + visibleItems.length) % visibleItems.length]!.key)}
            >
              <Icon name="ChevronLeft" aria-hidden />
            </button>
            <span className="cap-pager-count">
              {idx + 1} of {visibleItems.length}
            </span>
            <button
              type="button"
              className="cap-icon-btn"
              aria-label="Next request"
              onClick={() => setSelectedKey(visibleItems[(idx + 1) % visibleItems.length]!.key)}
            >
              <Icon name="ChevronRight" aria-hidden />
            </button>
          </span>
        )}
        <button
          type="button"
          className="cap-icon-btn"
          title="Open Captain panel"
          aria-label="Open Captain panel"
          onClick={() => openBridge()}
        >
          <Icon name="PanelRight" aria-hidden />
        </button>
        <button
          type="button"
          className="cap-icon-btn"
          aria-expanded={!folded}
          title={folded ? 'Expand request' : 'Collapse request'}
          aria-label={folded ? 'Expand request' : 'Collapse request'}
          onClick={() => setFolded(f => !f)}
        >
          <Icon name={folded ? 'ChevronUp' : 'ChevronDown'} aria-hidden />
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
              hideWorkTag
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
  const composer = useComposer();
  return composer.scope.kind === 'thread' ? (
    <ComposerCaptainBanner threadId={composer.scope.threadId} onFocusComposer={() => composer.focus()} />
  ) : null;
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
  const hasSecondaryMeta = Boolean(
    (!hideModel && (item.model || item.provider))
    || item.reasoning
    || item.account
    || item.quietMs !== null,
  );

  return (
    <li className="cap-crew-item" data-standing={item.standing}>
      <button type="button" className="cap-crew-row" onClick={onSelect}>
        <StatusMark standing={item.standing} />
        <span className="cap-crew-body">
          <span className="cap-crew-title-group">
            <span className="cap-crew-title">{item.title}</span>
            <span className="cap-mono cap-crew-key">{item.key}</span>
          </span>
          {(item.lastError || item.lastSummary) && (
            <span className="cap-crew-sub cap-break" data-tone={item.lastError ? 'danger' : undefined}>
              {item.lastError ?? item.lastSummary}
            </span>
          )}
          {hasSecondaryMeta && (
            <span className="cap-crew-meta">
              <RuntimeBadge item={item} hideModel={hideModel} />
              {item.quietMs !== null && (
                <span className="cap-quiet">quiet {Math.round(item.quietMs / 60_000)}m</span>
              )}
            </span>
          )}
        </span>
      </button>
      <div className="cap-crew-aside">
        {item.prUrl && item.prNumber && <PrLink item={item} />}
        <span className="cap-time">{age(item.updatedAt, now)}</span>
      </div>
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
          {label} <span className="cap-tabular">{items.length}</span>
        </summary>
        {list}
      </details>
    );
  }
  return (
    <div className="cap-bucket">
      <div className="cap-bucket-label" data-tone={tone}>
        {label} <span className="cap-tabular">{items.length}</span>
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
        <button type="button" className="cap-btn cap-btn-xs" data-variant="quiet" data-flush="start" onClick={onBack}>
          ← Crew
        </button>
        <StatusMark standing={item.standing} />
        <span className="cap-inspector-title">{item.title}</span>
        {item.threadId && (
          <button
            type="button"
            className="cap-ghost-link"
            onClick={() => navigate.toThread(item.threadId!)}
          >
            Open ↗
          </button>
        )}
      </header>

      <div className="cap-inspector-meta">
        <p className="cap-inspector-text cap-break">{item.doneWhen}</p>
        {item.proof && (
          <details className="cap-inline-disclosure">
            <summary>Worker report</summary>
            <Markdown content={item.proof} className="cap-markdown" />
          </details>
        )}
        <div className="cap-inspector-controls">
          <PrLink item={item} />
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
              {busy === 'settle' ? 'Saving…' : 'Mark done'}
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
            title="Removes this item from Captain management and stops its PR watch. The thread stays intact."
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
        <p className="cap-empty">No live thread attached to this item.</p>
      )}
    </div>
  );
}

function NotesPane({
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
  const feedback = action.feedback;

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

  const rulesCaptainRef = useRef(rulesCaptain);
  const rulesCrewRef = useRef(rulesCrew);
  const memoryRef = useRef(memory);
  rulesCaptainRef.current = rulesCaptain;
  rulesCrewRef.current = rulesCrew;
  memoryRef.current = memory;

  const saveRules = () => {
    const sentCaptain = rulesCaptain;
    const sentCrew = rulesCrew;
    return action.run(
      'rules',
      () =>
        rpc.call('saveRules', {
          captainId: bridge.id,
          expectedRevision: rulesBaseRev,
          rulesCaptain: sentCaptain,
          rulesCrew: sentCrew,
        }),
      {
        showSuccess: true,
        onSuccess: () => {
          setRulesBaseRev(prev => prev + 1);
          if (rulesCaptainRef.current === sentCaptain && rulesCrewRef.current === sentCrew) {
            setRulesDirty(false);
          }
        },
      },
    );
  };

  const saveMemory = () => {
    const sentMemory = memory;
    return action.run(
      'memory',
      () =>
        rpc.call('saveMemory', {
          captainId: bridge.id,
          expectedRevision: memoryBaseRev,
          memory: sentMemory,
        }),
      {
        showSuccess: true,
        onSuccess: () => {
          setMemoryBaseRev(prev => prev + 1);
          if (memoryRef.current === sentMemory) {
            setMemoryDirty(false);
          }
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
          <h4 className="cap-section-title">
            Shared notes <span className="cap-tabular">{memory.length}/{bridge.memoryMaxChars}</span>
          </h4>
          {memoryDirty && (
            <button
              type="button"
              className="cap-btn cap-btn-xs"
              data-variant="primary"
              disabled={savingMemory}
              onClick={() => void saveMemory()}
            >
              {savingMemory ? 'Saving…' : 'Save'}
            </button>
          )}
        </div>
        {memoryStale && (
          <div className="cap-conflict-bar" role="status">
            <span>Updated remotely. Your draft is preserved.</span>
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
          rows={7}
          value={memory}
          onChange={e => {
            setMemory(e.target.value);
            setMemoryDirty(true);
          }}
          placeholder="Project facts, conventions, and pitfalls shared with crew threads."
        />
      </section>

      <section className="cap-section">
        <details className="cap-inline-disclosure" open={rulesDirty || rulesStale}>
          <summary>Instructions</summary>
          <div className="cap-disclosure-body">
            {rulesStale && (
              <div className="cap-conflict-bar" role="status">
                <span>Instructions updated remotely. Your draft is preserved.</span>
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
              <span className="cap-drawer-label">Captain</span>
              <textarea
                className="cap-textarea"
                rows={5}
                value={rulesCaptain}
                onChange={e => {
                  setRulesCaptain(e.target.value);
                  setRulesDirty(true);
                }}
              />
            </label>
            <label className="cap-field">
              <span className="cap-drawer-label">Crew</span>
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
            {rulesDirty && (
              <div>
                <button
                  type="button"
                  className="cap-btn cap-btn-xs"
                  data-variant="primary"
                  disabled={savingRules}
                  onClick={() => void saveRules()}
                >
                  {savingRules ? 'Saving…' : 'Save instructions'}
                </button>
              </div>
            )}
          </div>
        </details>
      </section>

      {bridge.recentEvents.length > 0 && (
        <section className="cap-section">
          <details className="cap-inline-disclosure">
            <summary>Activity ({bridge.recentEvents.length})</summary>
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
      )}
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
      <details className="cap-inline-disclosure">
        <summary>Resolved ({closed.length})</summary>
        <ul className="cap-history-list">
          {closed.map(d => {
            const chosen = d.options.find(o => o.id === d.answeredOptionId);
            const linkedEffects = effectsByDecision.get(d.id) ?? [];
            return (
              <li key={d.id} className="cap-history-row">
                <div className="cap-history-top">
                  <span className="cap-history-title cap-break">{d.title}</span>
                  <span className="cap-time">{age(d.answeredAt ?? d.updatedAt, now)}</span>
                </div>
                {chosen && <div className="cap-muted">{chosen.label}</div>}
                {d.answeredNote && <div className="cap-muted cap-break">{d.answeredNote}</div>}
                {linkedEffects.map(eff => (
                  <div key={eff.id} className="cap-history-effect">
                    <span
                      className="cap-stat"
                      data-tone={
                        eff.state === 'succeeded' ? 'ok' : eff.state === 'failed' || eff.state === 'unknown' ? 'danger' : 'muted'
                      }
                    >
                      <i aria-hidden="true" />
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
  const [resolvedKeys, setResolvedKeys] = useState<readonly string[]>([]);
  const confirm = useConfirmAction();

  useEffect(() => {
    const liveKeys = new Set(actionItems.map(i => i.key));
    setResolvedKeys(prev => {
      const next = prev.filter(k => liveKeys.has(k));
      return next.length === prev.length ? prev : next;
    });
  }, [actionItems]);

  const visibleActionItems = actionItems.filter(i => !resolvedKeys.includes(i.key));
  const markResolved = (itemKey: string) =>
    setResolvedKeys(prev => (prev.includes(itemKey) ? prev : [...prev, itemKey]));

  const [tab, setTab] = useState<'crew' | 'notes'>('crew');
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

  const crewTabRef = useRef<HTMLButtonElement>(null);
  const notesTabRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (typeof reqWorkKey === 'string') setSelectedWorkKey(reqWorkKey);
  }, [reqWorkKey]);

  if (error) {
    return (
      <div className="cap-empty" role="alert">
        <p>Could not load Captain: {error}</p>
        <button type="button" className="cap-btn cap-btn-xs" data-variant="secondary" onClick={reload}>
          Retry
        </button>
      </div>
    );
  }
  if (bridge === undefined) return <p className="cap-empty">Loading…</p>;

  if (bridge === null || bridge.demoted) {
    const handlePromote = () => panelAction.run('promote', () => rpc.call('promote', { threadId }));

    return (
      <section className="cap-panel cap-empty-state" aria-label="Captain">
        <Icon name="Compass" className="cap-empty-icon" aria-hidden />
        <h3 className="cap-empty-title">Make this thread a Captain</h3>
        <p className="cap-muted">
          Delegate parallel worktree threads, keep PR checks quiet, and surface only decisions that need you.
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
  const hasWatchedPr = bridge.items.some(i => i.prState === 'watching');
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
      const next = tab === 'crew' ? 'notes' : 'crew';
      setTab(next);
      setSelectedWorkKey(null);
      (next === 'crew' ? crewTabRef : notesTabRef).current?.focus();
    }
  };

  return (
    <section className="cap-panel" aria-label="Captain">
      <header className="cap-panel-head">
        <div className="cap-panel-title-row">
          <span className="cap-panel-title">{bridge.title}</span>
          <div className="cap-panel-actions">
            {hasWatchedPr && (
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
            )}
            <button
              type="button"
              className="cap-btn cap-btn-xs"
              data-variant={confirm.armedKey === 'demote' ? 'danger' : 'quiet'}
              disabled={demoting}
              aria-label={confirm.armedKey === 'demote' ? 'Confirm demote Captain' : 'Demote Captain'}
              title="Turn back into an ordinary thread. Crew threads stay intact."
              onClick={() => confirm.run('demote', handleDemote)}
            >
              {demoting ? 'Demoting…' : confirm.armedKey === 'demote' ? 'Confirm demote' : 'Demote'}
            </button>
          </div>
        </div>
        {(bridge.statusLine || bridge.sharedModel) && (
          <p className="cap-status-line cap-break">
            {bridge.statusLine}
            {bridge.statusLine && bridge.sharedModel ? ' · ' : ''}
            {bridge.sharedModel && <span className="cap-mono">{bridge.sharedModel}</span>}
          </p>
        )}
        <div className="cap-tabs-bar">
          <div className="cap-tabs" role="tablist" aria-label="Captain views" onKeyDown={onTabKeyDown}>
            <button
              ref={crewTabRef}
              type="button"
              role="tab"
              aria-selected={tab === 'crew'}
              tabIndex={tab === 'crew' ? 0 : -1}
              className="cap-tab"
              onClick={() => {
                setTab('crew');
                setSelectedWorkKey(null);
              }}
            >
              Crew
              {bridge.needsYouCount > 0 && <span className="cap-dot-warn" aria-label={`${bridge.needsYouCount} needing attention`} />}
            </button>
            <button
              ref={notesTabRef}
              type="button"
              role="tab"
              aria-selected={tab === 'notes'}
              tabIndex={tab === 'notes' ? 0 : -1}
              className="cap-tab"
              onClick={() => {
                setTab('notes');
                setSelectedWorkKey(null);
              }}
            >
              Notes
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

      {tab === 'notes' ? (
        <NotesPane bridge={bridge} rpc={rpc} />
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
            <section className="cap-section" aria-label="Recent failed actions">
              <div className="cap-receipt-banner" role="alert">
                <div className="cap-section-head">
                  <span className="cap-drawer-label">Action failed</span>
                  <button
                    type="button"
                    className="cap-ghost-link"
                    onClick={() => setDismissedEffects(prev => [...prev, ...failedEffects.map(e => e.id)])}
                  >
                    Dismiss
                  </button>
                </div>
                {failedEffects.map(eff => (
                  <div key={eff.id} className="cap-history-effect">
                    <span className="cap-stat" data-tone="danger">
                      <i aria-hidden="true" />
                      {eff.kind}: {eff.state}
                    </span>
                    <span className="cap-break">{eff.error ?? 'Check before retrying.'}</span>
                  </div>
                ))}
              </div>
            </section>
          )}

          {visibleActionItems.length > 0 && (
            <section className="cap-section">
              <h4 className="cap-section-title">
                Needs you <span className="cap-tabular">{visibleActionItems.length}</span>
              </h4>
              <div className="cap-card-stack">
                {visibleActionItems.map(entry => (
                  <article key={entry.key} className="cap-card">
                    {entry.kind === 'decision' ? (
                      <DecisionCardBody
                        captainId={bridge.id}
                        decision={entry.decision}
                        rpc={rpc}
                        onResolved={() => markResolved(entry.key)}
                        allowWithdraw
                      />
                    ) : (
                      <RelayedInteractionBody
                        captainId={bridge.id}
                        interaction={entry.interaction}
                        rpc={rpc}
                        onResolved={() => markResolved(entry.key)}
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
              <h4 className="cap-section-title">
                Crew <span className="cap-tabular">{bridge.liveCrewCount}/{bridge.maxCrew}</span>
              </h4>
              <div className="cap-section-controls">
                {(bridge.items.length >= 8 || query.length > 0) && (
                  <input
                    type="search"
                    className="cap-input cap-search"
                    value={query}
                    onChange={e => setQuery(e.target.value)}
                    placeholder="Filter…"
                    aria-label="Filter crew"
                  />
                )}
                <button
                  type="button"
                  className="cap-ghost-link"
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
                  placeholder="Thread ID (thr_…)"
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
                No crew yet. Ask the Captain to delegate tasks in chat.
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
                  label="Active"
                  items={inProgress}
                  collapsible
                  defaultOpen
                  hideModel={bridge.sharedModel !== null}
                  now={now}
                  onSelect={setSelectedWorkKey}
                />
                <CrewBucket
                  label="Done"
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
    <section className="cap-chat-card" aria-label="Captain summary">
      <div className="cap-chat-card-left">
        <Icon name="Compass" className="cap-chat-card-icon" aria-hidden />
        <span className="cap-panel-title">{bridge.title}</span>
        <span className="cap-muted cap-break">{bridge.statusLine ?? summariseBridge(bridge)}</span>
      </div>
      <button type="button" className="cap-btn cap-btn-xs" data-variant="secondary" onClick={() => openBridge()}>
        Open →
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
    title: 'Toggle Captain panel',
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
