// WhatsApp plugin RPC bypass checks (tier 1 hard deny): block mutating or
// privileged BB WhatsApp plugin RPCs (`bb plugin rpc [call] whatsapp <method>`).
//
// WhatsApp chat grants, unlocks and human-reviewed draft controls belong to the
// user in BB. Read-only status/inspection calls (`gatewayHealth`, `threadState`,
// `list`, `inspect`) and explicit help flags remain allowed.

import { BB_COMMANDS, commandName } from "./shell.ts";
import { rawHttpWriteUrls } from "./github.ts";
import type { Deny } from "./policy.ts";

export const BB_WHATSAPP_RPC_REASON =
  "invokes a privileged BB WhatsApp plugin RPC (`bb plugin rpc whatsapp`). "
  + "WhatsApp chat grants, unlocks and draft management belong to the user in BB; "
  + "use the thread's scoped WhatsApp MCP tools instead.";

const HELP_FLAGS: ReadonlySet<string> = new Set(["--help", "-h"]);
const BB_RPC_VALUE_OPTS: ReadonlySet<string> = new Set(["--input-file", "--input", "-f", "-i"]);
const BB_WHATSAPP_DENIED_METHODS: ReadonlySet<string> = new Set([
  "unlockChats",
  "mintGrant",
  "revokeGrant",
  "openDraft",
  "saveDraft",
  "listDrafts",
  "openWhatsAppApp",
  "listAllGrants",
  "revokeGrantById",
]);

function deny(detail: string): Deny {
  return { kind: "deny", policy: "whatsapp_bypass", reason: `This command ${detail}` };
}

/** `bb [global flags] plugin rpc [call] [flags] whatsapp <denied-method> ...` */
function isBbWhatsappBypass(argv: readonly string[]): boolean {
  const positionals: string[] = [];
  let inRpc = false;
  let options = true;
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (options && arg === "--") {
      options = false;
      continue;
    }
    if (options && arg.startsWith("-")) {
      if (inRpc && !arg.includes("=") && BB_RPC_VALUE_OPTS.has(arg)) {
        i += 1;
        continue;
      }
      if (HELP_FLAGS.has(arg)) return false;
      continue;
    }
    positionals.push(arg);
    if (positionals.length >= 2 && positionals[positionals.length - 2] === "plugin" && arg === "rpc") {
      inRpc = true;
    }
  }
  for (let p = 0; p + 1 < positionals.length; p += 1) {
    if (positionals[p] !== "plugin" || positionals[p + 1] !== "rpc") continue;
    const target = positionals[p + 2] === "call" ? p + 3 : p + 2;
    if (positionals[target] === "whatsapp" && BB_WHATSAPP_DENIED_METHODS.has(positionals[target + 1] ?? "")) {
      return true;
    }
  }
  return false;
}

const BB_WHATSAPP_RPC_API_RE = /(?:^|\/)api\/v1\/plugins\/whatsapp\/rpc\/([^/]+)\/?$/;

export function checkWhatsapp(argv: readonly string[]): Deny | undefined {
  if (BB_COMMANDS.has(commandName(argv[0])) && isBbWhatsappBypass(argv)) {
    return deny(BB_WHATSAPP_RPC_REASON);
  }
  for (const url of rawHttpWriteUrls(argv)) {
    const match = BB_WHATSAPP_RPC_API_RE.exec(url);
    if (match && BB_WHATSAPP_DENIED_METHODS.has(match[1]!)) {
      return deny(BB_WHATSAPP_RPC_REASON);
    }
  }
  return undefined;
}
