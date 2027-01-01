import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  lstat,
  mkdir,
  readdir,
  readFile as fsReadFile,
  readlink,
  realpath,
  rename,
  stat,
  unlink,
  writeFile as fsWriteFile,
} from 'node:fs/promises';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  posix,
  relative,
  resolve,
  sep,
} from 'node:path';
import { experimental_defineHostEntry } from '@get-bb/plugin-sdk';
import type { z } from 'zod';
import { hostContract } from './contracts.ts';

export const DEFAULT_EXEC_TIMEOUT_MS = 60_000;
export const DEFAULT_MAX_OUTPUT_BYTES = 65_536;
export const DEFAULT_GREP_LIMIT = 100;
export const MAX_DIFF_PATCH_BYTES = 256 * 1024;
export const MAX_READ_FILE_BYTES = 4 * 1024 * 1024;
export const KILL_ESCALATION_MS = 500;

const DIFF_TIMEOUT_MS = 30_000;
const GREP_TIMEOUT_MS = 30_000;
const MAX_FALLBACK_FILE_BYTES = 4 * 1024 * 1024;
const MAX_SYMLINK_HOPS = 40;
const IGNORED_DIRS = new Set(['.git', 'node_modules']);

export type ExecInput = z.infer<typeof hostContract.exec.input>;
export type ExecOutput = z.infer<typeof hostContract.exec.output>;
export type GrepInput = z.infer<typeof hostContract.grep.input>;
export type GrepOutput = z.infer<typeof hostContract.grep.output>;
export type ReadFileInput = z.infer<typeof hostContract.readFile.input>;
export type ReadFileOutput = z.infer<typeof hostContract.readFile.output>;
export type FileExistsInput = z.infer<typeof hostContract.fileExists.input>;
export type FileExistsOutput = z.infer<typeof hostContract.fileExists.output>;
export type WriteFileInput = z.infer<typeof hostContract.writeFile.input>;
export type WriteFileOutput = z.infer<typeof hostContract.writeFile.output>;
export type DiffInput = z.infer<typeof hostContract.diff.input>;
export type DiffOutput = z.infer<typeof hostContract.diff.output>;
export type ListFilesInput = z.infer<typeof hostContract.listFiles.input>;
export type ListFilesOutput = z.infer<typeof hostContract.listFiles.output>;
export const DEFAULT_LIST_FILES_LIMIT = 200;

export interface HostCallOptions {
  readonly signal?: AbortSignal;
  readonly killEscalationMs?: number;
}

export interface GrepCallOptions extends HostCallOptions {
  readonly forceNodeFallback?: boolean;
}

function getErrnoCode(error: unknown): string | undefined {
  if (error instanceof Error && 'code' in error && typeof error.code === 'string') {
    return error.code;
  }
  return undefined;
}

function createAbortError(signal?: AbortSignal): Error {
  return Object.assign(new Error('The operation was aborted', { cause: signal?.reason }), {
    name: 'AbortError',
    code: 'ABORT_ERR',
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => {
    setTimeout(resolveDelay, ms);
  });
}

function toPosixRelativePath(relPath: string): string {
  const normalized = relPath.split(sep).join(posix.sep);
  return normalized.startsWith('./') ? normalized.slice(2) : normalized;
}

export function isPathWithin(rootPath: string, candidatePath: string): boolean {
  const rel = relative(rootPath, candidatePath);
  if (rel === '') {
    return true;
  }
  return (
    !isAbsolute(rel) &&
    rel !== '..' &&
    !rel.startsWith(`..${sep}`) &&
    !rel.startsWith('../')
  );
}

async function resolvePathAllowingMissing(
  targetPath: string,
  hopsRemaining = MAX_SYMLINK_HOPS,
): Promise<string> {
  if (hopsRemaining < 0) {
    throw new Error(`Too many symbolic link levels while resolving path: ${targetPath}`);
  }

  let current = resolve(targetPath);
  const trailingSegments: string[] = [];

  for (;;) {
    try {
      const real = await realpath(current);
      return trailingSegments.length > 0 ? join(real, ...trailingSegments) : real;
    } catch (error) {
      const code = getErrnoCode(error);
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw error;
      }

      // Check for a dangling symlink at `current`: `realpath` throws ENOENT
      // when the link target is missing, whereas `lstat` reveals the symlink.
      try {
        const info = await lstat(current);
        if (info.isSymbolicLink()) {
          const linkTarget = await readlink(current);
          const resolvedTarget = resolve(dirname(current), linkTarget);
          const nextTarget =
            trailingSegments.length > 0
              ? join(resolvedTarget, ...trailingSegments)
              : resolvedTarget;
          return resolvePathAllowingMissing(nextTarget, hopsRemaining - 1);
        }
      } catch (lstatError) {
        const lstatCode = getErrnoCode(lstatError);
        if (lstatCode !== 'ENOENT' && lstatCode !== 'ENOTDIR') {
          throw lstatError;
        }
      }

      const parent = dirname(current);
      if (parent === current) {
        return trailingSegments.length > 0 ? join(current, ...trailingSegments) : current;
      }
      trailingSegments.unshift(basename(current));
      current = parent;
    }
  }
}

export async function resolveConfinedPath(
  rootPath: string,
  targetPath: string,
): Promise<string> {
  if (rootPath.includes('\0') || targetPath.includes('\0')) {
    throw new Error('Path must not contain null bytes');
  }

  const rootReal = await realpath(rootPath);
  const candidate = isAbsolute(targetPath)
    ? resolve(targetPath)
    : resolve(rootReal, targetPath);
  const resolved = await resolvePathAllowingMissing(candidate);

  if (!isPathWithin(rootReal, resolved)) {
    throw new Error(`Path escapes workspace root: ${targetPath}`);
  }

  return resolved;
}

function signalProcessGroup(pid: number, sig: NodeJS.Signals): boolean {
  try {
    if (process.platform === 'win32') {
      process.kill(pid, sig);
    } else {
      process.kill(-pid, sig);
    }
    return true;
  } catch (error) {
    if (getErrnoCode(error) === 'ESRCH') {
      return false;
    }
    try {
      process.kill(pid, sig);
      return true;
    } catch {
      return false;
    }
  }
}

function isProcessGroupAlive(pid: number): boolean {
  try {
    if (process.platform === 'win32') {
      process.kill(pid, 0);
    } else {
      process.kill(-pid, 0);
    }
    return true;
  } catch (error) {
    return getErrnoCode(error) === 'EPERM';
  }
}

async function ensureProcessGroupDead(
  pid: number,
  termSentAt: number,
  escalationMs: number,
): Promise<void> {
  if (!isProcessGroupAlive(pid)) {
    return;
  }

  const deadline = termSentAt + escalationMs;
  while (Date.now() < deadline) {
    await delay(20);
    if (!isProcessGroupAlive(pid)) {
      return;
    }
  }

  signalProcessGroup(pid, 'SIGKILL');
  for (let i = 0; i < 15; i += 1) {
    if (!isProcessGroupAlive(pid)) {
      return;
    }
    await delay(10);
  }
}

function trimIncompleteUtf8Tail(buffer: Buffer): Buffer {
  const len = buffer.length;
  if (len === 0) {
    return buffer;
  }

  // Walk backwards over at most 3 UTF-8 continuation bytes (10xxxxxx).
  let idx = len - 1;
  let continuations = 0;
  while (idx >= 0 && continuations < 3) {
    const byte = buffer[idx];
    if (byte === undefined || (byte & 0xc0) !== 0x80) {
      break;
    }
    idx -= 1;
    continuations += 1;
  }

  if (idx < 0) {
    return buffer.subarray(0, 0);
  }

  const lead = buffer[idx];
  if (lead === undefined || (lead & 0x80) === 0) {
    return buffer;
  }

  let expectedLength = 1;
  if ((lead & 0xe0) === 0xc0) {
    expectedLength = 2;
  } else if ((lead & 0xf0) === 0xe0) {
    expectedLength = 3;
  } else if ((lead & 0xf8) === 0xf0) {
    expectedLength = 4;
  } else {
    return buffer;
  }

  const actualLength = len - idx;
  if (actualLength < expectedLength) {
    return buffer.subarray(0, idx);
  }
  return buffer;
}

interface CappedCollector {
  push: (chunk: Buffer) => void;
  toString: () => string;
  isTruncated: () => boolean;
}

function createCappedCollector(maxBytes: number): CappedCollector {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let truncated = false;

  return {
    push(chunk: Buffer) {
      if (chunk.length === 0) {
        return;
      }
      if (totalBytes >= maxBytes) {
        truncated = true;
        return;
      }
      const remaining = maxBytes - totalBytes;
      if (chunk.length <= remaining) {
        chunks.push(chunk);
        totalBytes += chunk.length;
      } else {
        chunks.push(chunk.subarray(0, remaining));
        totalBytes = maxBytes;
        truncated = true;
      }
    },
    toString() {
      if (chunks.length === 0) {
        return '';
      }
      const combined = Buffer.concat(chunks, totalBytes);
      return (truncated ? trimIncompleteUtf8Tail(combined) : combined).toString('utf8');
    },
    isTruncated() {
      return truncated;
    },
  };
}

interface SpawnCapturedOptions {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly maxStdoutBytes: number;
  readonly maxStderrBytes: number;
  readonly signal?: AbortSignal;
  readonly killEscalationMs?: number;
}

function spawnCapturedProcess(options: SpawnCapturedOptions): Promise<ExecOutput> {
  const { command, args, cwd, timeoutMs, maxStdoutBytes, maxStderrBytes, signal } = options;
  const killEscalationMs = Math.max(0, options.killEscalationMs ?? KILL_ESCALATION_MS);

  if (signal?.aborted) {
    return Promise.reject(createAbortError(signal));
  }

  return new Promise<ExecOutput>((resolvePromise, rejectPromise) => {
    const child = spawn(command, [...args], {
      cwd,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const stdoutCollector = createCappedCollector(maxStdoutBytes);
    const stderrCollector = createCappedCollector(maxStderrBytes);

    let timedOut = false;
    let aborted = false;
    let settled = false;
    let closed = false;
    let termSentAt: number | null = null;
    let escalationTimer: ReturnType<typeof setTimeout> | null = null;

    const terminateGroup = (reason: 'timeout' | 'abort') => {
      if (reason === 'timeout') {
        timedOut = true;
      } else {
        aborted = true;
      }

      if (termSentAt !== null || child.pid === undefined) {
        return;
      }

      termSentAt = Date.now();
      const pid = child.pid;
      signalProcessGroup(pid, 'SIGTERM');

      escalationTimer = setTimeout(() => {
        escalationTimer = null;
        if (!closed || isProcessGroupAlive(pid)) {
          signalProcessGroup(pid, 'SIGKILL');
        }
      }, killEscalationMs);
      escalationTimer.unref();
    };

    const timeoutTimer = setTimeout(() => {
      terminateGroup('timeout');
    }, timeoutMs);
    timeoutTimer.unref();

    const onAbort = () => {
      terminateGroup('abort');
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const cleanup = () => {
      clearTimeout(timeoutTimer);
      if (escalationTimer !== null) {
        clearTimeout(escalationTimer);
        escalationTimer = null;
      }
      signal?.removeEventListener('abort', onAbort);
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutCollector.push(chunk);
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      stderrCollector.push(chunk);
    });

    child.on('error', (error) => {
      if (settled) {
        return;
      }
      settled = true;
      closed = true;
      cleanup();
      rejectPromise(error);
    });

    child.on('close', (code) => {
      closed = true;
      if (settled) {
        return;
      }
      settled = true;

      const finish = async () => {
        if ((timedOut || aborted) && child.pid !== undefined && termSentAt !== null) {
          await ensureProcessGroupDead(child.pid, termSentAt, killEscalationMs);
        }
        cleanup();

        if (aborted) {
          rejectPromise(createAbortError(signal));
          return;
        }

        resolvePromise({
          exitCode: code ?? null,
          stdout: stdoutCollector.toString(),
          stderr: stderrCollector.toString(),
          timedOut,
          truncated: stdoutCollector.isTruncated() || stderrCollector.isTruncated(),
        });
      };

      void finish();
    });
  });
}

export async function exec(
  input: ExecInput,
  options?: HostCallOptions,
): Promise<ExecOutput> {
  if (options?.signal?.aborted) {
    throw createAbortError(options.signal);
  }

  const resolvedCwd =
    input.cwd !== undefined
      ? await resolveConfinedPath(input.rootPath, input.cwd)
      : await realpath(input.rootPath);

  const cwdInfo = await stat(resolvedCwd);
  if (!cwdInfo.isDirectory()) {
    throw new Error(`Working directory is not a directory: ${input.cwd ?? input.rootPath}`);
  }

  const maxOutputBytes = input.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const timeoutMs = input.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
  const isWindows = process.platform === 'win32';
  const shell = isWindows ? process.env.ComSpec || 'cmd.exe' : '/bin/sh';
  const shellArgs = isWindows ? ['/d', '/s', '/c', input.cmd] : ['-c', input.cmd];

  return spawnCapturedProcess({
    command: shell,
    args: shellArgs,
    cwd: resolvedCwd,
    timeoutMs,
    maxStdoutBytes: maxOutputBytes,
    maxStderrBytes: maxOutputBytes,
    signal: options?.signal,
    killEscalationMs: options?.killEscalationMs,
  });
}

async function validateConfinedGlob(rootReal: string, rawGlob: string): Promise<void> {
  if (rawGlob.includes('\0')) {
    throw new Error('Glob must not contain null bytes');
  }

  const trimmed = rawGlob.startsWith('!') ? rawGlob.slice(1) : rawGlob;
  if (
    trimmed.length === 0 ||
    isAbsolute(trimmed) ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('\\') ||
    trimmed === '~' ||
    trimmed.startsWith('~/') ||
    trimmed.startsWith('~\\')
  ) {
    throw new Error(`Glob escapes workspace root: ${rawGlob}`);
  }

  const segments = trimmed.split(/[\\/]+/);
  if (segments.some((segment) => segment === '..')) {
    throw new Error(`Glob escapes workspace root: ${rawGlob}`);
  }

  // Validate any literal path prefix before glob wildcards against symlinks.
  const literalPrefixSegments: string[] = [];
  for (const segment of segments) {
    if (segment === '' || segment === '.') {
      continue;
    }
    if (/[*?[\]{}]/.test(segment)) {
      break;
    }
    literalPrefixSegments.push(segment);
  }

  if (literalPrefixSegments.length > 0) {
    await resolveConfinedPath(rootReal, join(...literalPrefixSegments));
  }
}

function globToRegExp(globPattern: string): { readonly negated: boolean; readonly regex: RegExp; readonly matchBasename: boolean } {
  const negated = globPattern.startsWith('!');
  const raw = negated ? globPattern.slice(1) : globPattern;
  const normalized = raw.replaceAll('\\', '/').replace(/^\.\//, '');
  const matchBasename = !normalized.includes('/');

  let regexSource = '^';
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized.charAt(i);
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          regexSource += '(?:.*/)?';
          i += 3;
        } else {
          regexSource += '.*';
          i += 2;
        }
      } else {
        regexSource += '[^/]*';
        i += 1;
      }
    } else if (ch === '?') {
      regexSource += '[^/]';
      i += 1;
    } else if (ch === '[') {
      const closeIndex = normalized.indexOf(']', i + 1);
      if (closeIndex === -1) {
        regexSource += '\\[';
        i += 1;
      } else {
        let body = normalized.slice(i + 1, closeIndex);
        if (body.startsWith('!')) {
          body = `^${body.slice(1)}`;
        }
        regexSource += `[${body}]`;
        i = closeIndex + 1;
      }
    } else if (ch === '{') {
      const closeIndex = normalized.indexOf('}', i + 1);
      if (closeIndex === -1) {
        regexSource += '\\{';
        i += 1;
      } else {
        const alternatives = normalized
          .slice(i + 1, closeIndex)
          .split(',')
          .map((alt) => alt.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
        regexSource += `(?:${alternatives.join('|')})`;
        i = closeIndex + 1;
      }
    } else {
      regexSource += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      i += 1;
    }
  }
  regexSource += '$';

  return {
    negated,
    regex: new RegExp(regexSource),
    matchBasename,
  };
}

function matchesGlob(
  relPosixPath: string,
  compiled: ReturnType<typeof globToRegExp>,
): boolean {
  const target = compiled.matchBasename ? posix.basename(relPosixPath) : relPosixPath;
  const hit = compiled.regex.test(target);
  return compiled.negated ? !hit : hit;
}

function buildLineMatcher(pattern: string): (line: string) => boolean {
  try {
    const regex = new RegExp(pattern);
    return (line) => regex.test(line);
  } catch {
    return (line) => line.includes(pattern);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

type RgParsedLine =
  | { readonly kind: 'match'; readonly match: { path: string; line: number; text: string } }
  | { readonly kind: 'summary' }
  | null;

function parseRgJsonLine(line: string): RgParsedLine {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }

  if (!isRecord(parsed)) {
    return null;
  }

  if (parsed.type === 'summary') {
    return { kind: 'summary' };
  }

  if (parsed.type !== 'match' || !isRecord(parsed.data)) {
    return null;
  }

  const data = parsed.data;
  const rawPath = isRecord(data.path) ? data.path.text : undefined;
  const lineNumber = data.line_number;
  const lineText = isRecord(data.lines) ? data.lines.text : undefined;

  if (
    typeof rawPath !== 'string' ||
    typeof lineNumber !== 'number' ||
    !Number.isInteger(lineNumber) ||
    lineNumber < 1 ||
    typeof lineText !== 'string'
  ) {
    return null;
  }

  return {
    kind: 'match',
    match: {
      path: toPosixRelativePath(rawPath),
      line: lineNumber,
      text: lineText.replace(/\r?\n$/, ''),
    },
  };
}

type RgAttemptResult =
  | { readonly kind: 'ok'; readonly output: GrepOutput }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'regex_error' };

function runRipgrep(args: {
  readonly rootReal: string;
  readonly pattern: string;
  readonly glob?: string;
  readonly limit: number;
  readonly fixedStrings: boolean;
  readonly signal?: AbortSignal;
  readonly killEscalationMs?: number;
}): Promise<RgAttemptResult> {
  const { rootReal, pattern, glob, limit, fixedStrings, signal } = args;
  const killEscalationMs = Math.max(0, args.killEscalationMs ?? KILL_ESCALATION_MS);

  if (signal?.aborted) {
    return Promise.reject(createAbortError(signal));
  }

  const rgArgs: string[] = [
    '--json',
    '--no-follow',
    '--color=never',
    '--no-messages',
  ];
  if (fixedStrings) {
    rgArgs.push('--fixed-strings');
  }
  if (glob !== undefined) {
    rgArgs.push('--glob', glob);
  }
  // Place ignore globs after user glob so `.git` and `node_modules` stay excluded.
  rgArgs.push(
    '--glob',
    '!.git',
    '--glob',
    '!.git/**',
    '--glob',
    '!node_modules',
    '--glob',
    '!node_modules/**',
    '--',
    pattern,
    '.',
  );

  return new Promise<RgAttemptResult>((resolvePromise, rejectPromise) => {
    const child = spawn('rg', rgArgs, {
      cwd: rootReal,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const matches: Array<{ path: string; line: number; text: string }> = [];
    const stderrCollector = createCappedCollector(16_384);
    let remainder = '';
    let truncated = false;
    let sawSummary = false;
    let stoppedForLimit = false;
    let aborted = false;
    let timedOut = false;
    let settled = false;
    let closed = false;
    let termSentAt: number | null = null;
    let escalationTimer: ReturnType<typeof setTimeout> | null = null;

    const stopChild = () => {
      if (termSentAt !== null || child.pid === undefined) {
        return;
      }
      termSentAt = Date.now();
      const pid = child.pid;
      signalProcessGroup(pid, 'SIGTERM');
      escalationTimer = setTimeout(() => {
        escalationTimer = null;
        if (!closed || isProcessGroupAlive(pid)) {
          signalProcessGroup(pid, 'SIGKILL');
        }
      }, killEscalationMs);
      escalationTimer.unref();
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      stopChild();
    }, GREP_TIMEOUT_MS);
    timeoutTimer.unref();

    const onAbort = () => {
      aborted = true;
      stopChild();
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const cleanup = () => {
      clearTimeout(timeoutTimer);
      if (escalationTimer !== null) {
        clearTimeout(escalationTimer);
        escalationTimer = null;
      }
      signal?.removeEventListener('abort', onAbort);
    };

    const processLine = (line: string) => {
      if (stoppedForLimit || line.length === 0) {
        return;
      }
      const parsed = parseRgJsonLine(line);
      if (parsed === null) {
        return;
      }
      if (parsed.kind === 'summary') {
        sawSummary = true;
        return;
      }
      const { match } = parsed;
      // Defence-in-depth: ignore any relative path escaping root.
      if (
        match.path.startsWith('/') ||
        match.path === '..' ||
        match.path.startsWith('../')
      ) {
        return;
      }
      if (matches.length >= limit) {
        truncated = true;
        stoppedForLimit = true;
        stopChild();
        return;
      }
      matches.push(match);
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stoppedForLimit) {
        return;
      }
      remainder += chunk.toString('utf8');
      let newlineIdx = remainder.indexOf('\n');
      while (newlineIdx !== -1) {
        const line = remainder.slice(0, newlineIdx);
        remainder = remainder.slice(newlineIdx + 1);
        processLine(line);
        if (stoppedForLimit) {
          remainder = '';
          break;
        }
        newlineIdx = remainder.indexOf('\n');
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      stderrCollector.push(chunk);
    });

    child.on('error', (error) => {
      if (settled) {
        return;
      }
      settled = true;
      closed = true;
      cleanup();
      if (getErrnoCode(error) === 'ENOENT') {
        resolvePromise({ kind: 'unavailable' });
        return;
      }
      rejectPromise(error);
    });

    child.on('close', (code) => {
      closed = true;
      if (settled) {
        return;
      }
      settled = true;

      if (!stoppedForLimit && remainder.length > 0) {
        processLine(remainder);
        remainder = '';
      }

      const finish = async () => {
        if (
          (aborted || timedOut || stoppedForLimit) &&
          child.pid !== undefined &&
          termSentAt !== null
        ) {
          await ensureProcessGroupDead(child.pid, termSentAt, killEscalationMs);
        }
        cleanup();

        if (aborted) {
          rejectPromise(createAbortError(signal));
          return;
        }
        if (timedOut) {
          rejectPromise(new Error(`grep timed out after ${GREP_TIMEOUT_MS}ms`));
          return;
        }
        if (stoppedForLimit || code === 0 || code === 1) {
          resolvePromise({ kind: 'ok', output: { matches, truncated } });
          return;
        }

        const stderrText = stderrCollector.toString();
        if (!fixedStrings && /regex parse error/i.test(stderrText)) {
          resolvePromise({ kind: 'regex_error' });
          return;
        }

        // With --no-messages, rg still exits 2 after skipping unreadable dirs (EPERM/EACCES),
        // emitting a JSON summary line once traversal completes.
        if (matches.length > 0 || (code === 2 && sawSummary)) {
          resolvePromise({ kind: 'ok', output: { matches, truncated } });
          return;
        }

        rejectPromise(
          new Error(`rg failed with exit code ${String(code)}: ${stderrText.trim()}`),
        );
      };

      void finish();
    });
  });
}

async function grepWithNodeFallback(args: {
  readonly rootReal: string;
  readonly pattern: string;
  readonly glob?: string;
  readonly limit: number;
  readonly signal?: AbortSignal;
}): Promise<GrepOutput> {
  const { rootReal, pattern, glob, limit, signal } = args;
  const lineMatches = buildLineMatcher(pattern);
  const compiledGlob = glob !== undefined ? globToRegExp(glob) : null;
  const matches: Array<{ path: string; line: number; text: string }> = [];
  let truncated = false;

  const walk = async (dirPath: string): Promise<void> => {
    if (truncated) {
      return;
    }
    if (signal?.aborted) {
      throw createAbortError(signal);
    }

    let entries;
    try {
      entries = await readdir(dirPath, { withFileTypes: true });
    } catch {
      return;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (truncated) {
        return;
      }
      if (signal?.aborted) {
        throw createAbortError(signal);
      }

      if (entry.isSymbolicLink()) {
        // Never follow symlinks during recursive walk.
        continue;
      }

      const fullPath = join(dirPath, entry.name);
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) {
          continue;
        }
        await walk(fullPath);
        continue;
      }

      if (!entry.isFile()) {
        continue;
      }

      const relPath = toPosixRelativePath(relative(rootReal, fullPath));
      if (compiledGlob !== null && !matchesGlob(relPath, compiledGlob)) {
        continue;
      }

      let fileInfo;
      try {
        fileInfo = await stat(fullPath);
      } catch {
        continue;
      }
      if (fileInfo.size > MAX_FALLBACK_FILE_BYTES) {
        continue;
      }

      let raw: Buffer;
      try {
        raw = await fsReadFile(fullPath);
      } catch {
        continue;
      }

      // Skip binary files containing null bytes in the leading 8 KiB.
      const sampleLen = Math.min(raw.length, 8192);
      if (raw.subarray(0, sampleLen).includes(0)) {
        continue;
      }

      const lines = raw.toString('utf8').split(/\r?\n/);
      // Drop trailing empty element caused by final newline.
      if (lines.length > 0 && lines[lines.length - 1] === '') {
        lines.pop();
      }

      for (let i = 0; i < lines.length; i += 1) {
        const lineText = lines[i] ?? '';
        if (!lineMatches(lineText)) {
          continue;
        }
        if (matches.length >= limit) {
          truncated = true;
          return;
        }
        matches.push({
          path: relPath,
          line: i + 1,
          text: lineText,
        });
      }
    }
  };

  await walk(rootReal);
  return { matches, truncated };
}

export async function grep(
  input: GrepInput,
  options?: GrepCallOptions,
): Promise<GrepOutput> {
  if (options?.signal?.aborted) {
    throw createAbortError(options.signal);
  }

  const rootReal = await realpath(input.rootPath);
  const rootInfo = await stat(rootReal);
  if (!rootInfo.isDirectory()) {
    throw new Error(`Search root is not a directory: ${input.rootPath}`);
  }

  if (input.glob !== undefined) {
    await validateConfinedGlob(rootReal, input.glob);
  }

  const limit = input.limit ?? DEFAULT_GREP_LIMIT;

  if (!options?.forceNodeFallback) {
    const attempt = await runRipgrep({
      rootReal,
      pattern: input.pattern,
      glob: input.glob,
      limit,
      fixedStrings: false,
      signal: options?.signal,
      killEscalationMs: options?.killEscalationMs,
    });

    if (attempt.kind === 'ok') {
      return attempt.output;
    }

    if (attempt.kind === 'regex_error') {
      const literalAttempt = await runRipgrep({
        rootReal,
        pattern: input.pattern,
        glob: input.glob,
        limit,
        fixedStrings: true,
        signal: options?.signal,
        killEscalationMs: options?.killEscalationMs,
      });
      if (literalAttempt.kind === 'ok') {
        return literalAttempt.output;
      }
    }
  }

  return grepWithNodeFallback({
    rootReal,
    pattern: input.pattern,
    glob: input.glob,
    limit,
    signal: options?.signal,
  });
}

const UTF8_STRICT_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function isAbsenceErrno(error: unknown): boolean {
  const code = getErrnoCode(error);
  return code === 'ENOENT' || code === 'ENOTDIR';
}

export async function fileExists(
  input: FileExistsInput,
  options?: HostCallOptions,
): Promise<FileExistsOutput> {
  if (options?.signal?.aborted) {
    throw createAbortError(options.signal);
  }
  const rootReal = await realpath(input.rootPath);
  const rootInfo = await stat(rootReal);
  if (!rootInfo.isDirectory()) {
    throw new Error(`Workspace root is not a directory: ${input.rootPath}`);
  }
  const targetPath = await resolveConfinedPath(rootReal, input.path);
  try {
    await stat(targetPath);
    return { exists: true };
  } catch (error) {
    if (isAbsenceErrno(error)) {
      return { exists: false };
    }
    throw error;
  }
}

export async function readFile(
  input: ReadFileInput,
  options?: HostCallOptions,
): Promise<ReadFileOutput> {
  if (options?.signal?.aborted) {
    throw createAbortError(options.signal);
  }
  const rootReal = await realpath(input.rootPath);
  const rootInfo = await stat(rootReal);
  if (!rootInfo.isDirectory()) {
    throw new Error(`Workspace root is not a directory: ${input.rootPath}`);
  }
  const targetPath = await resolveConfinedPath(rootReal, input.path);

  let info;
  try {
    info = await stat(targetPath);
  } catch (error) {
    if (isAbsenceErrno(error)) {
      return { exists: false, content: null };
    }
    throw error;
  }

  if (info.isDirectory()) {
    throw new Error(`Path is a directory: ${input.path}`);
  }
  if (!info.isFile()) {
    throw new Error(`Path is not a regular file: ${input.path}`);
  }
  if (info.size > MAX_READ_FILE_BYTES) {
    throw new Error(
      `File '${input.path}' exceeds maximum read size (${info.size} > ${MAX_READ_FILE_BYTES} bytes).`,
    );
  }

  let raw: Buffer;
  try {
    raw = await fsReadFile(targetPath, { signal: options?.signal });
  } catch (error) {
    if (isAbsenceErrno(error)) {
      return { exists: false, content: null };
    }
    throw error;
  }

  if (raw.byteLength > MAX_READ_FILE_BYTES) {
    throw new Error(
      `File '${input.path}' exceeds maximum read size (${raw.byteLength} > ${MAX_READ_FILE_BYTES} bytes).`,
    );
  }

  const probeLen = Math.min(raw.byteLength, 8192);
  for (let i = 0; i < probeLen; i += 1) {
    if (raw[i] === 0) {
      throw new Error(`'${input.path}' is not UTF-8 text.`);
    }
  }

  let content: string;
  try {
    content = UTF8_STRICT_DECODER.decode(raw);
  } catch {
    throw new Error(`'${input.path}' is not UTF-8 text.`);
  }

  return { exists: true, content };
}

export async function writeFile(input: WriteFileInput): Promise<WriteFileOutput> {
  const rootReal = await realpath(input.rootPath);
  const rootInfo = await stat(rootReal);
  if (!rootInfo.isDirectory()) {
    throw new Error(`Workspace root is not a directory: ${input.rootPath}`);
  }

  const targetPath = await resolveConfinedPath(rootReal, input.path);
  if (targetPath === rootReal) {
    throw new Error(`Cannot overwrite workspace root directory: ${input.path}`);
  }

  try {
    const existing = await lstat(targetPath);
    if (existing.isDirectory()) {
      throw new Error(`Target path is a directory: ${input.path}`);
    }
  } catch (error) {
    if (getErrnoCode(error) !== 'ENOENT') {
      throw error;
    }
  }

  const parentDir = dirname(targetPath);
  if (!isPathWithin(rootReal, parentDir)) {
    throw new Error(`Parent directory escapes workspace root: ${input.path}`);
  }

  await mkdir(parentDir, { recursive: true });
  const parentReal = await realpath(parentDir);
  if (!isPathWithin(rootReal, parentReal)) {
    throw new Error(`Parent directory escapes workspace root: ${input.path}`);
  }

  const finalPath = join(parentReal, basename(targetPath));
  const tempPath = join(
    parentReal,
    `.bb-codemode-tmp-${process.pid}-${randomBytes(8).toString('hex')}`,
  );
  const contentBuffer = Buffer.from(input.content, 'utf8');

  try {
    await fsWriteFile(tempPath, contentBuffer, { flag: 'wx' });
    await rename(tempPath, finalPath);
  } catch (error) {
    await unlink(tempPath).catch(() => {});
    throw error;
  }

  return { bytes: contentBuffer.byteLength };
}

function unquoteGitPath(rawPath: string): string {
  if (rawPath.length >= 2 && rawPath.startsWith('"') && rawPath.endsWith('"')) {
    return rawPath
      .slice(1, -1)
      .replace(/\\(["\\tnr])/g, (_match, escaped: string) => {
        switch (escaped) {
          case 't':
            return '\t';
          case 'n':
            return '\n';
          case 'r':
            return '\r';
          default:
            return escaped;
        }
      });
  }
  return rawPath;
}

export function parseGitStatusPorcelain(
  stdout: string,
): Array<{ path: string; status: string }> {
  const files: Array<{ path: string; status: string }> = [];
  const lines = stdout.split(/\r?\n/);

  for (const line of lines) {
    if (line.length < 4) {
      continue;
    }

    const rawStatus = line.slice(0, 2);
    const status = rawStatus.trim() || rawStatus;
    let filePath = line.slice(3);

    if ((rawStatus[0] === 'R' || rawStatus[0] === 'C') && filePath.includes(' -> ')) {
      const arrowIdx = filePath.indexOf(' -> ');
      filePath = filePath.slice(arrowIdx + 4);
    }

    files.push({
      path: unquoteGitPath(filePath),
      status,
    });
  }

  return files;
}

function appendBoundedPatch(
  base: string,
  addition: string,
  maxBytes: number,
): { readonly patch: string; readonly truncated: boolean } {
  if (addition.length === 0) {
    return { patch: base, truncated: false };
  }
  const baseBytes = Buffer.byteLength(base, 'utf8');
  const remaining = maxBytes - baseBytes;
  if (remaining <= 0) {
    return { patch: base, truncated: true };
  }
  const sepPrefix = base.length > 0 && !base.endsWith('\n') ? '\n' : '';
  const combinedAddition = `${sepPrefix}${addition}`;
  const addBytes = Buffer.byteLength(combinedAddition, 'utf8');
  if (addBytes <= remaining) {
    return { patch: `${base}${combinedAddition}`, truncated: false };
  }
  const clipped = trimIncompleteUtf8Tail(
    Buffer.from(combinedAddition, 'utf8').subarray(0, remaining),
  ).toString('utf8');
  return { patch: `${base}${clipped}`, truncated: true };
}

interface GitCommandOptions {
  readonly cwd: string;
  readonly args: ReadonlyArray<string>;
  readonly maxStdoutBytes: number;
  readonly maxStderrBytes?: number;
  readonly signal?: AbortSignal;
  readonly killEscalationMs?: number;
}

function runGitCommand(options: GitCommandOptions): Promise<ExecOutput> {
  return spawnCapturedProcess({
    command: 'git',
    args: ['-c', 'core.quotepath=false', ...options.args],
    cwd: options.cwd,
    timeoutMs: DIFF_TIMEOUT_MS,
    maxStdoutBytes: options.maxStdoutBytes,
    maxStderrBytes: options.maxStderrBytes ?? 16_384,
    signal: options.signal,
    killEscalationMs: options.killEscalationMs,
  });
}

async function hasGitHead(options: {
  readonly cwd: string;
  readonly signal?: AbortSignal;
  readonly killEscalationMs?: number;
}): Promise<boolean> {
  const headCheck = await runGitCommand({
    cwd: options.cwd,
    args: ['rev-parse', '--verify', '--quiet', 'HEAD'],
    maxStdoutBytes: 1024,
    maxStderrBytes: 4096,
    signal: options.signal,
    killEscalationMs: options.killEscalationMs,
  });
  if (headCheck.timedOut) {
    throw new Error(`git rev-parse timed out after ${DIFF_TIMEOUT_MS}ms`);
  }
  return headCheck.exitCode === 0;
}

async function collectTrackedDiff(options: {
  readonly paths: readonly string[];
  readonly cwd: string;
  readonly signal?: AbortSignal;
  readonly killEscalationMs?: number;
}): Promise<{ readonly patch: string; readonly truncated: boolean }> {
  const headDiff = await runGitCommand({
    cwd: options.cwd,
    args: ['diff', '--relative', 'HEAD', '--', ...options.paths],
    maxStdoutBytes: MAX_DIFF_PATCH_BYTES,
    signal: options.signal,
    killEscalationMs: options.killEscalationMs,
  });

  if (headDiff.timedOut) {
    throw new Error(`git diff timed out after ${DIFF_TIMEOUT_MS}ms`);
  }
  if (headDiff.exitCode === 0) {
    return { patch: headDiff.stdout, truncated: headDiff.truncated };
  }

  // Unborn HEAD (no commits yet) rejects `git diff HEAD`; combine cached and unstaged diffs.
  if (await hasGitHead(options)) {
    throw new Error(
      `git diff failed (exit ${String(headDiff.exitCode)}): ${headDiff.stderr.trim()}`,
    );
  }

  const cachedDiff = await runGitCommand({
    cwd: options.cwd,
    args: ['diff', '--relative', '--cached', '--', ...options.paths],
    maxStdoutBytes: MAX_DIFF_PATCH_BYTES,
    signal: options.signal,
    killEscalationMs: options.killEscalationMs,
  });
  if (cachedDiff.timedOut) {
    throw new Error(`git diff --cached timed out after ${DIFF_TIMEOUT_MS}ms`);
  }
  if (cachedDiff.exitCode !== 0) {
    throw new Error(
      `git diff --cached failed (exit ${String(cachedDiff.exitCode)}): ${cachedDiff.stderr.trim()}`,
    );
  }

  let patch = cachedDiff.stdout;
  let truncated = cachedDiff.truncated;
  const remaining = MAX_DIFF_PATCH_BYTES - Buffer.byteLength(patch, 'utf8');
  if (!truncated && remaining > 0) {
    const unstagedDiff = await runGitCommand({
      cwd: options.cwd,
      args: ['diff', '--relative', '--', ...options.paths],
      maxStdoutBytes: remaining,
      signal: options.signal,
      killEscalationMs: options.killEscalationMs,
    });
    if (unstagedDiff.timedOut) {
      throw new Error(`git diff timed out after ${DIFF_TIMEOUT_MS}ms`);
    }
    if (unstagedDiff.exitCode !== 0) {
      throw new Error(
        `git diff failed (exit ${String(unstagedDiff.exitCode)}): ${unstagedDiff.stderr.trim()}`,
      );
    }
    const merged = appendBoundedPatch(patch, unstagedDiff.stdout, MAX_DIFF_PATCH_BYTES);
    patch = merged.patch;
    truncated = merged.truncated || unstagedDiff.truncated;
  }

  return { patch, truncated };
}

async function appendUntrackedPatches(options: {
  readonly rootReal: string;
  readonly files: ReadonlyArray<{ path: string; status: string }>;
  readonly basePatch: string;
  readonly baseTruncated: boolean;
  readonly signal?: AbortSignal;
  readonly killEscalationMs?: number;
}): Promise<string> {
  if (options.baseTruncated) return options.basePatch;

  const untracked = options.files.filter((file) => file.status === '??');
  if (untracked.length === 0) return options.basePatch;

  let patch = options.basePatch;
  for (const file of untracked) {
    const remaining = MAX_DIFF_PATCH_BYTES - Buffer.byteLength(patch, 'utf8');
    if (remaining <= 0 || options.signal?.aborted) break;
    const resolved = resolve(options.rootReal, file.path);
    if (!isPathWithin(options.rootReal, resolved)) continue;
    const info = await lstat(resolved).catch(() => null);
    if (info === null || !info.isFile()) continue;

    const res = await runGitCommand({
      cwd: options.rootReal,
      args: ['diff', '--no-index', '--', '/dev/null', file.path],
      maxStdoutBytes: remaining,
      maxStderrBytes: 4096,
      signal: options.signal,
      killEscalationMs: options.killEscalationMs,
    }).catch(() => null);
    if (res === null || res.timedOut) continue;
    if (res.exitCode !== 0 && res.exitCode !== 1) continue;
    if (res.stdout.length === 0) continue;

    const merged = appendBoundedPatch(patch, res.stdout, MAX_DIFF_PATCH_BYTES);
    patch = merged.patch;
    if (merged.truncated || res.truncated) {
      break;
    }
  }
  return patch;
}

export async function diff(
  input: DiffInput,
  options?: HostCallOptions,
): Promise<DiffOutput> {
  if (options?.signal?.aborted) {
    throw createAbortError(options.signal);
  }

  const rootReal = await realpath(input.rootPath);
  const rootInfo = await stat(rootReal);
  if (!rootInfo.isDirectory()) {
    throw new Error(`Workspace root is not a directory: ${input.rootPath}`);
  }

  let onlyPath: string | undefined;
  if (input.onlyPath) {
    const target = await resolveConfinedPath(rootReal, input.onlyPath);
    if (!(await lstat(target)).isFile()) throw new Error('Expected a file for the diff snapshot');
    onlyPath = toPosixRelPath(rootReal, target);
  }
  const paths = [onlyPath ? `:(literal)${onlyPath}` : '.'];

  // Porcelain v1 ignores status.relativePaths. Short status honours the workspace root.
  const statusResult = await runGitCommand({
    cwd: rootReal,
    args: [
      '-c', 'status.relativePaths=true', '-c', 'color.status=false', '-c', 'status.showStash=false',
      'status', '--short', '--no-branch', '-uall', '--', ...paths,
    ],
    maxStdoutBytes: MAX_DIFF_PATCH_BYTES,
    signal: options?.signal,
    killEscalationMs: options?.killEscalationMs,
  });

  if (statusResult.timedOut) {
    throw new Error(`git status timed out after ${DIFF_TIMEOUT_MS}ms`);
  }
  if (statusResult.exitCode !== 0) {
    throw new Error(
      `git status failed (exit ${String(statusResult.exitCode)}): ${statusResult.stderr.trim()}`,
    );
  }

  const tracked = await collectTrackedDiff({
    paths,
    cwd: rootReal,
    signal: options?.signal,
    killEscalationMs: options?.killEscalationMs,
  });

  const files = parseGitStatusPorcelain(statusResult.stdout);
  const patch = await appendUntrackedPatches({
    rootReal,
    files,
    basePatch: tracked.patch,
    baseTruncated: tracked.truncated,
    signal: options?.signal,
    killEscalationMs: options?.killEscalationMs,
  });
  return { files, patch, ...(onlyPath ? { onlyPath } : {}) };
}

function toPosixRelPath(rootReal: string, fullPath: string): string {
  const rel = relative(rootReal, fullPath);
  return sep === '/' ? rel : rel.split(sep).join('/');
}

function isIgnorableWalkError(error: unknown): boolean {
  const code = getErrnoCode(error);
  return code === 'EPERM' || code === 'EACCES' || code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP';
}

export async function listFiles(
  input: ListFilesInput,
  options?: HostCallOptions,
): Promise<ListFilesOutput> {
  if (options?.signal?.aborted) {
    throw createAbortError(options.signal);
  }

  const rootReal = await realpath(input.rootPath);
  const rootInfo = await stat(rootReal);
  if (!rootInfo.isDirectory()) {
    throw new Error(`Workspace root is not a directory: ${input.rootPath}`);
  }

  const limit = input.limit ?? DEFAULT_LIST_FILES_LIMIT;
  const rawQuery = input.query?.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '') ?? '';

  let startDir = rootReal;
  let filterSubstr = rawQuery.toLowerCase();

  if (rawQuery.length > 0) {
    const candidate = await resolveConfinedPath(rootReal, rawQuery);
    const candidateStat = await lstat(candidate).catch(() => null);
    if (candidateStat !== null && !candidateStat.isSymbolicLink()) {
      if (candidateStat.isFile()) {
        return { files: [toPosixRelPath(rootReal, candidate)], truncated: false };
      }
      if (candidateStat.isDirectory()) {
        startDir = candidate;
        filterSubstr = '';
      }
    }
  }

  const files: string[] = [];
  let truncated = false;
  const queue: string[] = [startDir];

  while (queue.length > 0) {
    if (options?.signal?.aborted) {
      throw createAbortError(options.signal);
    }
    const dir = queue.shift();
    if (dir === undefined) {
      break;
    }
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (isIgnorableWalkError(error)) continue;
      throw error;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        queue.push(join(dir, entry.name));
        continue;
      }
      if (!entry.isFile()) continue;
      const rel = toPosixRelPath(rootReal, join(dir, entry.name));
      if (filterSubstr.length > 0 && !rel.toLowerCase().includes(filterSubstr)) continue;
      if (files.length >= limit) {
        truncated = true;
        return { files, truncated };
      }
      files.push(rel);
    }
  }

  return { files, truncated };
}

function combineSignals(a: AbortSignal, b: AbortSignal): AbortSignal {
  return AbortSignal.any([a, b]);
}

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    exec: (input, ctx) =>
      exec(input, { signal: combineSignals(ctx.signal, ctx.lifecycle.signal) }),
    grep: (input, ctx) =>
      grep(input, { signal: combineSignals(ctx.signal, ctx.lifecycle.signal) }),
    readFile: (input, ctx) =>
      readFile(input, { signal: combineSignals(ctx.signal, ctx.lifecycle.signal) }),
    fileExists: (input, ctx) =>
      fileExists(input, { signal: combineSignals(ctx.signal, ctx.lifecycle.signal) }),
    writeFile: (input) => writeFile(input),
    diff: (input, ctx) =>
      diff(input, { signal: combineSignals(ctx.signal, ctx.lifecycle.signal) }),
    listFiles: (input, ctx) =>
      listFiles(input, { signal: combineSignals(ctx.signal, ctx.lifecycle.signal) }),
  },
});
