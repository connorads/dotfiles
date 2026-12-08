import { useState } from 'react';
import {
  experimental_DetailRow as DetailRow,
  useRpc,
} from '@get-bb/plugin-sdk/app';
import { toast } from 'sonner';
import type {
  NotificationPolicyView,
  TestNotifyResult,
  rpcContract,
} from '../../contracts.ts';
import { errorMessage, useBotsBootstrap } from './useBotsState.ts';

export function NotificationSettings() {
  const rpc = useRpc<typeof rpcContract>();
  const { data, loading, error, refresh } = useBotsBootstrap();
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [policy, setPolicy] = useState<NotificationPolicyView | null>(null);
  const [results, setResults] = useState<TestNotifyResult[] | null>(null);

  async function handleSendTest() {
    if (sending) return;
    setSending(true);
    setSendError(null);
    try {
      const res = await rpc.call('testNotify', {});
      setPolicy(res.policy);
      setResults(res.results);
      await refresh();
      if (res.delivered.length > 0) {
        toast.success('Test alert sent via BB notifications');
      } else if (res.policy.reason) {
        toast(`Policy held alert: ${res.policy.reason}`);
      } else {
        toast('Test alert checked');
      }
    } catch (err) {
      const msg = errorMessage(err);
      setSendError(msg);
      toast.error(msg);
    } finally {
      setSending(false);
    }
  }

  const notifications = data?.notifications ?? null;

  return (
    <div className="bots-surface bots-settings">
      {loading && !data && <p className="bots-muted-text">Checking notification settings…</p>}

      {error && !data && (
        <p className="bots-inline-error" role="alert">
          {error}
        </p>
      )}

      {notifications && (
        <dl className="bots-details-list">
          <DetailRow label="BB notifications">
            <span className={notifications.bbPushEnabled ? 'bots-route-ok' : 'bots-muted-text'}>
              {notifications.bbPushEnabled ? 'Enabled' : 'Disabled'}
            </span>
          </DetailRow>
          <DetailRow label="Quiet hours">
            <span className="bots-muted-text">{notifications.quietHoursSummary ?? 'None'}</span>
          </DetailRow>
          <DetailRow label="Default timezone">
            <span className="bots-muted-text">{data?.defaultTimezone ?? 'UTC'}</span>
          </DetailRow>
        </dl>
      )}

      <div className="bots-settings-test-bar">
        <button
          type="button"
          className="bots-btn bots-btn-primary"
          disabled={sending}
          onClick={() => void handleSendTest()}
        >
          {sending ? 'Sending…' : 'Send test alert'}
        </button>
      </div>

      {sendError && (
        <p className="bots-inline-error" role="alert">
          {sendError}
        </p>
      )}

      {policy && (
        <p className="bots-meta" data-testid="bots-notify-policy">
          Policy: {policy.allowed ? 'Allowed' : `Deferred (${policy.reason ?? 'suppressed'})`}
        </p>
      )}

      {results && (
        <ul className="bots-notify-results" aria-label="Delivery check results">
          {results.map(item => (
            <li key={item.channel} className="bots-notify-result" data-status={item.status}>
              <span className="bots-notify-channel">{item.channel}</span>
              <span className="bots-notify-status">{item.status}</span>
              <span className="bots-notify-detail">{item.detail}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
