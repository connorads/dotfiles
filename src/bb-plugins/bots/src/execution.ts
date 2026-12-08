import { experimental_PluginRpcRefusal, type BbPluginApi } from '@get-bb/plugin-sdk';
import type { BotPermissionMode } from './types.ts';

type ProviderListItem = Awaited<ReturnType<BbPluginApi['sdk']['providers']['list']>>[number];

export type CreateThreadEnvironmentArgs = Parameters<
  BbPluginApi['sdk']['threads']['spawn']
>[0]['environment'];

export function parseEnvironmentJson(raw: string): CreateThreadEnvironmentArgs {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && 'type' in parsed) {
      const obj = parsed as { type?: unknown; environmentId?: unknown };
      if (obj.type === 'reuse' && typeof obj.environmentId === 'string' && obj.environmentId) {
        return { type: 'reuse', environmentId: obj.environmentId };
      }
    }
  } catch {
    // Fall back to project-default.
  }
  return { type: 'project-default' };
}

export interface ResolveExecutionInput {
  projectId: string;
  originThreadId?: string | null;
  providerId?: string;
  model?: string;
  reasoningLevel?: string;
  serviceTier?: string | null;
  permissionMode?: BotPermissionMode;
}

export interface ResolvedSpawnExecution {
  providerId: string;
  model: string | undefined;
  reasoningLevel: string | undefined;
  serviceTier: string | undefined;
  permissionMode: BotPermissionMode;
}

function nonEmpty(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

export function normalisePermissionMode(
  providerInfo: Pick<ProviderListItem, 'id' | 'capabilities'> | undefined,
  providerId: string,
  requested?: BotPermissionMode,
): BotPermissionMode {
  const supported = providerInfo?.capabilities?.permissionModes;
  if (Array.isArray(supported) && supported.length > 0) {
    if (requested) {
      if (supported.includes(requested)) {
        return requested;
      }
      if (requested === 'auto' && supported.includes('full')) {
        return 'full';
      }
    }
    if (supported.includes('auto')) return 'auto';
    if (supported.includes('full')) return 'full';
    return supported[0]!;
  }

  const isAcp = providerId.startsWith('acp-');
  if (requested) {
    if (isAcp && requested === 'auto') {
      return 'full';
    }
    return requested;
  }
  return isAcp ? 'full' : 'auto';
}

export async function resolvePersonalProjectId(bb: BbPluginApi): Promise<string> {
  try {
    const projects = await bb.sdk.projects.list({ includePersonal: true });
    const personal = projects.find(p => p.kind === 'personal');
    if (personal) return personal.id;
  } catch {
    // Fall back to default personal project id.
  }
  return 'proj_personal';
}

export async function resolveOriginProjectId(
  bb: BbPluginApi,
  args: {
    requestedProjectId?: string;
    originThreadId?: string | null;
    originProjectId?: string | null;
  },
): Promise<{ projectId: string; originThreadProviderId: string | null }> {
  let originThreadProjectId: string | null = null;
  let originThreadProviderId: string | null = null;

  if (args.originThreadId) {
    try {
      const originThread = await bb.sdk.threads.get({ threadId: args.originThreadId });
      originThreadProjectId = nonEmpty(originThread.projectId) ?? null;
      originThreadProviderId = nonEmpty(originThread.providerId) ?? null;
    } catch {
      // Fall back to explicit or originProjectId.
    }
  }

  const explicitOrOrigin =
    nonEmpty(args.requestedProjectId) ?? originThreadProjectId ?? nonEmpty(args.originProjectId);
  if (explicitOrOrigin) {
    return { projectId: explicitOrOrigin, originThreadProviderId };
  }

  try {
    const projects = await bb.sdk.projects.list({ includePersonal: true });
    const personal = projects.find(p => p.kind === 'personal');
    if (personal) return { projectId: personal.id, originThreadProviderId };
    if (projects[0]) return { projectId: projects[0].id, originThreadProviderId };
  } catch {
    // Fallback to personal project id.
  }

  return { projectId: 'proj_personal', originThreadProviderId };
}

/**
 * Resolves provider, model, reasoning level, service tier, and permission mode using
 * the strict inheritance order:
 *   1. Explicit input
 *   2. Calling thread (`threads.get` + `threads.defaultExecutionOptions`)
 *   3. Project defaults (`projects.defaultExecutionOptions`)
 *   4. System default (`system.config` + `providers.list`) with a concrete catalogue model
 * Never returns `model: ""` and never falls back to a hardcoded `'claude'` provider.
 */
export async function resolveSpawnExecution(
  bb: BbPluginApi,
  input: ResolveExecutionInput,
  prefetchedOriginProviderId?: string | null,
): Promise<ResolvedSpawnExecution> {
  const explicitProviderId = nonEmpty(input.providerId);
  const explicitModel = nonEmpty(input.model);
  const explicitReasoning = nonEmpty(input.reasoningLevel);
  const explicitServiceTier = nonEmpty(input.serviceTier);
  const explicitPermission = input.permissionMode;

  let originProviderId = nonEmpty(prefetchedOriginProviderId);
  let originExec: Awaited<ReturnType<BbPluginApi['sdk']['threads']['defaultExecutionOptions']>> = null;
  if (input.originThreadId) {
    if (!originProviderId) {
      try {
        const originThread = await bb.sdk.threads.get({ threadId: input.originThreadId });
        originProviderId = nonEmpty(originThread.providerId);
      } catch {
        // Ignore unavailable origin thread.
      }
    }
    try {
      originExec = await bb.sdk.threads.defaultExecutionOptions({ threadId: input.originThreadId });
    } catch {
      originExec = null;
    }
  }

  let projectExec: Awaited<ReturnType<BbPluginApi['sdk']['projects']['defaultExecutionOptions']>> = null;
  try {
    projectExec = await bb.sdk.projects.defaultExecutionOptions({ projectId: input.projectId });
  } catch {
    projectExec = null;
  }

  let providers: ProviderListItem[] = [];
  try {
    providers = await bb.sdk.providers.list();
  } catch {
    providers = [];
  }

  let systemDefaultProviderId: string | undefined;
  let systemProviderOrder: string[] = [];
  try {
    const config = await bb.sdk.system.config();
    systemDefaultProviderId = nonEmpty(config.generalSettings?.defaultProviderId);
    if (Array.isArray(config.generalSettings?.providerOrder)) {
      systemProviderOrder = config.generalSettings.providerOrder;
    }
  } catch {
    // Ignore when system.config is unavailable.
  }

  const pickSystemProvider = (): string | undefined => {
    if (systemDefaultProviderId) {
      const match = providers.find(p => p.id === systemDefaultProviderId && p.available);
      if (match) return match.id;
      if (providers.length === 0) return systemDefaultProviderId;
    }
    for (const orderedId of systemProviderOrder) {
      const match = providers.find(p => p.id === orderedId && p.available);
      if (match) return match.id;
    }
    return (providers.find(p => p.available) ?? providers[0])?.id;
  };

  const providerId =
    explicitProviderId ??
    originProviderId ??
    nonEmpty(projectExec?.providerId) ??
    pickSystemProvider();

  if (!providerId) {
    throw new experimental_PluginRpcRefusal({
      code: 'conflict',
      message: 'No available AI provider found in BB.',
    });
  }

  const providerInfo = providers.find(p => p.id === providerId);
  const canInheritOriginModel = Boolean(originExec && originProviderId === providerId);
  const canInheritProjectModel = Boolean(
    projectExec && nonEmpty(projectExec.providerId) === providerId,
  );

  let model =
    explicitModel ??
    (canInheritOriginModel ? nonEmpty(originExec?.model) : undefined) ??
    (canInheritProjectModel ? nonEmpty(projectExec?.model) : undefined);

  let reasoningLevel =
    explicitReasoning ??
    (canInheritOriginModel ? nonEmpty(originExec?.reasoningLevel) : undefined) ??
    (canInheritProjectModel ? nonEmpty(projectExec?.reasoningLevel) : undefined);

  const serviceTier =
    explicitServiceTier ??
    (canInheritOriginModel ? nonEmpty(originExec?.serviceTier) : undefined) ??
    (canInheritProjectModel ? nonEmpty(projectExec?.serviceTier) : undefined);

  // Resolve a concrete catalogue model whenever none was inherited or supplied.
  if (!model) {
    try {
      const catalog = await bb.sdk.providers.models({
        providerId,
        projectId: input.projectId,
        preferCached: true,
      });
      const chosenModel =
        catalog.models.find(m => m.isDefault && nonEmpty(m.model)) ??
        catalog.models.find(m => nonEmpty(m.model));
      if (chosenModel) {
        model = nonEmpty(chosenModel.model);
        if (!reasoningLevel) {
          reasoningLevel = nonEmpty(chosenModel.defaultReasoningEffort);
        }
      }
    } catch {
      // If the provider catalogue cannot be fetched, leave model undefined (never "").
    }
  }

  const requestedPermission =
    explicitPermission ??
    (canInheritOriginModel ? originExec?.permissionMode : undefined) ??
    (canInheritProjectModel ? projectExec?.permissionMode : undefined);

  const permissionMode = normalisePermissionMode(providerInfo, providerId, requestedPermission);

  return {
    providerId,
    model,
    reasoningLevel,
    serviceTier,
    permissionMode,
  };
}

export async function getLiveThreadExecution(
  bb: BbPluginApi,
  threadId: string | null,
): Promise<{ model: string | null; reasoningLevel: string | null }> {
  if (!threadId) {
    return { model: null, reasoningLevel: null };
  }
  try {
    const opts = await bb.sdk.threads.defaultExecutionOptions({ threadId });
    return {
      model: nonEmpty(opts?.model) ?? null,
      reasoningLevel: nonEmpty(opts?.reasoningLevel) ?? null,
    };
  } catch {
    return { model: null, reasoningLevel: null };
  }
}
