import { ApprovalClock } from './approval-clock.tsx';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type { PluginPendingInteractionProps } from '@get-bb/plugin-sdk/app';
import { approvalKeyAction, readApprovalKeyContext, type ApprovalKeyAction } from './src/approval-keys.ts';
import {
  approvalPayloadSchema,
  type ApprovalResponse,
  type InputField,
} from './src/approval.ts';

const RESPONSES: Record<Exclude<ApprovalKeyAction, 'deny' | 'close-note'>, ApprovalResponse> = {
  'allow-once': { action: 'allow-once' },
  'allow-thread': { action: 'allow-thread', scope: 'tool' },
  'always-tool': { action: 'always-allow', scope: 'tool' },
  'always-all': { action: 'always-allow', scope: 'app' },
};

function formatArgValue(value: unknown): { text: string; mono: boolean } {
  if (typeof value === 'string') return { text: value, mono: false };
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
    return { text: String(value), mono: true };
  }
  return { text: JSON.stringify(value, null, 2), mono: true };
}

function initialFormValues(fields: readonly InputField[]): Record<string, string | boolean> {
  const values: Record<string, string | boolean> = {};
  for (const field of fields) {
    if (field.type === 'boolean') {
      values[field.name] = typeof field.default === 'boolean' ? field.default : false;
    } else if (field.default !== undefined) {
      values[field.name] = String(field.default);
    } else if (field.enum && field.enum.length > 0) {
      values[field.name] = field.enum[0]!;
    } else {
      values[field.name] = '';
    }
  }
  return values;
}

export function ApprovalCard(props: PluginPendingInteractionProps) {
  const { interaction } = props;
  const parsed = approvalPayloadSchema.safeParse(interaction.payload);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showNote, setShowNote] = useState(false);
  const [note, setNote] = useState('');
  const [formValues, setFormValues] = useState<Record<string, string | boolean>>(() =>
    parsed.success && parsed.data.kind === 'input' ? initialFormValues(parsed.data.fields) : {},
  );
  const cardRef = useRef<HTMLDivElement>(null);
  const noteRef = useRef<HTMLInputElement>(null);
  const allowOnceRef = useRef<HTMLButtonElement>(null);
  // Synchronous, so a second key or click before React renders again sends no second answer.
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
    const trimmed = showNote ? note.trim() : '';
    void send(trimmed ? { action: 'deny', note: trimmed } : { action: 'deny' });
  }, [note, send, showNote]);

  useEffect(() => {
    if (showNote) noteRef.current?.focus({ preventScroll: true });
  }, [showNote]);

  const isApproval = parsed.success && parsed.data.kind === 'approval';
  const onceOnly = parsed.success && parsed.data.kind === 'approval' && parsed.data.onceOnly;

  useEffect(() => {
    if (!isApproval) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const card = cardRef.current;
      if (!card || sending.current) return;
      const action = approvalKeyAction(event, readApprovalKeyContext(event.target, card, noteRef.current));
      if (!action || (onceOnly && !['deny','allow-once','close-note'].includes(action))) return;
      event.preventDefault();
      if (action === 'close-note') {
        setShowNote(false);
        setNote('');
        allowOnceRef.current?.focus({ preventScroll: true });
      } else if (action === 'deny') decline();
      else void send(RESPONSES[action]);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [decline, isApproval, onceOnly, send]);

  if (!parsed.success) {
    return <div className="ex-approval" role="region" aria-label={interaction.title}>
      <strong>{interaction.title}</strong>
      <p className="ex-error">Approval details could not be read.</p>
      <div className="ex-approval-actions">
        <button type="button" className="ex-button" onClick={() => void propsRef.current.cancel()}>Dismiss</button>
      </div>
    </div>;
  }

  const data = parsed.data;
  // aria-disabled, not disabled: a disabled button drops keyboard focus to the page body.
  const waiting = busy || undefined;
  const heading = <div className="ex-approval-head">
    <div className="ex-approval-title">
      <span className="ex-badge">{data.connectionName}</span>
      <strong>{data.appName}</strong>
      <span className="ex-muted" aria-hidden="true">/</span>
      <code className="ex-approval-tool">{data.tool}</code>
    </div>
    <ApprovalClock createdAt={interaction.createdAt} expiresAt={interaction.expiresAt ?? data.expiresAt ?? null}/>
    {data.accounts && data.accounts.length > 0 && <span className="ex-muted">{data.accounts.join(', ')}</span>}
  </div>;
  const failure = error && <p className="ex-error" role="alert">{error}</p>;

  if (data.kind === 'input') {
    const submitForm = (event: FormEvent) => {
      event.preventDefault();
      if (busy) return;
      const content: Record<string, string | number | boolean> = {};
      for (const field of data.fields) {
        const raw = formValues[field.name];
        if (field.type === 'boolean') {
          content[field.name] = Boolean(raw);
          continue;
        }
        const text = typeof raw === 'string' ? raw.trim() : '';
        if (text.length === 0) {
          if (field.required) {
            setError(`${field.title ?? field.name} is required.`);
            return;
          }
          continue;
        }
        if (field.type === 'number' || field.type === 'integer') {
          const num = Number(text);
          if (!Number.isFinite(num) || (field.type === 'integer' && !Number.isInteger(num))) {
            setError(`${field.title ?? field.name} must be a valid ${field.type}.`);
            return;
          }
          content[field.name] = num;
        } else {
          content[field.name] = text;
        }
      }
      void send({ action: 'submit', content });
    };

    return <form className="ex-approval" data-bb-approval-card role="region" aria-label={`Input for ${data.appName} ${data.tool}`} onSubmit={submitForm}>
      {heading}
      <p className="ex-approval-desc">{data.message}</p>

      {data.fields.length > 0 && <div className="ex-approval-fields">
        {data.fields.map((field) => {
          const id = `ex-field-${interaction.id}-${field.name}`;
          const label = field.title ?? field.name;
          if (field.type === 'boolean') {
            return <label key={field.name} className="ex-approval-checkbox" htmlFor={id}>
              <input id={id} type="checkbox" checked={Boolean(formValues[field.name])} disabled={busy}
                onChange={e => setFormValues(prev => ({ ...prev, [field.name]: e.target.checked }))} />
              <span>{label}</span>
              {field.description && <span className="ex-muted">{field.description}</span>}
            </label>;
          }
          if (field.enum && field.enum.length > 0) {
            return <div key={field.name} className="ex-approval-field">
              <label htmlFor={id} className="ex-approval-field-label">{label}{field.required ? ' *' : ''}</label>
              <select id={id} className="ex-select" aria-required={field.required || undefined} value={String(formValues[field.name] ?? '')} disabled={busy}
                onChange={e => setFormValues(prev => ({ ...prev, [field.name]: e.target.value }))}>
                {field.enum.map(option => <option key={option} value={option}>{option}</option>)}
              </select>
            </div>;
          }
          const numeric = field.type === 'number' || field.type === 'integer';
          return <div key={field.name} className="ex-approval-field">
            <label htmlFor={id} className="ex-approval-field-label">{label}{field.required ? ' *' : ''}</label>
            <input id={id} className="ex-input" type={numeric ? 'number' : 'text'}
              step={numeric ? (field.type === 'integer' ? 1 : 'any') : undefined}
              aria-required={field.required || undefined}
              placeholder={field.description ?? ''}
              value={String(formValues[field.name] ?? '')}
              readOnly={busy}
              onChange={e => setFormValues(prev => ({ ...prev, [field.name]: e.target.value }))} />
          </div>;
        })}
      </div>}

      {failure}

      <div className="ex-approval-actions">
        <button type="submit" className="ex-button ex-button-primary" aria-disabled={waiting}>Submit</button>
        <div className="ex-approval-deny-group">
          <button type="button" className="ex-button ex-button-quiet" aria-disabled={waiting}
            onClick={() => void send({ action: 'cancel' })}>Cancel</button>
        </div>
      </div>
    </form>;
  }

  const entries = Object.entries(data.arguments);

  return <div ref={cardRef} className="ex-approval" data-bb-approval-card role="region" aria-label={`Approve ${data.appName} ${data.tool}`}>
    {heading}
    {data.message && <p className="ex-approval-desc">{data.message}</p>}

    {entries.length > 0 && <div className="ex-approval-args">
      {entries.map(([key, value]) => {
        const formatted = formatArgValue(value);
        return <div key={key} className="ex-approval-arg">
          <span className="ex-approval-arg-k">{key}</span>
          {formatted.mono
            ? <pre className="ex-approval-arg-v">{formatted.text}</pre>
            : <span className="ex-approval-arg-v">{formatted.text}</span>}
        </div>;
      })}
    </div>}
    {/* Outside the scrolling list, so nobody approves without seeing it. */}
    {data.truncated && <p className="ex-muted">Long values truncated for display.</p>}

    {failure}

    <div className="ex-approval-actions">
      <button ref={allowOnceRef} type="button" className="ex-button ex-button-primary" aria-disabled={waiting}
        onClick={() => void send(RESPONSES['allow-once'])}>
        <kbd className="bbp-kbd" aria-hidden="true">1</kbd> Allow once
      </button>
      {!onceOnly && <>
      <button type="button" className="ex-button" aria-disabled={waiting}
        title={`Allow ${data.appName} / ${data.tool} on ${data.connectionName} in this thread`}
        onClick={() => void send(RESPONSES['allow-thread'])}>
        <kbd className="bbp-kbd" aria-hidden="true">2</kbd> This thread
      </button>
      <div className="ex-approval-standing">
      <button type="button" className="ex-button" aria-disabled={waiting}
        title={`Always allow ${data.appName} / ${data.tool} on ${data.connectionName}`}
        onClick={() => void send(RESPONSES['always-tool'])}>
        <kbd className="bbp-kbd" aria-hidden="true">3</kbd> Always this tool
      </button>
      <button type="button" className="ex-button" aria-disabled={waiting}
        title={`Always allow all ${data.appName} tools on ${data.connectionName}`}
        onClick={() => void send(RESPONSES['always-all'])}>
        <kbd className="bbp-kbd" aria-hidden="true">4</kbd> <span className="ex-button-label">Always all {data.appName}</span>
      </button>
      </div>
      </>}
      <div className="ex-approval-deny-group">
        <button type="button" className="ex-button" aria-disabled={waiting} onClick={decline}>
          <kbd className="bbp-kbd" aria-hidden="true">esc</kbd> Deny
        </button>
        <button type="button" className="ex-button ex-button-note" aria-disabled={waiting} aria-expanded={showNote}
          aria-label="Deny with a note" title="Deny with a note"
          onClick={() => {
            if (busy) return;
            setShowNote(prev => {
              if (prev) setNote('');
              return !prev;
            });
          }}>
          <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
            <path d="M2.5 13.5l.7-3 7.6-7.6 2.3 2.3-7.6 7.6zM9.3 4.4l2.3 2.3" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
          </svg>
        </button>
      </div>
    </div>

    {showNote && <form className="ex-approval-note" onSubmit={e => { e.preventDefault(); decline(); }}>
      <input ref={noteRef} type="text" className="ex-input" maxLength={500} aria-label="Note to agent"
        placeholder="Optional note to agent (e.g. save as draft instead)…"
        value={note} onChange={e => setNote(e.target.value)} readOnly={busy} />
      <button type="submit" className="ex-button" aria-disabled={waiting}>Send denial</button>
    </form>}
  </div>;
}
