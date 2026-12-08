import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import { describe, expect, it } from 'vitest';
import {
  getLiveThreadExecution,
  normalisePermissionMode,
  resolveOriginProjectId,
  resolveSpawnExecution,
} from './execution.ts';
import {
  copyClaudeConnectorsOverride,
  formatExecutorBindingForInstructions,
  resolveExecutorForThread,
} from './executor.ts';

describe('execution & inheritance resolution', () => {
  it('follows explicit -> origin thread -> project defaults -> system default + catalogue model', async () => {
    const host = createFakePluginHost({
      pluginId: 'bots',
      sdk: {
        providers: {
          list: async () =>
            [
              {
                id: 'codex',
                available: true,
                capabilities: { permissionModes: ['accept-edits', 'auto', 'full'] },
              },
              {
                id: 'acp-gemini',
                available: true,
                capabilities: { permissionModes: ['full'] },
              },
            ] as never,
          models: async args =>
            ({
              models:
                args?.providerId === 'acp-gemini'
                  ? [
                      {
                        id: 'gem-default',
                        model: 'gemini-2.5-pro',
                        isDefault: true,
                        defaultReasoningEffort: 'high',
                      },
                    ]
                  : [
                      {
                        id: 'codex-default',
                        model: 'gpt-5-codex',
                        isDefault: true,
                        defaultReasoningEffort: 'medium',
                      },
                    ],
            }) as never,
        },
        system: {
          config: async () =>
            ({
              generalSettings: {
                defaultProviderId: 'codex',
                providerOrder: ['codex', 'acp-gemini'],
              },
            }) as never,
        },
        threads: {
          get: async ({ threadId }) =>
            makeThreadResponse({
              id: threadId,
              projectId: 'proj_alpha',
              providerId: 'acp-gemini',
            }),
          defaultExecutionOptions: async ({ threadId }) =>
            threadId === 'thr_origin'
              ? {
                  model: 'gemini-2.5-flash',
                  reasoningLevel: 'low',
                  permissionMode: 'auto',
                  serviceTier: 'standard',
                  source: 'client/turn/start',
                }
              : null,
        },
        projects: {
          defaultExecutionOptions: async ({ projectId }) =>
            projectId === 'proj_beta'
              ? {
                  providerId: 'codex',
                  model: 'gpt-5-mini',
                  reasoningLevel: 'high',
                  permissionMode: 'auto',
                  serviceTier: 'fast',
                }
              : null,
        },
      },
    });

    // 1. Origin thread inheritance + ACP auto -> full normalisation via capabilities.permissionModes
    const fromOrigin = await resolveSpawnExecution(host.bb, {
      projectId: 'proj_alpha',
      originThreadId: 'thr_origin',
    });
    expect(fromOrigin).toEqual({
      providerId: 'acp-gemini',
      model: 'gemini-2.5-flash',
      reasoningLevel: 'low',
      serviceTier: 'standard',
      permissionMode: 'full',
    });

    // 2. Explicit provider override ignores origin's model and resolves target catalogue default model!
    const overrideProvider = await resolveSpawnExecution(host.bb, {
      projectId: 'proj_alpha',
      originThreadId: 'thr_origin',
      providerId: 'codex',
    });
    expect(overrideProvider.providerId).toBe('codex');
    expect(overrideProvider.model).toBe('gpt-5-codex');
    expect(overrideProvider.reasoningLevel).toBe('medium');
    expect(overrideProvider.permissionMode).toBe('auto');

    // 3. Project default inheritance when no origin thread
    const fromProject = await resolveSpawnExecution(host.bb, {
      projectId: 'proj_beta',
    });
    expect(fromProject).toEqual({
      providerId: 'codex',
      model: 'gpt-5-mini',
      reasoningLevel: 'high',
      serviceTier: 'fast',
      permissionMode: 'auto',
    });

    // 4. System default + concrete catalogue model when neither origin nor project specifies defaults
    const fromSystem = await resolveSpawnExecution(host.bb, {
      projectId: 'proj_plain',
    });
    expect(fromSystem.providerId).toBe('codex');
    expect(fromSystem.model).toBe('gpt-5-codex');
    expect(fromSystem.reasoningLevel).toBe('medium');

    // Live thread execution lookup
    const live = await getLiveThreadExecution(host.bb, 'thr_origin');
    expect(live).toEqual({ model: 'gemini-2.5-flash', reasoningLevel: 'low' });
  });

  it('refuses when no provider exists and never returns empty-string model or hardcoded claude', async () => {
    const host = createFakePluginHost({
      pluginId: 'bots',
      sdk: {
        providers: {
          list: async () => [] as never,
          models: async () => ({ models: [{ id: 'empty', model: '   ', isDefault: true, defaultReasoningEffort: '' }] }) as never,
        },
        system: {
          config: async () => ({ generalSettings: { defaultProviderId: null, providerOrder: [] } }) as never,
        },
        projects: {
          defaultExecutionOptions: async () => null,
        },
      },
    });

    await expect(
      resolveSpawnExecution(host.bb, { projectId: 'proj_personal' }),
    ).rejects.toThrow(/No available AI provider/);

    // Explicit provider with blank catalogue model returns undefined (never "")
    const resolved = await resolveSpawnExecution(host.bb, {
      projectId: 'proj_personal',
      providerId: 'codex',
      model: '   ',
    });
    expect(resolved.model).toBeUndefined();
    expect(resolved.providerId).toBe('codex');
  });

  it('normalises permissionMode using capabilities.permissionModes and preserves origin projectId', async () => {
    expect(
      normalisePermissionMode(
        { id: 'custom-acp', capabilities: { permissionModes: ['full'] } as never },
        'custom-acp',
        'auto',
      ),
    ).toBe('full');

    expect(
      normalisePermissionMode(
        { id: 'codex', capabilities: { permissionModes: ['accept-edits', 'auto', 'full'] } as never },
        'codex',
        'auto',
      ),
    ).toBe('auto');

    const host = createFakePluginHost({
      pluginId: 'bots',
      sdk: {
        threads: {
          get: async ({ threadId }) =>
            makeThreadResponse({ id: threadId, projectId: 'proj_alpha', providerId: 'acp-gemini' }),
        },
      },
    });

    const originProject = await resolveOriginProjectId(host.bb, {
      originThreadId: 'thr_origin',
      originProjectId: 'proj_personal',
    });
    expect(originProject).toEqual({
      projectId: 'proj_alpha',
      originThreadProviderId: 'acp-gemini',
    });
  });

  it('snapshots concrete Executor choice via resolveThread, formats apps, and copies claude-connectors override gracefully', async () => {
    const rpcCalls: Array<{ pluginId: string; method: string; input: unknown }> = [];
    const host = createFakePluginHost({
      pluginId: 'bots',
      sdk: {
        plugins: {
          callRpc: async args => {
            rpcCalls.push({ pluginId: args.pluginId, method: args.method, input: args.input });
            if (args.pluginId === 'executor' && args.method === 'resolveThread') {
              const inp = args.input as { threadId: string | null; projectId: string | null };
              if (inp.projectId === 'proj_alpha') {
                return args.outputSchema.parse({
                  kind: 'connection',
                  id: 'conn_alpha',
                  name: 'Alpha Workspace',
                  source: 'project',
                });
              }
              return args.outputSchema.parse({ kind: 'unset', source: 'default' });
            }
            if (args.pluginId === 'claude-connectors' && args.method === 'thread') {
              return args.outputSchema.parse({
                threadId: 'thr_origin',
                own: 'work-profile',
                ownSkills: false,
              });
            }
            if (
              args.pluginId === 'claude-connectors' &&
              (args.method === 'setThread' || args.method === 'setThreadSkills')
            ) {
              return args.outputSchema.parse(null);
            }
            throw new Error(`Unexpected RPC ${args.pluginId}.${args.method}`);
          },
        },
      },
    });

    const connSnap = await resolveExecutorForThread(host.bb, {
      threadId: 'thr_origin',
      projectId: 'proj_alpha',
    });
    expect(connSnap).toEqual({
      available: true,
      choice: { kind: 'connection', id: 'conn_alpha' },
      connectionName: 'Alpha Workspace',
      source: 'project',
    });

    const unsetSnap = await resolveExecutorForThread(host.bb, {
      threadId: null,
      projectId: 'proj_none',
    });
    expect(unsetSnap.choice).toEqual({ kind: 'off' });

    const formatted = formatExecutorBindingForInstructions(
      { kind: 'connection', id: 'conn_alpha' },
      {
        connectionId: 'conn_alpha',
        connectionName: 'Alpha Workspace',
        healthState: 'ok',
        webUrl: 'https://exec.example',
        apps: [
          { app: 'mail', account: 'ops@acme.example', ok: true, reason: null },
          { app: 'billing', account: null, ok: false, reason: 'reauth required' },
        ],
      },
    );
    expect(formatted).toContain('Alpha Workspace');
    expect(formatted).toContain('- mail (ops@acme.example): ok');
    expect(formatted).toContain('- billing: needs attention: reauth required');
    expect(formatted).toContain('Read-only note');

    const copied = await copyClaudeConnectorsOverride(host.bb, {
      sourceThreadId: 'thr_origin',
      sourceProjectId: 'proj_alpha',
      targetThreadId: 'thr_bot_1',
    });
    expect(copied).toBe(true);
    expect(rpcCalls).toContainEqual({
      pluginId: 'claude-connectors',
      method: 'setThread',
      input: { threadId: 'thr_bot_1', value: 'work-profile' },
    });
    expect(rpcCalls).toContainEqual({
      pluginId: 'claude-connectors',
      method: 'setThreadSkills',
      input: { threadId: 'thr_bot_1', value: 'off' },
    });

    // Graceful degradation when claude-connectors is unavailable.
    const noConnectorsHost = createFakePluginHost({ pluginId: 'bots' });
    expect(
      await copyClaudeConnectorsOverride(noConnectorsHost.bb, {
        sourceThreadId: 'thr_origin',
        sourceProjectId: 'proj_alpha',
        targetThreadId: 'thr_bot_1',
      }),
    ).toBe(false);
  });
});
