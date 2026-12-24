import { useEffect, useId, useRef, useState } from 'react';
import { useRpc } from '@get-bb/plugin-sdk/app';
import type { rpcContract } from '../../contracts.ts';
import type { ClaudeResetState } from '../../src/accounts/usage/claude-reset.ts';

export function ClaudeReset({ hostId, profileId, name, connected }: { hostId: string; profileId: string; name: string; connected: boolean }) {
  const rpc = useRpc<typeof rpcContract>();
  const id = useId();
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<ClaudeResetState | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const version = useRef(0);
  const writing = useRef(false);
  useEffect(() => {
    if (!connected) return;
    let active = true;
    function read() {
      if (writing.current) return;
      const request = ++version.current;
      void rpc.call('claudeReset.status', { hostId, profileId }).then(value => {
        if (active && version.current === request) { setStatus(value); setFailure(null); }
      }).catch(() => {
        if (active && version.current === request) setFailure('Could not read auto-reset on this machine.');
      });
    }
    read();
    const timer = window.setInterval(read, 60_000);
    return () => { active = false; window.clearInterval(timer); };
  }, [connected, hostId, profileId, rpc]);

  async function apply(enabled: boolean) {
    if (writing.current) return;
    writing.current = true;
    version.current++;
    setBusy(true);
    setFailure(null);
    try { setStatus(await rpc.call('claudeReset.set', { hostId, profileId, enabled })); }
    catch (error) { setFailure(error instanceof Error && error.message ? error.message : 'Could not change auto-reset.'); }
    finally { writing.current = false; setBusy(false); }
  }

  const mode = status === null ? '' : status.unconfirmed ? ' · Unconfirmed' : status.enabled ? ' · On' : ' · Off';
  return <div className="au-auto-reset">
    <button type="button" className="au-login-button" aria-expanded={open} aria-controls={id} aria-label={`Auto-reset for ${name}${mode}`}
      onClick={() => setOpen(!open)}>Auto-reset{mode}</button>
    {open && <div id={id} className="au-auto-reset-controls">
      {!connected ? <p>Connect this machine to change auto-reset.</p> : <>
        {failure && <p role="alert">{failure}</p>}
        <p role="status">{status?.message ?? (failure ? '' : 'Checking auto-reset…')}</p>
        {status?.lastReset && !status.message.startsWith(status.lastReset) && <p>{status.lastReset}</p>}
        {status && <>
          <p>Uses each saved reset from 30 minutes before it expires, if there is any use to clear. This machine must be awake.</p>
          <div className="au-auto-reset-actions">
            <button type="button" className="au-login-button" disabled={busy}
              onClick={() => void apply(!status.enabled)}>{status.enabled ? 'Turn off' : 'Turn on'}</button>
          </div>
        </>}
      </>}
    </div>}
  </div>;
}
