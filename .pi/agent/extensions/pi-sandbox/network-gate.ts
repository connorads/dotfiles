/**
 * Per-attempt network binding for sandboxed bash.
 *
 * srt runs one proxy per session and its callback only sees host and port,
 * so a process left over from an earlier command could trigger a network
 * review blamed on the next one (PSB-06). Each attempt instead gets its own
 * loopback gate that forwards to srt's proxy, and the wrapped command's
 * Seatbelt profile and proxy variables name only that gate's port. The gate
 * closes when the attempt ends, so leftovers can no longer reach any proxy.
 *
 * The same rewrite limits direct loopback egress to an explicit port list
 * instead of srt's `localhost:*` (PSB-08).
 */

import net from "node:net";

const NETWORK_ANCHOR = "\n; Network\n";
const UNRESTRICTED_NETWORK = "(allow network*)";
const ANY_LOOPBACK_EGRESS = '(allow network-outbound (remote ip "localhost:*"))';
const MAX_PORT = 65_535;

/** Mirrors srt's argument quoting, so the attempt command's exact rendering is known. */
function srtQuote(arg: string): string {
  if (arg === "") return "''";
  if (/^[A-Za-z0-9_./:@+,-][A-Za-z0-9_./:=@+,-]*$/.test(arg)) return arg;
  return `'${arg.replaceAll("'", `'"'"'`)}'`;
}

function isPort(value: number): boolean {
  return Number.isInteger(value) && value > 0 && value <= MAX_PORT;
}

/**
 * Loopback ports sandboxed code may connect to directly: the BB host daemon
 * and any listed in PI_SANDBOX_LOOPBACK_PORTS (Pi's own environment).
 */
export function parseLoopbackPorts(env: NodeJS.ProcessEnv): number[] {
  const raw = [env["BB_HOST_DAEMON_PORT"] ?? "", ...(env["PI_SANDBOX_LOOPBACK_PORTS"] ?? "").split(",")];
  const ports = raw
    .map((s) => s.trim())
    .filter((s) => /^\d+$/.test(s))
    .map(Number)
    .filter(isPort);
  return [...new Set(ports)];
}

export interface RewriteInput {
  /** srt's wrapped shell command. */
  readonly wrapped: string;
  /** The command passed to wrapWithSandbox; srt appends it, quoted, as the final argument. */
  readonly attemptCommand: string;
  /** srt proxy port to the gate port that replaces it. */
  readonly proxyPorts: ReadonlyMap<number, number>;
  readonly loopbackPorts: readonly number[];
  readonly shell?: string;
}

export type RewriteResult = { readonly ok: true; readonly wrapped: string } | { readonly ok: false; readonly reason: string };

function fail(reason: string): RewriteResult {
  return { ok: false, reason };
}

/**
 * Rewrites only the part of the wrapped command before the user's command:
 * srt's env assignments and Seatbelt profile. Fails closed on any shape it
 * does not recognise.
 */
export function rewriteSandboxNetwork(input: RewriteInput): RewriteResult {
  const suffix = ` ${input.shell ?? "/bin/bash"} -c ${srtQuote(input.attemptCommand)}`;
  if (!input.wrapped.endsWith(suffix)) return fail("wrapped command does not end with the attempt command");
  let prefix = input.wrapped.slice(0, -suffix.length);
  if (prefix.includes(UNRESTRICTED_NETWORK)) return { ok: true, wrapped: input.wrapped };

  const anchorAt = prefix.indexOf(NETWORK_ANCHOR);
  if (anchorAt < 0 || prefix.indexOf(NETWORK_ANCHOR, anchorAt + 1) >= 0) return fail("profile network section not found exactly once");

  for (const [from, to] of input.proxyPorts) {
    if (!isPort(from) || !isPort(to)) return fail(`invalid proxy port mapping ${from} -> ${to}`);
    prefix = prefix
      .replace(new RegExp(`(localhost:)${from}(?!\\d)`, "g"), `$1${to}`)
      .replace(new RegExp(`(CLOUDSDK_PROXY_PORT=)${from}(?!\\d)`, "g"), `$1${to}`);
    if (new RegExp(`[:=]${from}(?!\\d)`).test(prefix)) return fail(`unrecognised reference to srt proxy port ${from}`);
  }

  for (const port of input.loopbackPorts) {
    if (!isPort(port)) return fail(`invalid loopback port ${port}`);
  }
  prefix = prefix.replaceAll(`${ANY_LOOPBACK_EGRESS}\n`, "").replaceAll(ANY_LOOPBACK_EGRESS, "");
  const loopbackRules = input.loopbackPorts.map((port) => `(allow network-outbound (remote ip "localhost:${port}"))\n`).join("");
  const insertAt = prefix.indexOf(NETWORK_ANCHOR) + NETWORK_ANCHOR.length;
  prefix = `${prefix.slice(0, insertAt)}${loopbackRules}${prefix.slice(insertAt)}`;
  return { ok: true, wrapped: `${prefix}${suffix}` };
}

/** A loopback listener that forwards raw bytes to srt's proxy for one attempt. */
export interface ProxyGate {
  readonly port: number;
  close(): Promise<void>;
}

const GATE_PORT_ATTEMPTS = 20;

async function listenOnce(upstreamPort: number): Promise<ProxyGate> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((client) => {
    const upstream = net.connect(upstreamPort, "127.0.0.1");
    sockets.add(client);
    sockets.add(upstream);
    const drop = () => {
      client.destroy();
      upstream.destroy();
      sockets.delete(client);
      sockets.delete(upstream);
    };
    for (const socket of [client, upstream]) {
      socket.on("error", drop);
      socket.on("close", drop);
    }
    client.pipe(upstream);
    upstream.pipe(client);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    server.close();
    throw new Error("proxy gate has no TCP address");
  }
  return {
    port: address.port,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const socket of sockets) socket.destroy();
        sockets.clear();
      }),
  };
}

/**
 * Opens a gate on a port no earlier attempt in this session used, so a
 * leftover process's profile never matches a later attempt's gate.
 */
export async function openProxyGate(upstreamPort: number, usedPorts: Set<number>): Promise<ProxyGate> {
  // Hold rejected listeners open until a fresh port is found, so the OS cannot hand the same port back.
  const rejected: ProxyGate[] = [];
  try {
    for (let attempt = 0; attempt < GATE_PORT_ATTEMPTS; attempt += 1) {
      const gate = await listenOnce(upstreamPort);
      if (!usedPorts.has(gate.port)) {
        usedPorts.add(gate.port);
        return gate;
      }
      rejected.push(gate);
    }
    throw new Error("could not open a fresh proxy gate port");
  } finally {
    await Promise.all(rejected.map((gate) => gate.close()));
  }
}
