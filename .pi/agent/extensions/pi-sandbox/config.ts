import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

import type {
  BasePolicyStatus,
  BaseSrtFile,
  ProjectSandboxOverlay,
  ResolvedSandboxPolicy,
  SandboxMode,
} from "./types.ts";
import { gitDirDenyWrites, mandatoryDenyWriteGlobs } from "./protected-paths.ts";
import { isSandboxMode } from "./types.ts";

export const DEFAULT_BASE_SRT_PATH = path.join(homedir(), ".config", "srt", "base.json");

/**
 * Benign macOS Seatbelt probes logged on ordinary /bin/bash, grep, and curl
 * invocations that must not trigger sandbox-escalation false positives.
 */
export const DEFAULT_MACOS_IGNORE_VIOLATIONS: Record<string, string[]> = {
  "*": [
    "sysctl-read kern.iossupportversion",
    "system-info vfs.disk-space",
    "mach-lookup com.apple.SystemConfiguration.configd",
  ],
};

function safeRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

export function expandPathPattern(
  raw: string,
  opts: { homeDir: string; cwd: string; tmpDir: string },
): string {
  let out = raw;
  if (out === "~" || out.startsWith("~/")) {
    out = path.join(opts.homeDir, out.slice(1));
  }
  out = out.replaceAll("$TMPDIR", opts.tmpDir).replaceAll("${TMPDIR}", opts.tmpDir);
  if (out === ".") return opts.cwd;
  if (out === "./**") return `${opts.cwd}/**`;
  if (out.startsWith("./")) return path.join(opts.cwd, out.slice(2));
  return out;
}

function dedupe(items: readonly string[]): string[] {
  return [...new Set(items.filter((x) => x.length > 0))];
}

function withCanonicalPair(p: string): string[] {
  const isGlob = p.endsWith("/**");
  const base = isGlob ? p.slice(0, -3) : p;
  const canonical = safeRealpath(base);
  const out = [p];
  if (canonical !== base) {
    out.push(isGlob ? `${canonical}/**` : canonical);
  }
  return out;
}

function readJsonFile<T>(filePath: string): T | null {
  if (!existsSync(filePath)) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    return typeof parsed === "object" && parsed !== null ? (parsed as T) : null;
  } catch {
    return null;
  }
}

export type ParsedBasePolicy =
  | { readonly ok: true; readonly base: BaseSrtFile }
  | { readonly ok: false; readonly reason: string };

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Reads and validates the base srt policy. A missing, malformed or incomplete
 * base must not silently become an empty policy: callers fail closed instead.
 * The minimum deny set is a non-empty denyRead and denyWrite list.
 */
export function readBasePolicy(filePath: string): ParsedBasePolicy {
  if (!existsSync(filePath)) return { ok: false, reason: `base policy not found at ${filePath}` };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf8"));
  } catch (err) {
    return { ok: false, reason: `base policy is not valid JSON (${err instanceof Error ? err.message : String(err)})` };
  }
  if (!isRecord(parsed)) return { ok: false, reason: "base policy must be a JSON object" };

  const filesystem = parsed["filesystem"];
  if (!isRecord(filesystem)) return { ok: false, reason: "base policy is missing a filesystem object" };
  for (const key of ["denyRead", "denyWrite"] as const) {
    const list = filesystem[key];
    if (!isStringArray(list) || list.length === 0) {
      return { ok: false, reason: `base policy filesystem.${key} must be a non-empty string array` };
    }
  }
  for (const key of ["allowRead", "allowWrite"] as const) {
    if (filesystem[key] !== undefined && !isStringArray(filesystem[key])) {
      return { ok: false, reason: `base policy filesystem.${key} must be a string array` };
    }
  }
  const network = parsed["network"];
  if (network !== undefined) {
    if (!isRecord(network)) return { ok: false, reason: "base policy network must be an object" };
    for (const key of ["allowedDomains", "deniedDomains"] as const) {
      if (network[key] !== undefined && !isStringArray(network[key])) {
        return { ok: false, reason: `base policy network.${key} must be a string array` };
      }
    }
  }
  // SAFETY: the fields the policy loader reads were validated above.
  return { ok: true, base: parsed as BaseSrtFile };
}

function gitLines(cwd: string, args: readonly string[]): string[] | null {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", timeout: 1_500, stdio: ["ignore", "pipe", "ignore"] })
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
  } catch {
    return null;
  }
}

function lstatKind(p: string): "file" | "directory" | "other" | "missing" {
  try {
    const stats = lstatSync(p);
    return stats.isFile() ? "file" : stats.isDirectory() ? "directory" : "other";
  } catch {
    return "missing";
  }
}

function readTrimmed(p: string): string | null {
  try {
    return readFileSync(p, "utf8").trim();
  } catch {
    return null;
  }
}

interface GitLayout {
  readonly toplevel: string;
  readonly gitDir: string;
  readonly commonDir: string;
}

/**
 * True when the gitdir and common dir Git reported are the ones the work
 * tree's own metadata links back to, so files inside the workspace cannot
 * redirect them to another repository:
 * - plain repo: `<toplevel>/.git` is the directory itself;
 * - linked worktree: `<common>/worktrees/<name>/gitdir` names `<toplevel>/.git`;
 * - submodule: the module gitdir's core.worktree names the toplevel.
 */
function isLinkedGitLayout(layout: GitLayout): boolean {
  const { toplevel, gitDir, commonDir } = layout;
  const dotGit = path.join(toplevel, ".git");
  const kind = lstatKind(dotGit);
  if (kind === "directory") return gitDir === commonDir && gitDir === safeRealpath(dotGit);
  if (kind !== "file") return false;

  if (path.dirname(gitDir) === path.join(commonDir, "worktrees")) {
    const backLink = readTrimmed(path.join(gitDir, "gitdir"));
    return backLink !== null && safeRealpath(path.resolve(gitDir, backLink)) === safeRealpath(dotGit);
  }
  if (gitDir === commonDir && gitDir.split("/").includes("modules")) {
    const worktree = gitLines(toplevel, ["config", "--file", path.join(gitDir, "config"), "--get", "core.worktree"])?.[0];
    return worktree !== undefined && safeRealpath(path.resolve(gitDir, worktree)) === safeRealpath(toplevel);
  }
  return false;
}

/**
 * Resolves external Git directories when cwd is a Git worktree (such as BB's
 * environment-git-worktree) or a subdirectory of a repository. In a worktree,
 * `.git` points to a gitdir and common-dir outside the worktree folder, which
 * `git add`/`git commit` need write access to. Only directories the work
 * tree's own metadata links back to are returned (see isLinkedGitLayout).
 * Seatbelt `denyWrite` still beats `allowWrite`, so `.git/hooks` and config
 * stay protected. Call once per session: the result is a trust decision.
 */
export function resolveGitWorktreeWriteRoots(cwd: string): string[] {
  const lines = gitLines(cwd, ["rev-parse", "--show-toplevel", "--git-dir", "--git-common-dir"]);
  if (lines === null || lines.length !== 3) return [];
  const [rawTop, rawGitDir, rawCommon] = lines as [string, string, string];
  const canonicalCwd = safeRealpath(cwd);
  const isInside = (p: string) => p === canonicalCwd || p.startsWith(`${canonicalCwd}/`);
  const resolved = [path.resolve(cwd, rawGitDir), path.resolve(cwd, rawCommon)];
  const layout: GitLayout = {
    toplevel: safeRealpath(path.resolve(cwd, rawTop)),
    gitDir: safeRealpath(resolved[0] ?? ""),
    commonDir: safeRealpath(resolved[1] ?? ""),
  };
  if (isInside(layout.gitDir) && isInside(layout.commonDir)) return [];
  if (!isLinkedGitLayout(layout)) return [];

  const roots: string[] = [];
  for (const raw of resolved) {
    const canonical = safeRealpath(raw);
    if (isInside(canonical)) continue;
    roots.push(raw, `${raw}/**`);
    if (canonical !== raw) roots.push(canonical, `${canonical}/**`);
  }
  return dedupe(roots);
}

export interface LoadPolicyOptions {
  readonly cwd: string;
  readonly baseSrtPath?: string;
  readonly homeDir?: string;
  readonly tmpDir?: string;
  readonly projectTrusted?: boolean;
  readonly extraDenyRead?: readonly string[];
  readonly extraDenyWrite?: readonly string[];
  readonly extraAllowWrite?: readonly string[];
  /** Forces private temp: shared temp roots are omitted even when `sharedTmp` is set. */
  readonly strictWorkspaceWrites?: boolean;
  /** Restores shared temp write roots (/tmp, /private/tmp, host $TMPDIR) from the base policy. */
  readonly sharedTmp?: boolean;
  /** Canonical per-session temp dir, always writable when provided. */
  readonly sessionTmpDir?: string;
  /** Git write roots resolved once at session start; resolved now when omitted. */
  readonly gitWorktreeRoots?: readonly string[];
}

/**
 * Package stores holding code the host runs outside every sandbox: srt itself,
 * Pi's npm tools and global pnpm installs. A broad cache grant such as
 * `~/.cache/**` would otherwise let sandboxed code trojan them (PSB-01).
 */
export const HOST_CODE_STORES: readonly string[] = [
  "~/.cache/aube",
  "~/.local/share/pnpm/global",
  "~/.local/share/pnpm/global-aube",
  "~/.local/share/pnpm/bin",
  "~/Library/pnpm/global",
  "~/.npm/_npx",
];

/** SRT's default write roots for its own TMPDIR. Denied in private temp mode. */
export const SHARED_CLAUDE_TMP_ROOTS: readonly string[] = ["/tmp/claude", "/private/tmp/claude"];

function staticRoot(entry: string): string {
  const beforeGlob = entry.split(/[*?[\]]/)[0] ?? "";
  return beforeGlob.replace(/\/+$/, "") || "/";
}

function isSameOrAncestor(candidate: string, target: string): boolean {
  if (candidate === "/") return true;
  return target === candidate || target.startsWith(`${candidate}/`);
}

/**
 * Drops allowWrite entries that would grant a shared temp root or anything
 * broader than one (`/tmp/**`, `/private/**`, `$TMPDIR`, `/`), while keeping
 * grants for specific subdirectories below them.
 */
export function omitSharedTmpGrants(allowWrite: readonly string[], sharedRoots: readonly string[]): string[] {
  return allowWrite.filter((entry) => {
    const root = staticRoot(entry);
    return !sharedRoots.some((shared) => isSameOrAncestor(root, shared));
  });
}

/** Reads the temp switches from Pi's own environment. */
export function tmpModeFromEnv(env: NodeJS.ProcessEnv = process.env): { sharedTmp: boolean; strictWorkspaceWrites: boolean } {
  return { sharedTmp: env["PI_SANDBOX_SHARED_TMP"] === "1", strictWorkspaceWrites: env["PI_SANDBOX_STRICT_TMP"] === "1" };
}

export function resolveInitialMode(env: NodeJS.ProcessEnv = process.env): SandboxMode {
  const explicit = env["PI_SANDBOX_MODE"]?.trim().toLowerCase();
  if (explicit && isSandboxMode(explicit)) return explicit;

  const bbMode = env["BB_PERMISSION_MODE"]?.trim().toLowerCase();
  if (bbMode === "accept-edits" || bbMode === "workspace-write") return "ask";
  if (bbMode === "auto") return "auto";
  if (bbMode === "full") return "full";

  return "auto";
}

export function loadSandboxPolicy(options: LoadPolicyOptions): ResolvedSandboxPolicy {
  const homeDir = options.homeDir ?? homedir();
  const tmpDir = (options.tmpDir ?? process.env["TMPDIR"] ?? tmpdir()).replace(/\/+$/, "");
  const workspaceRoot = path.resolve(options.cwd);
  const canonicalWorkspaceRoot = safeRealpath(workspaceRoot);
  const expandCtx = { homeDir, cwd: workspaceRoot, tmpDir };

  const basePath = options.baseSrtPath ?? process.env["PI_SANDBOX_SRT_CONFIG"] ?? DEFAULT_BASE_SRT_PATH;
  const parsedBase = readBasePolicy(basePath);
  const base: BaseSrtFile = parsedBase.ok ? parsedBase.base : {};
  const baseStatus: BasePolicyStatus = parsedBase.ok
    ? { ok: true, path: basePath }
    : { ok: false, path: basePath, reason: parsedBase.reason };

  // Only merge repo-local .pi/sandbox.json when Pi trusts the project.
  const projectOverlay = options.projectTrusted
    ? readJsonFile<ProjectSandboxOverlay>(path.join(workspaceRoot, ".pi", "sandbox.json"))
    : null;

  const rawDenyRead = [
    ...(base.filesystem?.denyRead ?? []),
    ...(projectOverlay?.filesystem?.denyRead ?? []),
    ...(options.extraDenyRead ?? []),
  ];
  const denyRead = dedupe(
    rawDenyRead.flatMap((entry) => withCanonicalPair(expandPathPattern(entry, expandCtx))),
  );

  const gitWorktreeRoots = options.gitWorktreeRoots ?? resolveGitWorktreeWriteRoots(workspaceRoot);
  // A worktree's own gitfile decides which gitdir Git trusts: never let sandboxed code repoint it.
  const ownGitFile = path.join(workspaceRoot, ".git");
  const gitFileDeny = lstatKind(ownGitFile) === "file" ? [ownGitFile] : [];

  const rawDenyWrite = [
    ...(base.filesystem?.denyWrite ?? []),
    ...(projectOverlay?.filesystem?.denyWrite ?? []),
    ...(options.extraDenyWrite ?? []),
    // The agent must never be able to weaken its own policy from inside the sandbox.
    path.join(workspaceRoot, ".pi", "sandbox.json"),
    path.resolve(basePath),
    ...gitFileDeny,
    ...HOST_CODE_STORES,
  ];
  const denyWrite = dedupe(
    rawDenyWrite.flatMap((entry) => withCanonicalPair(expandPathPattern(entry, expandCtx))),
  );

  const rawAllowRead = [...(base.filesystem?.allowRead ?? [])];
  const allowRead = dedupe(
    rawAllowRead.flatMap((entry) => withCanonicalPair(expandPathPattern(entry, expandCtx))),
  );

  // Scope allowWrite strictly to the active workspace + Git worktree common-dir + caches.
  // Never blindly keep base.json's relative "." when cwd != process.cwd().
  const baseAllowWrite = (base.filesystem?.allowWrite ?? []).filter((entry) => entry !== "." && entry !== "./**");
  const privateTmp = options.strictWorkspaceWrites === true || options.sharedTmp !== true;

  const rawAllowWrite = [
    workspaceRoot,
    `${workspaceRoot}/**`,
    ...(canonicalWorkspaceRoot !== workspaceRoot
      ? [canonicalWorkspaceRoot, `${canonicalWorkspaceRoot}/**`]
      : []),
    ...gitWorktreeRoots,
    ...baseAllowWrite,
    ...(projectOverlay?.filesystem?.allowWrite ?? []),
    ...(options.extraAllowWrite ?? []),
  ];

  const expandedAllowWrite = dedupe(
    rawAllowWrite.flatMap((entry) => withCanonicalPair(expandPathPattern(entry, expandCtx))),
  );
  const sharedTmpRoots = dedupe(["/tmp", "/private/tmp", tmpDir, safeRealpath(tmpDir)]);
  const sessionGrants = options.sessionTmpDir ? [options.sessionTmpDir, `${options.sessionTmpDir}/**`] : [];
  const allowWrite = dedupe([
    ...(privateTmp ? omitSharedTmpGrants(expandedAllowWrite, sharedTmpRoots) : expandedAllowWrite),
    ...sessionGrants,
  ]);

  // Apply srt's mandatory protections everywhere, not only under process.cwd(),
  // and protect hooks/config of Git dirs that are themselves writable roots.
  const gitDirs = dedupe(
    gitWorktreeRoots
      .map((entry) => (entry.endsWith("/**") ? entry.slice(0, -3) : entry))
      .filter((entry) => !/[*?[\]]/.test(entry)),
  );
  const mandatoryDenyWrite = dedupe([...mandatoryDenyWriteGlobs(), ...gitDirs.flatMap(gitDirDenyWrites)]);

  const allowedDomains = dedupe([
    ...(base.network?.allowedDomains ?? []),
    ...(projectOverlay?.network?.allowedDomains ?? []),
  ]);
  const deniedDomains = dedupe([
    ...(base.network?.deniedDomains ?? []),
    ...(projectOverlay?.network?.deniedDomains ?? []),
  ]);

  const ignoreViolations: Record<string, string[]> = {
    ...DEFAULT_MACOS_IGNORE_VIOLATIONS,
    ...base.ignoreViolations,
  };

  return {
    workspaceRoot,
    homeDir,
    baseStatus,
    canonicalWorkspaceRoot,
    allowPty: base.allowPty ?? true,
    network: {
      allowedDomains,
      deniedDomains,
      // Seatbelt cannot limit a bind to loopback, so listening is opt-in: a
      // listener on 0.0.0.0 is a LAN channel past the proxy (PSB-07).
      allowLocalBinding: base.network?.allowLocalBinding ?? false,
    },
    filesystem: {
      denyRead,
      allowRead,
      allowWrite,
      denyWrite: dedupe([...denyWrite, ...mandatoryDenyWrite, ...(privateTmp ? SHARED_CLAUDE_TMP_ROOTS : [])]),
    },
    ignoreViolations,
  };
}
