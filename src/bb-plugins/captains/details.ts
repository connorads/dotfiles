import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import type { CaptainBridgeView } from './contracts.ts';
import { resolveSharedModel, type ThreadRuntimeDetail } from './src/format.ts';

const freshMs = 20_000;
const threadAccounts = z.array(z.object({ threadId: z.string(), label: z.string() }).loose());

/**
 * Enriches each crew thread with live BB provider, model, reasoning level, and account.
 * BB owns these facts, so they are resolved on demand and never duplicated in SQLite.
 */
export function createDetails(bb: BbPluginApi) {
  const cache = new Map<string, { at: number; detail: ThreadRuntimeDetail }>();
  let providers: { at: number; value: Promise<Map<string, ThreadRuntimeDetail['provider']>> } | null = null;
  const modelNames = new Map<string, Promise<Map<string, string>>>();

  const providerRecords = () => {
    if (!providers || Date.now() - providers.at > 5 * 60_000) {
      const value = bb.sdk.providers
        .list()
        .then(
          list =>
            new Map(
              list.map(provider => [
                provider.id,
                {
                  id: provider.id,
                  name: provider.displayName,
                  logoUrl: provider.logoUrl ?? null,
                  glyph: typeof provider.icon === 'object' && provider.icon ? provider.icon.glyph : null,
                },
              ]),
            ),
        )
        .catch(() => new Map<string, ThreadRuntimeDetail['provider']>());
      providers = { at: Date.now(), value };
    }
    return providers.value;
  };

  const namesFor = (providerId: string, environmentId: string | null): Promise<Map<string, string>> => {
    const known = modelNames.get(providerId);
    if (known) return known;
    const names = bb.sdk.providers
      .models(environmentId ? { providerId, environmentId } : { providerId })
      .then(result => new Map(result.models.map(model => [model.id, model.displayName])))
      .catch(() => new Map<string, string>());
    modelNames.set(providerId, names);
    return names;
  };

  const accounts = async (): Promise<Map<string, string>> => {
    try {
      const rows = await bb.sdk.plugins.callRpc({
        pluginId: 'claude-profiles',
        method: 'threadAccounts',
        input: {},
        outputSchema: threadAccounts,
      });
      return new Map(rows.map(row => [row.threadId, row.label]));
    } catch {
      return new Map();
    }
  };

  async function detail(threadId: string, accountOf: Map<string, string>): Promise<ThreadRuntimeDetail> {
    const cached = cache.get(threadId);
    if (cached && Date.now() - cached.at < freshMs) return cached.detail;
    const [thread, requests] = await Promise.all([
      bb.sdk.threads.get({ threadId }),
      bb.sdk.threads.events.list({ threadId, types: ['client/turn/requested'], order: 'desc', limit: '1' }),
    ]);
    const request = requests[0];
    const execution = request?.type === 'client/turn/requested' ? request.data.execution : null;
    const modelId = execution?.model ?? null;
    const [records, names] = await Promise.all([providerRecords(), namesFor(thread.providerId, thread.environmentId)]);
    const value: ThreadRuntimeDetail = {
      provider: records.get(thread.providerId) ?? { id: thread.providerId, name: thread.providerId, logoUrl: null, glyph: null },
      model: modelId ? (names.get(modelId) ?? modelId) : null,
      reasoning: execution?.reasoningLevel ?? null,
      account: accountOf.get(threadId) ?? null,
    };
    cache.set(threadId, { at: Date.now(), detail: value });
    return value;
  }

  return async function enrich(view: CaptainBridgeView | null): Promise<CaptainBridgeView | null> {
    if (!view) return null;
    const accountOf = await accounts();
    const items = await Promise.all(
      view.items.map(async item => {
        if (!item.threadId) return item;
        const runtime = await detail(item.threadId, accountOf).catch(() => null);
        if (!runtime) return item;
        return {
          ...item,
          provider: runtime.provider,
          model: runtime.model ?? item.model,
          reasoning: runtime.reasoning,
          account: runtime.account,
        };
      }),
    );
    return {
      ...view,
      items,
      sharedModel: resolveSharedModel(items),
    };
  };
}
