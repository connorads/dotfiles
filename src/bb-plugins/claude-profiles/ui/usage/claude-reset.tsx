import { useEffect, useId, useRef, useState } from 'react';
import { useRpc } from '@get-bb/plugin-sdk/app';
import { Icon } from '../components/ui/icon.tsx';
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

  const mode = status ? status.unconfirmed ? 'Unconfirmed' : status.enabled ? 'On' : 'Off' : failure ? 'Unavailable' : null;
  return <div className="au-auto-reset">
    <span className="au-row-label">Auto-reset</span>
    {!connected ? <span className="au-note">Connect this machine to change auto-reset.</span>
      : mode === null ? <span className="au-note">Checking…</span> : <>
        <button type="button" className="au-text-button" aria-expanded={open} aria-controls={id} aria-label={`Auto-reset for ${name} · ${mode}`}
          data-tone={status?.unconfirmed ? 'warning' : undefined} onClick={() => setOpen(!open)}>{mode}<Icon name="ChevronDown" className="au-chevron size-3" /></button>
        {/* On narrow widths this empty cell holds the value at the right edge. */}
        <span className="au-row-detail" />
        {open && <div id={id} className="au-auto-reset-controls">
          {failure && <p role="alert" data-tone="critical">{failure}</p>}
          {status && <>
            <p role="status">{status.message}</p>
            {status.lastReset && !status.message.startsWith(status.lastReset) && <p>{status.lastReset}</p>}
            <p>Uses each saved reset from 30 minutes before it expires, if there is any use to clear. This machine must be awake.</p>
            <div className="au-auto-reset-actions">
              <button type="button" className="au-login-button" disabled={busy}
                onClick={() => void apply(!status.enabled)}>{status.enabled ? 'Turn off' : 'Turn on'}</button>
            </div>
          </>}
        </div>}
      </>}
  </div>;
}
