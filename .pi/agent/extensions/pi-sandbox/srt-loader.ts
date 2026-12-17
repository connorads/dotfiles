import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { canonicalizeTarget, classifyWriteTarget } from "./file-gate.ts";
import type { ResolvedSandboxPolicy } from "./types.ts";

export interface SrtViolation {
  readonly line: string;
  readonly command?: string;
  readonly encodedCommand?: string;
  readonly timestamp?: Date;
}

export interface SrtViolationStore {
  getTotalCount(): number;
  getViolations(limit?: number): SrtViolation[];
  getViolationsForCommand?(command: string): SrtViolation[];
  clear(): void;
}

/** SRT keeps only this many recent violations in memory. */
export const SRT_VIOLATION_STORE_SIZE = 100;

export interface SrtSandboxManager {
  isSupportedPlatform(): boolean;
  initialize(
    config: Record<string, unknown>,
    sandboxAskCallback?: (params: { host: string; port: number | undefined }) => Promise<boolean>,
    enableLogMonitor?: boolean,
  ): Promise<void>;
  wrapWithSandbox(
    command: string,
    binShell?: string,
    customConfig?: Record<string, unknown>,
    abortSignal?: AbortSignal,
  ): Promise<string>;
  getSandboxViolationStore(): SrtViolationStore;
  updateConfig(config: Record<string, unknown>): void;
  cleanupAfterCommand(): void;
  reset(): Promise<void>;
  /** Port of srt's HTTP proxy (the mux also serves SOCKS on it). */
  getProxyPort?(): number | undefined;
  getSocksProxyPort?(): number | undefined;
}

export interface LoadedSrt {
  readonly SandboxManager: SrtSandboxManager;
  readonly modulePath: string;
}

const SRT_PACKAGE_NAME = "@anthropic-ai/sandbox-runtime";

/** Where srt's code lives. The parent process imports it unconfined. */
export interface SrtLocation {
  readonly modulePath: string;
  readonly packageRoot: string;
}

let cachedSrtPromise: Promise<LoadedSrt> | null = null;
let cachedLocation: SrtLocation | null = null;

function findPackageRoot(modulePath: string): string {
  let dir = path.dirname(modulePath);
  while (dir !== path.dirname(dir)) {
    const manifest = path.join(dir, "package.json");
    if (existsSync(manifest)) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(manifest, "utf8"));
        if (typeof parsed === "object" && parsed !== null && (parsed as { name?: unknown }).name === SRT_PACKAGE_NAME) return dir;
      } catch {
        // Not the package manifest; keep walking up.
      }
    }
    dir = path.dirname(dir);
  }
  return path.dirname(path.dirname(modulePath));
}

function resolveSrtModulePath(): string {
  const override = process.env["PI_SANDBOX_SRT_MODULE"]?.trim();
  if (override && existsSync(override)) return realpathSync(override);

  const probes: Array<[string, string[]]> = [
    ["mise", ["which", "srt"]],
    ["which", ["srt"]],
  ];
  for (const [bin, args] of probes) {
    try {
      const binPath = execFileSync(bin, args, { encoding: "utf8", timeout: 3_000 }).trim();
      if (!binPath) continue;
      const realCli = realpathSync(binPath);
      const distIndex = path.join(path.dirname(realCli), "index.js");
      if (existsSync(distIndex)) return distIndex;
    } catch {
      // Try next resolver
    }
  }
  throw new Error(
    "Could not locate @anthropic-ai/sandbox-runtime (srt). Install srt via mise or set PI_SANDBOX_SRT_MODULE.",
  );
}

/** Resolves srt's module and package root once per process, following symlinks. */
export function resolveSrtLocation(): SrtLocation {
  if (!cachedLocation) {
    const modulePath = resolveSrtModulePath();
    cachedLocation = { modulePath, packageRoot: findPackageRoot(modulePath) };
  }
  return cachedLocation;
}

export type SrtLocationCheck = { readonly ok: true } | { readonly ok: false; readonly reason: string };

/**
 * srt runs in the unconfined Pi process, so its code and the node_modules it
 * resolves dependencies from must not be writable from inside the sandbox.
 * Fails closed when any of them falls inside allowWrite without a denyWrite.
 */
export function checkSrtLocation(location: SrtLocation, policy: ResolvedSandboxPolicy): SrtLocationCheck {
  const candidates = [location.modulePath, location.packageRoot];
  for (let dir = path.dirname(location.packageRoot); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    if (path.basename(dir) === "node_modules") candidates.push(dir);
  }
  for (const candidate of candidates) {
    const canonical = canonicalizeTarget(candidate);
    const resolved = canonical.ok ? canonical.path : candidate;
    const aliases = resolved === candidate ? [candidate] : [candidate, resolved];
    if (classifyWriteTarget(aliases, resolved, policy).decision === "inside-allow-write") {
      return {
        ok: false,
        reason: `srt code at ${candidate} is writable from inside the sandbox; add it to denyWrite or install srt elsewhere`,
      };
    }
  }
  return { ok: true };
}

export async function loadSrt(location: SrtLocation = resolveSrtLocation()): Promise<LoadedSrt> {
  if (!cachedSrtPromise) {
    cachedSrtPromise = (async () => {
      const { modulePath } = location;
      const mod = (await import(pathToFileURL(modulePath).href)) as {
        SandboxManager?: SrtSandboxManager;
      };
      if (!mod.SandboxManager) {
        throw new Error(`Loaded ${modulePath} but SandboxManager export was missing`);
      }
      return { SandboxManager: mod.SandboxManager, modulePath };
    })();
  }
  return cachedSrtPromise;
}

export function toSrtRuntimeConfig(policy: ResolvedSandboxPolicy): Record<string, unknown> {
  return {
    allowPty: policy.allowPty,
    network: {
      allowedDomains: [...policy.network.allowedDomains],
      deniedDomains: [...policy.network.deniedDomains],
      allowLocalBinding: policy.network.allowLocalBinding,
    },
    filesystem: {
      denyRead: [...policy.filesystem.denyRead],
      allowRead: [...policy.filesystem.allowRead],
      allowWrite: [...policy.filesystem.allowWrite],
      denyWrite: [...policy.filesystem.denyWrite],
    },
    ignoreViolations: policy.ignoreViolations,
  };
}

/**
 * Per-call srt override for a targeted retry: the full configured filesystem
 * policy plus exactly the extra allowWrite paths. srt replaces allowWrite with
 * this list (keeping its runtime defaults) and still applies every deny.
 * Network settings are untouched, so the proxy allowlist stays enforced.
 */
export function toSrtFilesystemOverride(
  policy: ResolvedSandboxPolicy,
  extraAllowWrite: readonly string[],
): Record<string, unknown> {
  return {
    filesystem: {
      denyRead: [...policy.filesystem.denyRead],
      allowRead: [...policy.filesystem.allowRead],
      allowWrite: [...policy.filesystem.allowWrite, ...extraAllowWrite],
      // policy.denyWrite already carries `/`-anchored mandatory globs that cover the new path.
      denyWrite: [...policy.filesystem.denyWrite],
    },
  };
}

const BENIGN_LINE_PATTERNS: readonly RegExp[] = [
  /sysctl-read kern\.iossupportversion/i,
  /system-info vfs\.disk-space/i,
  /mach-lookup com\.apple\.SystemConfiguration\.configd/i,
];

/**
 * Filter known macOS Seatbelt background probes (and curl's routine known_hosts
 * probe during HTTP calls) so ordinary non-zero command exits do not look like
 * sandbox blocks.
 */
export function filterMeaningfulViolations(
  violations: readonly SrtViolation[],
  command: string,
): string[] {
  const isHttpCurl = /\bcurl\b/.test(command) && !/\b(sftp|scp):\/\//i.test(command);
  const out: string[] = [];
  for (const v of violations) {
    const line = v.line.trim();
    if (!line) continue;
    if (BENIGN_LINE_PATTERNS.some((re) => re.test(line))) continue;
    if (isHttpCurl && /file-read-data .*\/\.ssh\/known_hosts/i.test(line)) continue;
    out.push(line);
  }
  return out;
}

export function detectSandboxStderrSignals(stderr: string): string[] {
  const signals: string[] = [];
  if (/operation not permitted/i.test(stderr)) signals.push("seatbelt_eperm");
  if (/connection blocked by network allowlist/i.test(stderr)) signals.push("proxy_allowlist_block");
  if (/CONNECT tunnel failed, response 403/i.test(stderr)) signals.push("proxy_connect_403");
  return signals;
}

export interface SandboxViolationSnapshot {
  readonly totalBefore: number;
}

export function takeViolationSnapshot(manager: SrtSandboxManager): SandboxViolationSnapshot {
  const store = manager.getSandboxViolationStore();
  return { totalBefore: store.getTotalCount() };
}

export interface AttemptViolations {
  readonly lines: string[];
  /** More violations arrived than the store retains: evidence may be incomplete. */
  readonly overflowed: boolean;
}

/**
 * Violations logged for exactly one tagged attempt. Lines from other
 * attempts (including late logs from earlier commands) never match the tag.
 */
export function readAttemptViolations(
  manager: SrtSandboxManager,
  snapshot: SandboxViolationSnapshot,
  attemptCommand: string,
  originalCommand: string,
): AttemptViolations {
  const store = manager.getSandboxViolationStore();
  const delta = store.getTotalCount() - snapshot.totalBefore;
  if (delta <= 0) return { lines: [], overflowed: false };
  const overflowed = delta > SRT_VIOLATION_STORE_SIZE;
  const tagged = store.getViolationsForCommand
    ? store.getViolationsForCommand(attemptCommand)
    : store.getViolations(Math.min(delta, SRT_VIOLATION_STORE_SIZE));
  return { lines: filterMeaningfulViolations(tagged, originalCommand), overflowed };
}
