import { useState, type FormEvent } from 'react';
import { experimental_copyToClipboard, UrlLink } from '@get-bb/plugin-sdk/app';
import type { SignInView } from './contracts.ts';
import { countdown, isRemoteBrowser, message, rpc, useNow } from './store.ts';

/**
 * Where to approve a pending sign-in. Browser sign-in returns automatically on
 * loopback or a matched BB_APP_URL, and also accepts a pasted redirect URL when
 * the browser cannot reach BB directly. A code sign-in shows the code even with
 * a prefilled link, so the person can verify the page asks for the same one.
 */
export function SignInPanel({ signIn, name }: { signIn: SignInView; name: string }) {
  const now = useNow(1_000);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [showPaste, setShowPaste] = useState(false);
  const [callbackUrl, setCallbackUrl] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const remoteLoopback = signIn.kind === 'browser' && signIn.redirectMode !== 'app-url' && isRemoteBrowser();
  const pasteVisible = signIn.kind === 'browser' && (remoteLoopback || showPaste);

  async function submitCallback(event: FormEvent) {
    event.preventDefault();
    if (submitting || !callbackUrl.trim()) return;
    setSubmitting(true);
    setError(null);
    try {
      const result = await rpc().call('completeBrowserSignIn', { id: signIn.id, callbackUrl: callbackUrl.trim() });
      if (!result.ok) {
        setError(result.message);
      } else {
        setCallbackUrl('');
      }
    } catch (cause) {
      setError(message(cause));
    } finally {
      setSubmitting(false);
    }
  }

  return <div className="ex-signin" role="group" aria-label={`Sign in to ${name}`}>
    {signIn.kind === 'browser'
      ? <p className="ex-signin-line">
        {remoteLoopback
          ? `Open the sign-in page, approve ${name} in Executor, then paste the redirected localhost URL below.`
          : `Finish signing in to ${name} in your browser. BB picks it up when you approve.`}
      </p>
      : <p className="ex-signin-line">
        To sign in to {name}, approve in Executor, then come back. The page should show <code className="ex-code">{signIn.userCode}</code>.
      </p>}
    <div className="ex-signin-actions">
      <UrlLink className="ex-button ex-button-primary"
        href={signIn.kind === 'browser' ? signIn.url : signIn.verificationUriComplete ?? signIn.verificationUri}>
        {signIn.kind === 'browser' ? 'Open sign-in page' : 'Open Executor'}
      </UrlLink>
      {signIn.kind === 'browser' && !remoteLoopback && <button type="button" className="ex-button"
        aria-expanded={showPaste}
        onClick={() => {
          setShowPaste(open => !open);
          setError(null);
        }}>{showPaste ? 'Hide paste' : 'Paste callback URL'}</button>}
      {signIn.kind === 'device' && <button type="button" className="ex-button" onClick={() => {
        void experimental_copyToClipboard({ text: signIn.userCode }).then(setCopied);
      }}>{copied ? 'Copied' : 'Copy code'}</button>}
      {/* aria-disabled, not disabled: a disabled button drops keyboard focus to the page body. */}
      <button type="button" className="ex-button" aria-disabled={cancelling || undefined} onClick={() => {
        if (cancelling) return;
        setCancelling(true);
        setError(null);
        rpc().call('cancelSignIn', { id: signIn.id }).catch(cause => setError(message(cause))).finally(() => setCancelling(false));
      }}>Cancel</button>
      <span className="ex-muted ex-countdown">Expires in {countdown(signIn.expiresAt, now)}</span>
    </div>
    {pasteVisible && <form className="ex-signin-paste" aria-label={`Paste callback URL for ${name}`} onSubmit={event => void submitCallback(event)}>
      <input
        className="ex-input"
        aria-label="Callback URL"
        placeholder="Paste redirected URL (http://127.0.0.1:…/oauth/callback?…)"
        readOnly={submitting}
        value={callbackUrl}
        onChange={event => {
          setCallbackUrl(event.target.value);
          setError(null);
        }}
      />
      <button type="submit" className="ex-button" aria-disabled={submitting || !callbackUrl.trim() || undefined}>
        {submitting ? 'Completing…' : 'Complete sign-in'}
      </button>
    </form>}
    {error && <p className="ex-error" role="alert">{error}</p>}
  </div>;
}
