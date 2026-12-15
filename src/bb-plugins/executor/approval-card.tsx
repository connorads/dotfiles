import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type { PluginPendingInteractionProps } from '@get-bb/plugin-sdk/app';
import {
  approvalPayloadSchema,
  type ApprovalResponse,
  type InputField,
} from './src/approval.ts';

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

  const isApproval = parsed.success && parsed.data.kind === 'approval';

  useEffect(() => {
    if (!isApproval) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (busy || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target;
      if (target instanceof Element && target.closest('input, textarea, select')) {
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
      else if (event.key === '4') { event.preventDefault(); void send({ action: 'always-allow', scope: 'app' }); }
      else if (event.key === 'Escape') { event.preventDefault(); decline(); }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [busy, decline, isApproval, send]);

  if (!parsed.success) {
    return <div className="ex-approval" role="region" aria-label={interaction.title}>
      <div className="ex-approval-head">
        <strong>{interaction.title}</strong>
      </div>
      <p className="text-xs text-destructive">Approval details could not be read.</p>
      <div className="ex-approval-actions">
        <button type="button" className="ex-approval-btn ex-approval-btn-deny" disabled={busy} onClick={() => void propsRef.current.cancel()}>
          Dismiss
        </button>
      </div>
    </div>;
  }

  const data = parsed.data;
  const accountLabel = data.accounts && data.accounts.length > 0 ? data.accounts.join(', ') : null;

  if (data.kind === 'input') {
    const submitForm = (event: FormEvent) => {
      event.preventDefault();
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

    return <form className="ex-approval" role="region" aria-label={`Input for ${data.appName} ${data.tool}`} onSubmit={submitForm}>
      <div className="ex-approval-head">
        <div className="ex-approval-title">
          <span className="ex-badge ex-badge-conn">{data.connectionName}</span>
          <span className="ex-approval-app">{data.appName}</span>
          <span className="ex-approval-muted" aria-hidden="true">/</span>
          <code className="ex-approval-tool">{data.tool}</code>
          <span className="ex-badge ex-badge-input">input</span>
        </div>
        {accountLabel && <span className="ex-approval-account">{accountLabel}</span>}
      </div>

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
              {field.description && <span className="ex-approval-muted">{field.description}</span>}
            </label>;
          }
          if (field.enum && field.enum.length > 0) {
            return <div key={field.name} className="ex-approval-field">
              <label htmlFor={id} className="ex-approval-field-label">{label}{field.required ? ' *' : ''}</label>
              <select id={id} className="ex-select" value={String(formValues[field.name] ?? '')} disabled={busy}
                onChange={e => setFormValues(prev => ({ ...prev, [field.name]: e.target.value }))}>
                {field.enum.map(option => <option key={option} value={option}>{option}</option>)}
              </select>
            </div>;
          }
          return <div key={field.name} className="ex-approval-field">
            <label htmlFor={id} className="ex-approval-field-label">{label}{field.required ? ' *' : ''}</label>
            <input id={id} className="ex-input" type={field.type === 'number' || field.type === 'integer' ? 'number' : 'text'}
              step={field.type === 'integer' ? 1 : 'any'}
              placeholder={field.description ?? ''}
              value={String(formValues[field.name] ?? '')}
              disabled={busy}
              onChange={e => setFormValues(prev => ({ ...prev, [field.name]: e.target.value }))} />
          </div>;
        })}
      </div>}

      {error && <p className="ex-approval-error text-xs text-destructive" role="alert">{error}</p>}

      <div className="ex-approval-actions">
        <button type="submit" className="ex-approval-btn ex-approval-btn-primary" disabled={busy}>
          Submit
        </button>
        <div className="ex-approval-deny-group">
          <button type="button" className="ex-approval-btn ex-approval-btn-deny" disabled={busy}
            onClick={() => void send({ action: 'cancel' })}>
            Cancel
          </button>
        </div>
      </div>
    </form>;
  }

  const entries = Object.entries(data.arguments);

  return <div className="ex-approval" role="region" aria-label={`Approve ${data.appName} ${data.tool}`}>
    <div className="ex-approval-head">
      <div className="ex-approval-title">
        <span className="ex-badge ex-badge-conn">{data.connectionName}</span>
        <span className="ex-approval-app">{data.appName}</span>
        <span className="ex-approval-muted" aria-hidden="true">/</span>
        <code className="ex-approval-tool">{data.tool}</code>
        <span className="ex-badge ex-badge-write">writes</span>
      </div>
      {accountLabel && <span className="ex-approval-account">{accountLabel}</span>}
    </div>

    <div className="ex-approval-args">
      {entries.length === 0
        ? <span className="ex-approval-muted">(no arguments)</span>
        : entries.map(([key, value]) => {
          const formatted = formatArgValue(value);
          return <div key={key} className="ex-approval-arg">
            <span className="ex-approval-arg-k">{key}</span>
            {formatted.mono
              ? <pre className="ex-approval-arg-pre">{formatted.text}</pre>
              : <span className="ex-approval-arg-v">{formatted.text}</span>}
          </div>;
        })}
      {data.truncated && <span className="ex-approval-muted ex-approval-truncated">Long values truncated for display.</span>}
    </div>

    {error && <p className="ex-approval-error text-xs text-destructive" role="alert">{error}</p>}

    <div className="ex-approval-actions">
      <button ref={allowOnceRef} type="button" className="ex-approval-btn ex-approval-btn-primary" disabled={busy}
        onClick={() => void send({ action: 'allow-once' })}>
        <kbd aria-hidden="true">1</kbd> Allow once
      </button>
      <button type="button" className="ex-approval-btn" disabled={busy}
        onClick={() => void send({ action: 'allow-thread', scope: 'tool' })}>
        <kbd aria-hidden="true">2</kbd> This thread
      </button>
      <button type="button" className="ex-approval-btn" disabled={busy}
        title={`Always allow ${data.tool} on ${data.connectionName}`}
        onClick={() => void send({ action: 'always-allow', scope: 'tool' })}>
        <kbd aria-hidden="true">3</kbd> Always: {data.tool}
      </button>
      <button type="button" className="ex-approval-btn" disabled={busy}
        title={`Always allow all ${data.appName} tools on ${data.connectionName}`}
        onClick={() => void send({ action: 'always-allow', scope: 'app' })}>
        <kbd aria-hidden="true">4</kbd> Always: all {data.appName}
      </button>
      <div className="ex-approval-deny-group">
        <button type="button" className="ex-approval-btn ex-approval-btn-ghost" disabled={busy}
          aria-expanded={showNote}
          onClick={() => setShowNote(prev => !prev)}>
          Note…
        </button>
        <button type="button" className="ex-approval-btn ex-approval-btn-deny" disabled={busy}
          onClick={decline}>
          <kbd aria-hidden="true">esc</kbd> Deny
        </button>
      </div>
    </div>

    {showNote && <form className="ex-approval-note" onSubmit={e => { e.preventDefault(); decline(); }}>
      <input ref={noteRef} type="text" className="ex-input ex-approval-note-input" maxLength={500}
        placeholder="Optional note to agent (e.g. save as draft instead)…"
        value={note} onChange={e => setNote(e.target.value)} disabled={busy} />
      <button type="submit" className="ex-approval-btn ex-approval-btn-deny" disabled={busy}>
        Send denial
      </button>
    </form>}
  </div>;
}
