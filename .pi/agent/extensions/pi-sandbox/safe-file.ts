import { constants } from "node:fs";
import { mkdtemp, open, rm, symlink, writeFile, type FileHandle } from "node:fs/promises";
import path from "node:path";

/**
 * Darwin `O_NOFOLLOW_ANY` (sys/fcntl.h): fail with ELOOP if ANY path
 * component is a symlink. Node accepts it numerically but has no named constant.
 */
export const O_NOFOLLOW_ANY = 0x20000000;

export interface FileIdentity {
  readonly dev: number;
  readonly ino: number;
}

export type MutationExpectation = { readonly kind: "absent" } | { readonly kind: "existing"; readonly identity: FileIdentity };

export class UnsafeTargetError extends Error {}

/** Confirms the kernel rejects symlinked components with O_NOFOLLOW_ANY. Fails closed when unsupported. */
export async function probeNoFollowAny(scratchDir: string): Promise<boolean> {
  if (process.platform !== "darwin") return false;
  const dir = await mkdtemp(path.join(scratchDir, "nofollow-"));
  try {
    const real = path.join(dir, "real");
    await writeFile(real, "");
    await symlink(real, path.join(dir, "link"));
    const plain = await open(real, constants.O_RDONLY | O_NOFOLLOW_ANY);
    await plain.close();
    try {
      const linked = await open(path.join(dir, "link"), constants.O_RDONLY | O_NOFOLLOW_ANY);
      await linked.close();
      return false;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === "ELOOP";
    }
  } catch {
    return false;
  } finally {
    await rm(dir, { recursive: true }).catch(() => undefined);
  }
}

/**
 * One handle on the approved canonical target, used for every read, write
 * and truncate of a mutation. Opened without following any symlink, without
 * truncation and non-blocking; verified as a single-link regular file whose
 * identity matches what the host approved.
 */
export class SafeMutationFile {
  readonly #handle: FileHandle;

  private constructor(handle: FileHandle) {
    this.#handle = handle;
  }

  static async open(target: string, expectation: MutationExpectation): Promise<SafeMutationFile> {
    const base = constants.O_RDWR | O_NOFOLLOW_ANY | constants.O_NONBLOCK;
    const flags = expectation.kind === "absent" ? base | constants.O_CREAT | constants.O_EXCL : base;
    let handle: FileHandle;
    try {
      handle = await open(target, flags, 0o666);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ELOOP") throw new UnsafeTargetError(`refusing to follow a symlink in ${target}`);
      if (code === "EEXIST") throw new UnsafeTargetError(`${target} appeared after approval`);
      throw err;
    }
    try {
      const stats = await handle.stat();
      if (!stats.isFile()) throw new UnsafeTargetError(`${target} is not a regular file`);
      if (stats.nlink !== 1) throw new UnsafeTargetError(`${target} has ${stats.nlink} hard links`);
      if (expectation.kind === "existing" && (stats.dev !== expectation.identity.dev || stats.ino !== expectation.identity.ino)) {
        throw new UnsafeTargetError(`${target} changed identity after approval`);
      }
      return new SafeMutationFile(handle);
    } catch (err) {
      await handle.close();
      throw err;
    }
  }

  async read(): Promise<Buffer> {
    const { size } = await this.#handle.stat();
    const buffer = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const { bytesRead } = await this.#handle.read(buffer, offset, size - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return buffer.subarray(0, offset);
  }

  async replace(content: string | Uint8Array): Promise<void> {
    const data = typeof content === "string" ? Buffer.from(content, "utf8") : Buffer.from(content);
    let offset = 0;
    while (offset < data.length) {
      const { bytesWritten } = await this.#handle.write(data, offset, data.length - offset, offset);
      offset += bytesWritten;
    }
    await this.#handle.truncate(data.length);
  }

  async close(): Promise<void> {
    await this.#handle.close();
  }
}
