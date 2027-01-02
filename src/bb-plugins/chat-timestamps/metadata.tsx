import { useEffect, useSyncExternalStore } from 'react';
import type { ExperimentalMessageMetadataProps } from '@get-bb/plugin-sdk/app';
import { getTimes, onTimes, wantRow } from './store';

const GAP_MS = 10 * 60 * 1000;

function useMessageTime(id: string, trackWanted: boolean) {
  useEffect(() => (trackWanted ? wantRow(id) : undefined), [id, trackWanted]);
  return useSyncExternalStore(
    onTimes,
    () => getTimes().get(id),
    () => undefined,
  );
}

export function GapMarker({ message }: ExperimentalMessageMetadataProps) {
  const recorded = useMessageTime(message.id, true);
  if (!recorded || recorded.previousTimestamp === undefined) return null;

  const date = new Date(recorded.timestamp);
  const previous = recorded.previousTimestamp;
  const changedDay = previous !== null && date.toDateString() !== new Date(previous).toDateString();
  if (previous !== null && !changedDay && recorded.timestamp - previous < GAP_MS) return null;

  const iso = date.toISOString();
  const full = date.toLocaleString(undefined, { dateStyle: 'full', timeStyle: 'long' });
  const today = date.toDateString() === new Date().toDateString();
  const day = today ? 'Today' : date.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  const clock = date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  const name = `Conversation ${previous === null ? 'starts' : 'resumes'}`;

  return (
    <time className="bb-message-time" dateTime={iso} title={full} aria-label={`${name} ${full}`}>
      {`${day} · ${clock}`}
    </time>
  );
}

export function ExactTime({ message }: ExperimentalMessageMetadataProps) {
  const recorded = useMessageTime(message.id, false);
  const timestamp = recorded?.timestamp ?? message.createdAt;
  if (!Number.isFinite(timestamp)) return null;

  const date = new Date(timestamp);
  const iso = date.toISOString();
  const full = date.toLocaleString(undefined, { dateStyle: 'full', timeStyle: 'long' });
  const clock = date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });

  return (
    <time
      className="bb-message-exact"
      dateTime={iso}
      title={full}
      aria-label={`Message ${message.role === 'assistant' ? 'started' : 'sent'} ${full}`}
    >
      {clock}
    </time>
  );
}
