import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

import type { BaseSrtFile, ProjectSandboxOverlay, ResolvedSandboxPolicy, SandboxMode } from "./types.ts";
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

/**
 * Resolves external Git directories when cwd is a Git worktree (such as BB's
 * environment-git-worktree). In a worktree, `.git` points to a gitdir and
 * common-dir outside the worktree folder, which `git add`/`git commit` need
 * write access to. Note: Seatbelt `denyWrite` still beats `allowWrite`, so
 * protected paths like `~/git/dotfiles` or `.git/hooks` stay protected.
 */
export function resolveGitWorktreeWriteRoots(cwd: string): string[] {
  try {
    const out = execFileSync("git", ["rev-parse", "--git-dir", "--git-common-dir"], {
      cwd,
      encoding: "utf8",
      timeout: 1_500,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const lines = out
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    const canonicalCwd = safeRealpath(cwd);
    const roots: string[] = [];
    for (const raw of lines) {
      const resolved = path.resolve(cwd, raw);
      const canonical = safeRealpath(resolved);
      if (canonical === canonicalCwd || canonical.startsWith(`${canonicalCwd}/`)) continue;
      roots.push(resolved, `${resolved}/**`);
      if (canonical !== resolved) roots.push(canonical, `${canonical}/**`);
    }
    return dedupe(roots);
  } catch {
    return [];
  }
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
  /** When true, omit broad /tmp/** from allowWrite (useful in isolated tests). */
  readonly strictWorkspaceWrites?: boolean;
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
  const base = readJsonFile<BaseSrtFile>(basePath) ?? {};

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

  const rawDenyWrite = [
    ...(base.filesystem?.denyWrite ?? []),
    ...(projectOverlay?.filesystem?.denyWrite ?? []),
    ...(options.extraDenyWrite ?? []),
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
  const baseAllowWrite = (base.filesystem?.allowWrite ?? []).filter((entry) => {
    if (entry === "." || entry === "./**") return false;
    if (
      options.strictWorkspaceWrites &&
      (entry === "/tmp/**" || entry === "/private/tmp/**" || entry === "$TMPDIR/**")
    ) {
      return false;
    }
    return true;
  });

  const gitWorktreeRoots = resolveGitWorktreeWriteRoots(workspaceRoot);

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

  const allowWrite = dedupe(
    rawAllowWrite.flatMap((entry) => withCanonicalPair(expandPathPattern(entry, expandCtx))),
  );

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
    canonicalWorkspaceRoot,
    allowPty: base.allowPty ?? true,
    network: {
      allowedDomains,
      deniedDomains,
      // Keep localhost TCP reachable for BB CLI (127.0.0.1) and local dev servers.
      allowLocalBinding: base.network?.allowLocalBinding ?? true,
    },
    filesystem: {
      denyRead,
      allowRead,
      allowWrite,
      denyWrite,
    },
    ignoreViolations,
  };
}
