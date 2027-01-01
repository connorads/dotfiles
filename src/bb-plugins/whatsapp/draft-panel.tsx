import { useEffect, useRef, useState } from 'react';
import {
  experimental_Icon as Icon,
  experimental_copyToClipboard,
  experimental_useAppPanel,
  useRpc,
  type PluginMessageDirectiveProps,
} from '@get-bb/plugin-sdk/app';
import type { DraftView, rpcContract } from './contracts.ts';
import {
  clearDraftConflict,
  clearUnsavedDraft,
  getDraftConflict,
  getUnsavedDraft,
  loadDrafts,
  openDraft,
  saveDraft,
  setClient,
  setDraftConflict,
  setUnsavedDraft,
  useWhatsApp,
} from './store.ts';

export function WhatsAppDraftEditor({
  threadId,
  draft,
  compact = false,
  onOpenPanel,
}: {
  threadId: string;
  draft: DraftView;
  compact?: boolean;
  onOpenPanel?: () => void;
}) {
  setClient(useRpc<typeof rpcContract>());
  const initialConflictRef = useRef(getDraftConflict(threadId, draft.draftId));
  const initialUnsavedRef = useRef(getUnsavedDraft(threadId, draft.draftId));
  const initialConflict = initialConflictRef.current;
  const initialUnsaved = initialConflict ? null : initialUnsavedRef.current;
  const resolvedInitialConflict = initialConflict
    ? draft.revision > initialConflict.conflictDraft.revision
      ? draft
      : initialConflict.conflictDraft
    : null;

  const [text, setText] = useState(initialConflict ? initialConflict.localText : initialUnsaved ? initialUnsaved.localText : draft.text);
  const [dirty, setDirty] = useState(initialConflict !== null || initialUnsaved !== null);
  const [conflictDraft, setConflictDraft] = useState<DraftView | null>(resolvedInitialConflict);
  const [status, setStatus] = useState('');
  const [error, setError] = useState<string | null>(initialUnsaved ? `Save failed: ${initialUnsaved.error}` : null);
  const [saveFailed, setSaveFailed] = useState(initialUnsaved !== null);
  const [busy, setBusy] = useState<'save' | 'open' | null>(null);
  const [pendingOpen, setPendingOpen] = useState(false);

  const busyRef = useRef<'save' | 'open' | null>(null);
  const inFlightSaveRef = useRef<Promise<boolean> | null>(null);
  const pendingOpenRef = useRef(false);
  const conflictDraftRef = useRef<DraftView | null>(resolvedInitialConflict);
  const mountedRef = useRef(true);
  const idsRef = useRef({ threadId, draftId: draft.draftId });
  idsRef.current = { threadId, draftId: draft.draftId };
  const latestRef = useRef({
    text: initialConflict ? initialConflict.localText : initialUnsaved ? initialUnsaved.localText : draft.text,
    revision: resolvedInitialConflict ? resolvedInitialConflict.revision : draft.revision,
    dirty: initialConflict !== null || initialUnsaved !== null,
  });

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const saveBtnRef = useRef<HTMLButtonElement>(null);
  const openPanelBtnRef = useRef<HTMLButtonElement>(null);
  const copyBtnRef = useRef<HTMLButtonElement>(null);
  const openWhatsAppBtnRef = useRef<HTMLButtonElement>(null);
  const conflictBoxRef = useRef<HTMLDivElement>(null);

  const setBusyState = (next: 'save' | 'open' | null) => {
    busyRef.current = next;
    if (mountedRef.current) setBusy(next);
  };

  const setConflictState = (next: DraftView | null) => {
    conflictDraftRef.current = next;
    if (next !== null) {
      setDraftConflict(idsRef.current.threadId, idsRef.current.draftId, latestRef.current.text, next);
    } else {
      clearDraftConflict(idsRef.current.threadId, idsRef.current.draftId);
    }
    if (mountedRef.current) setConflictDraft(next);
  };

  const moveFocusFromSave = () => {
    if (saveBtnRef.current && document.activeElement === saveBtnRef.current) {
      (
        openPanelBtnRef.current ??
        copyBtnRef.current ??
        openWhatsAppBtnRef.current ??
        textareaRef.current
      )?.focus();
    }
  };

  const moveFocusFromConflict = () => {
    if (conflictBoxRef.current && conflictBoxRef.current.contains(document.activeElement)) {
      (textareaRef.current ?? copyBtnRef.current)?.focus();
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const { threadId: tid, draftId: did } = idsRef.current;
      if (conflictDraftRef.current !== null) {
        setDraftConflict(tid, did, latestRef.current.text, conflictDraftRef.current);
        return;
      }
      if (latestRef.current.dirty && busyRef.current === null) {
        const snapshotText = latestRef.current.text;
        void saveDraft({
          threadId: tid,
          draftId: did,
          text: snapshotText,
          revision: latestRef.current.revision,
        }).then((res) => {
          if (res.ok) {
            clearUnsavedDraft(tid, did);
          } else if (res.conflict) {
            clearUnsavedDraft(tid, did);
            setDraftConflict(tid, did, snapshotText, res.draft);
          } else {
            setUnsavedDraft(tid, did, snapshotText, res.error);
          }
        });
      }
    };
  }, []);

  useEffect(() => {
    if (conflictDraftRef.current !== null && draft.revision > conflictDraftRef.current.revision) {
      setConflictState(draft);
      return;
    }
    // Sync remote updates when user has no unsaved local edits.
    if (!latestRef.current.dirty && draft.revision !== latestRef.current.revision) {
      latestRef.current = { text: draft.text, revision: draft.revision, dirty: false };
      setText(draft.text);
      setConflictState(null);
      setError(null);
      setSaveFailed(false);
      setStatus('Updated');
    }
  }, [draft.text, draft.revision]);

  const handleEdit = (value: string) => {
    latestRef.current = { ...latestRef.current, text: value, dirty: true };
    setText(value);
    setDirty(true);
    setError(null);
    setSaveFailed(false);
    if (conflictDraftRef.current !== null) {
      setDraftConflict(idsRef.current.threadId, idsRef.current.draftId, value, conflictDraftRef.current);
      setStatus('');
    } else {
      setStatus('Unsaved changes');
    }
  };

  const handleSave = (): Promise<boolean> => {
    if (!latestRef.current.dirty || busyRef.current !== null || conflictDraftRef.current !== null) {
      return Promise.resolve(!latestRef.current.dirty);
    }
    const run = async (): Promise<boolean> => {
      setBusyState('save');
      setError(null);
      setStatus('Saving…');
      const { threadId: tid, draftId: did } = idsRef.current;
      const snapshot = { text: latestRef.current.text, revision: latestRef.current.revision };
      const result = await saveDraft({
        threadId: tid,
        draftId: did,
        text: snapshot.text,
        revision: snapshot.revision,
      });
      if (!mountedRef.current) {
        busyRef.current = null;
        if (result.ok && latestRef.current.text !== snapshot.text) {
          const followText = latestRef.current.text;
          latestRef.current = {
            text: followText,
            revision: result.draft.revision,
            dirty: true,
          };
          void saveDraft({
            threadId: tid,
            draftId: did,
            text: followText,
            revision: result.draft.revision,
          }).then((followRes) => {
            if (followRes.ok) {
              clearUnsavedDraft(tid, did);
            } else if (followRes.conflict) {
              clearUnsavedDraft(tid, did);
              setDraftConflict(tid, did, followText, followRes.draft);
            } else {
              setUnsavedDraft(tid, did, followText, followRes.error);
            }
          });
        } else if (result.ok) {
          clearUnsavedDraft(tid, did);
        } else if (result.conflict) {
          clearUnsavedDraft(tid, did);
          setDraftConflict(tid, did, latestRef.current.text, result.draft);
        } else {
          setUnsavedDraft(tid, did, latestRef.current.text, result.error);
        }
        return result.ok;
      }
      setBusyState(null);
      if (result.ok) {
        clearUnsavedDraft(tid, did);
        const stillDirty = latestRef.current.text !== snapshot.text;
        latestRef.current = {
          text: latestRef.current.text,
          revision: result.draft.revision,
          dirty: stillDirty,
        };
        if (!stillDirty) {
          moveFocusFromSave();
        }
        setDirty(stillDirty);
        setSaveFailed(false);
        setConflictState(null);
        setStatus(stillDirty ? 'Unsaved changes' : 'Saved');
        return true;
      }
      if (result.conflict) {
        clearUnsavedDraft(tid, did);
        setSaveFailed(false);
        setConflictState(result.draft);
        setStatus('');
        return false;
      }
      setUnsavedDraft(tid, did, latestRef.current.text, result.error);
      setSaveFailed(true);
      setStatus('');
      setError(`Save failed: ${result.error}`);
      return false;
    };

    const promise = run().finally(() => {
      if (inFlightSaveRef.current === promise) {
        inFlightSaveRef.current = null;
      }
    });
    inFlightSaveRef.current = promise;
    return promise;
  };

  // Debounced autosave while dirty, idle, not blocked by a conflict, and not paused after a failure.
  useEffect(() => {
    if (!dirty || conflictDraft !== null || busy !== null || saveFailed) return;
    const timer = setTimeout(() => {
      void handleSave();
    }, 600);
    return () => clearTimeout(timer);
  }, [text, dirty, conflictDraft, busy, saveFailed]);

  const handleLoadLatest = () => {
    if (!conflictDraft || busyRef.current !== null) return;
    moveFocusFromConflict();
    latestRef.current = { text: conflictDraft.text, revision: conflictDraft.revision, dirty: false };
    setText(conflictDraft.text);
    setDirty(false);
    setSaveFailed(false);
    setConflictState(null);
    setError(null);
    setStatus('Latest version loaded');
  };

  const handleKeepMine = async () => {
    if (!conflictDraft || busyRef.current !== null) return;
    setBusyState('save');
    setError(null);
    setStatus('Saving…');
    const { threadId: tid, draftId: did } = idsRef.current;
    const snapshot = { text: latestRef.current.text, revision: conflictDraft.revision };
    const result = await saveDraft({
      threadId: tid,
      draftId: did,
      text: snapshot.text,
      revision: snapshot.revision,
    });
    if (!mountedRef.current) {
      busyRef.current = null;
      if (result.ok) {
        clearDraftConflict(tid, did);
        if (latestRef.current.text !== snapshot.text) {
          const followText = latestRef.current.text;
          latestRef.current = {
            text: followText,
            revision: result.draft.revision,
            dirty: true,
          };
          void saveDraft({
            threadId: tid,
            draftId: did,
            text: followText,
            revision: result.draft.revision,
          }).then((followRes) => {
            if (followRes.ok) {
              clearUnsavedDraft(tid, did);
            } else if (followRes.conflict) {
              clearUnsavedDraft(tid, did);
              setDraftConflict(tid, did, followText, followRes.draft);
            } else {
              setUnsavedDraft(tid, did, followText, followRes.error);
            }
          });
        } else {
          clearUnsavedDraft(tid, did);
        }
      } else if (result.conflict) {
        clearUnsavedDraft(tid, did);
        setDraftConflict(tid, did, latestRef.current.text, result.draft);
      } else {
        setUnsavedDraft(tid, did, latestRef.current.text, result.error);
      }
      return;
    }
    setBusyState(null);
    if (result.ok) {
      clearUnsavedDraft(tid, did);
      const stillDirty = latestRef.current.text !== snapshot.text;
      latestRef.current = {
        text: latestRef.current.text,
        revision: result.draft.revision,
        dirty: stillDirty,
      };
      moveFocusFromConflict();
      if (!stillDirty) {
        moveFocusFromSave();
      }
      setDirty(stillDirty);
      setSaveFailed(false);
      setConflictState(null);
      setStatus(stillDirty ? 'Unsaved changes' : 'Saved');
      return;
    }
    if (result.conflict) {
      setSaveFailed(false);
      setConflictState(result.draft);
      setStatus('');
      return;
    }
    setSaveFailed(true);
    setStatus('');
    setError(`Save failed: ${result.error}`);
  };

  const handleCopy = async () => {
    setError(null);
    try {
      const ok = await experimental_copyToClipboard({ text });
      if (ok) {
        setStatus('Copied');
      } else {
        setStatus('');
        setError('Copy failed. Select and copy manually.');
      }
    } catch {
      setStatus('');
      setError('Copy failed. Select and copy manually.');
    }
  };

  const handleOpenWhatsApp = async () => {
    if (busyRef.current === 'open' || pendingOpenRef.current || conflictDraftRef.current !== null) return;
    pendingOpenRef.current = true;
    if (mountedRef.current) setPendingOpen(true);
    try {
      if (inFlightSaveRef.current !== null) {
        const saved = await inFlightSaveRef.current;
        if (!saved || !mountedRef.current || conflictDraftRef.current !== null) return;
      }
      while (latestRef.current.dirty) {
        const saved = await handleSave();
        if (!saved || !mountedRef.current || conflictDraftRef.current !== null) return;
      }
      setBusyState('open');
      setError(null);
      const result = await openDraft(threadId, draft.draftId);
      if (!mountedRef.current) return;
      setBusyState(null);
      if (!result.ok) {
        setStatus('');
        setError(`Could not open WhatsApp: ${result.error}`);
        return;
      }
      setStatus(
        result.mode === 'dm_prefill'
          ? 'Opened in WhatsApp with prefilled text. Review and send there.'
          : 'Opened WhatsApp group picker. Select the group and send there.',
      );
    } finally {
      pendingOpenRef.current = false;
      if (mountedRef.current) setPendingOpen(false);
    }
  };

  const opening = busy === 'open' || pendingOpen;

  return (
    <article
      className={compact ? 'wa-draft-card' : 'wa-draft-item'}
      aria-label={`WhatsApp draft for ${draft.chatName}`}
    >
      <header className="wa-draft-header">
        <div className="wa-draft-recipient">
          <strong className="wa-draft-name">{draft.chatName}</strong>
          {draft.chatKind === 'group' && <span className="wa-chat-kind">Group</span>}
        </div>
        <small className="wa-draft-status" role="status">
          {status}
        </small>
      </header>

      <textarea
        ref={textareaRef}
        className="wa-draft-textarea"
        aria-label={`Draft message for ${draft.chatName}`}
        rows={compact ? 4 : 6}
        maxLength={16000}
        value={text}
        onChange={(event) => handleEdit(event.target.value)}
      />

      {error && (
        <div className="wa-inline-error" role="alert">
          {error}
        </div>
      )}

      {conflictDraft && (
        <div ref={conflictBoxRef} className="wa-conflict" role="alert">
          <span className="wa-conflict-text">
            Draft changed elsewhere (revision {conflictDraft.revision}). Keep mine replaces it.
          </span>
          <div className="wa-conflict-actions">
            <button
              type="button"
              className="wa-btn-ghost"
              aria-disabled={busy !== null}
              onClick={handleLoadLatest}
            >
              Load latest
            </button>
            <button
              type="button"
              className="wa-btn-primary"
              aria-disabled={busy !== null}
              onClick={() => void handleKeepMine()}
            >
              Keep mine
            </button>
          </div>
        </div>
      )}

      <footer className="wa-draft-actions">
        <div className="wa-draft-actions-left">
          {dirty && (
            <button
              ref={saveBtnRef}
              type="button"
              className="wa-btn-ghost"
              data-busy={busy === 'save' ? 'true' : undefined}
              aria-disabled={busy !== null || conflictDraft !== null}
              onClick={() => void handleSave()}
            >
              Save
            </button>
          )}
          {onOpenPanel && (
            <button ref={openPanelBtnRef} type="button" className="wa-btn-ghost" onClick={onOpenPanel}>
              Open side panel
            </button>
          )}
        </div>
        <div className="wa-draft-actions-right">
          <button ref={copyBtnRef} type="button" className="wa-btn-ghost" onClick={() => void handleCopy()}>
            Copy
          </button>
          <button
            ref={openWhatsAppBtnRef}
            type="button"
            className="wa-btn-primary"
            title={draft.mode === 'dm_prefill' ? 'Direct prefill' : 'Group picker'}
            data-busy={opening ? 'true' : undefined}
            aria-disabled={opening || conflictDraft !== null}
            onClick={() => void handleOpenWhatsApp()}
          >
            {opening ? 'Opening…' : 'Open in WhatsApp'}
          </button>
        </div>
      </footer>
    </article>
  );
}

export function WhatsAppDraftCard({ attributes, message }: PluginMessageDirectiveProps) {
  setClient(useRpc<typeof rpcContract>());
  const panel = experimental_useAppPanel();
  const { drafts } = useWhatsApp();
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const draftId = (attributes.id ?? '').trim();
  const threadDrafts = drafts.get(message.threadId) ?? [];
  const draft = draftId ? threadDrafts.find((item) => item.draftId === draftId) : undefined;

  useEffect(() => {
    if (!draftId) return;
    let active = true;
    setLoaded(false);
    setError(null);
    void loadDrafts(message.threadId).then((res) => {
      if (!active) return;
      if (!res.ok) setError(res.error);
      setLoaded(true);
    });
    return () => {
      active = false;
    };
  }, [message.threadId, draftId]);

  if (!draftId) {
    return (
      <div className="wa-draft-card wa-draft-missing">
        <small className="wa-inline-error" role="alert">
          WhatsApp draft directive is missing a draft id.
        </small>
      </div>
    );
  }

  if (!draft) {
    return (
      <div className="wa-draft-card wa-draft-missing">
        {error ? (
          <small className="wa-inline-error" role="alert">
            {error}
          </small>
        ) : loaded ? (
          <small>WhatsApp draft is no longer active (grant expired or revoked).</small>
        ) : (
          <small>Loading WhatsApp draft…</small>
        )}
      </div>
    );
  }

  return (
    <WhatsAppDraftEditor
      key={draft.draftId}
      threadId={message.threadId}
      draft={draft}
      compact
      onOpenPanel={() => {
        panel.openTab({
          tab: { id: 'drafts', context: { kind: 'thread' }, availability: 'action' },
          title: 'WhatsApp drafts',
        });
      }}
    />
  );
}

export function WhatsAppDraftPanel({ threadId }: { threadId: string }) {
  setClient(useRpc<typeof rpcContract>());
  const { drafts } = useWhatsApp();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const loadingRef = useRef(false);
  const mountedRef = useRef(true);
  const threadDrafts = drafts.get(threadId) ?? [];

  const refresh = async () => {
    if (loadingRef.current) return;
    loadingRef.current = true;
    setLoading(true);
    setError(null);
    const res = await loadDrafts(threadId);
    loadingRef.current = false;
    if (!mountedRef.current) return;
    if (!res.ok) setError(res.error);
    setLoading(false);
  };

  useEffect(() => {
    mountedRef.current = true;
    void refresh();
    return () => {
      mountedRef.current = false;
    };
  }, [threadId]);

  return (
    <section className="wa-draft-panel">
      <header className="wa-panel-bar">
        <h2 className="bbp-title">WhatsApp drafts</h2>
        <button
          type="button"
          className="bbp-icon-button"
          aria-label="Refresh drafts"
          title="Refresh drafts"
          aria-disabled={loading}
          onClick={() => void refresh()}
        >
          <Icon name="ArrowReloadHorizontal" className="size-4" />
        </button>
      </header>

      {error && (
        <div className="wa-panel-error" role="alert">
          <span className="wa-offline-text">{error}</span>
          <button
            type="button"
            className="wa-btn-ghost"
            aria-disabled={loading}
            onClick={() => void refresh()}
          >
            Try again
          </button>
        </div>
      )}

      {threadDrafts.length > 0 ? (
        <div className="wa-draft-list">
          {threadDrafts.map((draft) => (
            <WhatsAppDraftEditor key={draft.draftId} threadId={threadId} draft={draft} />
          ))}
        </div>
      ) : loading ? (
        <p className="wa-status-note" role="status">
          Loading WhatsApp drafts…
        </p>
      ) : !error ? (
        <p className="wa-empty">
          No WhatsApp drafts for this thread yet. Grant Draft-only access and ask the agent to draft
          a reply.
        </p>
      ) : null}
    </section>
  );
}
