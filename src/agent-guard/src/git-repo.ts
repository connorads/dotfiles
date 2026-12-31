// Git repository metadata, read straight from the files under `.git`.
//
// Direct node:fs reads cost well under 1 ms and start no subprocess. A `.git`
// file or `commondir` can point anywhere, so every read resolves symlinks,
// refuses denied paths before opening, and accepts only bounded regular files.

import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export interface GitRepoTarget {
  readonly cwd: string | undefined;
  readonly gitDir: string | undefined;
}

export interface GitUpstream {
  readonly remote: string;
  readonly branch: string;
}

export interface GitRepoInfo {
  /** Canonical common git dir, shared by every worktree of one repository. */
  readonly repoId: string;
  /** Canonical git dir of this worktree, which owns its HEAD. */
  readonly worktreeId: string;
  /** Local branch name (without `refs/heads/`), or undefined when detached or unreadable. */
  readonly headBranch: string | undefined;
  readonly remotes: readonly string[];
  /** Value of `[worktrunk] default-branch` if configured. */
  readonly worktrunkDefaultBranch?: string;
  /** Configured upstream of each local branch. */
  readonly upstreams: ReadonlyMap<string, GitUpstream>;
  /** Whether a full ref name exists. True when the ref store cannot be read. */
  readonly hasRef: (ref: string) => boolean;
}

export type GitRepoReader = (target: GitRepoTarget) => GitRepoInfo | undefined;

export interface ParsedGitConfig {
  readonly remotes: readonly string[];
  readonly worktrunkDefaultBranch?: string;
  readonly upstreams: ReadonlyMap<string, GitUpstream>;
  /** `extensions.worktreeConfig`: each worktree also reads its own config.worktree. */
  readonly worktreeConfig: boolean;
}

export const MAX_METADATA_BYTES = 1024 * 1024;

const HEAD_REF_RE = /^ref:\s*refs\/heads\/(.+)$/;

export function parseGitHead(content: string): string | undefined {
  return HEAD_REF_RE.exec(content.trim())?.[1];
}

const CONFIG_SECTION_RE = /^\s*\[\s*([A-Za-z0-9.-]+)(?:\s+"((?:[^"\\]|\\.)*)")?\s*\]/;
const CONFIG_KV_RE = /^\s*([A-Za-z0-9-]+)\s*(?:=(.*))?$/;

function parseGitConfigValue(raw: string): string {
  let out = "";
  let inQuotes = false;
  let lastNonSpace = 0;
  const text = raw.trimStart();
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (!inQuotes && (ch === "#" || ch === ";")) break;
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (ch === "\\" && i + 1 < text.length) out += text[++i]!;
    else out += ch;
    if (inQuotes || !/\s/.test(ch)) lastNonSpace = out.length;
  }
  return out.slice(0, lastNonSpace);
}

const GIT_TRUE: ReadonlySet<string> = new Set(["true", "yes", "on", "1"]);

/** Parse config texts in the order git reads them; later values win and remotes add up. */
export function parseGitConfig(...contents: readonly string[]): ParsedGitConfig {
  const remotes = new Set<string>();
  const branches = new Map<string, { remote?: string; merge?: string }>();
  let worktrunkDefaultBranch: string | undefined;
  let worktreeConfig = false;

  for (const content of contents) {
    let section = "";
    let subsection: string | undefined;
    for (const line of content.split(/\r?\n/)) {
      let rest = line;
      const header = CONFIG_SECTION_RE.exec(line);
      if (header) {
        section = header[1]!.toLowerCase();
        subsection = header[2]?.replace(/\\(.)/g, "$1");
        if (section === "remote" && subsection) remotes.add(subsection);
        rest = line.slice(header[0].length);
      }
      const kv = CONFIG_KV_RE.exec(rest);
      if (!kv) continue;
      const key = kv[1]!.toLowerCase();
      const value = kv[2] === undefined ? "true" : parseGitConfigValue(kv[2]);
      if (section === "worktrunk" && subsection === undefined) {
        if (key === "default-branch" && value !== "") worktrunkDefaultBranch = value;
      } else if (section === "extensions" && subsection === undefined) {
        if (key === "worktreeconfig") worktreeConfig = GIT_TRUE.has(value.toLowerCase());
      } else if (section === "branch" && subsection && (key === "remote" || key === "merge")) {
        branches.set(subsection, { ...branches.get(subsection), [key]: value });
      }
    }
  }

  const upstreams = new Map<string, GitUpstream>();
  for (const [name, { remote, merge }] of branches) {
    if (remote !== undefined && remotes.has(remote) && merge?.startsWith("refs/heads/")) {
      upstreams.set(name, { remote, branch: merge.slice("refs/heads/".length) });
    }
  }
  return {
    remotes: [...remotes],
    ...(worktrunkDefaultBranch === undefined ? {} : { worktrunkDefaultBranch }),
    upstreams,
    worktreeConfig,
  };
}

function fileKind(path: string): "file" | "dir" | undefined {
  try {
    const st = statSync(path);
    return st.isFile() ? "file" : st.isDirectory() ? "dir" : undefined;
  } catch {
    return undefined;
  }
}

function canonical(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

/** Text of a small regular file, or undefined. Denied targets are never opened. */
function readMetadata(path: string, denied: (path: string) => boolean): string | undefined {
  let fd: number | undefined;
  try {
    const real = realpathSync.native(path);
    if (denied(path) || denied(real)) return undefined;
    // O_NONBLOCK: opening a FIFO without a writer must not hang the hook.
    fd = openSync(real, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_METADATA_BYTES) return undefined;
    const buffer = Buffer.allocUnsafe(st.size);
    let used = 0;
    while (used < buffer.length) {
      const n = readSync(fd, buffer, used, buffer.length - used, null);
      if (n === 0) break;
      used += n;
    }
    return buffer.toString("utf8", 0, used);
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

const GITDIR_FILE_RE = /^gitdir:\s*(.+)$/m;

/** Git reader over the local filesystem. `denied` names paths it must not open. */
export function gitRepoReader(denied: (path: string) => boolean): GitRepoReader {
  const read = (...parts: readonly string[]): string | undefined => readMetadata(join(...parts), denied);

  /** The directory a `.git` entry stands for: itself, or where its gitfile points. */
  const followGitfile = (path: string): string | undefined => {
    const kind = fileKind(path);
    if (kind !== "file") return kind && path;
    const pointer = GITDIR_FILE_RE.exec(read(path) ?? "")?.[1]?.trim();
    return pointer ? resolve(dirname(path), pointer) : undefined;
  };

  const findGitDir = (target: GitRepoTarget): string | undefined => {
    if (target.gitDir !== undefined) return followGitfile(target.gitDir);
    if (target.cwd === undefined || fileKind(target.cwd) !== "dir") return undefined;
    for (let dir = target.cwd; ; dir = dirname(dir)) {
      const dotGit = join(dir, ".git");
      if (fileKind(dotGit)) return followGitfile(dotGit);
      if (fileKind(join(dir, "HEAD")) === "file" && fileKind(join(dir, "config")) === "file") return dir;
      if (dirname(dir) === dir) return undefined;
    }
  };

  return (target) => {
    const gitDir = findGitDir(target);
    if (gitDir === undefined) return undefined;
    const commonDir = resolve(gitDir, read(gitDir, "commondir")?.trim() ?? "");

    const shared = read(commonDir, "config") ?? "";
    let config = parseGitConfig(shared);
    if (config.worktreeConfig) config = parseGitConfig(shared, read(gitDir, "config.worktree") ?? "");

    let packed: string | undefined;
    const hasRef = (ref: string): boolean => {
      if (fileKind(join(commonDir, ref)) === "file") return true;
      if (fileKind(join(commonDir, "reftable"))) return true;
      if (!fileKind(join(commonDir, "packed-refs"))) return false;
      packed ??= read(commonDir, "packed-refs");
      return packed === undefined || packed.includes(` ${ref}\n`);
    };

    const { worktrunkDefaultBranch } = config;
    return {
      repoId: canonical(commonDir),
      worktreeId: canonical(gitDir),
      headBranch: parseGitHead(read(gitDir, "HEAD") ?? ""),
      remotes: config.remotes,
      ...(worktrunkDefaultBranch === undefined ? {} : { worktrunkDefaultBranch }),
      upstreams: config.upstreams,
      hasRef,
    };
  };
}
