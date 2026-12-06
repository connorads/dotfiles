// pi extension shell: wires the agent-guard adapter into the tool_call event.
// Auto-discovered from ~/.pi/agent/extensions/ via the package.json "pi"
// manifest - no settings.json entry needed.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { detectHiddenBbThread, guardToolCall } from "./guard.ts";

export default function extension(pi: ExtensionAPI) {
  let hidden = false;
  pi.on("session_start", async () => {
    hidden = await detectHiddenBbThread();
  });
  pi.on("tool_call", (event, ctx) =>
    guardToolCall(event.toolName, event.input, {
      cwd: ctx.cwd,
      hasUI: ctx.hasUI,
      hidden,
      ui: ctx.ui,
    }),
  );
}
