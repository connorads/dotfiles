import { useEffect, useId, useRef, useState } from 'react';
import { useRpc } from '@get-bb/plugin-sdk/app';
import { Icon } from '../components/ui/icon.tsx';
import type { rpcContract } from '../../contracts.ts';
import type { ResetAction, ResetState } from '../../src/accounts/usage/codex-reset.ts';

export function CodexReset({ hostId, connected }: { hostId: string; connected: boolean }) {
  const rpc = useRpc<typeof rpcContract>();
  const id = useId();
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<ResetState | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [trigger, setTrigger] = useState('98');
  const version = useRef(0);
  const writing = useRef(false);
  useEffect(() => {
    if (!connected) return;
    let active = true;
    function read() {
      if (writing.current) return;
      const request = ++version.current;
      void rpc.call('codexReset.status', { hostId }).then(value => {
        if (active && version.current === request) { setStatus(value); setFailure(null); }
      }).catch(() => {
        if (active && version.current === request) setFailure('Could not read auto-reset on this machine.');
      });
    }
    read();
    const timer = window.setInterval(read, 30_000);
    return () => { active = false; window.clearInterval(timer); };
  }, [connected, hostId, rpc]);

  async function apply(action: ResetAction) {
    if (writing.current) return;
    writing.current = true;
    version.current++;
    setBusy(true);
    setFailure(null);
    try { setStatus(await rpc.call('codexReset.set', { hostId, action })); }
    catch { setFailure('Could not confirm the change. Check this machine’s Codex login and try again.'); }
    finally { writing.current = false; setBusy(false); }
  }

  const valid = trigger === 'blocked' || /^[0-9]{1,3}$/.test(trigger) && Number(trigger) >= 1 && Number(trigger) <= 100;
  const selected = trigger === 'blocked' ? trigger : Number(trigger);
  const mode = status ? status.review ? 'Review needed' : { off: 'Off', once: 'Armed once', always: 'Always armed' }[status.mode] : failure ? 'Unavailable' : null;
  const armed = status && status.mode !== 'off' && !status.review ? status.trigger === 'blocked' ? 'when blocked' : `at ${status.trigger}%` : null;
  return <div className="au-auto-reset">
    <span className="au-row-label">Auto-reset</span>
    {!connected ? <span className="au-note">Connect this machine to change auto-reset.</span>
      : mode === null ? <span className="au-note">Checking…</span> : <>
        <button type="button" className="au-text-button" aria-expanded={open} aria-controls={id} aria-label={`Auto-reset · ${mode}`}
          data-tone={status?.review ? 'warning' : undefined} onClick={() => {
            if (!open && status) setTrigger(String(status.trigger));
            setOpen(!open);
          }}>{mode}<Icon name="ChevronDown" className="au-chevron size-3" /></button>
        {/* On narrow widths this cell holds the value at the right edge, even while empty. */}
        <span className="au-row-detail">{armed}</span>
        {open && <div id={id} className="au-auto-reset-controls">
          {failure && <p role="alert" data-tone="critical">{failure}</p>}
          {status && <>
            <p role="status">{status.message}</p>
            {status.lastReset && status.lastReset !== status.message && <p>{status.lastReset}</p>}
            <p>Applies to this machine’s Codex CLI login.</p>
            <div className="au-auto-reset-actions">
              <select aria-label="Trigger" value={trigger === 'blocked' ? 'blocked' : 'percentage'} disabled={busy || status.review}
                onChange={event => setTrigger(event.target.value === 'blocked' ? 'blocked' : '98')}>
                <option value="percentage">5-hour or weekly at</option>
                <option value="blocked">Codex blocks usage</option>
              </select>
              {trigger !== 'blocked' && <span className="au-threshold"><input type="number" inputMode="numeric" min="1" max="100" aria-label="Usage threshold (%)"
                value={trigger} disabled={busy || status.review} onChange={event => setTrigger(event.target.value)} />%</span>}
              <button type="button" className="au-login-button" disabled={busy || status.mode === 'off' && !status.review}
                onClick={() => void apply({ mode: 'off' })}>Off</button>
              <button type="button" className="au-login-button" disabled={busy || status.review || !valid}
                onClick={() => void apply({ mode: 'once', trigger: selected })}>Arm once</button>
              <button type="button" className="au-login-button" disabled={busy || status.review || !valid}
                onClick={() => void apply({ mode: 'always', trigger: selected })}>Always</button>
            </div>
          </>}
        </div>}
      </>}
  </div>;
}
