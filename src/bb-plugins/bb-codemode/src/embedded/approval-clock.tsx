import { useEffect, useState } from 'react';
import './deck.css';

function duration(seconds: number) {
  return Math.floor(seconds / 60) + 'm ' + String(seconds % 60).padStart(2, '0') + 's';
}

export function ApprovalClock({ createdAt, expiresAt }: { createdAt: number; expiresAt: number | null }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  if (!Number.isFinite(createdAt)) return null;
  const total = expiresAt == null ? 1200 : Math.max(1, Math.ceil((expiresAt - createdAt) / 1000));
  const elapsed = Math.max(0, Math.floor((now - createdAt) / 1000));
  const remaining = expiresAt == null ? null : Math.max(0, Math.ceil((expiresAt - now) / 1000));
  const warning = Math.min(120, Math.floor(total / 5));
  const urgent = (remaining ?? total - elapsed) <= warning;
  const announcement = warning === 120 ? '2 minutes' : warning + (warning === 1 ? ' second' : ' seconds');
  return (
    <div className="ea-clock" data-urgent={urgent}>
      <progress aria-label="Elapsed approval wait in seconds" max={total} value={Math.min(total, elapsed)} />
      {remaining !== 0 && (
        <span className="ea-time">
          {remaining === null ? 'Waiting ' + duration(elapsed) : duration(remaining) + ' left'}
        </span>
      )}
      {/* Read out once. The countdown already shows this until it runs out. */}
      <span role="status" aria-atomic="true" className={remaining === 0 ? 'ea-time' : 'ea-sr-only'}>
        {urgent && (remaining === 0 ? 'Expired' : remaining === null ? 'Long wait' : 'Expires within ' + announcement)}
      </span>
    </div>
  );
}
