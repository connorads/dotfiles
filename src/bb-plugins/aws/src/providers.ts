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

/**
 * Registers the AWS environment contributor on every discovered BB provider
 * plus the fallback set, at most once per provider ID.
 */
export async function registerProviderEnv(host: ProviderEnvHost, resolve: EnvResolver): Promise<string[]> {
  const providerIds = new Set<string>(FALLBACK_PROVIDERS);
  try {
    const listed = await host.sdk?.providers?.list?.();
    if (Array.isArray(listed)) {
      for (const provider of listed) {
        const id = typeof provider?.id === 'string' ? provider.id.trim() : '';
        if (id.length > 0) providerIds.add(id);
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    host.log?.warn(`Could not list BB providers; using fallback provider set: ${message}`);
  }

  const registered = [...providerIds];
  for (const providerId of registered) {
    host.providers.experimental_contributeEnv(providerId, resolve);
  }
  return registered;
}
