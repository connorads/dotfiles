import type { BbPluginApi, ExperimentalPluginRpcHandlerContext } from "@get-bb/plugin-sdk";
import { rpcContract, STATE_CHANGED, THREAD_CHANGED, threadChoice } from "./contracts.ts";
import {
  approvalResponseSchema, describeApprovalSubmission, interactionPromptFor,
  type InteractionMeta, type ParsedPendingInteraction,
} from "./src/approval.ts";
import { CallCancelledError } from "./src/connection.ts";
import { ownerOf, type ApprovalMode } from "./src/connections.ts";
import { CredentialStore, vaultSettingSchema } from "./src/credentials.ts";
import { resolveCallbackTarget, type FetchLike } from "./src/oauth.ts";
import { ScriptCalls, toInteractionDecision, toScriptDone } from "./src/script-calls.ts";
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
  /** Shortens script-call hold and idle windows for tests. */
  scriptCalls?: { holdMs?: number; idleMs?: number };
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
  const scriptCalls = new ScriptCalls(options.scriptCalls);
  bb.onDispose(() => {
    disposed = true;
    scriptCalls.dispose();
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
    scriptCallStart: async ({ threadId, projectId, toolName, args }, ctx) =>
      scriptCalls.start(scriptCaller(ctx), async ({ signal, onInteraction }) => {
        if (service.modeFor(threadId, projectId) === "browser") {
          return { status: "done", ok: false, error: "Script calls need an Executor connection that approves in BB. This thread uses browser approval." };
        }
        try {
          return toScriptDone(await service.call(threadId, { name: toolName, mode: "model" }, args, { signal, projectId, onInteraction }));
        } catch (error) {
          if (error instanceof CallCancelledError || error instanceof UserFacingError) return { status: "done", ok: false, error: error.message };
          return { status: "done", ok: false, error: `Executor ${toolName} failed: ${describe(error)}` };
        }
      }),
    scriptCallRespond: async ({ callId, decision }, ctx) => {
      const owner = scriptCaller(ctx);
      // Rejects bad input values before the paused call is touched, so it stays answerable.
      toInteractionDecision(decision);
      return scriptCalls.respond(owner, callId, decision);
    },
    scriptCallWait: async ({ callId }, ctx) => scriptCalls.wait(scriptCaller(ctx), callId),
    scriptCallCancel: async ({ callId }, ctx) => ({ cancelled: scriptCalls.cancel(scriptCaller(ctx), callId) }),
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
    meta: InteractionMeta;
    signal: AbortSignal;
  },
): Promise<InteractionDecision> {
  const prompt = interactionPromptFor(pending, meta);
  const reply = await bb.ui.requestInput({
    threadId,
    rendererId: prompt.rendererId,
    title: prompt.title,
    payload: prompt.payload,
    timeoutMs: prompt.timeoutMs,
    presentation: { label: { pending: prompt.pendingLabel, completed: prompt.completedLabel } },
    describeSubmission: (value) => describeApprovalSubmission(meta.appName, pending.tool, value),
  }, { signal });

  if (reply.outcome !== "submitted") {
    return reply.reason === "timeout" ? { action: "timeout" } : { action: "cancel" };
  }
  const parsed = approvalResponseSchema.safeParse(reply.value);
  if (!parsed.success) return { action: "deny" };
  return parsed.data;
}

/**
 * Script calls can approve Executor pauses, so only plugins may drive them. Agents and the
 * CLI reach RPC as `client` and must never approve their own calls.
 */
function scriptCaller(ctx: ExperimentalPluginRpcHandlerContext): string {
  if (ctx.experimental_caller.kind !== "plugin") throw new UserFacingError("Script calls are only available to BB plugins.");
  return ctx.experimental_caller.pluginId;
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
