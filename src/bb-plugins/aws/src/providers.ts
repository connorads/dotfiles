import type { BbPluginApi } from '@get-bb/plugin-sdk';

/** Built-in and ACP providers that receive the AWS environment even if discovery fails. */
export const FALLBACK_PROVIDERS = [
  'claude-code',
  'codex',
  'pi',
  'acp-antigravity',
  'acp-antigravity-profile-secondary',
  'acp-opencode',
  'acp-grok',
  'acp-omp',
] as const;

export type EnvResolver = Parameters<BbPluginApi['providers']['experimental_contributeEnv']>[1];

export interface ProviderEnvHost {
  readonly providers: {
    experimental_contributeEnv(providerId: string, resolve: EnvResolver): void;
  };
  readonly sdk?: {
    readonly providers?: {
      list?: () => Promise<readonly { readonly id: string }[]>;
    };
  };
  readonly log?: {
    warn(message: string): void;
  };
}

export interface ProviderEnvRegistration {
  readonly registered: readonly string[];
  readonly discovery: Promise<readonly string[]>;
  ensure(providerId: string): boolean;
  dispose(): void;
}

/**
 * Registers the AWS environment contributor on the fallback provider set
 * synchronously, then discovers any additional BB providers asynchronously.
 *
 * Discovery must not block plugin `load()`: `sdk.providers.list()` waits for
 * BB's `whenRegistrationsSettled()`, which only resolves after every plugin's
 * `load()` finishes.
 */
export function registerProviderEnv(host: ProviderEnvHost, resolve: EnvResolver): ProviderEnvRegistration {
  const registered = new Set<string>();
  let disposed = false;

  const ensure = (rawId: unknown): boolean => {
    if (disposed) return false;
    const id = typeof rawId === 'string' ? rawId.trim() : '';
    if (id.length === 0 || registered.has(id)) return false;
    registered.add(id);
    host.providers.experimental_contributeEnv(id, resolve);
    return true;
  };

  for (const providerId of FALLBACK_PROVIDERS) {
    ensure(providerId);
  }

  const discovery = (async (): Promise<readonly string[]> => {
    await Promise.resolve();
    if (disposed) return [];
    try {
      const listed = await host.sdk?.providers?.list?.();
      if (disposed || !Array.isArray(listed)) return [];
      const added: string[] = [];
      for (const provider of listed) {
        if (ensure(provider?.id)) added.push(provider.id.trim());
      }
      return added;
    } catch (error) {
      if (disposed) return [];
      const message = error instanceof Error ? error.message : String(error);
      host.log?.warn(`Could not list BB providers; using fallback provider set: ${message}`);
      return [];
    }
  })();

  return {
    registered: [...FALLBACK_PROVIDERS],
    discovery,
    ensure,
    dispose() {
      disposed = true;
    },
  };
}
