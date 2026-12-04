// OpenCode's view of the agent-guard policy core. The engine lives in
// src/agent-guard; this module fixes the OpenCode agent profile, so OpenCode
// may read its own auth token and every other secret path stays denied.

import {
  AGENT_PROFILES,
  decide as decideFor,
  evaluateOpenCode,
  type Decision,
  type OpenCodePermission,
  type Request,
} from "../../agent-guard/src/policy.ts"

export { FALLBACK_SECRET_PATHS as SECRET_PATHS } from "../../agent-guard/src/secret-paths.ts"
export { evaluateOpenCode, type Decision, type OpenCodePermission, type Request }

export function decide(request: Request): Decision {
  return decideFor(request, AGENT_PROFILES.opencode)
}
