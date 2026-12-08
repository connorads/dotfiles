import type { BbPluginApi, JsonValue } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import {
  executorConnectionViewSchema,
  type ConcreteExecutorChoice,
  type ExecutorConnectionView,
} from '../contracts.ts';
import type { ExecutorThreadChoice } from './types.ts';

const executorStateSchema = z.object({
  connections: z.array(executorConnectionViewSchema),
  toolsReady: z.boolean(),
});

const executorResolutionSourceSchema = z.enum(['thread', 'owner', 'project', 'default']);

const executorThreadResolutionSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('connection'),
    id: z.string().min(1),
    name: z.string(),
    source: executorResolutionSourceSchema,
  }),
  z.object({
    kind: z.literal('off'),
    source: executorResolutionSourceSchema,
  }),
  z.object({
    kind: z.literal('unset'),
    source: executorResolutionSourceSchema,
  }),
]);

const claudeConnectorsThreadSchema = z.object({
  threadId: z.string(),
  own: z.string().nullable(),
  ownSkills: z.boolean().nullable(),
});

export interface ExecutorDiscoveryResult {
  available: boolean;
  connections: ExecutorConnectionView[];
  toolsReady: boolean;
}

export interface ExecutorSnapshotResult {
  available: boolean;
  choice: ConcreteExecutorChoice;
  connectionName: string | null;
  source: 'thread' | 'owner' | 'project' | 'default' | 'explicit' | 'unavailable';
}

export interface ExecutorBindingSummary {
  connectionId: string;
  connectionName: string;
  healthState: ExecutorConnectionView['health']['state'];
  webUrl: string;
  apps: ExecutorConnectionView['health']['apps'];
}

export async function listExecutorConnections(bb: BbPluginApi): Promise<ExecutorDiscoveryResult> {
  try {
    const state = await bb.sdk.plugins.callRpc({
      pluginId: 'executor',
      method: 'state',
      input: null,
      outputSchema: executorStateSchema,
    });
    return {
      available: true,
      connections: state.connections,
      toolsReady: state.toolsReady,
    };
  } catch {
    return {
      available: false,
      connections: [],
      toolsReady: false,
    };
  }
}

/**
 * Resolves the effective Executor binding for a thread/project via Executor's own
 * hierarchy RPC and snapshots it as a concrete choice (`connection` or `off`),
 * never `{ kind: 'default' }`.
 */
export async function resolveExecutorForThread(
  bb: BbPluginApi,
  scope: { threadId?: string | null; projectId?: string | null },
): Promise<ExecutorSnapshotResult> {
  try {
    const resolved = await bb.sdk.plugins.callRpc({
      pluginId: 'executor',
      method: 'resolveThread',
      input: {
        threadId: scope.threadId ?? null,
        projectId: scope.projectId ?? null,
      },
      outputSchema: executorThreadResolutionSchema,
    });
    if (resolved.kind === 'connection') {
      return {
        available: true,
        choice: { kind: 'connection', id: resolved.id },
        connectionName: resolved.name,
        source: resolved.source,
      };
    }
    return {
      available: true,
      choice: { kind: 'off' },
      connectionName: null,
      source: resolved.source,
    };
  } catch {
    return {
      available: false,
      choice: { kind: 'off' },
      connectionName: null,
      source: 'unavailable',
    };
  }
}

export async function getExecutorBindingSummary(
  bb: BbPluginApi,
  choice: ExecutorThreadChoice,
): Promise<ExecutorBindingSummary | null> {
  if (choice.kind !== 'connection') {
    return null;
  }
  const discovery = await listExecutorConnections(bb);
  if (!discovery.available) {
    return null;
  }
  const conn = discovery.connections.find(item => item.id === choice.id);
  if (!conn) {
    return null;
  }
  return {
    connectionId: conn.id,
    connectionName: conn.name,
    healthState: conn.health.state,
    webUrl: conn.webUrl,
    apps: conn.health.apps,
  };
}

export function formatExecutorBindingForInstructions(
  choice: ExecutorThreadChoice,
  binding: ExecutorBindingSummary | null,
): string | null {
  if (choice.kind === 'off') {
    return 'Executor connection: off (no Executor apps bound to this bot).';
  }
  if (choice.kind !== 'connection') {
    return null;
  }
  if (!binding) {
    return `Executor connection: ${choice.id} (app health list unavailable).`;
  }
  const lines: string[] = [
    `Executor connection: "${binding.connectionName}" (id: ${binding.connectionId}, health: ${binding.healthState}).`,
  ];
  if (binding.apps.length > 0) {
    const formatted = binding.apps.map(app => {
      const accountSuffix = app.account ? ` (${app.account})` : '';
      const statusSuffix = app.ok ? 'ok' : `needs attention: ${app.reason ?? 'unavailable'}`;
      return `- ${app.app}${accountSuffix}: ${statusSuffix}`;
    });
    lines.push('Known apps on this Executor connection (use these directly without blind discovery):');
    lines.push(...formatted);
  } else {
    lines.push('Known apps on this Executor connection: none reported yet.');
  }
  lines.push(
    'Read-only note: in watch-and-draft mode you have no send or approval tool; do not send external emails or mutate external records even if the Executor account is write-capable. Draft proposed messages via `bot_report({ outcome: "alert", draft, link })` instead.',
  );
  return lines.join('\n');
}

export async function setThreadExecutorChoice(
  bb: BbPluginApi,
  threadId: string,
  choice: ExecutorThreadChoice,
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    await bb.sdk.plugins.callRpc({
      pluginId: 'executor',
      method: 'setThreadChoice',
      input: { threadId, choice },
      outputSchema: z.null(),
    });
    return { ok: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    bb.log.warn(`Executor setThreadChoice failed for ${threadId}: ${message}`);
    return { ok: false, error: message };
  }
}

export function buildExecutorPluginSubmission(choice: ExecutorThreadChoice):
  | {
      pluginId: 'executor';
      data: JsonValue;
    }
  | undefined {
  if (choice.kind === 'default') {
    return undefined;
  }
  return {
    pluginId: 'executor',
    data: {
      executorChoice: choice,
    },
  };
}

/**
 * Copies any explicit per-thread `claude-connectors` override (`own` profile / `'off'`
 * and `ownSkills`) from a source thread to the new bot thread. Degrades silently when
 * `claude-connectors` is not installed or unavailable.
 */
export async function copyClaudeConnectorsOverride(
  bb: BbPluginApi,
  args: {
    sourceThreadId: string;
    sourceProjectId: string;
    targetThreadId: string;
  },
): Promise<boolean> {
  try {
    const current = await bb.sdk.plugins.callRpc({
      pluginId: 'claude-connectors',
      method: 'thread',
      input: { threadId: args.sourceThreadId, projectId: args.sourceProjectId },
      outputSchema: claudeConnectorsThreadSchema,
    });
    let copied = false;
    if (current.own !== null) {
      await bb.sdk.plugins.callRpc({
        pluginId: 'claude-connectors',
        method: 'setThread',
        input: { threadId: args.targetThreadId, value: current.own },
        outputSchema: z.null(),
      });
      copied = true;
    }
    if (current.ownSkills !== null) {
      await bb.sdk.plugins.callRpc({
        pluginId: 'claude-connectors',
        method: 'setThreadSkills',
        input: { threadId: args.targetThreadId, value: current.ownSkills ? 'on' : 'off' },
        outputSchema: z.null(),
      });
      copied = true;
    }
    return copied;
  } catch {
    return false;
  }
}

export function parseExecutorChoiceJson(raw: string): ExecutorThreadChoice {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && 'kind' in parsed) {
      const kind = (parsed as { kind?: unknown }).kind;
      if (kind === 'default') return { kind: 'default' };
      if (kind === 'off') return { kind: 'off' };
      if (kind === 'connection') {
        const id = (parsed as { id?: unknown }).id;
        if (typeof id === 'string' && id.length > 0) {
          return { kind: 'connection', id };
        }
      }
    }
  } catch {
    // Fall through to default.
  }
  return { kind: 'default' };
}
