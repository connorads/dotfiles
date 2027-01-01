import { execFile } from 'node:child_process';
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile as fsWriteFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  type ExperimentalChildProcessTracker,
  experimental_createDescendantPipe,
  experimental_trackChildProcesses,
} from '@get-bb/plugin-sdk/testing';
import {
  type ExperimentalHostEntryHarness,
  experimental_createHostEntryHarness,
} from '@get-bb/plugin-sdk/testing/host';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hostContract } from '../contracts.ts';
import hostEntry, {
  exec,
  grep,
  MAX_DIFF_PATCH_BYTES,
  MAX_READ_FILE_BYTES,
  resolveConfinedPath,
} from '../host.ts';

const execFileAsync = promisify(execFile);

async function exists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@users.noreply.github.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@users.noreply.github.com',
    },
  });
  return stdout;
}

const matchPath = (match: { readonly path: string }): string => match.path;

const someMatchPathIncludes = (
  matches: ReadonlyArray<{ readonly path: string }>,
  fragment: string,
): boolean => matches.some((match) => match.path.includes(fragment));

type CodemodeHostHarness = ExperimentalHostEntryHarness<typeof hostContract, Record<never, never>>;

describe('host entry and handlers', () => {
  let sandboxDir: string;
  let rootDir: string;
  let outsideDir: string;
  let harness: CodemodeHostHarness;
  let tracker: ExperimentalChildProcessTracker;

  beforeEach(async () => {
    sandboxDir = await mkdtemp(join(tmpdir(), 'bb-codemode-host-test-'));
    rootDir = join(sandboxDir, 'workspace');
    outsideDir = join(sandboxDir, 'outside');
    await mkdir(rootDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    harness = experimental_createHostEntryHarness(hostEntry);
    tracker = experimental_trackChildProcesses();
  });

  afterEach(async () => {
    try {
      await harness.experimental_dispose();
      await tracker.waitForExit();
      expect(tracker.running()).toEqual([]);
    } finally {
      tracker.dispose();
      await rm(sandboxDir, { recursive: true, force: true });
    }
  });

  describe('host entry harness', () => {
    it('wires hostContract handlers and aborts active calls on experimental_dispose', async () => {
      expect(hostEntry.experimental_apiVersion).toBe(1);
      expect(hostEntry.contract).toBe(hostContract);
      expect(typeof hostEntry.handlers.exec).toBe('function');
      expect(typeof hostEntry.handlers.grep).toBe('function');
      expect(typeof hostEntry.handlers.writeFile).toBe('function');
      expect(typeof hostEntry.handlers.diff).toBe('function');
      expect(typeof hostEntry.handlers.listFiles).toBe('function');

      const pipe = await experimental_createDescendantPipe();
      try {
        const running = harness.experimental_call('exec', {
          rootPath: rootDir,
          cmd: `sleep 60 > "${pipe.path}" & wait`,
          timeoutMs: 10_000,
        });
        await pipe.opened;

        await harness.experimental_dispose();
        await expect(running).rejects.toThrow(/aborted/i);
        await pipe.closed;
        expect(tracker.running()).toEqual([]);
      } finally {
        await pipe.dispose();
      }
    });
  });

  describe('path confinement', () => {
    it('rejects ../escape on resolveConfinedPath, writeFile, exec cwd, and grep glob', async () => {
      await expect(resolveConfinedPath(rootDir, '../escape.txt')).rejects.toThrow(
        /escapes workspace root/i,
      );

      await expect(
        harness.experimental_call('writeFile', {
          rootPath: rootDir,
          path: '../escape.txt',
          content: 'nope',
        }),
      ).rejects.toThrow(/escapes workspace root/i);
      expect(await exists(join(sandboxDir, 'escape.txt'))).toBe(false);

      await expect(
        harness.experimental_call('exec', {
          rootPath: rootDir,
          cmd: 'pwd',
          cwd: '../outside',
        }),
      ).rejects.toThrow(/escapes workspace root/i);

      await expect(
        harness.experimental_call('grep', {
          rootPath: rootDir,
          pattern: 'secret',
          glob: '../outside/*.txt',
        }),
      ).rejects.toThrow(/escapes workspace root/i);

      await expect(
        harness.experimental_call('grep', {
          rootPath: rootDir,
          pattern: 'secret',
          glob: '/etc/passwd',
        }),
      ).rejects.toThrow(/escapes workspace root/i);
    });

    it('rejects symlink and dangling symlink escapes on writeFile, exec cwd, and grep', async () => {
      const outsideSecret = join(outsideDir, 'secret.txt');
      await fsWriteFile(outsideSecret, 'TOP_SECRET_TOKEN_999\n', 'utf8');
      await fsWriteFile(join(rootDir, 'inside.txt'), 'safe content\n', 'utf8');

      await symlink(outsideDir, join(rootDir, 'link-dir'));
      await symlink(outsideSecret, join(rootDir, 'link-file'));
      await symlink(join(outsideDir, 'dangling-target.txt'), join(rootDir, 'dangling-file'));
      await symlink(join(outsideDir, 'dangling-dir-target'), join(rootDir, 'dangling-dir'));

      await expect(
        harness.experimental_call('writeFile', {
          rootPath: rootDir,
          path: 'link-dir/nested/pwned.txt',
          content: 'pwned',
        }),
      ).rejects.toThrow(/escapes workspace root/i);
      expect(await exists(join(outsideDir, 'nested/pwned.txt'))).toBe(false);

      await expect(
        harness.experimental_call('writeFile', {
          rootPath: rootDir,
          path: 'link-file',
          content: 'overwritten',
        }),
      ).rejects.toThrow(/escapes workspace root/i);
      expect(await readFile(outsideSecret, 'utf8')).toBe('TOP_SECRET_TOKEN_999\n');

      await expect(
        harness.experimental_call('writeFile', {
          rootPath: rootDir,
          path: 'dangling-file',
          content: 'created-outside',
        }),
      ).rejects.toThrow(/escapes workspace root/i);
      expect(await exists(join(outsideDir, 'dangling-target.txt'))).toBe(false);

      await expect(
        harness.experimental_call('writeFile', {
          rootPath: rootDir,
          path: 'dangling-dir/sub/pwned.txt',
          content: 'created-outside',
        }),
      ).rejects.toThrow(/escapes workspace root/i);
      expect(await exists(join(outsideDir, 'dangling-dir-target'))).toBe(false);

      await expect(
        harness.experimental_call('exec', {
          rootPath: rootDir,
          cmd: 'pwd',
          cwd: 'link-dir',
        }),
      ).rejects.toThrow(/escapes workspace root/i);

      await expect(
        harness.experimental_call('exec', {
          rootPath: rootDir,
          cmd: 'pwd',
          cwd: 'dangling-dir',
        }),
      ).rejects.toThrow(/escapes workspace root/i);

      await expect(
        harness.experimental_call('grep', {
          rootPath: rootDir,
          pattern: 'TOP_SECRET_TOKEN_999',
          glob: 'link-dir/*.txt',
        }),
      ).rejects.toThrow(/escapes workspace root/i);

      await expect(
        harness.experimental_call('grep', {
          rootPath: rootDir,
          pattern: 'TOP_SECRET_TOKEN_999',
          glob: 'dangling-dir/*.txt',
        }),
      ).rejects.toThrow(/escapes workspace root/i);

      await expect(
        harness.experimental_call('grep', {
          rootPath: rootDir,
          pattern: 'TOP_SECRET_TOKEN_999',
          glob: 'dangling-file',
        }),
      ).rejects.toThrow(/escapes workspace root/i);

      // Even without a glob, grep must never follow symlinks or crash on dangling links.
      const [rgResult, fallbackResult] = await Promise.all([
        harness.experimental_call('grep', {
          rootPath: rootDir,
          pattern: 'TOP_SECRET_TOKEN_999',
        }),
        grep(
          {
            rootPath: rootDir,
            pattern: 'TOP_SECRET_TOKEN_999',
          },
          { forceNodeFallback: true },
        ),
      ]);
      expect(rgResult.matches).toEqual([]);
      expect(fallbackResult.matches).toEqual([]);
    });

    it('permits legitimate ..-prefixed filenames inside rootPath', async () => {
      const result = await harness.experimental_call('writeFile', {
        rootPath: rootDir,
        path: '..dotdot-file.txt',
        content: 'allowed',
      });
      expect(result.bytes).toBe(7);
      expect(await readFile(join(rootDir, '..dotdot-file.txt'), 'utf8')).toBe('allowed');
    });
  });

  describe('exec', () => {
    it('executes commands in confined cwd and captures stdout, stderr, and exitCode', async () => {
      await mkdir(join(rootDir, 'sub'), { recursive: true });
      const result = await harness.experimental_call('exec', {
        rootPath: rootDir,
        cwd: 'sub',
        cmd: 'printf "out-line\\n"; printf "err-line\\n" >&2; exit 7',
      });

      expect(result).toEqual({
        exitCode: 7,
        stdout: 'out-line\n',
        stderr: 'err-line\n',
        timedOut: false,
        truncated: false,
      });
    });

    it('enforces timeoutMs and kills spawned child process groups', async () => {
      const pipe = await experimental_createDescendantPipe();
      try {
        const execPromise = harness.experimental_call('exec', {
          rootPath: rootDir,
          cmd: `sleep 60 > "${pipe.path}" & wait`,
          timeoutMs: 100,
        });
        await pipe.opened;

        const result = await execPromise;
        await pipe.closed;

        expect(result.timedOut).toBe(true);
        expect(tracker.running()).toEqual([]);
      } finally {
        await pipe.dispose();
      }
    });

    it('escalates to SIGKILL for SIGTERM-ignoring process groups', async () => {
      const pipe = await experimental_createDescendantPipe();
      try {
        const execPromise = exec(
          {
            rootPath: rootDir,
            cmd: `trap '' TERM; (trap '' TERM; sleep 60 > "${pipe.path}") & wait`,
            timeoutMs: 50,
          },
          { killEscalationMs: 60 },
        );
        await pipe.opened;

        const result = await execPromise;
        await pipe.closed;

        expect(result.timedOut).toBe(true);
        expect(tracker.running()).toEqual([]);
      } finally {
        await pipe.dispose();
      }
    });

    it('kills spawned process groups when aborted via AbortSignal', async () => {
      const pipe = await experimental_createDescendantPipe();
      const controller = new AbortController();
      try {
        const promise = harness.experimental_call(
          'exec',
          {
            rootPath: rootDir,
            cmd: `sleep 60 > "${pipe.path}" & wait`,
            timeoutMs: 10_000,
          },
          { signal: controller.signal },
        );
        await pipe.opened;

        controller.abort();
        await expect(promise).rejects.toThrow(/aborted/i);
        await pipe.closed;
        expect(tracker.running()).toEqual([]);
      } finally {
        await pipe.dispose();
      }
    });

    it('truncates oversized multibyte UTF-8 stdout and stderr cleanly on byte boundaries', async () => {
      // 1025 splits both 4-byte emoji (1025 % 4 === 1) and 3-byte CJK (1025 % 3 === 2) mid-sequence.
      const maxOutputBytes = 1025;
      const emojiSource = '🌍'.repeat(400);
      const cjkSource = '中'.repeat(500);
      const result = await harness.experimental_call('exec', {
        rootPath: rootDir,
        cmd: 'node -e "process.stdout.write(\'🌍\'.repeat(400)); process.stderr.write(\'中\'.repeat(500));"',
        maxOutputBytes,
      });

      expect(result.exitCode).toBe(0);
      expect(result.timedOut).toBe(false);
      expect(result.truncated).toBe(true);
      expect(Buffer.byteLength(result.stdout, 'utf8')).toBe(1024);
      expect(Buffer.byteLength(result.stderr, 'utf8')).toBe(1023);
      expect(result.stdout.includes('\uFFFD')).toBe(false);
      expect(result.stderr.includes('\uFFFD')).toBe(false);
      expect(emojiSource.startsWith(result.stdout)).toBe(true);
      expect(cjkSource.startsWith(result.stderr)).toBe(true);
    });
  });

  describe('writeFile', () => {
    it('writes atomically, creates parent dirs, and returns accurate UTF-8 byte count', async () => {
      const content = 'héllo 🌍\nsecond line\n';
      const expectedBytes = Buffer.byteLength(content, 'utf8');
      expect(expectedBytes).toBeGreaterThan(content.length);

      const first = await harness.experimental_call('writeFile', {
        rootPath: rootDir,
        path: 'nested/dir/sample.txt',
        content,
      });

      expect(first).toEqual({ bytes: expectedBytes });
      expect(await readFile(join(rootDir, 'nested/dir/sample.txt'), 'utf8')).toBe(content);

      // Overwrite atomically and confirm no temporary files remain.
      const updatedContent = 'updated-value';
      const second = await harness.experimental_call('writeFile', {
        rootPath: rootDir,
        path: 'nested/dir/sample.txt',
        content: updatedContent,
      });

      expect(second).toEqual({ bytes: Buffer.byteLength(updatedContent, 'utf8') });
      expect(await readFile(join(rootDir, 'nested/dir/sample.txt'), 'utf8')).toBe(updatedContent);

      const dirEntries = await readdir(join(rootDir, 'nested/dir'));
      expect(dirEntries).toEqual(['sample.txt']);
    });
  });

  describe('grep', () => {
    beforeEach(async () => {
      await mkdir(join(rootDir, 'src'), { recursive: true });
      await mkdir(join(rootDir, 'docs'), { recursive: true });
      await mkdir(join(rootDir, '.git'), { recursive: true });
      await mkdir(join(rootDir, 'node_modules/pkg'), { recursive: true });

      await fsWriteFile(
        join(rootDir, 'src/alpha.ts'),
        'const a = "needle_1";\nconst b = "other";\nconst c = "needle_2";\n',
        'utf8',
      );
      await fsWriteFile(
        join(rootDir, 'src/beta.ts'),
        'export const d = "needle_3";\nexport const e = "needle_4";\n',
        'utf8',
      );
      await fsWriteFile(join(rootDir, 'docs/readme.md'), '# needle_doc\n', 'utf8');
      await fsWriteFile(join(rootDir, '.git/config'), 'needle_ignored_git\n', 'utf8');
      await fsWriteFile(
        join(rootDir, 'node_modules/pkg/index.js'),
        'const ignored = "needle_ignored_nm";\n',
        'utf8',
      );
    });

    it('finds matches with relative paths, respects glob and limit, and ignores .git/node_modules (rg)', async () => {
      const [allTs, limited, unfiltered] = await Promise.all([
        harness.experimental_call('grep', {
          rootPath: rootDir,
          pattern: 'needle_\\d+',
          glob: '*.ts',
        }),
        harness.experimental_call('grep', {
          rootPath: rootDir,
          pattern: 'needle_',
          limit: 2,
        }),
        harness.experimental_call('grep', {
          rootPath: rootDir,
          pattern: 'needle_',
        }),
      ]);

      expect(allTs.truncated).toBe(false);
      expect(allTs.matches).toHaveLength(4);
      expect(allTs.matches.map(matchPath).sort()).toEqual([
        'src/alpha.ts',
        'src/alpha.ts',
        'src/beta.ts',
        'src/beta.ts',
      ]);
      for (const match of allTs.matches) {
        expect(match.path.startsWith('/')).toBe(false);
        expect(match.line).toBeGreaterThanOrEqual(1);
      }

      expect(limited.matches).toHaveLength(2);
      expect(limited.truncated).toBe(true);

      expect(someMatchPathIncludes(unfiltered.matches, '.git')).toBe(false);
      expect(someMatchPathIncludes(unfiltered.matches, 'node_modules')).toBe(false);
      expect(unfiltered.matches).toHaveLength(5);
      expect(unfiltered.truncated).toBe(false);
    });

    it('matches the same confinement, glob, ignore, and limit behaviour in pure Node fallback', async () => {
      const [allTs, limited, unfiltered] = await Promise.all([
        grep(
          {
            rootPath: rootDir,
            pattern: 'needle_\\d+',
            glob: '*.ts',
          },
          { forceNodeFallback: true },
        ),
        grep(
          {
            rootPath: rootDir,
            pattern: 'needle_',
            limit: 2,
          },
          { forceNodeFallback: true },
        ),
        grep(
          {
            rootPath: rootDir,
            pattern: 'needle_',
          },
          { forceNodeFallback: true },
        ),
      ]);

      expect(allTs.truncated).toBe(false);
      expect(allTs.matches).toEqual([
        { path: 'src/alpha.ts', line: 1, text: 'const a = "needle_1";' },
        { path: 'src/alpha.ts', line: 3, text: 'const c = "needle_2";' },
        { path: 'src/beta.ts', line: 1, text: 'export const d = "needle_3";' },
        { path: 'src/beta.ts', line: 2, text: 'export const e = "needle_4";' },
      ]);

      expect(limited.matches).toHaveLength(2);
      expect(limited.truncated).toBe(true);

      expect(someMatchPathIncludes(unfiltered.matches, '.git')).toBe(false);
      expect(someMatchPathIncludes(unfiltered.matches, 'node_modules')).toBe(false);
      expect(unfiltered.matches).toHaveLength(5);
      expect(unfiltered.truncated).toBe(false);
    });

    it('skips unreadable chmod 000 subdirectories without crashing on EPERM/EACCES', async () => {
      const lockedDir = join(rootDir, 'locked');
      await mkdir(lockedDir, { recursive: true });
      await fsWriteFile(join(lockedDir, 'hidden.ts'), 'const hidden = "needle_locked";\n', 'utf8');
      await chmod(lockedDir, 0o000);

      try {
        const [rgHit, rgMiss, nodeHit, nodeMiss] = await Promise.all([
          harness.experimental_call('grep', {
            rootPath: rootDir,
            pattern: 'needle_1',
          }),
          harness.experimental_call('grep', {
            rootPath: rootDir,
            pattern: 'nonexistent_pattern_xyz',
          }),
          grep(
            {
              rootPath: rootDir,
              pattern: 'needle_1',
            },
            { forceNodeFallback: true },
          ),
          grep(
            {
              rootPath: rootDir,
              pattern: 'nonexistent_pattern_xyz',
            },
            { forceNodeFallback: true },
          ),
        ]);

        expect(rgHit.matches).toEqual([
          { path: 'src/alpha.ts', line: 1, text: 'const a = "needle_1";' },
        ]);
        expect(rgMiss).toEqual({ matches: [], truncated: false });
        expect(nodeHit.matches).toEqual([
          { path: 'src/alpha.ts', line: 1, text: 'const a = "needle_1";' },
        ]);
        expect(nodeMiss).toEqual({ matches: [], truncated: false });
      } finally {
        await chmod(lockedDir, 0o755);
      }
    });
  });

  describe('diff', () => {
    it('restricts a shared write snapshot to the literal path', async () => {
      await git(rootDir, ['init']);
      await fsWriteFile(join(rootDir, 'a[1]'), 'one');
      await fsWriteFile(join(rootDir, 'a1'), 'two');
      const result = await harness.experimental_call('diff', { rootPath: rootDir, onlyPath: 'a[1]' });
      expect(result.patch).toContain('+one');
      expect(result.patch).not.toContain('+two');
    });

    it('returns canonical workspace paths and patches inside a larger repository', async () => {
      await git(sandboxDir, ['init']);
      await fsWriteFile(join(outsideDir, 'elsewhere.ts'), 'unrelated');
      const file = join(rootDir, 'src/a.ts');
      await mkdir(join(rootDir, 'src'));
      await fsWriteFile(file, 'a');
      await git(rootDir, ['add', 'src/a.ts']);
      await fsWriteFile(join(rootDir, 'src/b.ts'), 'b');

      for (const onlyPath of ['./src/a.ts', 'src//a.ts', file]) {
        const result = await harness.experimental_call('diff', { rootPath: rootDir, onlyPath });
        expect(result.onlyPath).toBe('src/a.ts');
        expect(result.files).toEqual([{ path: 'src/a.ts', status: 'A' }]);
        expect(result.patch).toContain('+++ b/src/a.ts');
        expect(result.patch).not.toContain('b.ts');
      }

      const all = await harness.experimental_call('diff', { rootPath: rootDir });
      expect(all.files.map(matchPath)).toEqual(['src/a.ts', 'src/b.ts']);
      expect(all.patch).toContain('+++ b/src/b.ts');
      expect(all.patch).not.toContain('unrelated');
    });

    it('includes staged, unstaged, untracked, and binary file changes against HEAD', async () => {
      await git(rootDir, ['init']);
      await mkdir(join(rootDir, 'src'), { recursive: true });
      await mkdir(join(rootDir, 'assets'), { recursive: true });
      await fsWriteFile(join(rootDir, 'src/staged.ts'), 'export const s = 1;\n', 'utf8');
      await fsWriteFile(join(rootDir, 'src/unstaged.ts'), 'export const u = 1;\n', 'utf8');
      await fsWriteFile(join(rootDir, 'assets/icon.bin'), Buffer.from([0x00, 0x01, 0x02, 0x03]));
      await git(rootDir, ['add', '.']);
      await git(rootDir, ['commit', '-m', 'initial']);

      await fsWriteFile(join(rootDir, 'src/staged.ts'), 'export const s = 2;\n', 'utf8');
      await fsWriteFile(join(rootDir, 'assets/icon.bin'), Buffer.from([0x00, 0xff, 0xfe, 0xfd]));
      await git(rootDir, ['add', 'src/staged.ts', 'assets/icon.bin']);
      await fsWriteFile(join(rootDir, 'src/unstaged.ts'), 'export const u = 2;\n', 'utf8');
      await fsWriteFile(join(rootDir, 'src/new-file.ts'), 'export const n = true;\n', 'utf8');
      await fsWriteFile(
        join(rootDir, 'assets/untracked.bin'),
        Buffer.from([0x00, 0x10, 0x20, 0xff]),
      );

      const result = await harness.experimental_call('diff', { rootPath: rootDir });

      expect(result.files).toEqual([
        { path: 'assets/icon.bin', status: 'M' },
        { path: 'src/staged.ts', status: 'M' },
        { path: 'src/unstaged.ts', status: 'M' },
        { path: 'assets/untracked.bin', status: '??' },
        { path: 'src/new-file.ts', status: '??' },
      ]);
      expect(result.patch).toContain('diff --git a/src/staged.ts b/src/staged.ts');
      expect(result.patch).toContain('-export const s = 1;');
      expect(result.patch).toContain('+export const s = 2;');
      expect(result.patch).toContain('diff --git a/src/unstaged.ts b/src/unstaged.ts');
      expect(result.patch).toContain('-export const u = 1;');
      expect(result.patch).toContain('+export const u = 2;');
      expect(result.patch).toContain('src/new-file.ts');
      expect(result.patch).toContain('+export const n = true;');
      expect(result.patch).toContain('Binary files a/assets/icon.bin and b/assets/icon.bin differ');
      expect(result.patch).toContain('Binary files /dev/null and b/assets/untracked.bin differ');
    });

    it('handles unborn HEAD repos by combining staged, unstaged, and untracked patches', async () => {
      await git(rootDir, ['init']);
      await fsWriteFile(join(rootDir, 'staged.ts'), 'export const first = 1;\n', 'utf8');
      await git(rootDir, ['add', 'staged.ts']);
      await fsWriteFile(
        join(rootDir, 'staged.ts'),
        'export const first = 1;\nexport const second = 2;\n',
        'utf8',
      );
      await fsWriteFile(join(rootDir, 'untracked.ts'), 'export const fresh = true;\n', 'utf8');

      const result = await harness.experimental_call('diff', { rootPath: rootDir });

      expect(result.files).toEqual([
        { path: 'staged.ts', status: 'AM' },
        { path: 'untracked.ts', status: '??' },
      ]);
      expect(result.patch).toContain('+export const first = 1;');
      expect(result.patch).toContain('+export const second = 2;');
      expect(result.patch).toContain('untracked.ts');
      expect(result.patch).toContain('+export const fresh = true;');
    });

    it('caps multibyte UTF-8 patch output at 256 KiB without corrupting codepoints', async () => {
      await git(rootDir, ['init']);
      await fsWriteFile(join(rootDir, 'big.txt'), 'a\n', 'utf8');
      await git(rootDir, ['add', 'big.txt']);
      await git(rootDir, ['commit', '-m', 'initial']);

      const bigContent = `${'🌍'.repeat(25)}\n`.repeat(3000);
      await fsWriteFile(join(rootDir, 'big.txt'), bigContent, 'utf8');

      const result = await harness.experimental_call('diff', { rootPath: rootDir });

      const byteLen = Buffer.byteLength(result.patch, 'utf8');
      expect(result.files).toEqual([{ path: 'big.txt', status: 'M' }]);
      expect(byteLen).toBeLessThanOrEqual(MAX_DIFF_PATCH_BYTES);
      expect(byteLen).toBeGreaterThan(MAX_DIFF_PATCH_BYTES - 4);
      expect(result.patch.includes('\uFFFD')).toBe(false);
    });
  });

  describe('listFiles', () => {
    it('lists subdirectory queries, skips unreadable dirs and .git/node_modules, and rejects traversal', async () => {
      await mkdir(join(rootDir, 'src/pkg'), { recursive: true });
      await mkdir(join(rootDir, '.git'), { recursive: true });
      await mkdir(join(rootDir, 'node_modules/x'), { recursive: true });
      await mkdir(join(rootDir, 'locked'), { recursive: true });
      await fsWriteFile(join(rootDir, 'src/pkg/a.ts'), 'a\n', 'utf8');
      await fsWriteFile(join(rootDir, 'src/pkg/b.ts'), 'b\n', 'utf8');
      await fsWriteFile(join(rootDir, '.git/HEAD'), 'ref\n', 'utf8');
      await fsWriteFile(join(rootDir, 'node_modules/x/y.js'), 'y\n', 'utf8');
      await fsWriteFile(join(rootDir, 'locked/secret.txt'), 's\n', 'utf8');
      await chmod(join(rootDir, 'locked'), 0o000);

      try {
        const sub = await harness.experimental_call('listFiles', {
          rootPath: rootDir,
          query: 'src/pkg',
          limit: 10,
        });
        expect(sub).toEqual({ files: ['src/pkg/a.ts', 'src/pkg/b.ts'], truncated: false });

        const all = await harness.experimental_call('listFiles', {
          rootPath: rootDir,
          limit: 10,
        });
        expect(all.files).toEqual(['src/pkg/a.ts', 'src/pkg/b.ts']);

        const limited = await harness.experimental_call('listFiles', {
          rootPath: rootDir,
          query: 'src/pkg',
          limit: 1,
        });
        expect(limited).toEqual({ files: ['src/pkg/a.ts'], truncated: true });

        await expect(
          harness.experimental_call('listFiles', { rootPath: rootDir, query: '../outside' }),
        ).rejects.toThrow(/escapes/i);
      } finally {
        await chmod(join(rootDir, 'locked'), 0o755);
      }
    });
  });

  describe('readFile and fileExists', () => {
    it('reads UTF-8 files, reports routine absence without throwing, and rejects invalid targets', async () => {
      await mkdir(join(rootDir, 'sub'), { recursive: true });
      await fsWriteFile(join(rootDir, 'sub/hello.txt'), 'hello world\n', 'utf8');
      await fsWriteFile(join(rootDir, 'sub/empty.txt'), '', 'utf8');
      await fsWriteFile(join(rootDir, 'sub/binary.bin'), Buffer.from([0x61, 0x00, 0x62]));
      await fsWriteFile(join(rootDir, 'sub/bad-utf8.txt'), Buffer.from([0xff, 0xfe]));
      await symlink(join(rootDir, 'sub/hello.txt'), join(rootDir, 'sub/link.txt'));
      await symlink(join(rootDir, 'sub/missing-target.txt'), join(rootDir, 'sub/dangling-inside.txt'));

      expect(await harness.experimental_call('readFile', { rootPath: rootDir, path: 'sub/hello.txt' })).toEqual({
        exists: true,
        content: 'hello world\n',
      });
      expect(await harness.experimental_call('readFile', { rootPath: rootDir, path: 'sub/empty.txt' })).toEqual({
        exists: true,
        content: '',
      });
      expect(await harness.experimental_call('readFile', { rootPath: rootDir, path: 'sub/link.txt' })).toEqual({
        exists: true,
        content: 'hello world\n',
      });
      expect(await harness.experimental_call('readFile', { rootPath: rootDir, path: 'sub/nope.txt' })).toEqual({
        exists: false,
        content: null,
      });
      expect(
        await harness.experimental_call('readFile', { rootPath: rootDir, path: 'sub/hello.txt/child' }),
      ).toEqual({
        exists: false,
        content: null,
      });
      expect(
        await harness.experimental_call('readFile', { rootPath: rootDir, path: 'sub/dangling-inside.txt' }),
      ).toEqual({
        exists: false,
        content: null,
      });

      await expect(
        harness.experimental_call('readFile', { rootPath: rootDir, path: 'sub' }),
      ).rejects.toThrow(/directory/i);
      await expect(
        harness.experimental_call('readFile', { rootPath: rootDir, path: 'sub/binary.bin' }),
      ).rejects.toThrow(/not UTF-8 text/i);
      await expect(
        harness.experimental_call('readFile', { rootPath: rootDir, path: 'sub/bad-utf8.txt' }),
      ).rejects.toThrow(/not UTF-8 text/i);

      await fsWriteFile(join(rootDir, 'sub/huge.txt'), Buffer.alloc(MAX_READ_FILE_BYTES + 1, 0x61));
      await expect(
        harness.experimental_call('readFile', { rootPath: rootDir, path: 'sub/huge.txt' }),
      ).rejects.toThrow(/maximum read size/i);

      expect(await harness.experimental_call('fileExists', { rootPath: rootDir, path: 'sub/hello.txt' })).toEqual({
        exists: true,
      });
      expect(await harness.experimental_call('fileExists', { rootPath: rootDir, path: 'sub' })).toEqual({
        exists: true,
      });
      expect(await harness.experimental_call('fileExists', { rootPath: rootDir, path: 'sub/nope.txt' })).toEqual({
        exists: false,
      });
      expect(
        await harness.experimental_call('fileExists', { rootPath: rootDir, path: 'sub/hello.txt/child' }),
      ).toEqual({
        exists: false,
      });
      expect(
        await harness.experimental_call('fileExists', { rootPath: rootDir, path: 'sub/dangling-inside.txt' }),
      ).toEqual({
        exists: false,
      });
    });

    it('rejects path escapes, escaping dangling symlinks, and permission errors on readFile and fileExists', async () => {
      const outsideDir = await mkdtemp(join(tmpdir(), 'bb-codemode-outside-'));
      await fsWriteFile(join(outsideDir, 'secret.txt'), 'secret', 'utf8');
      await symlink(join(outsideDir, 'secret.txt'), join(rootDir, 'escape-live.txt'));
      await symlink(join(outsideDir, 'missing.txt'), join(rootDir, 'escape-dangling.txt'));
      await mkdir(join(rootDir, 'locked'), { recursive: true });
      await fsWriteFile(join(rootDir, 'locked/file.txt'), 'hi', 'utf8');
      await chmod(join(rootDir, 'locked'), 0o000);

      try {
        for (const badPath of ['../outside', 'escape-live.txt', 'escape-dangling.txt']) {
          await expect(
            harness.experimental_call('readFile', { rootPath: rootDir, path: badPath }),
          ).rejects.toThrow(/escapes/i);
          await expect(
            harness.experimental_call('fileExists', { rootPath: rootDir, path: badPath }),
          ).rejects.toThrow(/escapes/i);
        }

        await expect(
          harness.experimental_call('readFile', { rootPath: rootDir, path: 'locked/file.txt' }),
        ).rejects.toThrow(/EACCES|permission/i);
        await expect(
          harness.experimental_call('fileExists', { rootPath: rootDir, path: 'locked/file.txt' }),
        ).rejects.toThrow(/EACCES|permission/i);
      } finally {
        await chmod(join(rootDir, 'locked'), 0o755);
        await rm(outsideDir, { recursive: true, force: true });
      }
    });
  });
});
