import { evaluateOpenCode } from "../../../src/opencode-plugins/src/policy.ts"

type PermissionEvent = {
  readonly action: string
  readonly resources: readonly string[]
  effect: "allow" | "ask" | "deny"
  message?: string
}

type Registration = { dispose: () => Promise<void> }

export default {
  id: "security-policy",
  setup: async (ctx: { permission: { hook: (name: "evaluate", callback: (event: PermissionEvent) => void | Promise<void>) => Promise<Registration> } }) => {
    const registration = await ctx.permission.hook("evaluate", (event) => {
      if (event.effect === "deny") return
      const decision = evaluateOpenCode(event)
      if (decision.kind === "pass") return
      event.effect = decision.kind
      event.message = `[${decision.policy}] ${decision.reason}`
    })
    return () => registration.dispose()
  },
}
