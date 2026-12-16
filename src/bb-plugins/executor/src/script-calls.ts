import { randomUUID } from "node:crypto";
import type { CallToolResult } from "@modelcontextprotocol/client";
import type { ScriptCallDecision, ScriptCallDone, ScriptCallOutcome } from "../contracts.ts";
import { interactionPromptFor, type InteractionMeta, type ParsedPendingInteraction } from "./approval.ts";
import { CallCancelledError } from "./connection.ts";
import type { InteractionDecision, InteractionPromptHandler } from "./service.ts";

/** Abandoned calls are cancelled after this long without a start, respond or wait. */
export const SCRIPT_CALL_IDLE_MS = 15 * 60_000;
/** How long one RPC holds before answering `running`; well under BB's 75-second RPC timeout. */
export const SCRIPT_CALL_HOLD_MS = 45_000;

type NeedsInput = Extract<ScriptCallOutcome, { status: "needs-input" }>;
type Timer = ReturnType<typeof setTimeout>;

export type ScriptCallHooks = { signal: AbortSignal; onInteraction: InteractionPromptHandler };

type Entry = {
  id: string;
  owner: string;
  controller: AbortController;
  /** Resolves the paused service call; set while Executor waits on a person. */
  waiter: ((decision: InteractionDecision) => void) | null;
  waiterTimer: Timer | null;
  /** The `needs-input` the owner has seen for the current waiter. */
  shown: NeedsInput | null;
  /** An outcome no RPC was waiting for. */
  unclaimed: ScriptCallOutcome | null;
  listeners: Array<(outcome: ScriptCallOutcome) => void>;
  idleTimer: Timer | null;
};

/**
 * Turns one blocking Executor call into short RPC turns. The service call keeps
 * running in the background; a pause parks its `onInteraction` promise here
 * and the RPC answers `needs-input` at once.
 */
export class ScriptCalls {
  readonly #entries = new Map<string, Entry>();
  readonly #holdMs: number;
  readonly #idleMs: number;
  #closed = false;

  constructor(options: { holdMs?: number; idleMs?: number } = {}) {
    this.#holdMs = options.holdMs ?? SCRIPT_CALL_HOLD_MS;
    this.#idleMs = options.idleMs ?? SCRIPT_CALL_IDLE_MS;
  }

  get size(): number {
    return this.#entries.size;
  }

  start(owner: string, run: (hooks: ScriptCallHooks) => Promise<ScriptCallDone>): Promise<ScriptCallOutcome> {
    if (this.#closed) return Promise.resolve(failed("Executor is reloading. Try again."));
    const entry: Entry = {
      id: randomUUID(),
      owner,
      controller: new AbortController(),
      waiter: null,
      waiterTimer: null,
      shown: null,
      unclaimed: null,
      listeners: [],
      idleTimer: null,
    };
    this.#entries.set(entry.id, entry);
    const hooks: ScriptCallHooks = {
      signal: entry.controller.signal,
      onInteraction: (pending, meta) => this.#ask(entry, pending, meta),
    };
    void Promise.resolve()
      .then(() => run(hooks))
      .then(
        (done) => this.#publish(entry, done),
        (error: unknown) => this.#publish(entry, failed(error instanceof Error ? error.message : String(error))),
      );
    return this.#next(entry);
  }

  /** A decision for an interaction the owner never saw is ignored; the current outcome comes back instead. */
  respond(owner: string, callId: string, decision: ScriptCallDecision): Promise<ScriptCallOutcome> {
    const entry = this.#owned(owner, callId);
    if (!entry) return Promise.resolve(gone(callId));
    const mapped = toInteractionDecision(decision);
    if (entry.waiter && entry.shown) {
      entry.shown = null;
      entry.waiter(mapped);
    }
    return this.#next(entry);
  }

  wait(owner: string, callId: string): Promise<ScriptCallOutcome> {
    const entry = this.#owned(owner, callId);
    return entry ? this.#next(entry) : Promise.resolve(gone(callId));
  }

  cancel(owner: string, callId: string): boolean {
    const entry = this.#owned(owner, callId);
    if (!entry) return false;
    this.#abort(entry, "The script call was cancelled.");
    return true;
  }

  /** Ends every call, so nothing outlives a plugin reload. */
  dispose(): void {
    this.#closed = true;
    for (const entry of Array.from(this.#entries.values())) this.#abort(entry, "Executor reloaded before the call finished.", true);
  }

  #owned(owner: string, callId: string): Entry | null {
    const entry = this.#entries.get(callId);
    return entry && entry.owner === owner ? entry : null;
  }

  #ask(entry: Entry, pending: ParsedPendingInteraction, meta: InteractionMeta): Promise<InteractionDecision> {
    if (entry.controller.signal.aborted || !this.#entries.has(entry.id)) return Promise.resolve({ action: "cancel" });
    const prompt = interactionPromptFor(pending, meta);
    return new Promise<InteractionDecision>((resolve) => {
      const settle = (decision: InteractionDecision) => {
        if (entry.waiter !== settle) return;
        entry.waiter = null;
        entry.shown = null;
        if (entry.waiterTimer) clearTimeout(entry.waiterTimer);
        entry.waiterTimer = null;
        resolve(decision);
      };
      entry.waiter = settle;
      entry.waiterTimer = unref(setTimeout(() => settle({ action: "timeout" }), prompt.timeoutMs));
      this.#publish(entry, {
        status: "needs-input",
        callId: entry.id,
        interaction: {
          kind: prompt.kind,
          title: prompt.title,
          rendererId: prompt.rendererId,
          payload: prompt.payload,
          timeoutMs: prompt.timeoutMs,
        },
      });
    });
  }

  #publish(entry: Entry, outcome: ScriptCallOutcome): void {
    const listeners = entry.listeners.splice(0);
    if (listeners.length === 0) {
      entry.unclaimed = outcome;
      return;
    }
    this.#claimed(entry, outcome);
    for (const listener of listeners) listener(outcome);
  }

  #next(entry: Entry): Promise<ScriptCallOutcome> {
    this.#touch(entry);
    if (entry.unclaimed) {
      const outcome = entry.unclaimed;
      entry.unclaimed = null;
      this.#claimed(entry, outcome);
      return Promise.resolve(outcome);
    }
    if (entry.waiter && entry.shown) return Promise.resolve(entry.shown);
    return new Promise((resolve) => {
      const timer = unref(setTimeout(() => {
        entry.listeners = entry.listeners.filter((l) => l !== listener);
        resolve({ status: "running", callId: entry.id });
      }, this.#holdMs));
      const listener = (outcome: ScriptCallOutcome) => {
        clearTimeout(timer);
        resolve(outcome);
      };
      entry.listeners.push(listener);
    });
  }

  #claimed(entry: Entry, outcome: ScriptCallOutcome): void {
    if (outcome.status === "needs-input") entry.shown = outcome;
    if (outcome.status === "done") this.#forget(entry);
  }

  #touch(entry: Entry): void {
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = unref(setTimeout(() => this.#abort(entry, "The script call expired after 15 minutes without a response."), this.#idleMs));
  }

  #forget(entry: Entry): void {
    this.#entries.delete(entry.id);
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
  }

  /**
   * A paused call is answered `cancel` so Executor closes the pending run; a running
   * call is aborted. On dispose both happen, since the connection is closing anyway.
   */
  #abort(entry: Entry, message: string, force = false): void {
    if (!this.#entries.has(entry.id)) return;
    this.#forget(entry);
    const waiter = entry.waiter;
    if (waiter) waiter({ action: "cancel" });
    if (!waiter || force) entry.controller.abort(new CallCancelledError());
    const listeners = entry.listeners.splice(0);
    for (const listener of listeners) listener(failed(message));
  }
}

export function toInteractionDecision(decision: ScriptCallDecision): InteractionDecision {
  switch (decision.kind) {
    case "approve":
      return decision.scope === "session" ? { action: "allow-thread", scope: "tool" } : { action: "allow-once" };
    case "deny":
      return { action: "deny" };
    case "cancel":
      return { action: "cancel" };
    case "submit": {
      const content: Record<string, string | number | boolean> = {};
      for (const [key, value] of Object.entries(decision.values)) {
        if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
          throw new TypeError(`Input "${key}" must be a string, number or boolean.`);
        }
        content[key] = value;
      }
      return { action: "submit", content };
    }
  }
}

/** Structured content wins; otherwise a lone JSON text part is parsed; otherwise the raw parts come back. */
export function toScriptDone(result: CallToolResult): ScriptCallDone {
  if (result.isError) {
    const text = result.content.map((part) => (part.type === "text" ? part.text : JSON.stringify(part))).join("\n");
    return failed(text || "Executor reported an error with no message.");
  }
  if (result.structuredContent !== undefined) return { status: "done", ok: true, value: result.structuredContent };
  const only = result.content.length === 1 ? result.content[0] : undefined;
  if (only?.type === "text") {
    try {
      return { status: "done", ok: true, value: JSON.parse(only.text) as unknown };
    } catch {
      return { status: "done", ok: true, value: only.text };
    }
  }
  return { status: "done", ok: true, value: { content: result.content } };
}

function failed(error: string): ScriptCallDone {
  return { status: "done", ok: false, error };
}

function gone(callId: string): ScriptCallDone {
  return failed(`No script call ${callId} is waiting. It finished, expired or was cancelled.`);
}

function unref(timer: Timer): Timer {
  (timer as { unref?: () => void }).unref?.();
  return timer;
}
