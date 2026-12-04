// Exposure policy (tier 3 ask): commands that change who can reach a repo or a
// local service. `gh repo edit` can change visibility and access settings;
// `cloudflared tunnel --url` publishes a local port on a public hostname.

import { ghVerbs } from "./github.ts";
import { commandName } from "./shell.ts";
import type { Ask } from "./policy.ts";

function ask(detail: string): Ask {
  return {
    kind: "ask",
    policy: "exposure",
    tier: 3,
    reason: `This command ${detail}. Only the user can approve it; if no prompt reaches them, ask them in chat to run it.`,
  };
}

export function checkExposure(argv: readonly string[]): Ask | undefined {
  const [noun, verb] = ghVerbs(argv);
  if (noun === "repo" && verb === "edit") return ask("edits repository settings (gh repo edit), which can change visibility or access");
  if (commandName(argv[0]) === "cloudflared" && argv.includes("tunnel") && argv.some((arg) => arg === "--url" || arg.startsWith("--url="))) {
    return ask("publishes a local service on a public URL (cloudflared tunnel --url)");
  }
  return undefined;
}
