const WORKFLOW_NOTICE_PREFIX = '[BB workflow finished';
const NUMBERED_FORK_TITLE_RE = /^\(\d+\)\s+\S/;

/** Subset of BB's ThreadResponse read by the decision rules. */
export type ThreadSummary = {
  id: string;
  title: string | null;
  visibility: string;
  originKind: string | null;
  originPluginId: string | null;
};

export type PromptPart = {
  type: string;
  text?: string;
  visibility?: string;
};

/** Subset of a stored `client/turn/requested` event row. */
export type TurnRequestEvent = {
  seq: number;
  data: {
    initiator: string;
    senderThreadId: string | null;
    systemMessageKind?: string | null;
    retryAttempt?: number;
    input: readonly PromptPart[];
  };
};

/** A fork waiting for its first user turn to finish. */
export type PendingFork = {
  initialTitle: string | null;
};

export type IdleDecision = 'wait' | 'stop' | 'regenerate';

/** Validate a stored KV entry at the boundary. */
export function parseState(raw: unknown): PendingFork | null {
  if (!raw || typeof raw !== 'object' || !('initialTitle' in raw)) return null;
  const { initialTitle } = raw;
  if (initialTitle !== null && typeof initialTitle !== 'string') return null;
  return { initialTitle };
}

/** True for forks the user sees in the sidebar. Side chats are forks too, but stay hidden. */
export function isVisibleFork(thread: ThreadSummary): boolean {
  return (
    thread.visibility === 'visible' &&
    thread.originKind === 'fork' &&
    thread.originPluginId !== 'side-chat'
  );
}

/** True when a fork title has BB's numbered inherited prefix such as `(1) Original`. */
export function isNumberedForkTitle(title: string | null): title is string {
  return title !== null && NUMBERED_FORK_TITLE_RE.test(title);
}

/** True when a `client/turn/requested` row represents a real user prompt. */
export function isUserTurn(event: TurnRequestEvent): boolean {
  const { data } = event;
  if (data.initiator !== 'user') return false;
  if (data.senderThreadId !== null) return false;
  if (data.retryAttempt && data.retryAttempt > 0) return false;
  if (data.systemMessageKind && data.systemMessageKind !== 'unlabeled') return false;

  const visibleParts = data.input.filter(part => part.visibility !== 'agent-only');
  if (visibleParts.length === 0) return false;

  const visibleText = visibleParts
    .filter(part => part.type === 'text' && typeof part.text === 'string')
    .map(part => part.text!.trim())
    .join(' ')
    .trim();

  if (visibleText.startsWith(WORKFLOW_NOTICE_PREFIX)) return false;
  return true;
}

/** Regenerate after the first user turn, unless the numbered inherited title was already replaced. */
export function decideOnIdle(
  state: PendingFork,
  currentTitle: string | null,
  latestTurn: TurnRequestEvent | null,
): IdleDecision {
  if (!latestTurn || !isUserTurn(latestTurn)) return 'wait';
  if (!isNumberedForkTitle(state.initialTitle) || currentTitle !== state.initialTitle) return 'stop';
  return 'regenerate';
}
