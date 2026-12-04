import assert from "node:assert/strict"
import { homedir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import policy from "../../../.config/opencode/plugins-v2/security-policy.ts"

type SetupContext = Parameters<typeof policy.setup>[0]
type Evaluate = Parameters<SetupContext["permission"]["hook"]>[1]
const mergeViaApi = "gh api repos/o/r/pulls/1/merge -X PUT"

async function evaluatePermission(
  input: Pick<Parameters<Evaluate>[0], "action" | "resources">,
  location?: { directory: string },
) {
  let evaluate: Evaluate | undefined
  const cleanup = await policy.setup({
    ...(location === undefined ? {} : { location }),
    permission: { hook: async (_name, callback) => {
      evaluate = callback
      return { dispose: async () => {} }
    } },
  })
  try {
    assert.ok(evaluate)
    const event: Parameters<Evaluate>[0] = { ...input, effect: "allow" }
    await evaluate(event)
    return event
  } finally {
    await cleanup()
  }
}

for (const [name, client, permission, effect] of [
  ["interactive ACP", "acp", '{"bash":"ask"}', "ask"],
  ["full ACP", "acp", '{"bash":"allow"}', "deny"],
  ["ACP with missing permissions", "acp", undefined, "deny"],
  ["ACP with invalid permissions", "acp", "{", "deny"],
  ["ACP without a Bash rule", "acp", '{"edit":"allow"}', "deny"],
  ["terminal", "tui", undefined, "ask"],
] as const) {
  test(`V2 policy returns ${effect} for a guarded command in ${name}`, async (t) => {
    const env = {
      OPENCODE_CLIENT: process.env.OPENCODE_CLIENT,
      OPENCODE_PERMISSION: process.env.OPENCODE_PERMISSION,
    }
    t.after(() => {
      for (const [key, original] of Object.entries(env)) {
        if (original === undefined) delete process.env[key]
        else process.env[key] = original
      }
    })
    process.env.OPENCODE_CLIENT = client
    if (permission === undefined) delete process.env.OPENCODE_PERMISSION
    else process.env.OPENCODE_PERMISSION = permission

    const event = await evaluatePermission({
      action: "shell",
      resources: ["pnpm install --ignore-scripts=false"],
    })
    assert.equal(event.effect, effect)
    if (effect === "deny") assert.match(event.message ?? "", /ask the user in chat/i)
  })
}

test("V2 policy checks relative paths against the plugin location", async () => {
  const event = await evaluatePermission(
    { action: "read", resources: ["gh/example.yml"] },
    { directory: join(homedir(), ".config") },
  )
  assert.equal(event.effect, "deny")
})

test("V2 policy checks relative paths against the process directory without a plugin location", async (t) => {
  t.mock.method(process, "cwd", () => join(homedir(), ".config"))
  const event = await evaluatePermission({ action: "read", resources: ["gh/example.yml"] })
  assert.equal(event.effect, "deny")
})

test("V2 policy preserves an existing denial when a command requires review", async () => {
  let evaluate: Parameters<Parameters<typeof policy.setup>[0]["permission"]["hook"]>[1] | undefined
  const cleanup = await policy.setup({ permission: { hook: async (_name, callback) => {
    evaluate = callback
    return { dispose: async () => {} }
  } } })
  assert.ok(evaluate)
  const event = { action: "shell", resources: ["git -c core.hooksPath=/dev/null commit -m example"], effect: "deny" as "allow" | "ask" | "deny" }
  await evaluate(event)
  assert.equal(event.effect, "deny")
  await cleanup()
})

test("V2 policy inspects every shell resource and keeps the strongest decision", async () => {
  let evaluate: Parameters<Parameters<typeof policy.setup>[0]["permission"]["hook"]>[1] | undefined
  await policy.setup({ permission: { hook: async (_name, callback) => {
    evaluate = callback
    return { dispose: async () => {} }
  } } })
  assert.ok(evaluate)
  const event = { action: "shell", resources: ["pwd", mergeViaApi], effect: "allow" as "allow" | "ask" | "deny" }
  await evaluate(event)
  assert.equal(event.effect, "deny")
})

for (const resources of [
  ["git -c core.hooksPath=/dev/null commit -m example", mergeViaApi],
  [mergeViaApi, "git -c core.hooksPath=/dev/null commit -m example"],
]) {
  test(`V2 policy keeps denial across resources ${resources.join(" then ")}`, async () => {
    let evaluate: Parameters<Parameters<typeof policy.setup>[0]["permission"]["hook"]>[1] | undefined
    const cleanup = await policy.setup({ permission: { hook: async (_name, callback) => {
      evaluate = callback
      return { dispose: async () => {} }
    } } })
    assert.ok(evaluate)
    const event = { action: "shell", resources, effect: "allow" as "allow" | "ask" | "deny" }
    await evaluate(event)
    assert.equal(event.effect, "deny")
    await cleanup()
  })
}

test("V2 policy blocks a sensitive second file resource", async () => {
  let evaluate: Parameters<Parameters<typeof policy.setup>[0]["permission"]["hook"]>[1] | undefined
  const cleanup = await policy.setup({ permission: { hook: async (_name, callback) => {
    evaluate = callback
    return { dispose: async () => {} }
  } } })
  assert.ok(evaluate)
  const event = { action: "read", resources: ["README.md", "~/.ssh/id_example"], effect: "allow" as "allow" | "ask" | "deny" }
  await evaluate(event)
  assert.equal(event.effect, "deny")
  await cleanup()
})

test("V2 notifications consume event streams and stop on unload", async () => {
  const { default: notifications } = await import("../../../.config/opencode/plugins-v2/bell-notifications.ts")
  let observedSignal: AbortSignal | undefined
  let consumed = false
  let stopped = false
  const cleanup = await notifications.setup({ event: {
    subscribe: async function* ({ signal }) {
      observedSignal = signal
      yield { type: "server.connected" }
      consumed = true
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }))
      stopped = true
    },
  } })
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(consumed, true)
  assert.equal(observedSignal?.aborted, false)
  await cleanup()
  assert.equal(observedSignal?.aborted, true)
  assert.equal(stopped, true)
})
