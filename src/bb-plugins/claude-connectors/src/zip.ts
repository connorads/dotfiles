import { inflateRawSync } from 'node:zlib';

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;

export interface ZipLimits {
  readonly maxEntries?: number;
  readonly maxEntryBytes?: number;
  readonly maxTotalBytes?: number;
  /** When true, skip individual entries larger than maxEntryBytes instead of failing the archive. */
  readonly skipOversizeEntries?: boolean;
}

const DEFAULT_LIMITS: Required<Omit<ZipLimits, 'skipOversizeEntries'>> = {
  maxEntries: 4096,
  maxEntryBytes: 32 * 1024 * 1024,
  maxTotalBytes: 128 * 1024 * 1024,
};

export class ZipFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ZipFormatError';
  }
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** Normalises a zip member path and rejects traversal, absolute paths, and control characters. */
function normaliseZipEntryPath(raw: string): string {
  if (hasControlChar(raw)) {
    throw new ZipFormatError('ZIP archive contains an entry with invalid control characters.');
  }
  const unified = raw.replaceAll('\\', '/');
  if (unified.startsWith('/')) {
    throw new ZipFormatError(`ZIP archive contains an absolute path: "${raw}".`);
  }
  const trimmed = unified.replace(/\/+$/, '');
  if (!trimmed) return '';
  const parts = trimmed.split('/');
  const clean: string[] = [];
  for (const part of parts) {
    if (part === '' || part === '.') continue;
    if (part === '..') throw new ZipFormatError(`ZIP archive contains path traversal: "${raw}".`);
    clean.push(part);
  }
  return clean.join('/');
}

function findEocd(buf: Buffer): number {
  const minOffset = Math.max(0, buf.length - 22 - 65_535);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      const commentLength = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLength === buf.length) return i;
    }
  }
  throw new ZipFormatError('Invalid ZIP archive: end-of-central-directory record not found.');
}

/**
 * Parses an in-memory ZIP archive into a map of safe relative file paths to raw bytes.
 * Supports stored (0) and deflate (8) entries, rejecting zip-slip paths and oversize archives.
 */
export function parseZip(input: Uint8Array, limits: ZipLimits = {}): ReadonlyMap<string, Uint8Array> {
  const maxEntries = limits.maxEntries ?? DEFAULT_LIMITS.maxEntries;
  const maxEntryBytes = limits.maxEntryBytes ?? DEFAULT_LIMITS.maxEntryBytes;
  const maxTotalBytes = limits.maxTotalBytes ?? DEFAULT_LIMITS.maxTotalBytes;
  const skipOversize = limits.skipOversizeEntries ?? false;

  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (buf.length < 22) throw new ZipFormatError('Invalid ZIP archive: buffer too small.');

  const eocd = findEocd(buf);
  const entryCount = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);

  if (entryCount === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) {
    throw new ZipFormatError('ZIP64 archives are not supported.');
  }
  if (cdOffset + cdSize > eocd) {
    throw new ZipFormatError('Invalid ZIP archive: central directory exceeds archive bounds.');
  }
  if (entryCount > maxEntries) {
    throw new ZipFormatError(`ZIP archive has ${entryCount} entries, exceeding the limit of ${maxEntries}.`);
  }

  const files = new Map<string, Uint8Array>();
  let totalBytes = 0;
  let cursor = cdOffset;

  for (let i = 0; i < entryCount; i++) {
    if (cursor + 46 > cdOffset + cdSize) {
      throw new ZipFormatError('Invalid ZIP archive: truncated central directory entry.');
    }
    if (buf.readUInt32LE(cursor) !== CD_SIG) {
      throw new ZipFormatError('Invalid ZIP archive: bad central directory signature.');
    }
    const flags = buf.readUInt16LE(cursor + 8);
    const method = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localOffset = buf.readUInt32LE(cursor + 42);

    const nameEnd = cursor + 46 + nameLen;
    if (nameEnd + extraLen + commentLen > cdOffset + cdSize) {
      throw new ZipFormatError('Invalid ZIP archive: central directory entry exceeds directory bounds.');
    }
    const rawName = buf.subarray(cursor + 46, nameEnd).toString('utf8');
    cursor = nameEnd + extraLen + commentLen;

    if ((flags & 1) !== 0) {
      throw new ZipFormatError(`Encrypted ZIP entry "${rawName}" is not supported.`);
    }
    const isDir = rawName.endsWith('/') || rawName.endsWith('\\');
    const safePath = normaliseZipEntryPath(rawName);
    if (isDir || !safePath) continue;

    if (uncompressedSize > maxEntryBytes) {
      if (skipOversize) continue;
      throw new ZipFormatError(`ZIP entry "${safePath}" exceeds the per-file size limit.`);
    }
    if (files.has(safePath)) {
      throw new ZipFormatError(`ZIP archive contains duplicate entry "${safePath}".`);
    }

    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== LFH_SIG) {
      throw new ZipFormatError(`Invalid ZIP archive: bad local header for "${safePath}".`);
    }
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buf.length) {
      throw new ZipFormatError(`Invalid ZIP archive: truncated payload for "${safePath}".`);
    }
    const compressed = buf.subarray(dataStart, dataEnd);

    let payload: Uint8Array;
    if (method === 0) {
      if (compressed.length !== uncompressedSize) {
        throw new ZipFormatError(`Invalid ZIP archive: stored entry size mismatch for "${safePath}".`);
      }
      payload = Uint8Array.from(compressed);
    } else if (method === 8) {
      try {
        payload = Uint8Array.from(inflateRawSync(compressed, { maxOutputLength: maxEntryBytes }));
      } catch (cause) {
        throw new ZipFormatError(`Failed to inflate ZIP entry "${safePath}": ${cause instanceof Error ? cause.message : String(cause)}`);
      }
    } else {
      throw new ZipFormatError(`Unsupported ZIP compression method ${method} for "${safePath}".`);
    }

    totalBytes += payload.byteLength;
    if (totalBytes > maxTotalBytes) {
      throw new ZipFormatError(`ZIP archive uncompressed size exceeds the limit of ${maxTotalBytes} bytes.`);
    }
    files.set(safePath, payload);
  }

  return files;
}
