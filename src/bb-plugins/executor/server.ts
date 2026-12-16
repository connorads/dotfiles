import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { rpcContract, STATE_CHANGED, THREAD_CHANGED, threadChoice } from "./contracts.ts";
import {
  APPROVAL_RENDERER_ID, approvalResponseSchema, boundApprovalArgs, DEFAULT_APPROVAL_TIMEOUT_MS,
  describeApprovalSubmission, type ApprovalPayload, type ParsedPendingInteraction,
} from "./src/approval.ts";
import { CallCancelledError } from "./src/connection.ts";
import { ownerOf, type ApprovalMode } from "./src/connections.ts";
import { CredentialStore, vaultSettingSchema } from "./src/credentials.ts";
import { resolveCallbackTarget, type FetchLike } from "./src/oauth.ts";
import {
  describe, ExecutorService, UserFacingError,
  type InteractionDecision, type ToolCache, type ToolCaches,
} from "./src/service.ts";
import { bindTools, errorResult, toBbResult } from "./src/tools.ts";

const MAX_INSTRUCTIONS = 4096;
const CALLBACK_PATH = "/oauth/callback";

type Options = {
  /** Serves Executor in-process for tests. */
  fetch?: FetchLike;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Replaces the self-reload that registers a newly known tool list. */
  reload?: () => void;
};

export function createPlugin(options: Options = {}) {
  return (bb: BbPluginApi) => load(bb, options);
}

export default createPlugin();

async function load(bb: BbPluginApi, options: Options) {
  const settings = bb.settings.define({
    vault: {
      type: "string",
      label: "Executor sign-ins",
      description: "Managed by the Executor section below. Do not edit.",
      secret: true,
      experimental_schema: vaultSettingSchema,
    },
  });
  const credentials = new CredentialStore({
    read: async () => (await settings.get()).vault,
    write: async (raw) => {
      await settings.experimental_set({ vault: raw });
    },
  });

  const reload = options.reload ?? (() => {
    // After the current handler returns, so the reload does not dispose it mid-call.
    setTimeout(() => void bb.sdk.plugins.reload({ pluginId: bb.pluginId }).catch((e: unknown) => log.warn(`reload: ${describe(e)}`)), 0);
  });
  let toolsAtLoad = "";
  // Background work can outlive a reload; the old API handle must not be touched then.
  let disposed = false;
  const live = <A extends unknown[]>(fn: (...args: A) => void) => (...args: A) => {
    if (!disposed) fn(...args);
  };
  const log = { info: live((m: string) => bb.log.info(m)), warn: live((m: string) => bb.log.warn(m)) };

  const service = await ExecutorService.load({
    kv: bb.storage.kv,
    credentials,
    fetch: options.fetch ?? fetch,
    log,
    changed: live(() => bb.realtime.publish(STATE_CHANGED, null)),
    toolsChanged: live((caches: ToolCaches) => {
      if (JSON.stringify(caches) !== toolsAtLoad) reload();
    }),
    callbackUrl: (browserOrigin) => resolveCallbackTarget({
      loopbackBaseUrl: bb.server.loopbackBaseUrl,
      appUrl: bb.server.experimental_appUrl,
      callbackPath: `/api/v1/plugins/${bb.pluginId}/http${CALLBACK_PATH}`,
      browserOrigin,
    }),
    ...(options.sleep ? { sleep: options.sleep } : {}),
  });
  bb.onDispose(() => {
    disposed = true;
    return service.close();
  });

  const toolNames = {
    model: registerTools(bb, service, service.tools.model, "model"),
    browser: registerTools(bb, service, service.tools.browser, "browser"),
  };
  toolsAtLoad = JSON.stringify(service.tools);
  const instructions = {
    model: agentInstructions(service.tools.model?.instructions ?? null, "model"),
    browser: agentInstructions(service.tools.browser?.instructions ?? null, "browser"),
  };
  bb.experimental_hooks.on("message.dispatch", async (ctx) => {
    // Always capture project and parent/workflow owner so subthreads inherit their owner's connection.
    await service.recordThreadContext(ctx.thread.id, ctx.project?.id ?? null, ownerOf(ctx.thread));
    const submission = ctx.experimental_submission;
    if (submission?.pluginId !== bb.pluginId) return { action: "proceed" };
    const data = submission.data;
    if (data && typeof data === "object" && !Array.isArray(data) && "executorChoice" in data) {
      const choice = threadChoice.parse(data.executorChoice);
      await service.setThreadChoice(ctx.thread.id, choice);
      bb.realtime.publish(THREAD_CHANGED, { threadId: ctx.thread.id });
    }
    return { action: "proceed" };
  });
  bb.events.on("thread.archived", ({ thread }) => { void service.clearThreadGrants(thread.id); });
  bb.events.on("thread.deleted", ({ thread }) => { void service.clearThreadGrants(thread.id); });

  bb.agents.configure((ctx) => {
    const mode = service.modeFor(ctx.thread.id, ctx.project?.id ?? null);
    return { tools: mode ? toolNames[mode] : [], skills: [], instructions: mode ? instructions[mode] : "" };
  });

  bb.rpc.register(rpcContract, {
    state: async () => {
      let projects: Array<{ id: string; name: string }> = [];
      try {
        projects = (await bb.sdk.projects.list()).map((p) => ({ id: p.id, name: p.name }));
      } catch {
        projects = [];
      }
      return service.state(projects);
    },
    add: async ({ name, url }) => service.add(name, url),
    remove: async ({ id }) => (await service.remove(id), null),
    setDefault: async (input) => (await service.setDefault("choice" in input ? input.choice : input.id), null),
    setProjectChoice: async ({ projectId, choice }) => (await service.setProjectChoice(projectId, choice), null),
    signIn: async ({ id, method, browserOrigin }) => (await service.signIn(id, method, browserOrigin), null),
    completeBrowserSignIn: async ({ id, callbackUrl }) => service.completeBrowserSignInFromInput(id, callbackUrl),
    cancelSignIn: async ({ id }) => (service.cancelSignIn(id), null),
    signOut: async ({ id }) => (await service.signOut(id), null),
    check: async ({ id, force }) => (await service.check(id, { force }), null),
    checkAll: async ({ force }) => (await service.checkAll({ force }), null),
    threadChoice: async ({ threadId }) => service.choiceFor(threadId),
    threadOwner: async ({ threadId, projectId }) => service.ownerResolutionFor(threadId, projectId ?? null),
    setThreadChoice: async ({ threadId, choice }) => {
      await service.setThreadChoice(threadId, choice);
      bb.realtime.publish(THREAD_CHANGED, { threadId });
      return null;
    },
    revokeGrant: async ({ connectionId, key }) => {
      await service.revokeGrant(connectionId, key);
      return null;
    },
  });

  // A top-level browser navigation sends no Origin header, which "local" accepts; the
  // single-use `state` is what ties the request to a sign-in this plugin started.
  bb.http.route("GET", CALLBACK_PATH, (c) => {
    const result = service.completeBrowserSignIn(new URL(c.req.url).searchParams);
    return new Response(callbackPage(result), { status: result.ok ? 200 : 400, headers: { "content-type": "text/html; charset=utf-8" } });
  });

  // Never block load on the network: tools come from the cache, refreshed here.
  void service.refreshTools().catch((e: unknown) => log.warn(`tool list: ${describe(e)}`));
  bb.log.info(`loaded with ${toolNames.model.length + toolNames.browser.length} Executor tools`);
}

function registerTools(bb: BbPluginApi, service: ExecutorService, cache: ToolCache | undefined, mode: ApprovalMode): string[] {
  if (!cache) return [];
  const { bindings, skipped } = bindTools(cache.tools, mode);
  if (skipped.length > 0) bb.log.warn(`skipped tools whose BB names collide: ${skipped.join(", ")}`);
  for (const { bbName, upstream } of bindings) {
    bb.agents.registerTool({
      name: bbName,
      description: upstream.description ?? upstream.title ?? upstream.name,
      parameters: upstream.inputSchema as Record<string, unknown>,
      presentation: { label: { pending: `Running Executor ${upstream.name}`, completed: `Ran Executor ${upstream.name}` } },
      async execute(params, ctx) {
        try {
          return toBbResult(await service.call(ctx.threadId, { name: upstream.name, mode }, asArguments(params), {
            signal: ctx.signal,
            projectId: ctx.projectId ?? null,
            ...(mode === "model"
              ? {
                  onInteraction: (pending, meta) =>
                    promptForInteraction(bb, { threadId: ctx.threadId, pending, meta, signal: ctx.signal }),
                }
              : {}),
          }));
        } catch (error) {
          if (error instanceof CallCancelledError || error instanceof UserFacingError) return errorResult(error.message);
          return errorResult(`Executor ${upstream.name} failed: ${describe(error)}`);
        }
      },
    });
  }
  return bindings.map((b) => b.bbName);
}

async function promptForInteraction(
  bb: BbPluginApi,
  {
    threadId,
    pending,
    meta,
    signal,
  }: {
    threadId: string;
    pending: ParsedPendingInteraction;
    meta: { connectionId: string; connectionName: string; appName: string };
    signal: AbortSignal;
  },
): Promise<InteractionDecision> {
  const payload: ApprovalPayload = pending.kind === "approval"
    ? (() => {
        const preview = boundApprovalArgs(pending.input);
        return {
          kind: "approval",
          connectionId: meta.connectionId,
          connectionName: meta.connectionName,
          appId: pending.appId,
          appName: meta.appName,
          tool: pending.tool,
          ...(pending.accounts.length > 0 ? { accounts: pending.accounts } : {}),
          ...(pending.expiresAt !== undefined ? { expiresAt: pending.expiresAt } : {}),
          ...(pending.message ? { message: pending.message } : {}),
          arguments: preview.arguments,
          ...(preview.truncated ? { truncated: true } : {}),
        };
      })()
    : {
        kind: "input",
        connectionId: meta.connectionId,
        connectionName: meta.connectionName,
        appId: pending.appId,
        appName: meta.appName,
        tool: pending.tool,
        ...(pending.accounts.length > 0 ? { accounts: pending.accounts } : {}),
        ...(pending.expiresAt !== undefined ? { expiresAt: pending.expiresAt } : {}),
        message: pending.message,
        fields: pending.fields,
      };

  const remainingMs = pending.expiresAt !== undefined ? pending.expiresAt - Date.now() : DEFAULT_APPROVAL_TIMEOUT_MS;
  const timeoutMs = Math.max(1_000, Math.min(DEFAULT_APPROVAL_TIMEOUT_MS, remainingMs));

  const title = pending.kind === "approval"
    ? `Allow ${meta.appName} / ${pending.tool}?`
    : `Input needed for ${meta.appName} / ${pending.tool}`;

  const reply = await bb.ui.requestInput({
    threadId,
    rendererId: APPROVAL_RENDERER_ID,
    title,
    payload,
    timeoutMs,
    presentation: {
      label: {
        pending: pending.kind === "approval"
          ? `Waiting to approve ${meta.appName}/${pending.tool}`
          : `Waiting for input on ${meta.appName}/${pending.tool}`,
        completed: `Reviewed ${meta.appName}/${pending.tool}`,
      },
    },
    describeSubmission: (value) => describeApprovalSubmission(meta.appName, pending.tool, value),
  }, { signal });

  if (reply.outcome !== "submitted") {
    return reply.reason === "timeout" ? { action: "timeout" } : { action: "cancel" };
  }
  const parsed = approvalResponseSchema.safeParse(reply.value);
  if (!parsed.success) return { action: "deny" };
  return parsed.data;
}

function agentInstructions(server: string | null, mode: ApprovalMode): string {
  const prefix = mode === "browser" ? "executor_browser_" : "executor_";
  const lead = `Executor tools carry the \`${prefix}\` prefix. The person picks which Executor connection this thread uses.`
    + (mode === "browser"
      ? " Show approvalUrl for approval or input. The person answers in their signed-in browser. Call executor_browser_resume with requestId only; never submit a decision yourself."
      : " Tool approvals and input forms are handled inline by BB automatically when you call executor_call or executor_execute; invoke tools directly rather than asking for approval in chat, and ignore any upstream mention of calling resume.");
  const text = server ? `${lead}\n\n${server}` : lead;
  if (text.length <= MAX_INSTRUCTIONS) return text;
  const note = `\n\n[Truncated. Call ${prefix}skills for the full guide.]`;
  return text.slice(0, MAX_INSTRUCTIONS - note.length) + note;
}

function callbackPage(result: { ok: true; name: string } | { ok: false; message: string }): string {
  const escape = (text: string) => text.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
  const body = result.ok
    ? `<h1>Signing in to ${escape(result.name)}</h1><p>You can close this tab or switch back to BB.</p>`
    : `<h1>Sign-in did not finish</h1><p>${escape(result.message)}</p>`;
  return `<!doctype html><meta charset="utf-8"><title>Executor sign-in</title><style>body{font:15px system-ui;margin:15vh auto;max-width:28rem;padding:0 1rem}</style>${body}`;
}

function asArguments(params: unknown): Record<string, unknown> {
  return params && typeof params === "object" && !Array.isArray(params) ? (params as Record<string, unknown>) : {};
}
