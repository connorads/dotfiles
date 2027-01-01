import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { hostContract, rpcContract, type Review, type Scope, type TurnRef } from './contracts.ts';

/** A little longer than the host's own 20-second git timeout, so the host reports it first. */
const hostTimeoutMs = 30_000;

const rooted = ({ root, exact }: { root: string; exact?: boolean }) => ({ root, ...(exact ? { exact } : {}) });

export default function plugin(bb: BbPluginApi) {
  bb.agents.contributeInstructions(() => 'To open a continuous diff for a verified checkout, emit inline code: `git-review://HOST_ID/absolute/checkout/path?scope=uncommitted`. Scopes are uncommitted, unpushed, branch or turn. Turn is everything changed since the latest turn of this thread started. Add `&file=PATH&line=N` to open at a line, and `&text=LINE_TEXT` so the link still finds it after edits move it. URI-encode path segments and parameter values. Verify the host and checkout root. State whether changes are working files, commits or an unapplied patch. An unapplied patch must first be applied to a separate review worktree to appear here.');
  const host = bb.hosts.experimental_client({ contract: hostContract });

  async function checkout(threadId: string, explicit?: Review['target']): Promise<{ hostId: string; root: string; exact?: boolean } | null> {
    const { environmentId } = await bb.sdk.threads.get({ threadId });
    if (!environmentId) return null;
    const { hostId, path } = await bb.sdk.environments.get({ environmentId });
    if (explicit) {
      if (explicit.hostId !== hostId) throw new Error('Review checkout belongs to a different host from this thread.');
      return { hostId, root: explicit.path, exact: true };
    }
    return path ? { hostId, root: path } : null;
  }

  /** Each thread's latest turn. Its generation is also stored, so a turn whose recording failed or was cut short never shows an older start. */
  const turns = new Map<string, TurnRef>();
  const turnKey = (threadId: string) => `turn:${threadId}`;
  let newest = 0;
  async function latestTurn(threadId: string): Promise<TurnRef | null> {
    const known = turns.get(threadId);
    if (known) return known;
    const generation = await bb.storage.kv.get(turnKey(threadId));
    return typeof generation === 'number' ? { threadId, generation, recording: false } : null;
  }
  /** What a read of `scope` needs besides the checkout. */
  const scoped = async (threadId: string, scope: Scope) => scope.kind === 'turn' ? { scope, turn: await latestTurn(threadId) } : { scope };

  // Taken as the turn starts, before the agent's first edit. Hidden threads have no panel to show it in.
  bb.events.on('thread.active', async ({ thread }) => {
    if (!thread.environmentId || thread.visibility === 'hidden') return;
    // The clock keeps generations rising across restarts.
    newest = Math.max(Date.now(), newest + 1);
    const turn: TurnRef = { threadId: thread.id, generation: newest, recording: true };
    turns.set(thread.id, turn);
    try {
      const [{ hostId, path }] = await Promise.all([
        bb.sdk.environments.get({ environmentId: thread.environmentId }), bb.storage.kv.set(turnKey(thread.id), turn.generation),
      ]);
      if (path && turns.get(thread.id) === turn) {
        await host.call('startTurn', { root: path, threadId: thread.id, generation: turn.generation }, { hostId, timeoutMs: hostTimeoutMs });
      }
    } catch (cause) { bb.log.warn(`Could not record the start of a turn: ${cause instanceof Error ? cause.message : String(cause)}`); }
    turn.recording = false;
  });
  bb.events.on('thread.deleted', async ({ thread }) => {
    turns.delete(thread.id);
    await bb.storage.kv.delete(turnKey(thread.id));
  });

  bb.rpc.register(rpcContract, {
    load: async ({ threadId, target: explicit, scope }) => {
      const target = await checkout(threadId, explicit);
      if (!target) return { kind: 'none' as const };
      return host.call('load', { ...rooted(target), ...await scoped(threadId, scope) }, { hostId: target.hostId, timeoutMs: hostTimeoutMs });
    },
    file: async ({ threadId, target: explicit, ...input }) => {
      const target = await checkout(threadId, explicit);
      if (!target) throw new Error('This thread has no checkout.');
      return host.call('file', { ...rooted(target), threadId, ...input }, { hostId: target.hostId, timeoutMs: hostTimeoutMs });
    },
    fingerprint: async ({ threadId, target: explicit, scope }) => {
      const target = await checkout(threadId, explicit);
      if (!target) return null;
      return host.call('fingerprint', { ...rooted(target), ...(scope ? await scoped(threadId, scope) : {}) }, { hostId: target.hostId, timeoutMs: hostTimeoutMs });
    },
  });
}
