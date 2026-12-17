/**
 * Mandatory write protections that apply in every sandboxed mode, before any
 * allowWrite grant, reviewer verdict or human approval.
 *
 * Mirrors @anthropic-ai/sandbox-runtime's mandatory Seatbelt denies
 * (DANGEROUS_FILES, getDangerousDirectories, .git/hooks, .git/config) so host
 * write/edit tools cannot do what sandboxed bash is never allowed to do, and
 * adds agent and tool config that runs code later, outside every sandbox:
 * Pi's project and user directories (extensions, settings, skills, trust),
 * shared agent skills and Claude Code settings and hooks.
 *
 * A second, review-only tier covers files that run code on a later user
 * action (commit, install, direnv, CI). Writes there are never silent: they
 * escalate to the reviewer or the user, even inside the workspace.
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
  [".vscode"],
  [".idea"],
  [".pi"],
  [".agents"],
  [".claude", "commands"],
  [".claude", "agents"],
  [".claude", "hooks"],
  [".claude", "skills"],
];

/** Exact segment sequences protected as files. */
export const PROTECTED_FILE_SEQUENCES: readonly (readonly string[])[] = [
  [".claude", "settings.json"],
  [".claude", "settings.local.json"],
  [".config", "git", "config"],
];

/** Directories inside a `.git` directory, at any depth, that hold hooks Git runs. */
const PROTECTED_GITDIR_DIRECTORY_NAMES: readonly string[] = ["hooks"];

/** Files inside a `.git` directory, at any depth, that configure or redirect Git. */
const PROTECTED_GITDIR_FILE_NAMES: readonly string[] = ["config", "commondir", "config.worktree"];

/** File names that run code on a later user action. Writes always need review. */
export const REVIEW_REQUIRED_FILE_NAMES: readonly string[] = [
  ".npmrc",
  ".yarnrc",
  ".yarnrc.yml",
  ".pypirc",
  ".envrc",
  ".gitattributes",
  ".gitlab-ci.yml",
];

/** Directory segment sequences whose contents run code on a later user action. */
export const REVIEW_REQUIRED_DIRECTORIES: readonly (readonly string[])[] = [[".husky"], [".github", "workflows"]];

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

function findGitDirProtection(segments: readonly string[]): string | null {
  const gitAt = segments.indexOf(".git");
  if (gitAt < 0) return null;
  const inside = segments.slice(gitAt + 1);
  const hooksAt = inside.findIndex((s) => PROTECTED_GITDIR_DIRECTORY_NAMES.includes(s));
  if (hooksAt >= 0) return `protected directory .git/**/${inside[hooksAt]}`;
  const last = inside.at(-1);
  if (last !== undefined && PROTECTED_GITDIR_FILE_NAMES.includes(last)) return `protected git file ${last}`;
  return null;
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
  // A `.git` gitfile redirects Git to any directory, including a fake gitdir
  // whose config runs commands. Kernel rules cannot tell it from a `.git`
  // directory, so this is a gate rule plus a literal deny for the workspace's own.
  if (last === ".git") return "protected git link .git";

  for (const dir of PROTECTED_DIRECTORIES) {
    if (indexOfSequence(segments, dir) >= 0) return `protected directory ${dir.join("/")}`;
  }

  for (const seq of PROTECTED_FILE_SEQUENCES) {
    // Protect the file itself and anything a caller tries to nest under it.
    if (indexOfSequence(segments, seq) >= 0) return `protected file ${seq.join("/")}`;
  }

  return findGitDirProtection(segments);
}

export interface ReviewRequirement {
  /** Human-readable rule name. */
  readonly rule: string;
  /** Lowercase words that count as the user naming this target. */
  readonly mentions: readonly string[];
}

/**
 * Returns the rule when `absPath` runs code on a later user action, so a
 * write must be reviewed even inside allowWrite, or null when it does not.
 */
export function findReviewRequiredWrite(absPath: string): ReviewRequirement | null {
  const segments = segmentsOf(absPath);
  const last = segments.at(-1);
  if (last !== undefined && REVIEW_REQUIRED_FILE_NAMES.includes(last)) return { rule: `persistence file ${last}`, mentions: [last] };
  for (const dir of REVIEW_REQUIRED_DIRECTORIES) {
    const at = indexOfSequence(segments, dir);
    if (at >= 0 && at + dir.length < segments.length) {
      const label = dir.join("/");
      return { rule: `persistence directory ${label}`, mentions: [label, ...(last !== undefined ? [last] : [])] };
    }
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
  for (const seq of PROTECTED_FILE_SEQUENCES) {
    const rel = seq.join("/");
    out.push(`/**/${rel}`, `/**/${rel}/**`);
  }
  for (const name of PROTECTED_GITDIR_DIRECTORY_NAMES) out.push(`/**/.git/**/${name}`, `/**/.git/**/${name}/**`);
  for (const name of PROTECTED_GITDIR_FILE_NAMES) out.push(`/**/.git/**/${name}`);
  return out;
}

/**
 * Denies for a Git directory that is itself a writable root (a worktree's
 * common dir or gitdir), where `.git` may be the root, not a child, as in a
 * bare repository. Covers hooks and config at any depth (submodule gitdirs).
 */
export function gitDirDenyWrites(gitDir: string): string[] {
  const base = gitDir.replace(/\/+$/, "");
  return [
    ...PROTECTED_GITDIR_DIRECTORY_NAMES.flatMap((n) => [`${base}/${n}`, `${base}/${n}/**`, `${base}/**/${n}`, `${base}/**/${n}/**`]),
    ...PROTECTED_GITDIR_FILE_NAMES.flatMap((n) => [`${base}/${n}`, `${base}/**/${n}`]),
  ];
}
