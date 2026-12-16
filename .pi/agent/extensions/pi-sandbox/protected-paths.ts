/**
 * Mandatory write protections that apply in every sandboxed mode, before any
 * allowWrite grant, reviewer verdict or human approval.
 *
 * Mirrors @anthropic-ai/sandbox-runtime's mandatory Seatbelt denies
 * (DANGEROUS_FILES, getDangerousDirectories, .git/hooks, .git/config) so host
 * write/edit tools cannot do what sandboxed bash is never allowed to do, and
 * adds Pi's own project overlay so an agent cannot widen its own sandbox.
 *
 * Matching is case-insensitive because macOS volumes are case-insensitive.
 */

/** File names protected wherever they appear. */
export const PROTECTED_FILE_NAMES: readonly string[] = [
  ".gitconfig",
  ".gitmodules",
  ".bashrc",
  ".bash_profile",
  ".bash_login",
  ".zshrc",
  ".zprofile",
  ".zshenv",
  ".zlogin",
  ".profile",
  ".ripgreprc",
  ".mcp.json",
];

/** Directory segment sequences protected (the directory and everything below it). */
export const PROTECTED_DIRECTORIES: readonly (readonly string[])[] = [
  [".git", "hooks"],
  [".vscode"],
  [".idea"],
  [".claude", "commands"],
  [".claude", "agents"],
];

/** Exact segment sequences protected as files. */
export const PROTECTED_FILE_SEQUENCES: readonly (readonly string[])[] = [
  [".git", "config"],
  [".pi", "sandbox.json"],
];

/** Files inside any `.git` directory that redirect Git to other config or hooks. */
const PROTECTED_GITDIR_FILE_NAMES: readonly string[] = ["commondir", "config.worktree"];

function segmentsOf(absPath: string): string[] {
  return absPath
    .toLowerCase()
    .split("/")
    .filter((s) => s.length > 0);
}

function indexOfSequence(segments: readonly string[], sequence: readonly string[]): number {
  outer: for (let i = 0; i + sequence.length <= segments.length; i += 1) {
    for (let j = 0; j < sequence.length; j += 1) {
      if (segments[i + j] !== sequence[j]) continue outer;
    }
    return i;
  }
  return -1;
}

/**
 * Returns a human-readable rule name when `absPath` is a mandatory-protected
 * write target, or null when it is not.
 */
export function findMandatoryWriteProtection(absPath: string): string | null {
  const segments = segmentsOf(absPath);
  const last = segments.at(-1);
  if (last !== undefined && PROTECTED_FILE_NAMES.includes(last)) {
    return `protected file ${last}`;
  }

  for (const dir of PROTECTED_DIRECTORIES) {
    if (indexOfSequence(segments, dir) >= 0) return `protected directory ${dir.join("/")}`;
  }

  for (const seq of PROTECTED_FILE_SEQUENCES) {
    const at = indexOfSequence(segments, seq);
    // Protect the file itself and anything a caller tries to nest under it.
    if (at >= 0) return `protected file ${seq.join("/")}`;
  }

  if (last !== undefined && PROTECTED_GITDIR_FILE_NAMES.includes(last) && segments.slice(0, -1).includes(".git")) {
    return `protected git file ${last}`;
  }

  return null;
}

/**
 * Absolute Seatbelt denyWrite globs for the mandatory protections, anchored at
 * `/` so they apply under every writable root (external Git dirs, temp dirs,
 * caches, retry targets). srt resolves its own relative `**` mandatory globs
 * against process.cwd(), so on their own they only cover Pi's launch
 * directory. A `/` static prefix also avoids srt's move-blocking rules, which
 * would otherwise deny creating the anchor directory itself.
 */
export function mandatoryDenyWriteGlobs(): string[] {
  const out: string[] = [];
  for (const name of PROTECTED_FILE_NAMES) out.push(`/**/${name}`);
  for (const dir of PROTECTED_DIRECTORIES) {
    const rel = dir.join("/");
    out.push(`/**/${rel}`, `/**/${rel}/**`);
  }
  for (const seq of PROTECTED_FILE_SEQUENCES) out.push(`/**/${seq.join("/")}`);
  for (const name of PROTECTED_GITDIR_FILE_NAMES) out.push(`/**/.git/**/${name}`);
  return out;
}

/**
 * Literal denies for a Git directory that is itself a writable root
 * (a worktree's common dir or gitdir), where `.git` is the root, not a child.
 */
export function gitDirDenyWrites(gitDir: string): string[] {
  const base = gitDir.replace(/\/+$/, "");
  return [`${base}/hooks`, `${base}/hooks/**`, `${base}/config`, ...PROTECTED_GITDIR_FILE_NAMES.map((n) => `${base}/${n}`)];
}
