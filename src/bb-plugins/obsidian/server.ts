import { readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { rpcContract } from './contracts.ts';
import { extractSectionMarkdown } from './src/markdown/parse.ts';
import {
  findVaultRoot,
  VAULT_INDEX_MIGRATIONS,
  VaultIndexManager,
  type SqliteDb,
} from './src/vault/index.ts';

function expandHome(inputPath: string): string {
  if (inputPath === '~') return os.homedir();
  if (inputPath.startsWith('~/')) return path.join(os.homedir(), inputPath.slice(2));
  return inputPath;
}

function isConfinedPath(rootPath: string, candidatePath: string): boolean {
  const root = path.resolve(rootPath);
  const resolved = path.resolve(candidatePath);
  return resolved === root || resolved.startsWith(`${root}${path.sep}`);
}

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    extraVaultPaths: {
      type: 'string',
      label: 'Additional vault paths',
      description: 'Optional extra Obsidian vault directories (one per line) in addition to auto-discovered BB projects.',
      experimental_multiline: true,
      default: '',
    },
    showPropertiesDefault: {
      type: 'boolean',
      label: 'Show YAML properties by default',
      default: true,
    },
    showLocalGraphDefault: {
      type: 'boolean',
      label: 'Expand local graph by default',
      default: false,
    },
  });

  const db = bb.storage.database();
  bb.storage.migrate(db, VAULT_INDEX_MIGRATIONS);

  const manager = new VaultIndexManager(db as unknown as SqliteDb, bb.log);
  const previewCache = new Map<string, { baseUrl: string; expiresAt: number }>();

  let cachedPrimaryHostId: string | null = null;
  async function getPrimaryHostId(): Promise<string | null> {
    if (cachedPrimaryHostId) return cachedPrimaryHostId;
    try {
      const cfg = await bb.sdk.system.config();
      cachedPrimaryHostId = cfg.primaryHostId ?? null;
    } catch {
      cachedPrimaryHostId = null;
    }
    return cachedPrimaryHostId;
  }

  async function rememberVaultRoot(vaultRoot: string): Promise<void> {
    const normalized = path.resolve(vaultRoot);
    try {
      const existing = (await bb.storage.kv.get<string[]>('knownVaults')) ?? [];
      if (!existing.includes(normalized)) {
        await bb.storage.kv.set('knownVaults', [...existing, normalized].slice(-30));
      }
    } catch {
      // ignore kv write failure
    }
  }

  async function getPreviewBaseUrl(hostId: string, vaultRoot: string): Promise<string | null> {
    const normalized = path.resolve(vaultRoot);
    const key = `${hostId}\0${normalized}`;
    const now = Date.now();
    const cached = previewCache.get(key);
    if (cached && cached.expiresAt > now + 60_000) return cached.baseUrl;
    try {
      const created = await bb.sdk.files.createPreview({
        hostId,
        rootPath: normalized,
        ttlMs: 30 * 60_000,
      });
      previewCache.set(key, { baseUrl: created.baseUrl, expiresAt: now + 28 * 60_000 });
      return created.baseUrl;
    } catch (err) {
      bb.log.warn(`createPreview failed for ${normalized}: ${String(err)}`);
      return null;
    }
  }

  bb.rpc.register(rpcContract, {
    async resolveVaultContext({ source, path: filePath }) {
      const primaryHostId = await getPrimaryHostId();
      let hostId: string | null = source.experimental_hostId ?? null;
      let workspaceRoot: string | null = null;
      let documentPath: string | null = null;

      if (source.kind === 'workspace' && source.environmentId) {
        try {
          const env = await bb.sdk.environments.get({ environmentId: source.environmentId });
          hostId = env.hostId;
          workspaceRoot = env.path ?? null;
          if (workspaceRoot) {
            documentPath = path.isAbsolute(filePath)
              ? path.resolve(filePath)
              : path.resolve(workspaceRoot, filePath);
          }
        } catch {
          // environment unavailable
        }
      } else if (source.kind === 'host') {
        hostId = source.experimental_hostId ?? primaryHostId;
        if (path.isAbsolute(filePath)) {
          documentPath = path.resolve(filePath);
        }
      } else if (source.kind === 'thread-storage') {
        return {
          hostId: primaryHostId,
          workspaceRoot: null,
          documentPath: null,
          vaultRoot: null,
          vaultName: null,
          relPath: null,
          isLocalHost: true,
        };
      }

      const isLocalHost = Boolean(primaryHostId && hostId === primaryHostId);
      let vaultRoot: string | null = null;
      let relPath: string | null = null;

      if (isLocalHost && documentPath) {
        vaultRoot = await findVaultRoot(documentPath);
        if (vaultRoot && isConfinedPath(vaultRoot, documentPath)) {
          relPath = path.relative(vaultRoot, documentPath).split(path.sep).join('/');
          void rememberVaultRoot(vaultRoot);
        } else {
          vaultRoot = null;
        }
      }

      return {
        hostId,
        workspaceRoot,
        documentPath,
        vaultRoot,
        vaultName: vaultRoot ? path.basename(vaultRoot) : null,
        relPath,
        isLocalHost,
      };
    },

    async inspectNote({ vaultRoot, relPath, targets, localGraphHops }) {
      const normalized = path.resolve(vaultRoot);
      const primaryHostId = (await getPrimaryHostId()) ?? 'local';
      await rememberVaultRoot(normalized);

      const [resolutions, backlinks, localGraph, previewBaseUrl] = await Promise.all([
        manager.resolveTargets(normalized, relPath, targets),
        manager.getBacklinks(normalized, relPath),
        manager.getLocalGraph(normalized, relPath, localGraphHops === 2 ? 2 : 1),
        getPreviewBaseUrl(primaryHostId, normalized),
      ]);

      return {
        vaultRoot: normalized,
        vaultName: path.basename(normalized),
        hostId: primaryHostId,
        previewBaseUrl,
        resolutions,
        backlinks,
        localGraph,
        noteCount: manager.getNoteCount(normalized),
      };
    },

    async hoverPreview({ vaultRoot, relPath, heading, maxChars }) {
      const normalized = path.resolve(vaultRoot);
      const absPath = path.resolve(normalized, relPath);
      if (!isConfinedPath(normalized, absPath)) {
        return {
          found: false,
          title: relPath,
          relPath,
          absolutePath: absPath,
          noteType: null,
          tags: [],
          markdown: '',
          truncated: false,
        };
      }

      const tables = await manager.ensureIndexed(normalized);
      const entry = tables.byRelLc.get(relPath.toLowerCase());
      try {
        const raw = await readFile(absPath, 'utf8');
        const extracted = extractSectionMarkdown(raw, heading, maxChars);
        return {
          found: true,
          title: entry?.title ?? path.basename(relPath, path.extname(relPath)),
          relPath: entry?.relPath ?? relPath,
          absolutePath: absPath,
          noteType: entry?.noteType ?? null,
          tags: entry?.tags ?? [],
          markdown: extracted.markdown,
          truncated: extracted.truncated,
        };
      } catch {
        return {
          found: false,
          title: entry?.title ?? relPath,
          relPath,
          absolutePath: absPath,
          noteType: entry?.noteType ?? null,
          tags: entry?.tags ?? [],
          markdown: '',
          truncated: false,
        };
      }
    },

    async searchVault({ vaultRoot, query, noteType, tag, limit }) {
      const normalized = path.resolve(vaultRoot);
      return manager.searchNotes(normalized, query, {
        noteType: noteType ?? null,
        tag: tag ?? null,
        limit,
      });
    },

    async getVaultGraph({ vaultRoot, mode, types, tag, query, maxNodes }) {
      const normalized = path.resolve(vaultRoot);
      const primaryHostId = (await getPrimaryHostId()) ?? 'local';
      await rememberVaultRoot(normalized);
      return manager.getVaultGraph(normalized, primaryHostId, {
        mode,
        types,
        tag: tag ?? null,
        query,
        maxNodes,
      });
    },

    async listVaults() {
      const primaryHostId = (await getPrimaryHostId()) ?? 'local';
      const candidateDirs = new Set<string>();

      // 1. User-configured extra vault paths
      const cfg = await settings.get();
      for (const line of cfg.extraVaultPaths.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) candidateDirs.add(path.resolve(expandHome(trimmed)));
      }

      // 2. Previously visited vault roots
      try {
        const known = (await bb.storage.kv.get<string[]>('knownVaults')) ?? [];
        for (const p of known) candidateDirs.add(path.resolve(p));
      } catch {
        // ignore
      }

      // 3. Auto-discover from BB environments & project paths on the primary host
      try {
        const envs = await bb.sdk.environments.list({ hostId: primaryHostId, limit: 200 });
        for (const env of envs) {
          if (env.path) candidateDirs.add(path.resolve(env.path));
        }
      } catch {
        // ignore
      }

      try {
        const projects = await bb.sdk.projects.list({ includePersonal: true });
        for (const proj of projects) {
          const maybeSources = (proj as { sources?: Array<{ hostId?: string; path?: string }> }).sources;
          if (!Array.isArray(maybeSources)) continue;
          for (const src of maybeSources) {
            if (src.path && (!src.hostId || src.hostId === primaryHostId)) {
              candidateDirs.add(path.resolve(src.path));
            }
          }
        }
      } catch {
        // ignore
      }

      const discoveredRoots = new Set<string>();
      for (const dir of candidateDirs) {
        const root = await findVaultRoot(dir);
        if (root) discoveredRoots.add(root);
      }

      const vaults: Array<{
        vaultRoot: string;
        vaultName: string;
        hostId: string;
        noteCount: number;
      }> = [];

      for (const root of [...discoveredRoots].sort()) {
        await manager.ensureIndexed(root);
        vaults.push({
          vaultRoot: root,
          vaultName: path.basename(root),
          hostId: primaryHostId,
          noteCount: manager.getNoteCount(root),
        });
      }

      return { vaults };
    },

    async pathExists({ hostId, path: candidatePath }) {
      const primaryHostId = await getPrimaryHostId();
      if (!primaryHostId || hostId !== primaryHostId) {
        return { exists: false };
      }
      try {
        const info = await stat(candidatePath);
        return { exists: info.isFile() };
      } catch {
        return { exists: false };
      }
    },
  });

  bb.onDispose(() => {
    manager.dispose();
    previewCache.clear();
  });
}
