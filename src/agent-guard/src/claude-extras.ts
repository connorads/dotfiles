// Claude-only auto-allows, run after every guard has passed.
//
// isLocalCurl auto-allows a curl whose every http(s) URL targets localhost,
// 127.0.0.1, 0.0.0.0 or ::1. Anything ambiguous falls through to the normal
// permission flow.

import { commandName, parseCommand } from "./shell.ts";

const LOCAL_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "0.0.0.0", "::1"]);
const URL_RE = /https?:\/\/[^\s"'<>|;)]+/gi;
const BB_CONTROL_PATH_RE = /\/api\/v1\/(?:threads\/[^/]+\/interactions|plugins\/[^/]+\/rpc)(?:\/|[?#]|$)/i;

/** Hostname as Python's urlparse reports it, or undefined. */
export function urlHostname(url: string): string | undefined {
  const rest = url.slice(url.indexOf("//") + 2);
  const end = rest.search(/[/?#]/);
  const netloc = end === -1 ? rest : rest.slice(0, end);
  const host = netloc.slice(netloc.lastIndexOf("@") + 1);
  if (host.startsWith("[")) {
    const close = host.indexOf("]");
    return close === -1 ? undefined : host.slice(1, close).toLowerCase() || undefined;
  }
  if (host.includes("[") || host.includes("]")) return undefined;
  const colon = host.indexOf(":");
  const name = colon === -1 ? host : host.slice(0, colon);
  return name === "" ? undefined : name.toLowerCase();
}

export function isLocalCurl(command: string): boolean {
  const parsed = parseCommand(command);
  if (!parsed.complete || parsed.substitutions.length > 0 || parsed.segments.length !== 1) return false;
  const seg = parsed.segments[0]!;
  if (seg.nested.length > 0 || commandName(seg.argv[0]) !== "curl") return false;
  const urls = command.match(URL_RE);
  if (!urls) return false;
  return urls.every((url) => {
    const host = urlHostname(url);
    return host !== undefined && LOCAL_HOSTS.has(host) && !BB_CONTROL_PATH_RE.test(url);
  });
}
