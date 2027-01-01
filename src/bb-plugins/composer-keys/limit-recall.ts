import { draftFromInput, isEmptyDraft, isRecord, type Draft } from './prompt-input.ts';

// Finds the prompt a usage limit refused, so it can go back into the composer.
export const RECALL_WINDOW_MS = 60_000;
const REMEMBERED_FAILURES = 256;

export interface FailureRow { id: string; seq: number | string; type: string; createdAt: number; scope?: unknown; data: unknown }
export interface Refusal { id: string; requestId: string; failedAt: number; draft: Draft }

const LIMITS: readonly unknown[] = ['rate-limit', 'billing', 'budget-exceeded'];

export const isLimitError = (error: unknown) => isRecord(error) && (LIMITS.includes(error.category) || error.httpStatusCode === 429);

const turnOf = ({ scope }: FailureRow) => isRecord(scope) && scope.kind === 'turn' && typeof scope.turnId === 'string' ? scope.turnId : null;

const isLimitFailure = ({ type, data }: FailureRow) =>
  type === 'provider/error' && isRecord(data) && data.willRetry !== true && isLimitError(data.errorInfo);

// Providers can deliver the refusal itself as a reply, so messages are not a sign of work done.
const MESSAGES: readonly unknown[] = ['userMessage', 'agentMessage', 'reasoning'];
const isWork = ({ type, data }: FailureRow) => type === 'item/started' && isRecord(data) && isRecord(data.item) && !MESSAGES.includes(data.item.type);

// The limit that ended this request. BB either rejects a request by its id, or records which turn
// accepted it. A failure tied to neither may belong to something else, so it does not count.
function limitFailure(later: readonly FailureRow[], requestId: string) {
  const about = (type: string, key: string) => later.find(row => row.type === type && isRecord(row.data) && row.data[key] === requestId);
  const rejection = about('client/turn/rejected', 'requestId');
  if (rejection) return isRecord(rejection.data) && rejection.data.reason === 'rate_limited' ? rejection : undefined;
  const accepted = about('turn/input/accepted', 'clientRequestId');
  const turnId = accepted ? turnOf(accepted) : null;
  if (turnId === null) return undefined;
  const turn = later.filter(row => turnOf(row) === turnId);
  const end = turn.find(row => row.type === 'turn/completed');
  // Sending a half-done turn again would repeat what it already did.
  if (!isRecord(end?.data) || end.data.status !== 'failed' || turn.some(isWork)) return undefined;
  return turn.find(isLimitFailure);
}

// Only the latest request counts, and only when the user typed it.
export function findRefusal(rows: readonly FailureRow[], { now, maxAgeMs }: { now: number; maxAgeMs: number }): Refusal | null {
  const newestFirst = [...rows].sort((a, b) => Number(b.seq) - Number(a.seq));
  const at = newestFirst.findIndex(row => row.type === 'client/turn/requested');
  const request = newestFirst[at]?.data;
  if (!isRecord(request)) return null;
  const { initiator, originPluginId, requestId, input } = request;
  if (initiator !== 'user' || typeof originPluginId === 'string' || typeof requestId !== 'string') return null;
  const failure = limitFailure(newestFirst.slice(0, at), requestId);
  if (!failure || now - failure.createdAt > maxAgeMs) return null;
  const draft = draftFromInput(input);
  return isEmptyDraft(draft) ? null : { id: failure.id, requestId, failedAt: failure.createdAt, draft };
}

// Remembers which failures were handled, so a prompt the user cleared does not come back.
export function createRecallTracker(limit = REMEMBERED_FAILURES) {
  const claimed = new Set<string>();
  return {
    claim(id: string) {
      if (claimed.has(id)) return false;
      claimed.add(id);
      const [oldest] = claimed;
      if (claimed.size > limit && oldest !== undefined) claimed.delete(oldest);
      return true;
    },
    release(id: string) { claimed.delete(id); },
  };
}
