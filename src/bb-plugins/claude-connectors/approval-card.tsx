import { useCallback, useEffect, useRef, useState } from 'react';
import type { PluginPendingInteractionProps } from '@get-bb/plugin-sdk/app';
import { approvalKeyAction, readApprovalKeyContext, type ApprovalKeyAction } from './src/approval-keys.ts';
import { approvalPayloadSchema, type ApprovalResponse } from './src/approval.ts';

const RESPONSES: Partial<Record<ApprovalKeyAction, ApprovalResponse>> = {
  'allow-once': { action: 'allow-once' },
  'allow-thread': { action: 'allow-thread', scope: 'tool' },
  'always-tool': { action: 'always-allow', scope: 'tool' },
  'always-all': { action: 'always-allow', scope: 'connector' },
};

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
  const cardRef = useRef<HTMLDivElement>(null);
  const noteRef = useRef<HTMLInputElement>(null);
  const noteToggleRef = useRef<HTMLButtonElement>(null);
  /** Synchronous, so a second key or click before React re-renders never sends a second answer. */
  const sending = useRef(false);
  const propsRef = useRef(props);
  propsRef.current = props;

  const send = useCallback(async (response: ApprovalResponse) => {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setError(null);
    try {
      await propsRef.current.submit(response);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      sending.current = false;
      setBusy(false);
    }
  }, []);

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
      const card = cardRef.current;
      if (!card || sending.current) return;
      const action = approvalKeyAction(event, readApprovalKeyContext(event.target, card, noteRef.current));
      if (!action) return;
      event.preventDefault();
      if (action === 'close-note') {
        setShowNote(false);
        noteToggleRef.current?.focus({ preventScroll: true });
      } else if (action === 'deny') decline();
      else void send(RESPONSES[action]!);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [decline, parsed.success, send]);

  if (!parsed.success) {
    return <div ref={cardRef} className="cc-approval" data-bb-approval-card role="region" aria-label={interaction.title}>
      <strong className="cc-approval-title">{interaction.title}</strong>
      <p className="cc-error">Approval details could not be read.</p>
      <div className="cc-approval-actions">
        <button type="button" className="cc-btn" onClick={() => void propsRef.current.cancel()}>Dismiss</button>
      </div>
    </div>;
  }

  const { profile, connector, tool, description, arguments: args, truncated } = parsed.data;
  const entries = Object.entries(args);
  const waiting = busy || undefined;

  return <div ref={cardRef} className="cc-approval" data-bb-approval-card role="region" aria-label={`Approve ${connector} ${tool}`}>
    <div className="cc-approval-title">
      <span className="cc-badge">{profile}</span>
      <strong>{connector}</strong>
      <span className="cc-muted" aria-hidden="true">/</span>
      <code>{tool}</code>
    </div>

    {description && <p className="cc-approval-desc">{description.split('\n')[0]}</p>}

    {(entries.length > 0 || truncated) && <div className="cc-approval-args">
      {entries.map(([key, value]) => {
        const formatted = formatArgValue(value);
        return <div key={key} className="cc-approval-arg">
          <span className="cc-approval-arg-k">{key}</span>
          {formatted.mono
            ? <pre className="cc-approval-arg-v">{formatted.text}</pre>
            : <span className="cc-approval-arg-v">{formatted.text}</span>}
        </div>;
      })}
      {truncated && <span className="cc-muted">Long values truncated for display.</span>}
    </div>}

    {error && <p className="cc-error" role="alert">{error}</p>}

    <div className="cc-approval-actions">
      <button type="button" className="cc-btn cc-btn-primary" aria-disabled={waiting}
        onClick={() => void send({ action: 'allow-once' })}>
        <kbd className="bbp-kbd" aria-hidden="true">1</kbd> Allow once
      </button>
      <button type="button" className="cc-btn" aria-disabled={waiting}
        title={`Allow ${tool} on ${connector} for ${profile} in this thread`}
        onClick={() => void send({ action: 'allow-thread', scope: 'tool' })}>
        <kbd className="bbp-kbd" aria-hidden="true">2</kbd> This thread
      </button>
      <button type="button" className="cc-btn" aria-disabled={waiting}
        title={`Always allow ${tool} on ${connector} for ${profile}`}
        onClick={() => void send({ action: 'always-allow', scope: 'tool' })}>
        <kbd className="bbp-kbd" aria-hidden="true">3</kbd> Always this tool
      </button>
      <button type="button" className="cc-btn" aria-disabled={waiting}
        title={`Always allow all write tools on ${connector} for ${profile}`}
        onClick={() => void send({ action: 'always-allow', scope: 'connector' })}>
        <kbd className="bbp-kbd" aria-hidden="true">4</kbd> <span className="cc-btn-label">Always all {connector}</span>
      </button>
      <div className="cc-approval-deny-group">
        <button ref={noteToggleRef} type="button" className="cc-btn cc-btn-quiet" aria-disabled={waiting} aria-expanded={showNote}
          onClick={() => { if (!busy) setShowNote(prev => !prev); }}>
          Note…
        </button>
        <button type="button" className="cc-btn cc-btn-quiet" aria-disabled={waiting} onClick={decline}>
          <kbd className="bbp-kbd" aria-hidden="true">esc</kbd> Deny
        </button>
      </div>
    </div>

    {showNote && <form className="cc-approval-note" onSubmit={e => { e.preventDefault(); decline(); }}>
      <input ref={noteRef} type="text" className="cc-input" maxLength={500} aria-label="Note to agent"
        placeholder="Optional note to agent (e.g. save as draft instead)…"
        value={note} onChange={e => setNote(e.target.value)} readOnly={busy} />
      <button type="submit" className="cc-btn" aria-disabled={waiting}>Send denial</button>
    </form>}
  </div>;
}
