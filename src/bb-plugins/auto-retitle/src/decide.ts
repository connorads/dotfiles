export const TARGET_USER_TURNS = 3;
export const FORK_TARGET_USER_TURNS = 1;

const WORKFLOW_NOTICE_PREFIX = '[BB workflow finished';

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

export type TrackedThread = {
  turns: number;
  targetTurns: number;
  initialTitle: string | null;
  lastTurnSeq: number;
  done: boolean;
};

export type IdleStep = {
  next: TrackedThread;
  regenerate: boolean;
};

/** Validate a stored KV entry at the boundary. */
export function parseState(raw: unknown): TrackedThread | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (
    typeof r.turns !== 'number' ||
    typeof r.lastTurnSeq !== 'number' ||
    typeof r.done !== 'boolean' ||
    (r.initialTitle !== null && typeof r.initialTitle !== 'string')
  ) {
    return null;
  }
  const targetTurns = r.targetTurns === undefined ? TARGET_USER_TURNS : r.targetTurns;
  if (typeof targetTurns !== 'number' || !Number.isInteger(targetTurns) || targetTurns < 1) {
    return null;
  }
  return {
    turns: r.turns,
    targetTurns,
    initialTitle: r.initialTitle,
    lastTurnSeq: r.lastTurnSeq,
    done: r.done,
  };
}

/**
 * Track newly created visible user threads and visible forks.
 * Skips hidden workers, side chats, plugin-spawned automations and explicitly titled non-forks.
 */
export function seedOnCreate(thread: ThreadSummary): TrackedThread | null {
  if (thread.visibility !== 'visible') return null;

  const isFork = thread.originKind === 'fork' && thread.originPluginId !== 'side-chat';
  const isUserThread = thread.originPluginId === null && thread.title === null;
  if (!isFork && !isUserThread) return null;

  return {
    turns: 0,
    targetTurns: isFork ? FORK_TARGET_USER_TURNS : TARGET_USER_TURNS,
    initialTitle: thread.title,
    lastTurnSeq: 0,
    done: false,
  };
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

/**
 * Advance tracked state after a turn completes.
 * Regenerates once on the target user turn (1 for forks, 3 for normal threads) unless renamed before then.
 */
export function advanceOnIdle(
  state: TrackedThread,
  currentTitle: string | null,
  latestTurn: TurnRequestEvent | null,
): IdleStep {
  if (state.done) return { next: state, regenerate: false };
  if (!latestTurn || latestTurn.seq <= state.lastTurnSeq) return { next: state, regenerate: false };

  if (!isUserTurn(latestTurn)) {
    return { next: { ...state, lastTurnSeq: latestTurn.seq }, regenerate: false };
  }

  // Title diverged from what BB set originally: assume manual rename and stop.
  if (state.initialTitle !== null && currentTitle !== state.initialTitle) {
    return { next: { ...state, lastTurnSeq: latestTurn.seq, done: true }, regenerate: false };
  }

  const initialTitle = state.initialTitle ?? currentTitle;
  const turns = state.turns + 1;
  const regenerate = turns >= state.targetTurns;

  return {
    next: { ...state, turns, initialTitle, lastTurnSeq: latestTurn.seq, done: regenerate },
    regenerate,
  };
}
