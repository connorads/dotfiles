import { evaluateOpenCode } from "../../../src/opencode-plugins/src/policy.ts"

type PermissionEvent = {
  readonly action: string
  readonly resources: readonly string[]
  effect: "allow" | "ask" | "deny"
  message?: string
}

type Registration = { dispose: () => Promise<void> }

type Context = {
  readonly location?: { readonly directory: string }
  permission: { hook: (name: "evaluate", callback: (event: PermissionEvent) => void | Promise<void>) => Promise<Registration> }
}

// BB's ACP full mode auto-approves requests, so only an explicit Bash ask can prompt.
function allowsInteractiveApproval(): boolean {
  if (process.env.OPENCODE_CLIENT !== "acp") return true
  const permission = process.env.OPENCODE_PERMISSION
  if (permission === undefined) return false
  try {
    const parsed: unknown = JSON.parse(permission)
    return typeof parsed === "object" && parsed !== null && "bash" in parsed && parsed.bash === "ask"
  } catch {
    return false
  }
}

export default {
  id: "security-policy",
  setup: async (ctx: Context) => {
    const cwd = ctx.location?.directory ?? process.cwd()
    const registration = await ctx.permission.hook("evaluate", (event) => {
      if (event.effect === "deny") return
      const decision = evaluateOpenCode(event, { cwd, promptSignal: allowsInteractiveApproval() ? "human" : "none" })
      if (decision.kind === "pass") return
      event.effect = decision.kind
      event.message = `[${decision.policy}] ${decision.reason}`
    })
    return () => registration.dispose()
  },
}
