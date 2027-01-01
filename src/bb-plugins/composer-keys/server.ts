import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { REFUSED_CHANNEL, rpcContract, STASH_CHANNEL } from './contracts.ts';
import { isLimitError } from './limit-recall.ts';
import { createStash } from './stash.ts';

export default function plugin(bb: BbPluginApi) {
  const stash = createStash({ kv: bb.storage.kv, now: Date.now, newId: () => crypto.randomUUID() });
  const changed = () => { bb.realtime.publish(STASH_CHANNEL, null); };

  bb.rpc.register(rpcContract, {
    stash_list: async () => ({ entries: await stash.list() }),
    stash_push: async ({ draft }) => {
      const entry = await stash.push(draft);
      changed();
      return { entry };
    },
    stash_claim: async ({ id }) => ({ claimed: await stash.claim(id) }),
    stash_settle: async ({ id, claim, used }) => {
      if (await stash.settle(id, claim, used)) changed();
      return {};
    },
    stash_delete: async ({ id }) => {
      if (await stash.remove(id)) changed();
      return {};
    },
  });

  // The app cannot see turn failures itself. It reads the thread's events when told of one.
  bb.events.on('turn.failed', ({ threadId, requestId, errorInfo }) => {
    if (isLimitError(errorInfo)) bb.realtime.publish(REFUSED_CHANNEL, { threadId, requestId });
  });
}
