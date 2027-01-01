import { useEffect } from 'react';
import { useRpc, useSdk, type PluginComposerApi } from '@get-bb/plugin-sdk/app';
import { ownedDraft } from './attachment-project.ts';
import type { rpcContract } from './contracts.ts';
import { notify } from './notice.tsx';
import { isEmptyDraft, sameDraft } from './prompt-input.ts';
import { errorMessage } from './use-load.ts';

// Commands and menu rows get a composer but no clients, so the app overlay lends them its own.
// This works in every composer, including the sent-message editor, which shows no banners.
let stash: ((composer: PluginComposerApi) => Promise<void>) | undefined;
export const stashDraft = (composer: PluginComposerApi) => stash?.(composer);

// Composers whose draft is being saved, by key.
const saving = new Set<string>();

export function StashClient() {
  const sdk = useSdk();
  const rpc = useRpc<typeof rpcContract>();
  useEffect(() => {
    const action = async (composer: PluginComposerApi) => {
      const { draft, key } = composer;
      if (saving.has(key) || isEmptyDraft(draft)) return;
      saving.add(key);
      try {
        await rpc.call('stash_push', { draft: await ownedDraft(sdk, composer, draft) });
      } catch (cause) {
        notify(`Not stashed. ${errorMessage(cause)}`);
        return;
      } finally { saving.delete(key); }
      let cleared = false;
      try {
        composer.replace(current => {
          cleared = sameDraft(current, draft);
          return cleared ? { text: '', mentions: [], attachments: [] } : current;
        });
      } catch { /* The composer closed meanwhile. The prompt is safe in the stash. */ }
      notify(cleared ? 'Prompt stashed.' : 'Prompt stashed. The composer keeps its current draft.');
    };
    stash = action;
    return () => { if (stash === action) stash = undefined; };
  }, [rpc, sdk]);
  return null;
}
