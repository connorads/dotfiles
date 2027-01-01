import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { claudeLaunchOverrides, nativeHostContract, type ExportResult, type NativeResult, type RawIndexResult, type RawPartResult } from './native-contract';
import { recordingChannel, type Recording } from './contracts';
import { createTimeline } from './src/timeline-server';

type Sdk = BbPluginApi['sdk'];
const recordingKey = (threadId: string) => `recording:${threadId}`;
const missing = (reason: string): NativeResult => ({ kind: 'unavailable', reason });

/** Identity and lifecycle events only. Conversation bodies never enter this join. */
export async function nativeTarget(sdk: Sdk, threadId: string) {
  const thread = await sdk.threads.get({ threadId });
  if (!thread.environmentId) throw new Error('This thread has no execution workspace.');
  const [environment, identities, changes] = await Promise.all([
    sdk.environments.get({ environmentId: thread.environmentId }),
    sdk.threads.events.list({ threadId, types: ['thread/identity', 'thread/context/cleared'], order: 'desc', limit: '1' }),
    sdk.threads.events.list({ threadId, types: ['thread/identity', 'thread/context/cleared', 'thread/compacted', 'turn/started', 'turn/completed'], order: 'desc', limit: '1' }),
  ]);
  const identity = identities[0];
  const sessionId = identity?.type === 'thread/identity' ? identity.data.providerThreadId : null;
  return { thread, environment, sessionId, revision: changes[0]?.seq ?? 0 };
}

export function nativeServices(bb: BbPluginApi) {
  const host = bb.hosts.experimental_client({ contract: nativeHostContract });
  const timeline = createTimeline(bb, (request, hostId) => host.call('transcript', request, { hostId, timeoutMs: 30000 }));
  const busy = new Set<string>();
  const preference = (threadId: string) => bb.storage.kv.get<boolean>(recordingKey(threadId));
  const enabled = async (threadId: string) => await preference(threadId) === true;
  bb.providers.experimental_contributeEnv('codex', async input => {
    if (!input.threadId || !await enabled(input.threadId)) return [];
    const root = await host.call('traceRoot', { threadId: input.threadId }, { hostId: input.hostId, timeoutMs: 3500 });
    return [{ name: 'CODEX_ROLLOUT_TRACE_ROOT', value: root.path, reason: 'Opt-in native context diagnostics for this thread.' }];
  });
  const announce = (threadId: string) => bb.realtime.publish(recordingChannel, { threadId });
  /** Raw request bodies exist only in Codex traces, so other providers never reach the host. */
  async function rawTarget(threadId: string) {
    const { thread, environment, sessionId } = await nativeTarget(bb.sdk, threadId);
    if (thread.providerId !== 'codex') return { kind: 'unavailable', reason: 'Only Codex can record the raw request. Other providers do not expose it to BB.' } as const;
    if (!sessionId) return { kind: 'unavailable', reason: 'Native session identity is unavailable. Send a message after a context reset.' } as const;
    return { kind: 'target', input: { threadId, sessionId }, options: { hostId: environment.hostId, timeoutMs: 15000 } } as const;
  }
  return {
    timeline: ({ threadId }: { threadId: string }) => timeline.read(threadId),
    async recording({ threadId }: { threadId: string }): Promise<Recording> {
      const { providerId, environmentId } = await bb.sdk.threads.get({ threadId });
      if (providerId !== 'codex' || !environmentId) return { enabled: false, writer: 'stopped' };
      const saved = await preference(threadId);
      try {
        const { hostId } = await bb.sdk.environments.get({ environmentId });
        const { writer } = await host.call('traceStatus', { threadId }, { hostId, timeoutMs: 10000 });
        return { enabled: saved === true, writer };
      } catch {
        // An unreachable host proves nothing, but a thread that never had recording on has no writer to warn about.
        return { enabled: saved === true, writer: typeof saved === 'boolean' ? 'unknown' : 'stopped' };
      }
    },
    async rawIndex({ threadId }: { threadId: string }): Promise<RawIndexResult> {
      const target = await rawTarget(threadId);
      return target.kind === 'target' ? host.call('rawIndex', target.input, target.options) : target;
    },
    async rawPart({ threadId, requestId, index }: { threadId: string; requestId: string; index: number }): Promise<RawPartResult> {
      const target = await rawTarget(threadId);
      return target.kind === 'target' ? host.call('rawPart', { ...target.input, requestId, index }, target.options) : target;
    },
    async exportSnapshot({ threadId }: { threadId: string }): Promise<ExportResult> {
      const [target, context] = await Promise.all([nativeTarget(bb.sdk, threadId), bb.sdk.threads.context({ threadId })]);
      const sessionId = target.thread.providerId === 'codex' ? target.sessionId : null;
      return host.call('exportSnapshot', { threadId, sessionId, context: JSON.stringify(context, null, 2) }, { hostId: target.environment.hostId, timeoutMs: 20000 });
    },
    async native({ threadId, collect }: { threadId: string; collect: boolean }) {
      const tracingEnabled = await enabled(threadId);
      const before = await nativeTarget(bb.sdk, threadId);
      const providerId = before.thread.providerId;
      const result = (report: NativeResult) => ({ providerId, tracingEnabled, report });
      if (!before.sessionId) return result(missing('Native session identity is unavailable. Send a message after a context reset.'));
      if (providerId !== 'codex' && providerId !== 'claude-code') return result(missing('Native diagnostics support Claude Code and Codex.'));
      if (providerId === 'claude-code' && !collect) return result(missing('Read a native summary to inspect the saved Claude session.'));
      if (busy.has(threadId)) return result(missing('A native diagnostic is already running for this thread.'));
      busy.add(threadId);
      try {
        let report: NativeResult;
        if (providerId === 'codex') {
          report = await host.call('codex', { threadId, sessionId: before.sessionId }, { hostId: before.environment.hostId, timeoutMs: 15000 });
        } else {
          if (!['idle', 'error'].includes(before.thread.status) || before.thread.activeBackgroundAgentCount || before.thread.queuedMessageCount) return result(missing('Finish the turn and queued work before reading a saved-session summary.'));
          if (!before.environment.path) return result(missing('The Claude workspace path is unavailable.'));
          const events = await bb.sdk.threads.events.list({ threadId, types: ['provider.env-resolved'], order: 'desc', limit: '1' });
          const event = events[0];
          if (!event || event.type !== 'provider.env-resolved' || event.data.providerThreadId !== before.sessionId) return result(missing('The native launch environment is unavailable for this session.'));
          const entries = event.data.entries;
          const directory = entries.find(entry => entry.name === 'CLAUDE_CONFIG_DIR');
          if (directory && typeof directory.value !== 'string') return result(missing('The Claude account directory is unavailable.'));
          if (entries.some(entry => claudeLaunchOverrides.some(name => name === entry.name))) return result(missing('This session uses a custom authentication or endpoint environment. Use its recorded BB report.'));
          report = await host.call('claude', { sessionId: before.sessionId, cwd: before.environment.path,
            ...(directory && typeof directory.value === 'string' ? { configDir: directory.value } : {}),
          }, { hostId: before.environment.hostId, timeoutMs: 25000 });
        }
        const after = await nativeTarget(bb.sdk, threadId);
        if (after.sessionId !== before.sessionId || after.environment.hostId !== before.environment.hostId || after.environment.id !== before.environment.id || after.thread.providerId !== providerId || after.revision !== before.revision) return result(missing('The session changed during collection. Read the report again.'));
        if (providerId === 'claude-code' && (!['idle', 'error'].includes(after.thread.status) || after.thread.activeBackgroundAgentCount || after.thread.queuedMessageCount)) return result(missing('The session changed during collection. Read the report again.'));
        return result(report);
      } catch { return result(missing('Native collection failed on the execution host.')); }
      finally { busy.delete(threadId); }
    },
    async tracing({ threadId, enabled: desired }: { threadId: string; enabled: boolean }) {
      const thread = await bb.sdk.threads.get({ threadId });
      if (thread.providerId !== 'codex') throw new Error('Trace recording is available for Codex threads.');
      if (busy.has(threadId)) throw new Error('Wait for native collection to finish.');
      await bb.storage.kv.set(recordingKey(threadId), desired);
      announce(threadId);
      return { enabled: desired };
    },
    async purge({ threadId }: { threadId: string }) {
      const target = await nativeTarget(bb.sdk, threadId);
      if (target.thread.providerId !== 'codex') throw new Error('Trace deletion is available for Codex threads.');
      if (!['idle', 'error'].includes(target.thread.status) || target.thread.activeBackgroundAgentCount || target.thread.queuedMessageCount || busy.has(threadId)) throw new Error('Finish the turn and queued work before deleting traces.');
      busy.add(threadId);
      try {
        await bb.storage.kv.set(recordingKey(threadId), false);
        announce(threadId);
        const stillIdle = async () => {
          const current = await nativeTarget(bb.sdk, threadId);
          if (current.sessionId !== target.sessionId || current.environment.hostId !== target.environment.hostId || current.environment.id !== target.environment.id || current.thread.providerId !== 'codex' || current.revision !== target.revision || !['idle', 'error'].includes(current.thread.status) || current.thread.activeBackgroundAgentCount || current.thread.queuedMessageCount) throw new Error('The session changed. Trace deletion was cancelled.');
        };
        await stillIdle();
        return await host.call('purge', { threadId }, { hostId: target.environment.hostId, timeoutMs: 15000 });
      } finally { busy.delete(threadId); }
    },
  };
}
