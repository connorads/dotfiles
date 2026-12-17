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
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hostContract } from '../contracts.ts';
import hostEntry, {
  diff,
  exec,
  grep,
  listFiles,
  MAX_DIFF_PATCH_BYTES,
  resolveConfinedPath,
  writeFile,
} from '../host.ts';

const execFileAsync = promisify(execFile);

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'EPERM') {
      return true;
    }
    return false;
  }
}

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

const someMatchPathIncludes = (matches: ReadonlyArray<{ readonly path: string }>, fragment: string): boolean =>
  matches.some((match) => match.path.includes(fragment));

describe('host entry and handlers', () => {
  let sandboxDir: string;
  let rootDir: string;
  let outsideDir: string;

  beforeEach(async () => {
    sandboxDir = await mkdtemp(join(tmpdir(), 'bb-codemode-host-test-'));
    rootDir = join(sandboxDir, 'workspace');
    outsideDir = join(sandboxDir, 'outside');
    await mkdir(rootDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(sandboxDir, { recursive: true, force: true });
  });

  describe('default export', () => {
    it('exports experimental_defineHostEntry wired to hostContract', () => {
      expect(hostEntry.experimental_apiVersion).toBe(1);
      expect(hostEntry.contract).toBe(hostContract);
      expect(typeof hostEntry.handlers.exec).toBe('function');
      expect(typeof hostEntry.handlers.grep).toBe('function');
      expect(typeof hostEntry.handlers.writeFile).toBe('function');
      expect(typeof hostEntry.handlers.diff).toBe('function');
    });
  });

  describe('path confinement', () => {
    it('rejects ../escape on resolveConfinedPath, writeFile, exec cwd, and grep glob', async () => {
      await expect(resolveConfinedPath(rootDir, '../escape.txt')).rejects.toThrow(
        /escapes workspace root/i,
      );

      await expect(
        writeFile({
          rootPath: rootDir,
          path: '../escape.txt',
          content: 'nope',
        }),
      ).rejects.toThrow(/escapes workspace root/i);
      expect(await exists(join(sandboxDir, 'escape.txt'))).toBe(false);

      await expect(
        exec({
          rootPath: rootDir,
          cmd: 'pwd',
          cwd: '../outside',
        }),
      ).rejects.toThrow(/escapes workspace root/i);

      await expect(
        grep({
          rootPath: rootDir,
          pattern: 'secret',
          glob: '../outside/*.txt',
        }),
      ).rejects.toThrow(/escapes workspace root/i);

      await expect(
        grep({
          rootPath: rootDir,
          pattern: 'secret',
          glob: '/etc/passwd',
        }),
      ).rejects.toThrow(/escapes workspace root/i);
    });

    it('rejects symlink escapes on writeFile (dir symlink, file symlink, and dangling symlink)', async () => {
      const outsideSecret = join(outsideDir, 'secret.txt');
      await fsWriteFile(outsideSecret, 'original-secret', 'utf8');

      await symlink(outsideDir, join(rootDir, 'link-dir'));
      await symlink(outsideSecret, join(rootDir, 'link-file'));
      await symlink(join(outsideDir, 'dangling-target.txt'), join(rootDir, 'dangling-link'));

      await expect(
        writeFile({
          rootPath: rootDir,
          path: 'link-dir/nested/pwned.txt',
          content: 'pwned',
        }),
      ).rejects.toThrow(/escapes workspace root/i);
      expect(await exists(join(outsideDir, 'nested/pwned.txt'))).toBe(false);

      await expect(
        writeFile({
          rootPath: rootDir,
          path: 'link-file',
          content: 'overwritten',
        }),
      ).rejects.toThrow(/escapes workspace root/i);
      expect(await readFile(outsideSecret, 'utf8')).toBe('original-secret');

      await expect(
        writeFile({
          rootPath: rootDir,
          path: 'dangling-link',
          content: 'created-outside',
        }),
      ).rejects.toThrow(/escapes workspace root/i);
      expect(await exists(join(outsideDir, 'dangling-target.txt'))).toBe(false);
    });

    it('rejects symlink escapes on exec cwd and grep', async () => {
      const outsideSecret = join(outsideDir, 'secret.txt');
      await fsWriteFile(outsideSecret, 'TOP_SECRET_TOKEN_999\n', 'utf8');
      await fsWriteFile(join(rootDir, 'inside.txt'), 'safe content\n', 'utf8');

      await symlink(outsideDir, join(rootDir, 'link-outside'));
      await symlink(outsideSecret, join(rootDir, 'link-secret.txt'));

      await expect(
        exec({
          rootPath: rootDir,
          cmd: 'pwd',
          cwd: 'link-outside',
        }),
      ).rejects.toThrow(/escapes workspace root/i);

      await expect(
        grep({
          rootPath: rootDir,
          pattern: 'TOP_SECRET_TOKEN_999',
          glob: 'link-outside/*.txt',
        }),
      ).rejects.toThrow(/escapes workspace root/i);

      await expect(
        grep({
          rootPath: rootDir,
          pattern: 'TOP_SECRET_TOKEN_999',
          glob: 'link-secret.txt',
        }),
      ).rejects.toThrow(/escapes workspace root/i);

      // Even without a glob, grep must never follow symlinks to leak outside files.
      const rgResult = await grep({
        rootPath: rootDir,
        pattern: 'TOP_SECRET_TOKEN_999',
      });
      expect(rgResult.matches).toEqual([]);

      const fallbackResult = await grep(
        {
          rootPath: rootDir,
          pattern: 'TOP_SECRET_TOKEN_999',
        },
        { forceNodeFallback: true },
      );
      expect(fallbackResult.matches).toEqual([]);
    });

    it('permits legitimate ..-prefixed filenames inside rootPath', async () => {
      const result = await writeFile({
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
      const result = await exec({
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
      const result = await exec({
        rootPath: rootDir,
        cmd: 'sleep 60 & echo $!; wait',
        timeoutMs: 200,
      });

      expect(result.timedOut).toBe(true);
      const subPid = Number.parseInt(result.stdout.trim(), 10);
      expect(Number.isInteger(subPid) && subPid > 0).toBe(true);
      expect(isPidAlive(subPid)).toBe(false);
    });

    it('escalates to SIGKILL after 500ms for SIGTERM-ignoring process groups', async () => {
      const result = await exec({
        rootPath: rootDir,
        cmd: "trap '' TERM; (trap '' TERM; sleep 60) & echo $!; wait",
        timeoutMs: 200,
      });

      expect(result.timedOut).toBe(true);
      const subPid = Number.parseInt(result.stdout.trim(), 10);
      expect(Number.isInteger(subPid) && subPid > 0).toBe(true);
      expect(isPidAlive(subPid)).toBe(false);
    });

    it('kills spawned process groups when aborted via AbortSignal', async () => {
      const pidFile = join(rootDir, 'child.pid');
      const controller = new AbortController();

      const promise = exec(
        {
          rootPath: rootDir,
          cmd: `sleep 60 & echo $! > "${pidFile}"; wait`,
          timeoutMs: 10_000,
        },
        { signal: controller.signal },
      );

      // Wait until the sub-sleep PID has been written.
      let subPid = Number.NaN;
      for (let i = 0; i < 40; i += 1) {
        if (await exists(pidFile)) {
          const text = (await readFile(pidFile, 'utf8')).trim();
          const parsed = Number.parseInt(text, 10);
          if (Number.isInteger(parsed) && parsed > 0) {
            subPid = parsed;
            break;
          }
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(Number.isInteger(subPid)).toBe(true);
      expect(isPidAlive(subPid)).toBe(true);

      controller.abort();
      await expect(promise).rejects.toThrow(/aborted/i);
      expect(isPidAlive(subPid)).toBe(false);
    });

    it('enforces maxOutputBytes independently on stdout and stderr and sets truncated', async () => {
      const maxOutputBytes = 1024;
      const result = await exec({
        rootPath: rootDir,
        cmd: 'node -e "process.stdout.write(\'é\'.repeat(1500)); process.stderr.write(\'e\'.repeat(2000));"',
        maxOutputBytes,
      });

      expect(result.exitCode).toBe(0);
      expect(result.timedOut).toBe(false);
      expect(result.truncated).toBe(true);
      expect(Buffer.byteLength(result.stdout, 'utf8')).toBeLessThanOrEqual(maxOutputBytes);
      expect(Buffer.byteLength(result.stdout, 'utf8')).toBeGreaterThan(0);
      expect(Buffer.byteLength(result.stderr, 'utf8')).toBe(maxOutputBytes);
    });
  });

  describe('writeFile', () => {
    it('writes atomically, creates parent dirs, and returns accurate UTF-8 byte count', async () => {
      const content = 'héllo 🌍\nsecond line\n';
      const expectedBytes = Buffer.byteLength(content, 'utf8');
      expect(expectedBytes).toBeGreaterThan(content.length);

      const first = await writeFile({
        rootPath: rootDir,
        path: 'nested/dir/sample.txt',
        content,
      });

      expect(first).toEqual({ bytes: expectedBytes });
      expect(await readFile(join(rootDir, 'nested/dir/sample.txt'), 'utf8')).toBe(content);

      // Overwrite atomically and confirm no temporary files remain.
      const updatedContent = 'updated-value';
      const second = await writeFile({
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
      await fsWriteFile(
        join(rootDir, 'docs/readme.md'),
        '# needle_doc\n',
        'utf8',
      );
      await fsWriteFile(
        join(rootDir, '.git/config'),
        'needle_ignored_git\n',
        'utf8',
      );
      await fsWriteFile(
        join(rootDir, 'node_modules/pkg/index.js'),
        'const ignored = "needle_ignored_nm";\n',
        'utf8',
      );
    });

    it('finds matches with relative paths, respects glob and limit, and ignores .git/node_modules (rg)', async () => {
      const allTs = await grep({
        rootPath: rootDir,
        pattern: 'needle_\\d+',
        glob: '*.ts',
      });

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

      const limited = await grep({
        rootPath: rootDir,
        pattern: 'needle_',
        limit: 2,
      });
      expect(limited.matches).toHaveLength(2);
      expect(limited.truncated).toBe(true);

      const unfiltered = await grep({
        rootPath: rootDir,
        pattern: 'needle_',
      });
      expect(someMatchPathIncludes(unfiltered.matches, '.git')).toBe(false);
      expect(someMatchPathIncludes(unfiltered.matches, 'node_modules')).toBe(false);
      expect(unfiltered.matches).toHaveLength(5);
      expect(unfiltered.truncated).toBe(false);
    });

    it('matches the same confinement, glob, ignore, and limit behaviour in pure Node fallback', async () => {
      const allTs = await grep(
        {
          rootPath: rootDir,
          pattern: 'needle_\\d+',
          glob: '*.ts',
        },
        { forceNodeFallback: true },
      );

      expect(allTs.truncated).toBe(false);
      expect(allTs.matches).toEqual([
        { path: 'src/alpha.ts', line: 1, text: 'const a = "needle_1";' },
        { path: 'src/alpha.ts', line: 3, text: 'const c = "needle_2";' },
        { path: 'src/beta.ts', line: 1, text: 'export const d = "needle_3";' },
        { path: 'src/beta.ts', line: 2, text: 'export const e = "needle_4";' },
      ]);

      const limited = await grep(
        {
          rootPath: rootDir,
          pattern: 'needle_',
          limit: 2,
        },
        { forceNodeFallback: true },
      );
      expect(limited.matches).toHaveLength(2);
      expect(limited.truncated).toBe(true);

      const unfiltered = await grep(
        {
          rootPath: rootDir,
          pattern: 'needle_',
        },
        { forceNodeFallback: true },
      );
      expect(someMatchPathIncludes(unfiltered.matches, '.git')).toBe(false);
      expect(someMatchPathIncludes(unfiltered.matches, 'node_modules')).toBe(false);
      expect(unfiltered.matches).toHaveLength(5);
      expect(unfiltered.truncated).toBe(false);
    });
  });

  describe('diff', () => {
    it('reports modified and untracked files plus unified patch in a real git repo', async () => {
      await git(rootDir, ['init']);
      await mkdir(join(rootDir, 'src'), { recursive: true });
      await fsWriteFile(join(rootDir, 'src/app.ts'), 'export const v = 1;\n', 'utf8');
      await git(rootDir, ['add', 'src/app.ts']);
      await git(rootDir, ['commit', '-m', 'initial']);

      await fsWriteFile(join(rootDir, 'src/app.ts'), 'export const v = 2;\n', 'utf8');
      await fsWriteFile(join(rootDir, 'src/new-file.ts'), 'export const n = true;\n', 'utf8');

      const result = await diff({ rootPath: rootDir });

      expect(result.files).toEqual([
        { path: 'src/app.ts', status: 'M' },
        { path: 'src/new-file.ts', status: '??' },
      ]);
      expect(result.patch).toContain('diff --git a/src/app.ts b/src/app.ts');
      expect(result.patch).toContain('-export const v = 1;');
      expect(result.patch).toContain('+export const v = 2;');
      expect(result.patch).toContain('src/new-file.ts');
      expect(result.patch).toContain('+export const n = true;');
    });

    it('caps patch output at 256 KiB', async () => {
      await git(rootDir, ['init']);
      await fsWriteFile(join(rootDir, 'big.txt'), 'a\n', 'utf8');
      await git(rootDir, ['add', 'big.txt']);
      await git(rootDir, ['commit', '-m', 'initial']);

      const bigContent = `${'x'.repeat(100)}\n`.repeat(4000); // > 400 KiB
      await fsWriteFile(join(rootDir, 'big.txt'), bigContent, 'utf8');

      const result = await diff({ rootPath: rootDir });

      expect(result.files).toEqual([{ path: 'big.txt', status: 'M' }]);
      expect(Buffer.byteLength(result.patch, 'utf8')).toBeLessThanOrEqual(
        MAX_DIFF_PATCH_BYTES,
      );
      expect(Buffer.byteLength(result.patch, 'utf8')).toBe(MAX_DIFF_PATCH_BYTES);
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
        const sub = await listFiles({ rootPath: rootDir, query: 'src/pkg', limit: 10 });
        expect(sub).toEqual({ files: ['src/pkg/a.ts', 'src/pkg/b.ts'], truncated: false });

        const all = await listFiles({ rootPath: rootDir, limit: 10 });
        expect(all.files).toEqual(['src/pkg/a.ts', 'src/pkg/b.ts']);

        const limited = await listFiles({ rootPath: rootDir, query: 'src/pkg', limit: 1 });
        expect(limited).toEqual({ files: ['src/pkg/a.ts'], truncated: true });

        await expect(listFiles({ rootPath: rootDir, query: '../outside' })).rejects.toThrow(/escapes/i);
      } finally {
        await chmod(join(rootDir, 'locked'), 0o755);
      }
    });
  });
});
