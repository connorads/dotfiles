import { watch, type FSWatcher } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import type { Backlink, GraphEdge, GraphNode, ResolvedLink, SearchHit } from '../../contracts.ts';
import { extractNoteIndexMeta } from '../markdown/parse.ts';

export interface SqliteStatement {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

export interface SqliteDb {
  exec(sql: string): unknown;
  prepare(sql: string): SqliteStatement;
}

function runTransaction(db: SqliteDb, fn: () => void): void {
  db.exec('BEGIN');
  try {
    fn();
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore rollback errors
    }
    throw err;
  }
}

export const VAULT_INDEX_MIGRATIONS: string[] = [
  `CREATE TABLE IF NOT EXISTS vault_files (
    vault_root TEXT NOT NULL,
    rel_path TEXT NOT NULL,
    rel_path_lc TEXT NOT NULL,
    stem_lc TEXT NOT NULL,
    mtime_ms REAL NOT NULL,
    size_bytes INTEGER NOT NULL,
    title TEXT NOT NULL,
    note_type TEXT,
    tags_json TEXT NOT NULL,
    aliases_json TEXT NOT NULL,
    excerpt TEXT NOT NULL,
    PRIMARY KEY (vault_root, rel_path)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_vault_files_stem ON vault_files (vault_root, stem_lc)`,
  `CREATE INDEX IF NOT EXISTS idx_vault_files_type ON vault_files (vault_root, note_type)`,
  `CREATE TABLE IF NOT EXISTS vault_links (
    vault_root TEXT NOT NULL,
    src_path TEXT NOT NULL,
    raw_target TEXT NOT NULL,
    target_norm TEXT NOT NULL,
    target_path TEXT,
    target_heading TEXT,
    alias TEXT,
    is_embed INTEGER NOT NULL,
    line_num INTEGER NOT NULL,
    snippet TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_vault_links_src ON vault_links (vault_root, src_path)`,
  `CREATE INDEX IF NOT EXISTS idx_vault_links_target ON vault_links (vault_root, target_path)`,
  `CREATE TABLE IF NOT EXISTS vault_headings (
    vault_root TEXT NOT NULL,
    rel_path TEXT NOT NULL,
    depth INTEGER NOT NULL,
    text TEXT NOT NULL,
    slug TEXT NOT NULL,
    line_num INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_vault_headings_file ON vault_headings (vault_root, rel_path)`,
];

const SKIP_DIRS = new Set([
  '.git',
  '.obsidian',
  'node_modules',
  '.pnpm-store',
  '.qmd',
  '.cache',
  '.ruff_cache',
  '.playwright-cli',
  'dist',
  '.next',
  '.turbo',
  '.venv',
  'venv',
  '__pycache__',
]);

const ASSET_EXTS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.svg',
  '.avif',
  '.bmp',
  '.ico',
  '.pdf',
  '.mp3',
  '.wav',
  '.m4a',
  '.ogg',
  '.flac',
  '.mp4',
  '.mov',
  '.webm',
]);

const MD_EXTS = new Set(['.md', '.markdown']);

interface FileEntry {
  relPath: string;
  relPathLc: string;
  stemLc: string;
  title: string;
  noteType: string | null;
  tags: string[];
  aliases: string[];
  excerpt: string;
}

interface LookupTables {
  byRelLc: Map<string, FileEntry>;
  byStemLc: Map<string, FileEntry[]>;
  byAliasLc: Map<string, FileEntry[]>;
  allFiles: FileEntry[];
  assetsByRelLc: Map<string, string>;
  assetsByBaseLc: Map<string, string[]>;
}

interface VaultState {
  syncPromise: Promise<void> | null;
  lastSyncedMs: number;
  dirty: boolean;
  watcher: FSWatcher | null;
  debounceTimer: ReturnType<typeof setTimeout> | null;
  lookup: LookupTables | null;
  assetsByRelLc: Map<string, string>;
  assetsByBaseLc: Map<string, string[]>;
}

export interface Logger {
  info(msg: string): void;
  warn(msg: string): void;
  debug(msg: string): void;
}

const noopLogger: Logger = { info() {}, warn() {}, debug() {} };

function toPosix(rel: string): string {
  return rel.split(path.sep).join('/');
}

function stemOf(relPath: string): string {
  const base = relPath.split('/').at(-1) ?? relPath;
  return base.replace(/\.(md|markdown)$/i, '');
}

function normalizeTargetPath(raw: string): string {
  let cleaned = raw.trim().replace(/\\/g, '/');
  const hashIdx = cleaned.indexOf('#');
  if (hashIdx !== -1) cleaned = cleaned.slice(0, hashIdx);
  cleaned = cleaned.replace(/^\.\/+/, '').replace(/^\/+/, '');
  return cleaned;
}

function isAssetTarget(target: string): boolean {
  const ext = path.extname(target).toLowerCase();
  return ext.length > 0 && ASSET_EXTS.has(ext);
}

const vaultRootCache = new Map<string, { root: string | null; expiresAt: number }>();

export async function findVaultRoot(documentOrDirPath: string): Promise<string | null> {
  const normalized = path.resolve(documentOrDirPath);
  const now = Date.now();
  const cached = vaultRootCache.get(normalized);
  if (cached && cached.expiresAt > now) return cached.root;

  let current = normalized;
  try {
    const info = await stat(current);
    if (!info.isDirectory()) current = path.dirname(current);
  } catch {
    current = path.dirname(current);
  }

  let found: string | null = null;
  while (true) {
    try {
      const obsidianStat = await stat(path.join(current, '.obsidian'));
      if (obsidianStat.isDirectory()) {
        found = current;
        break;
      }
    } catch {
      // keep walking up
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }

  vaultRootCache.set(normalized, { root: found, expiresAt: now + 15_000 });
  return found;
}

async function walkVault(vaultRoot: string): Promise<{
  markdownFiles: Array<{ relPath: string; mtimeMs: number; sizeBytes: number }>;
  assetsByRelLc: Map<string, string>;
  assetsByBaseLc: Map<string, string[]>;
}> {
  const markdownFiles: Array<{ relPath: string; mtimeMs: number; sizeBytes: number }> = [];
  const assetsByRelLc = new Map<string, string>();
  const assetsByBaseLc = new Map<string, string[]>();

  const queue: string[] = [''];
  const CONCURRENCY = 16;

  async function processDir(relDir: string): Promise<string[]> {
    const absDir = relDir ? path.join(vaultRoot, relDir) : vaultRoot;
    let entries;
    try {
      entries = await readdir(absDir, { withFileTypes: true });
    } catch {
      return [];
    }

    const subdirs: string[] = [];
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const name = entry.name;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(name) || name.startsWith('.')) continue;
        subdirs.push(relDir ? `${relDir}/${name}` : name);
        continue;
      }
      if (!entry.isFile()) continue;

      const ext = path.extname(name).toLowerCase();
      const relPath = relDir ? `${relDir}/${name}` : name;

      if (MD_EXTS.has(ext)) {
        try {
          const st = await stat(path.join(vaultRoot, relPath));
          markdownFiles.push({ relPath, mtimeMs: st.mtimeMs, sizeBytes: st.size });
        } catch {
          // file vanished mid-walk
        }
      } else if (ASSET_EXTS.has(ext)) {
        const relLc = relPath.toLowerCase();
        const baseLc = name.toLowerCase();
        assetsByRelLc.set(relLc, relPath);
        const list = assetsByBaseLc.get(baseLc);
        if (list) list.push(relPath);
        else assetsByBaseLc.set(baseLc, [relPath]);
      }
    }
    return subdirs;
  }

  let idx = 0;
  while (idx < queue.length) {
    const batch = queue.slice(idx, idx + CONCURRENCY);
    idx += batch.length;
    const nested = await Promise.all(batch.map(processDir));
    for (const sub of nested) {
      for (const s of sub) queue.push(s);
    }
  }

  return { markdownFiles, assetsByRelLc, assetsByBaseLc };
}

function resolveWithTables(
  vaultRoot: string,
  srcRelPath: string,
  rawTarget: string,
  tables: LookupTables,
): ResolvedLink {
  const norm = normalizeTargetPath(rawTarget);
  if (!norm) {
    return {
      rawTarget,
      status: 'missing',
      resolvedPath: null,
      absolutePath: null,
      kind: 'note',
      candidates: [],
    };
  }

  const srcDir = srcRelPath.includes('/') ? srcRelPath.slice(0, srcRelPath.lastIndexOf('/')) : '';

  // 1. Asset targets (images, pdf, audio, video)
  if (isAssetTarget(norm)) {
    const candidates: string[] = [];
    const normLc = norm.toLowerCase();
    if (srcDir) {
      const relCandidate = toPosix(path.posix.normalize(`${srcDir}/${norm}`)).toLowerCase();
      const hit = tables.assetsByRelLc.get(relCandidate);
      if (hit) candidates.push(hit);
    }
    const rootHit = tables.assetsByRelLc.get(normLc);
    if (rootHit && !candidates.includes(rootHit)) candidates.push(rootHit);

    if (candidates.length === 0) {
      // Suffix match across asset paths
      const suffix = `/${normLc}`;
      for (const [relLc, rel] of tables.assetsByRelLc) {
        if (relLc.endsWith(suffix)) candidates.push(rel);
      }
    }
    if (candidates.length === 0 && !normLc.includes('/')) {
      const byBase = tables.assetsByBaseLc.get(normLc) ?? [];
      candidates.push(...byBase);
    }

    if (candidates.length >= 1) {
      const first = candidates[0]!;
      return {
        rawTarget,
        status: 'resolved',
        resolvedPath: first,
        absolutePath: path.join(vaultRoot, first),
        kind: 'asset',
        candidates: candidates.slice(0, 10).map((rel) => ({
          relPath: rel,
          absolutePath: path.join(vaultRoot, rel),
          title: rel.split('/').at(-1) ?? rel,
          noteType: null,
        })),
      };
    }
    return {
      rawTarget,
      status: 'missing',
      resolvedPath: null,
      absolutePath: null,
      kind: 'asset',
      candidates: [],
    };
  }

  // 2. Note targets
  const withMdLc = norm.toLowerCase().endsWith('.md') || norm.toLowerCase().endsWith('.markdown')
    ? norm.toLowerCase()
    : `${norm.toLowerCase()}.md`;
  const noExtLc = norm.toLowerCase().replace(/\.(md|markdown)$/i, '');

  const makeResolved = (entry: FileEntry): ResolvedLink => ({
    rawTarget,
    status: 'resolved',
    resolvedPath: entry.relPath,
    absolutePath: path.join(vaultRoot, entry.relPath),
    kind: 'note',
    candidates: [
      {
        relPath: entry.relPath,
        absolutePath: path.join(vaultRoot, entry.relPath),
        title: entry.title,
        noteType: entry.noteType,
      },
    ],
  });

  // 2a. Relative to source directory
  if (srcDir) {
    const relJoined = toPosix(path.posix.normalize(`${srcDir}/${withMdLc}`)).toLowerCase();
    const relHit = tables.byRelLc.get(relJoined);
    if (relHit) return makeResolved(relHit);
  }

  // 2b. Exact vault-root path
  const exactHit = tables.byRelLc.get(withMdLc);
  if (exactHit) return makeResolved(exactHit);

  // 2c. Path-suffix match when target contains a `/`
  if (noExtLc.includes('/')) {
    const suffix = `/${withMdLc}`;
    const suffixMatches: FileEntry[] = [];
    for (const [relLc, entry] of tables.byRelLc) {
      if (relLc.endsWith(suffix)) suffixMatches.push(entry);
    }
    if (suffixMatches.length === 1) return makeResolved(suffixMatches[0]!);
    if (suffixMatches.length > 1) {
      return {
        rawTarget,
        status: 'ambiguous',
        resolvedPath: null,
        absolutePath: null,
        kind: 'note',
        candidates: suffixMatches.slice(0, 20).map((e) => ({
          relPath: e.relPath,
          absolutePath: path.join(vaultRoot, e.relPath),
          title: e.title,
          noteType: e.noteType,
        })),
      };
    }
  }

  // 2d. Exact stem match (bare filename)
  const stemMatches = tables.byStemLc.get(noExtLc) ?? [];
  if (stemMatches.length === 1) return makeResolved(stemMatches[0]!);
  if (stemMatches.length > 1) {
    // Prefer a match in the same folder if unique
    const sameDir = srcDir ? stemMatches.filter((e) => e.relPath.startsWith(`${srcDir}/`)) : [];
    if (sameDir.length === 1) return makeResolved(sameDir[0]!);
    return {
      rawTarget,
      status: 'ambiguous',
      resolvedPath: null,
      absolutePath: null,
      kind: 'note',
      candidates: stemMatches.slice(0, 20).map((e) => ({
        relPath: e.relPath,
        absolutePath: path.join(vaultRoot, e.relPath),
        title: e.title,
        noteType: e.noteType,
      })),
    };
  }

  // 2e. Frontmatter alias match
  const aliasMatches = tables.byAliasLc.get(noExtLc) ?? [];
  if (aliasMatches.length === 1) return makeResolved(aliasMatches[0]!);
  if (aliasMatches.length > 1) {
    return {
      rawTarget,
      status: 'ambiguous',
      resolvedPath: null,
      absolutePath: null,
      kind: 'note',
      candidates: aliasMatches.slice(0, 20).map((e) => ({
        relPath: e.relPath,
        absolutePath: path.join(vaultRoot, e.relPath),
        title: e.title,
        noteType: e.noteType,
      })),
    };
  }

  return {
    rawTarget,
    status: 'missing',
    resolvedPath: null,
    absolutePath: null,
    kind: 'note',
    candidates: [],
  };
}

export class VaultIndexManager {
  private readonly states = new Map<string, VaultState>();

  constructor(
    private readonly db: SqliteDb,
    private readonly log: Logger = noopLogger,
  ) {}

  dispose(): void {
    for (const state of this.states.values()) {
      if (state.debounceTimer) clearTimeout(state.debounceTimer);
      try {
        state.watcher?.close();
      } catch {
        // ignore close errors
      }
    }
    this.states.clear();
  }

  private getOrCreateState(vaultRoot: string): VaultState {
    const normalized = path.resolve(vaultRoot);
    let state = this.states.get(normalized);
    if (!state) {
      state = {
        syncPromise: null,
        lastSyncedMs: 0,
        dirty: true,
        watcher: null,
        debounceTimer: null,
        lookup: null,
        assetsByRelLc: new Map(),
        assetsByBaseLc: new Map(),
      };
      this.states.set(normalized, state);
      this.attachWatcher(normalized, state);
    }
    return state;
  }

  private attachWatcher(vaultRoot: string, state: VaultState): void {
    try {
      const watcher = watch(vaultRoot, { recursive: true }, (_eventType, filename) => {
        if (!filename) {
          state.dirty = true;
          return;
        }
        const rel = toPosix(String(filename));
        const firstSeg = rel.split('/')[0] ?? '';
        if (SKIP_DIRS.has(firstSeg) || firstSeg.startsWith('.')) return;
        const ext = path.extname(rel).toLowerCase();
        if (!MD_EXTS.has(ext) && !ASSET_EXTS.has(ext)) return;

        state.dirty = true;
        if (state.debounceTimer) clearTimeout(state.debounceTimer);
        state.debounceTimer = setTimeout(() => {
          state.debounceTimer = null;
          void this.ensureIndexed(vaultRoot).catch((err) => {
            this.log.warn(`vault watch sync failed for ${vaultRoot}: ${String(err)}`);
          });
        }, 450);
      });
      watcher.on('error', () => {
        // Silently degrade to stale-check refresh on platforms without recursive watch
        try {
          watcher.close();
        } catch {
          // ignore
        }
        state.watcher = null;
      });
      state.watcher = watcher;
    } catch {
      state.watcher = null;
    }
  }

  async ensureIndexed(vaultRoot: string, force = false): Promise<LookupTables> {
    const normalized = path.resolve(vaultRoot);
    const state = this.getOrCreateState(normalized);
    const now = Date.now();
    const staleWithoutWatcher = !state.watcher && now - state.lastSyncedMs > 15_000;

    if (!force && !state.dirty && !staleWithoutWatcher && state.lookup) {
      return state.lookup;
    }

    if (!state.syncPromise) {
      state.syncPromise = this.syncVault(normalized, state).finally(() => {
        state.syncPromise = null;
      });
    }
    await state.syncPromise;
    if (!state.lookup) {
      state.lookup = this.buildLookupTables(normalized, state);
    }
    return state.lookup;
  }

  private async syncVault(vaultRoot: string, state: VaultState): Promise<void> {
    const t0 = Date.now();
    const { markdownFiles, assetsByRelLc, assetsByBaseLc } = await walkVault(vaultRoot);
    state.assetsByRelLc = assetsByRelLc;
    state.assetsByBaseLc = assetsByBaseLc;

    const existingRows = this.db
      .prepare('SELECT rel_path, mtime_ms, size_bytes FROM vault_files WHERE vault_root = ?')
      .all(vaultRoot) as Array<{ rel_path: string; mtime_ms: number; size_bytes: number }>;

    const existingMap = new Map<string, { mtimeMs: number; sizeBytes: number }>();
    for (const row of existingRows) {
      existingMap.set(row.rel_path, { mtimeMs: row.mtime_ms, sizeBytes: row.size_bytes });
    }

    const diskSet = new Set<string>();
    const changed: Array<{ relPath: string; mtimeMs: number; sizeBytes: number }> = [];
    for (const f of markdownFiles) {
      diskSet.add(f.relPath);
      const prev = existingMap.get(f.relPath);
      if (!prev || Math.abs(prev.mtimeMs - f.mtimeMs) > 0.5 || prev.sizeBytes !== f.sizeBytes) {
        changed.push(f);
      }
    }

    const deleted: string[] = [];
    for (const relPath of existingMap.keys()) {
      if (!diskSet.has(relPath)) deleted.push(relPath);
    }

    // Read & parse changed files in bounded concurrent batches
    const parsedBatch: Array<{
      relPath: string;
      mtimeMs: number;
      sizeBytes: number;
      meta: ReturnType<typeof extractNoteIndexMeta>;
    }> = [];

    const READ_CONCURRENCY = 32;
    for (let i = 0; i < changed.length; i += READ_CONCURRENCY) {
      const slice = changed.slice(i, i + READ_CONCURRENCY);
      const results = await Promise.all(
        slice.map(async (f) => {
          try {
            const raw = await readFile(path.join(vaultRoot, f.relPath), 'utf8');
            return { ...f, meta: extractNoteIndexMeta(raw) };
          } catch {
            return null;
          }
        }),
      );
      for (const item of results) {
        if (item) parsedBatch.push(item);
      }
    }

    if (deleted.length > 0 || parsedBatch.length > 0) {
      const delFile = this.db.prepare('DELETE FROM vault_files WHERE vault_root = ? AND rel_path = ?');
      const delLinks = this.db.prepare('DELETE FROM vault_links WHERE vault_root = ? AND src_path = ?');
      const delHeadings = this.db.prepare('DELETE FROM vault_headings WHERE vault_root = ? AND rel_path = ?');

      const upsertFile = this.db.prepare(`
        INSERT OR REPLACE INTO vault_files
          (vault_root, rel_path, rel_path_lc, stem_lc, mtime_ms, size_bytes, title, note_type, tags_json, aliases_json, excerpt)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const insLink = this.db.prepare(`
        INSERT INTO vault_links
          (vault_root, src_path, raw_target, target_norm, target_path, target_heading, alias, is_embed, line_num, snippet)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const insHeading = this.db.prepare(`
        INSERT INTO vault_headings
          (vault_root, rel_path, depth, text, slug, line_num)
        VALUES (?, ?, ?, ?, ?, ?)
      `);

      runTransaction(this.db, () => {
        for (const rel of deleted) {
          delFile.run(vaultRoot, rel);
          delLinks.run(vaultRoot, rel);
          delHeadings.run(vaultRoot, rel);
        }
        for (const item of parsedBatch) {
          const stem = stemOf(item.relPath);
          const title = item.meta.title || stem;
          upsertFile.run(
            vaultRoot,
            item.relPath,
            item.relPath.toLowerCase(),
            stem.toLowerCase(),
            item.mtimeMs,
            item.sizeBytes,
            title,
            item.meta.noteType,
            JSON.stringify(item.meta.tags),
            JSON.stringify(item.meta.aliases),
            item.meta.excerpt,
          );
          delLinks.run(vaultRoot, item.relPath);
          for (const link of item.meta.links) {
            insLink.run(
              vaultRoot,
              item.relPath,
              link.rawTarget,
              normalizeTargetPath(link.target),
              null,
              link.heading,
              link.alias,
              link.isEmbed ? 1 : 0,
              link.lineNum,
              link.snippet,
            );
          }
          delHeadings.run(vaultRoot, item.relPath);
          for (const h of item.meta.headings) {
            insHeading.run(vaultRoot, item.relPath, h.depth, h.text, h.slug, h.lineNum);
          }
        }
      });

      // Rebuild lookup tables & resolve link target_paths
      state.lookup = this.buildLookupTables(vaultRoot, state);
      this.resolveLinksInDb(vaultRoot, state.lookup, deleted.length > 0 || parsedBatch.some((p) => !existingMap.has(p.relPath)) ? null : parsedBatch.map((p) => p.relPath));

      this.log.info(
        `indexed vault ${path.basename(vaultRoot)}: ${markdownFiles.length} notes (${parsedBatch.length} updated, ${deleted.length} removed) in ${Date.now() - t0}ms`,
      );
    } else if (!state.lookup) {
      state.lookup = this.buildLookupTables(vaultRoot, state);
    }

    state.lastSyncedMs = Date.now();
    state.dirty = false;
  }

  private buildLookupTables(vaultRoot: string, state: VaultState): LookupTables {
    const rows = this.db
      .prepare(
        'SELECT rel_path, rel_path_lc, stem_lc, title, note_type, tags_json, aliases_json, excerpt FROM vault_files WHERE vault_root = ?',
      )
      .all(vaultRoot) as Array<{
      rel_path: string;
      rel_path_lc: string;
      stem_lc: string;
      title: string;
      note_type: string | null;
      tags_json: string;
      aliases_json: string;
      excerpt: string;
    }>;

    const byRelLc = new Map<string, FileEntry>();
    const byStemLc = new Map<string, FileEntry[]>();
    const byAliasLc = new Map<string, FileEntry[]>();
    const allFiles: FileEntry[] = [];

    for (const row of rows) {
      let tags: string[] = [];
      let aliases: string[] = [];
      try {
        tags = JSON.parse(row.tags_json) as string[];
      } catch {
        // ignore
      }
      try {
        aliases = JSON.parse(row.aliases_json) as string[];
      } catch {
        // ignore
      }
      const entry: FileEntry = {
        relPath: row.rel_path,
        relPathLc: row.rel_path_lc,
        stemLc: row.stem_lc,
        title: row.title,
        noteType: row.note_type,
        tags,
        aliases,
        excerpt: row.excerpt,
      };
      allFiles.push(entry);
      byRelLc.set(entry.relPathLc, entry);
      const stemArr = byStemLc.get(entry.stemLc);
      if (stemArr) stemArr.push(entry);
      else byStemLc.set(entry.stemLc, [entry]);

      for (const alias of aliases) {
        const key = alias.trim().toLowerCase();
        if (!key) continue;
        const aliasArr = byAliasLc.get(key);
        if (aliasArr) aliasArr.push(entry);
        else byAliasLc.set(key, [entry]);
      }
    }

    return {
      byRelLc,
      byStemLc,
      byAliasLc,
      allFiles,
      assetsByRelLc: state.assetsByRelLc,
      assetsByBaseLc: state.assetsByBaseLc,
    };
  }

  private resolveLinksInDb(
    vaultRoot: string,
    tables: LookupTables,
    onlySrcPaths: string[] | null,
  ): void {
    const links = onlySrcPaths
      ? onlySrcPaths.flatMap(
          (srcPath) =>
            this.db
              .prepare(
                'SELECT rowid, src_path, raw_target FROM vault_links WHERE vault_root = ? AND src_path = ?',
              )
              .all(vaultRoot, srcPath) as Array<{ rowid: number; src_path: string; raw_target: string }>,
        )
      : (this.db
          .prepare('SELECT rowid, src_path, raw_target FROM vault_links WHERE vault_root = ?')
          .all(vaultRoot) as Array<{ rowid: number; src_path: string; raw_target: string }>);

    const updateStmt = this.db.prepare('UPDATE vault_links SET target_path = ? WHERE rowid = ?');
    runTransaction(this.db, () => {
      for (const link of links) {
        const resolved = resolveWithTables(vaultRoot, link.src_path, link.raw_target, tables);
        updateStmt.run(resolved.status === 'resolved' ? resolved.resolvedPath : null, link.rowid);
      }
    });
  }

  async resolveTargets(
    vaultRoot: string,
    srcRelPath: string,
    targets: string[],
  ): Promise<Record<string, ResolvedLink>> {
    const tables = await this.ensureIndexed(vaultRoot);
    const out: Record<string, ResolvedLink> = {};
    for (const rawTarget of targets) {
      if (rawTarget in out) continue;
      out[rawTarget] = resolveWithTables(path.resolve(vaultRoot), srcRelPath, rawTarget, tables);
    }
    return out;
  }

  async getBacklinks(vaultRoot: string, relPath: string): Promise<Backlink[]> {
    const normalized = path.resolve(vaultRoot);
    await this.ensureIndexed(normalized);

    const rows = this.db
      .prepare(
        `SELECT l.src_path, l.line_num, l.snippet, f.title, f.note_type
         FROM vault_links l
         JOIN vault_files f ON f.vault_root = l.vault_root AND f.rel_path = l.src_path
         WHERE l.vault_root = ? AND l.target_path = ? AND l.src_path != ?
         ORDER BY f.title COLLATE NOCASE ASC, l.line_num ASC
         LIMIT 250`,
      )
      .all(normalized, relPath, relPath) as Array<{
      src_path: string;
      line_num: number;
      snippet: string;
      title: string;
      note_type: string | null;
    }>;

    return rows.map((r) => ({
      srcPath: r.src_path,
      srcAbsolutePath: path.join(normalized, r.src_path),
      srcTitle: r.title,
      srcType: r.note_type,
      lineNum: r.line_num,
      snippet: r.snippet,
    }));
  }

  async getLocalGraph(
    vaultRoot: string,
    relPath: string,
    hops: 1 | 2 = 1,
  ): Promise<{ nodes: GraphNode[]; edges: GraphEdge[] }> {
    const normalized = path.resolve(vaultRoot);
    const tables = await this.ensureIndexed(normalized);

    const nodeHop = new Map<string, number>();
    const edgeSet = new Map<string, GraphEdge>();
    const unresolvedNodes = new Map<string, string>();
    const MAX_LOCAL_NODES = 120;

    nodeHop.set(relPath, 0);

    const outStmt = this.db.prepare(
      `SELECT DISTINCT target_path, target_norm FROM vault_links
       WHERE vault_root = ? AND src_path = ? AND is_embed = 0`,
    );
    const inStmt = this.db.prepare(
      `SELECT DISTINCT src_path FROM vault_links
       WHERE vault_root = ? AND target_path = ? AND is_embed = 0`,
    );

    const expand = (frontier: string[], nextHop: number) => {
      const nextFrontier: string[] = [];
      for (const current of frontier) {
        const outgoing = outStmt.all(normalized, current) as Array<{
          target_path: string | null;
          target_norm: string;
        }>;
        for (const row of outgoing) {
          if (row.target_path) {
            if (row.target_path === current) continue;
            const key = `${current}\0${row.target_path}`;
            if (!edgeSet.has(key)) edgeSet.set(key, { source: current, target: row.target_path });
            if (!nodeHop.has(row.target_path) && nodeHop.size < MAX_LOCAL_NODES) {
              nodeHop.set(row.target_path, nextHop);
              nextFrontier.push(row.target_path);
            }
          } else if (nextHop === 1 && row.target_norm && !isAssetTarget(row.target_norm)) {
            const missingId = `missing:${row.target_norm}`;
            if (!unresolvedNodes.has(missingId) && nodeHop.size + unresolvedNodes.size < MAX_LOCAL_NODES) {
              unresolvedNodes.set(missingId, row.target_norm.split('/').at(-1) ?? row.target_norm);
              edgeSet.set(`${current}\0${missingId}`, { source: current, target: missingId });
            }
          }
        }

        const incoming = inStmt.all(normalized, current) as Array<{ src_path: string }>;
        for (const row of incoming) {
          if (row.src_path === current) continue;
          const key = `${row.src_path}\0${current}`;
          if (!edgeSet.has(key)) edgeSet.set(key, { source: row.src_path, target: current });
          if (!nodeHop.has(row.src_path) && nodeHop.size < MAX_LOCAL_NODES) {
            nodeHop.set(row.src_path, nextHop);
            nextFrontier.push(row.src_path);
          }
        }
      }
      return nextFrontier;
    };

    const hop1 = expand([relPath], 1);
    if (hops === 2 && hop1.length > 0 && nodeHop.size < MAX_LOCAL_NODES) {
      expand(hop1.slice(0, 40), 2);
    }

    // Keep edges where both endpoints are in our local node set
    const validIds = new Set<string>([...nodeHop.keys(), ...unresolvedNodes.keys()]);
    const edges = [...edgeSet.values()].filter((e) => validIds.has(e.source) && validIds.has(e.target));

    const degree = new Map<string, number>();
    for (const e of edges) {
      degree.set(e.source, (degree.get(e.source) ?? 0) + 1);
      degree.set(e.target, (degree.get(e.target) ?? 0) + 1);
    }

    const nodes: GraphNode[] = [];
    for (const [id, hop] of nodeHop) {
      const entry = tables.byRelLc.get(id.toLowerCase());
      nodes.push({
        id,
        label: entry?.title ?? stemOf(id),
        relPath: id,
        absolutePath: path.join(normalized, id),
        noteType: entry?.noteType ?? null,
        degree: degree.get(id) ?? 0,
        hop,
        exists: Boolean(entry),
      });
    }
    for (const [id, label] of unresolvedNodes) {
      nodes.push({
        id,
        label,
        relPath: null,
        absolutePath: null,
        noteType: 'unresolved',
        degree: degree.get(id) ?? 1,
        hop: 1,
        exists: false,
      });
    }

    return { nodes, edges };
  }

  async searchNotes(
    vaultRoot: string,
    query: string,
    options: { noteType?: string | null; tag?: string | null; limit?: number } = {},
  ): Promise<{ hits: SearchHit[]; totalIndexed: number }> {
    const normalized = path.resolve(vaultRoot);
    const tables = await this.ensureIndexed(normalized);
    const limit = options.limit ?? 40;
    const tokens = query
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    const wantedType = options.noteType?.trim().toLowerCase() || null;
    const wantedTag = options.tag?.trim().toLowerCase().replace(/^#/, '') || null;

    const scored: Array<{ score: number; entry: FileEntry }> = [];
    for (const entry of tables.allFiles) {
      if (wantedType) {
        const entryType = (entry.noteType ?? 'untyped').toLowerCase();
        if (entryType !== wantedType) continue;
      }
      if (wantedTag && !entry.tags.some((t) => t.toLowerCase() === wantedTag || t.toLowerCase().startsWith(`${wantedTag}/`))) {
        continue;
      }

      if (tokens.length === 0) {
        // Default ordering: curated notes (synthesis/entity) before sources/raw
        const baseScore =
          entry.noteType === 'synthesis'
            ? 40
            : entry.noteType === 'entity'
              ? 30
              : entry.noteType === 'source'
                ? 15
                : entry.relPath.startsWith('raw/')
                  ? 1
                  : 20;
        scored.push({ score: baseScore, entry });
        continue;
      }

      const titleLc = entry.title.toLowerCase();
      const aliasesLc = entry.aliases.map((a) => a.toLowerCase());
      const tagsLc = entry.tags.map((t) => t.toLowerCase());
      const excerptLc = entry.excerpt.toLowerCase();

      let totalScore = 0;
      let allMatched = true;
      for (const tok of tokens) {
        if (titleLc === tok || entry.stemLc === tok) {
          totalScore += 120;
        } else if (titleLc.startsWith(tok) || entry.stemLc.startsWith(tok)) {
          totalScore += 80;
        } else if (titleLc.includes(tok)) {
          totalScore += 55;
        } else if (aliasesLc.some((a) => a.includes(tok))) {
          totalScore += 50;
        } else if (entry.relPathLc.includes(tok)) {
          totalScore += 35;
        } else if (tagsLc.some((t) => t.includes(tok))) {
          totalScore += 30;
        } else if (excerptLc.includes(tok)) {
          totalScore += 15;
        } else {
          allMatched = false;
          break;
        }
      }
      if (allMatched) {
        if (entry.noteType === 'synthesis') totalScore += 10;
        else if (entry.noteType === 'entity') totalScore += 8;
        scored.push({ score: totalScore, entry });
      }
    }

    scored.sort((a, b) => b.score - a.score || a.entry.title.localeCompare(b.entry.title));
    return {
      hits: scored.slice(0, limit).map(({ entry }) => ({
        relPath: entry.relPath,
        absolutePath: path.join(normalized, entry.relPath),
        title: entry.title,
        noteType: entry.noteType,
        tags: entry.tags,
        excerpt: entry.excerpt,
      })),
      totalIndexed: tables.allFiles.length,
    };
  }

  async getVaultGraph(
    vaultRoot: string,
    hostId: string,
    options: {
      mode: 'notes' | 'linked' | 'all';
      types?: string[];
      tag?: string | null;
      query?: string;
      maxNodes?: number;
    },
  ): Promise<{
    vaultRoot: string;
    vaultName: string;
    hostId: string;
    nodes: GraphNode[];
    edges: GraphEdge[];
    totalNotes: number;
    totalLinked: number;
    truncated: boolean;
    typeCounts: Record<string, number>;
    topTags: Array<{ tag: string; count: number }>;
  }> {
    const normalized = path.resolve(vaultRoot);
    const tables = await this.ensureIndexed(normalized);
    const maxNodes = options.maxNodes ?? 1800;

    // Collect vault-wide type and tag stats
    const typeCounts: Record<string, number> = {};
    const tagCounts = new Map<string, number>();
    let hasTypedNotes = false;

    for (const entry of tables.allFiles) {
      const t = entry.noteType ?? (entry.relPath.startsWith('raw/') ? 'raw' : 'untyped');
      typeCounts[t] = (typeCounts[t] ?? 0) + 1;
      if (entry.noteType) hasTypedNotes = true;
      for (const tag of entry.tags) {
        tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
      }
    }

    const topTags = [...tagCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 32)
      .map(([tag, count]) => ({ tag, count }));

    // Fetch all resolved note-to-note edges
    const rawEdges = this.db
      .prepare(
        `SELECT DISTINCT src_path, target_path
         FROM vault_links
         WHERE vault_root = ? AND target_path IS NOT NULL AND is_embed = 0 AND src_path != target_path`,
      )
      .all(normalized) as Array<{ src_path: string; target_path: string }>;

    const degreeAll = new Map<string, number>();
    for (const e of rawEdges) {
      degreeAll.set(e.src_path, (degreeAll.get(e.src_path) ?? 0) + 1);
      degreeAll.set(e.target_path, (degreeAll.get(e.target_path) ?? 0) + 1);
    }

    const wantedTypes = options.types && options.types.length > 0 ? new Set(options.types) : null;
    const wantedTag = options.tag?.trim().toLowerCase().replace(/^#/, '') || null;
    const queryTokens = (options.query ?? '')
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);

    const effectiveMode = options.mode === 'notes' && !hasTypedNotes ? 'linked' : options.mode;

    const filtered: FileEntry[] = [];
    for (const entry of tables.allFiles) {
      const deg = degreeAll.get(entry.relPath) ?? 0;
      const inferredType = entry.noteType ?? (entry.relPath.startsWith('raw/') ? 'raw' : 'untyped');

      if (wantedTypes) {
        if (!wantedTypes.has(inferredType)) continue;
      } else if (effectiveMode === 'notes') {
        if (inferredType === 'source' || inferredType === 'raw') continue;
        if (deg === 0 && !entry.noteType) continue;
      } else if (effectiveMode === 'linked') {
        if (deg === 0) continue;
      }

      if (wantedTag && !entry.tags.some((t) => t.toLowerCase() === wantedTag || t.toLowerCase().startsWith(`${wantedTag}/`))) {
        continue;
      }
      if (queryTokens.length > 0) {
        const hay = `${entry.title} ${entry.relPath} ${entry.tags.join(' ')}`.toLowerCase();
        if (!queryTokens.every((tok) => hay.includes(tok))) continue;
      }
      filtered.push(entry);
    }

    // Prioritize highest-degree notes when truncating
    filtered.sort(
      (a, b) =>
        (degreeAll.get(b.relPath) ?? 0) - (degreeAll.get(a.relPath) ?? 0) ||
        a.title.localeCompare(b.title),
    );
    const truncated = filtered.length > maxNodes;
    const selected = filtered.slice(0, maxNodes);
    const selectedSet = new Set(selected.map((e) => e.relPath));

    const edges: GraphEdge[] = [];
    const localDegree = new Map<string, number>();
    for (const e of rawEdges) {
      if (selectedSet.has(e.src_path) && selectedSet.has(e.target_path)) {
        edges.push({ source: e.src_path, target: e.target_path });
        localDegree.set(e.src_path, (localDegree.get(e.src_path) ?? 0) + 1);
        localDegree.set(e.target_path, (localDegree.get(e.target_path) ?? 0) + 1);
      }
    }

    const nodes: GraphNode[] = selected.map((entry) => ({
      id: entry.relPath,
      label: entry.title,
      relPath: entry.relPath,
      absolutePath: path.join(normalized, entry.relPath),
      noteType: entry.noteType ?? (entry.relPath.startsWith('raw/') ? 'raw' : null),
      degree: localDegree.get(entry.relPath) ?? 0,
      hop: 0,
      exists: true,
    }));

    return {
      vaultRoot: normalized,
      vaultName: path.basename(normalized),
      hostId,
      nodes,
      edges,
      totalNotes: tables.allFiles.length,
      totalLinked: degreeAll.size,
      truncated,
      typeCounts,
      topTags,
    };
  }

  getNoteCount(vaultRoot: string): number {
    const normalized = path.resolve(vaultRoot);
    const row = this.db
      .prepare('SELECT COUNT(*) AS count FROM vault_files WHERE vault_root = ?')
      .get(normalized) as { count: number } | undefined;
    return row?.count ?? 0;
  }
}
