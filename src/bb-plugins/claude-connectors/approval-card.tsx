import { useCallback, useEffect, useRef, useState } from 'react';
import type { PluginPendingInteractionProps } from '@get-bb/plugin-sdk/app';
import { approvalPayloadSchema, type ApprovalResponse } from './src/approval.ts';

function formatArgValue(value: unknown): { text: string; mono: boolean } {
  if (typeof value === 'string') return { text: value, mono: false };
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
    return { text: String(value), mono: true };
  }
  return { text: JSON.stringify(value, null, 2), mono: true };
}

export function ApprovalCard(props: PluginPendingInteractionProps) {
  const { interaction } = props;
  const parsed = approvalPayloadSchema.safeParse(interaction.payload);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showNote, setShowNote] = useState(false);
  const [note, setNote] = useState('');
  const noteRef = useRef<HTMLInputElement>(null);
  const allowOnceRef = useRef<HTMLButtonElement>(null);
  const propsRef = useRef(props);
  propsRef.current = props;

  const send = useCallback(async (response: ApprovalResponse) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await propsRef.current.submit(response);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setBusy(false);
    }
  }, [busy]);

  const decline = useCallback(() => {
    const trimmed = note.trim();
    void send(trimmed ? { action: 'deny', note: trimmed } : { action: 'deny' });
  }, [note, send]);

  useEffect(() => {
    if (showNote) noteRef.current?.focus({ preventScroll: true });
  }, [showNote]);

  useEffect(() => {
    if (!parsed.success) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (busy || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest('input, textarea, select')) {
        if (event.key === 'Escape') {
          event.preventDefault();
          setShowNote(false);
          allowOnceRef.current?.focus({ preventScroll: true });
        }
        return;
      }
      if (event.key === '1') { event.preventDefault(); void send({ action: 'allow-once' }); }
      else if (event.key === '2') { event.preventDefault(); void send({ action: 'allow-thread', scope: 'tool' }); }
      else if (event.key === '3') { event.preventDefault(); void send({ action: 'always-allow', scope: 'tool' }); }
      else if (event.key === '4') { event.preventDefault(); void send({ action: 'always-allow', scope: 'connector' }); }
      else if (event.key === 'Escape') { event.preventDefault(); decline(); }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [busy, decline, parsed.success, send]);

  if (!parsed.success) {
    return <div className="cc-approval" role="region" aria-label={interaction.title}>
      <div className="cc-approval-head">
        <strong>{interaction.title}</strong>
      </div>
      <p className="cc-error">Approval details could not be read.</p>
      <div className="cc-approval-actions">
        <button type="button" className="cc-approval-btn cc-approval-btn-deny" disabled={busy} onClick={() => void propsRef.current.cancel()}>
          Dismiss
        </button>
      </div>
    </div>;
  }

  const { profile, connector, tool, description, arguments: args, truncated } = parsed.data;
  const entries = Object.entries(args);

  return <div className="cc-approval" role="region" aria-label={`Approve ${connector} ${tool}`}>
    <div className="cc-approval-head">
      <div className="cc-approval-title">
        <span className="cc-badge cc-badge-profile">{profile}</span>
        <span className="cc-approval-connector">{connector}</span>
        <span className="cc-muted" aria-hidden="true">/</span>
        <code className="cc-approval-tool">{tool}</code>
        <span className="cc-badge cc-badge-write">writes</span>
      </div>
    </div>

    {description && <p className="cc-approval-desc">{description.split('\n')[0]}</p>}

    <div className="cc-approval-args">
      {entries.length === 0
        ? <span className="cc-muted">(no arguments)</span>
        : entries.map(([key, value]) => {
          const formatted = formatArgValue(value);
          return <div key={key} className="cc-approval-arg">
            <span className="cc-approval-arg-k">{key}</span>
            {formatted.mono
              ? <pre className="cc-approval-arg-pre">{formatted.text}</pre>
              : <span className="cc-approval-arg-v">{formatted.text}</span>}
          </div>;
        })}
      {truncated && <span className="cc-muted cc-approval-truncated">Long values truncated for display.</span>}
    </div>

    {error && <p className="cc-error cc-approval-error" role="alert">{error}</p>}

    <div className="cc-approval-actions">
      <button ref={allowOnceRef} type="button" className="cc-approval-btn cc-approval-btn-primary" disabled={busy}
        onClick={() => void send({ action: 'allow-once' })}>
        <kbd aria-hidden="true">1</kbd> Allow once
      </button>
      <button type="button" className="cc-approval-btn" disabled={busy}
        onClick={() => void send({ action: 'allow-thread', scope: 'tool' })}>
        <kbd aria-hidden="true">2</kbd> This thread
      </button>
      <button type="button" className="cc-approval-btn" disabled={busy}
        title={`Always allow ${tool} on ${profile}`}
        onClick={() => void send({ action: 'always-allow', scope: 'tool' })}>
        <kbd aria-hidden="true">3</kbd> Always: {tool}
      </button>
      <button type="button" className="cc-approval-btn" disabled={busy}
        title={`Allow all write tools on ${connector} for ${profile}`}
        onClick={() => void send({ action: 'always-allow', scope: 'connector' })}>
        <kbd aria-hidden="true">4</kbd> Always: all {connector}
      </button>
      <div className="cc-approval-deny-group">
        <button type="button" className="cc-approval-btn cc-approval-btn-ghost" disabled={busy}
          aria-expanded={showNote}
          onClick={() => setShowNote(prev => !prev)}>
          Note…
        </button>
        <button type="button" className="cc-approval-btn cc-approval-btn-deny" disabled={busy}
          onClick={decline}>
          <kbd aria-hidden="true">esc</kbd> Deny
        </button>
      </div>
    </div>

    {showNote && <form className="cc-approval-note" onSubmit={e => { e.preventDefault(); decline(); }}>
      <input ref={noteRef} type="text" className="cc-input cc-approval-note-input" maxLength={500}
        placeholder="Optional note to agent (e.g. save as draft instead)…"
        value={note} onChange={e => setNote(e.target.value)} disabled={busy} />
      <button type="submit" className="cc-approval-btn cc-approval-btn-deny" disabled={busy}>
        Send denial
      </button>
    </form>}
  </div>;
}
