import { useEffect, useRef, useState } from 'react';
import {
  experimental_copyToClipboard,
  useBbNavigate,
  useRpc,
  type PluginMessageDirectiveProps,
} from '@get-bb/plugin-sdk/app';
import type { DraftView, rpcContract } from './contracts.ts';
import { loadDrafts, openDraft, saveDraft, setClient, useWhatsApp } from './store.ts';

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
  const [text, setText] = useState(draft.text);
  const [revision, setRevision] = useState(draft.revision);
  const [dirty, setDirty] = useState(false);
  const [conflictDraft, setConflictDraft] = useState<DraftView | null>(null);
  const [status, setStatus] = useState('Saved');
  const [busy, setBusy] = useState<'save' | 'open' | null>(null);
  const latestRef = useRef({ text: draft.text, revision: draft.revision, dirty: false });

  useEffect(() => {
    // Sync remote updates when user has no unsaved local edits.
    if (!latestRef.current.dirty && draft.revision !== latestRef.current.revision) {
      latestRef.current = { text: draft.text, revision: draft.revision, dirty: false };
      setText(draft.text);
      setRevision(draft.revision);
      setConflictDraft(null);
      setStatus('Updated');
    }
  }, [draft.text, draft.revision]);

  const handleEdit = (value: string) => {
    latestRef.current = { ...latestRef.current, text: value, dirty: true };
    setText(value);
    setDirty(true);
    setStatus(conflictDraft ? 'Conflict - resolve before saving' : 'Unsaved changes');
  };

  const handleSave = async (): Promise<boolean> => {
    if (!latestRef.current.dirty) return true;
    setBusy('save');
    setStatus('Saving…');
    const snapshot = { text: latestRef.current.text, revision: latestRef.current.revision };
    const result = await saveDraft({
      threadId,
      draftId: draft.draftId,
      text: snapshot.text,
      revision: snapshot.revision,
    });
    setBusy(null);
    if (result.ok) {
      const stillDirty = latestRef.current.text !== snapshot.text;
      latestRef.current = {
        text: latestRef.current.text,
        revision: result.draft.revision,
        dirty: stillDirty,
      };
      setRevision(result.draft.revision);
      setDirty(stillDirty);
      setConflictDraft(null);
      setStatus(stillDirty ? 'Unsaved changes' : 'Saved');
      return true;
    }
    if (result.conflict) {
      setConflictDraft(result.draft);
      setStatus('Draft changed elsewhere. Your local edits are kept.');
      return false;
    }
    setStatus(`Save failed: ${result.error}`);
    return false;
  };

  // Debounced autosave while dirty and not blocked by a conflict.
  useEffect(() => {
    if (!dirty || conflictDraft !== null) return;
    const timer = setTimeout(() => {
      void handleSave();
    }, 600);
    return () => clearTimeout(timer);
  }, [text, dirty, conflictDraft]);

  const handleLoadLatest = () => {
    if (!conflictDraft) return;
    latestRef.current = { text: conflictDraft.text, revision: conflictDraft.revision, dirty: false };
    setText(conflictDraft.text);
    setRevision(conflictDraft.revision);
    setDirty(false);
    setConflictDraft(null);
    setStatus('Latest version loaded');
  };

  const handleCopy = async () => {
    try {
      const ok = await experimental_copyToClipboard({ text });
      setStatus(ok ? 'Copied' : 'Copy failed. Select and copy manually.');
    } catch {
      setStatus('Copy failed. Select and copy manually.');
    }
  };

  const handleOpenWhatsApp = async () => {
    if (latestRef.current.dirty) {
      const saved = await handleSave();
      if (!saved) return;
    }
    setBusy('open');
    const result = await openDraft(threadId, draft.draftId);
    setBusy(null);
    if (!result.ok) {
      setStatus(`Could not open WhatsApp: ${result.error}`);
      return;
    }
    setStatus(
      result.mode === 'dm_prefill'
        ? 'Opened in WhatsApp with prefilled text. Review and send there.'
        : 'Opened WhatsApp group picker. Select the group and send there.',
    );
  };

  return (
    <article className={compact ? 'wa-draft-card' : 'wa-draft-item'} aria-label={`WhatsApp draft for ${draft.chatName}`}>
      <header className="wa-draft-header">
        <div className="wa-draft-recipient">
          <span className="wa-kind-badge" data-kind={draft.chatKind}>
            {draft.chatKind === 'dm' ? 'DM' : 'Group'}
          </span>
          <strong>{draft.chatName}</strong>
          <span className="wa-mode-note">
            {draft.mode === 'dm_prefill' ? 'Direct prefill' : 'Group picker'}
          </span>
        </div>
        <small className="wa-draft-status" role="status">
          {status} · rev {revision}
        </small>
      </header>

      <textarea
        className="wa-draft-textarea"
        aria-label={`Draft message for ${draft.chatName}`}
        rows={compact ? 4 : 6}
        maxLength={16000}
        value={text}
        onChange={(event) => handleEdit(event.target.value)}
      />

      {conflictDraft && (
        <div className="wa-alert" role="alert">
          <span>
            Saved draft is at revision {conflictDraft.revision}. Copy your text before loading the
            latest version.
          </span>
          <button type="button" className="wa-btn-ghost" onClick={handleLoadLatest}>
            Load latest
          </button>
        </div>
      )}

      <footer className="wa-draft-actions">
        <div className="wa-draft-actions-left">
          {dirty && (
            <button
              type="button"
              className="wa-btn-ghost"
              disabled={busy !== null || conflictDraft !== null}
              onClick={() => void handleSave()}
            >
              Save
            </button>
          )}
          {onOpenPanel && (
            <button type="button" className="wa-btn-ghost" onClick={onOpenPanel}>
              Open side panel
            </button>
          )}
        </div>
        <div className="wa-draft-actions-right">
          <button type="button" className="wa-btn-ghost" onClick={() => void handleCopy()}>
            Copy
          </button>
          <button
            type="button"
            className="wa-btn-primary"
            disabled={busy !== null || conflictDraft !== null}
            onClick={() => void handleOpenWhatsApp()}
          >
            {busy === 'open' ? 'Opening…' : 'Open in WhatsApp'}
          </button>
        </div>
      </footer>
    </article>
  );
}

export function WhatsAppDraftCard({ attributes, message }: PluginMessageDirectiveProps) {
  setClient(useRpc<typeof rpcContract>());
  const navigate = useBbNavigate();
  const { drafts } = useWhatsApp();
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const draftId = attributes.id ?? '';
  const threadDrafts = drafts.get(message.threadId) ?? [];
  const draft = draftId ? threadDrafts.find((item) => item.draftId === draftId) : threadDrafts[0];

  useEffect(() => {
    let active = true;
    void loadDrafts(message.threadId).then((res) => {
      if (!active) return;
      if (!res.ok) setError(res.error);
      setLoaded(true);
    });
    return () => {
      active = false;
    };
  }, [message.threadId, draftId]);

  if (!draft) {
    return (
      <div className="wa-draft-card wa-draft-missing">
        {error ? (
          <small role="alert">{error}</small>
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
      threadId={message.threadId}
      draft={draft}
      compact
      onOpenPanel={() => {
        navigate.openThreadPanel({ actionId: 'drafts' });
      }}
    />
  );
}

export function WhatsAppDraftPanel({ threadId }: { threadId: string }) {
  setClient(useRpc<typeof rpcContract>());
  const { drafts } = useWhatsApp();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const threadDrafts = drafts.get(threadId) ?? [];

  const refresh = async () => {
    setLoading(true);
    setError(null);
    const res = await loadDrafts(threadId);
    if (!res.ok) setError(res.error);
    setLoading(false);
  };

  useEffect(() => {
    void refresh();
  }, [threadId]);

  return (
    <section className="wa-draft-panel">
      <header className="wa-panel-bar">
        <strong>WhatsApp drafts</strong>
        <button type="button" className="wa-btn-ghost" disabled={loading} onClick={() => void refresh()}>
          {loading ? 'Refreshing…' : 'Refresh'}
        </button>
      </header>

      {error && (
        <div className="wa-alert" role="alert">
          {error}
        </div>
      )}

      {threadDrafts.length === 0 && !loading ? (
        <p className="wa-empty">
          No WhatsApp drafts for this thread yet. Grant Draft-only access and ask the agent to draft
          a reply.
        </p>
      ) : (
        <div className="wa-draft-list">
          {threadDrafts.map((draft) => (
            <WhatsAppDraftEditor key={draft.draftId} threadId={threadId} draft={draft} />
          ))}
        </div>
      )}
    </section>
  );
}
