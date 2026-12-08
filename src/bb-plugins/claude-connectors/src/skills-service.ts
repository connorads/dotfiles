import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import type { FetchLike } from './mcp.ts';
import type { ProfileLocation } from './profile.ts';
import { UserFacingError } from './service.ts';
import {
  decodeTextFile, extractPluginArchive, extractStandaloneArchive, resolveSkillFilePath,
  resolveSkillQuery, type SkillSummary,
} from './skill-format.ts';
import {
  downloadPluginZip, downloadSkillZip, listCustomSkills, listOrgMarketplaces, listOrgPlugins,
} from './skills-api.ts';
import type { BundleUpsert, SkillCache } from './skills-cache.ts';
import { PLUGINS_SCOPE, type Token } from './token.ts';
import { parseZip } from './zip.ts';

const SYNC_TTL_MS = 10 * 60_000;
const DOWNLOAD_CONCURRENCY = 4;

const claudeJsonSchema = z.object({
  oauthAccount: z.object({ organizationUuid: z.string().min(1) }).passthrough().optional(),
}).passthrough();

/** Reads the profile's organisation UUID from `.claude.json`, falling back to synced bucket dirs. */
export async function readProfileOrgUuid(location: ProfileLocation): Promise<string> {
  const claudeJsonPath = location.kind === 'default'
    ? join(location.homeDir, '.claude.json')
    : join(location.configDir, '.claude.json');
  const stateDir = location.kind === 'default' ? location.stateDir : location.configDir;
  try {
    const raw = await readFile(claudeJsonPath, 'utf8');
    const parsed = claudeJsonSchema.safeParse(JSON.parse(raw));
    if (parsed.success && parsed.data.oauthAccount?.organizationUuid) {
      return parsed.data.oauthAccount.organizationUuid;
    }
  } catch { /* fall through to bucket discovery */ }

  for (const sub of ['plugins/synced', 'skills/synced']) {
    try {
      const entries = await readdir(join(stateDir, sub), { withFileTypes: true });
      const bucket = entries.find(d => d.isDirectory() && !d.name.startsWith('.') && d.name.includes('_'));
      if (bucket) return bucket.name.split('_', 1)[0]!;
    } catch { /* try next */ }
  }
  throw new UserFacingError(`Could not find an organisation ID for profile at "${stateDir}". Sign in to Claude Code in that profile first.`);
}

async function mapBounded<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await fn(items[idx]!);
    }
  });
  await Promise.all(workers);
  return results;
}

export interface SkillsServiceDeps {
  readonly tokenInfo: (profile: string, force?: boolean) => Promise<Token>;
  readonly authed: <T>(profile: string, run: () => Promise<T>) => Promise<T>;
  readonly readOrgUuid: (profile: string) => Promise<string>;
  readonly fetch: FetchLike;
  readonly cache: SkillCache;
  readonly now: () => number;
  readonly ttlMs?: number;
}

export interface SkillReadOutput {
  readonly profile: string;
  readonly skill: string;
  readonly skillDir: string;
  readonly file: string;
  readonly content?: string;
  readonly binary?: true;
  readonly size: number;
  readonly files?: readonly string[];
}

export class SkillsService {
  readonly #deps: SkillsServiceDeps;
  readonly #ttlMs: number;
  readonly #syncing = new Map<string, Promise<SkillSummary[]>>();

  constructor(deps: SkillsServiceDeps) {
    this.#deps = deps;
    this.#ttlMs = deps.ttlMs ?? SYNC_TTL_MS;
  }

  /** Synchronous read from the local metadata cache for `bb.agents.configure`. */
  cachedSummaries(profile: string): SkillSummary[] {
    return this.#deps.cache.listSummaries(profile);
  }

  lastSyncedAt(profile: string): number | null {
    return this.#deps.cache.lastSyncedAt(profile);
  }

  /** Syncs a profile's org plugins and custom skills into the cache (TTL + single-flight). */
  async sync(profile: string, { force = false, signal }: { force?: boolean; signal?: AbortSignal } = {}): Promise<SkillSummary[]> {
    const syncedAt = this.#deps.cache.lastSyncedAt(profile);
    if (!force && syncedAt !== null && this.#deps.now() - syncedAt < this.#ttlMs) {
      return this.#deps.cache.listSummaries(profile);
    }

    let pending = this.#syncing.get(profile);
    if (!pending) {
      pending = this.#runSync(profile, signal).finally(() => {
        if (this.#syncing.get(profile) === pending) this.#syncing.delete(profile);
      });
      this.#syncing.set(profile, pending);
    }
    return pending;
  }

  async #runSync(profile: string, signal?: AbortSignal): Promise<SkillSummary[]> {
    const orgUuid = await this.#deps.readOrgUuid(profile);
    const existing = this.#deps.cache.bundleVersions(profile);

    const { plugins, customSkills } = await this.#deps.authed(profile, async () => {
      const tok = await this.#deps.tokenInfo(profile);
      if (!tok.scopes.includes(PLUGINS_SCOPE)) {
        throw new UserFacingError(`Profile "${profile}" login lacks the ${PLUGINS_SCOPE} scope needed for org skills. Refresh its Claude Code login.`);
      }
      const api = { fetchFn: this.#deps.fetch, token: tok.accessToken, orgUuid, signal };
      const orgMarketplaces = await listOrgMarketplaces(api);
      const [pluginsList, skillsList] = await Promise.all([
        listOrgPlugins(api, orgMarketplaces),
        listCustomSkills(api),
      ]);
      return { plugins: pluginsList, customSkills: skillsList };
    });

    type Task =
      | { kind: 'plugin'; bundleKey: string; version: string; plugin: typeof plugins[number] }
      | { kind: 'skill'; bundleKey: string; version: string; skill: typeof customSkills[number] };

    const activeKeys = new Set<string>();
    const toFetch: Task[] = [];

    for (const plugin of plugins) {
      const bundleKey = `plugin:${plugin.id}`;
      activeKeys.add(bundleKey);
      if (existing.get(bundleKey) !== plugin.version) {
        toFetch.push({ kind: 'plugin', bundleKey, version: plugin.version, plugin });
      }
    }
    for (const skill of customSkills) {
      const bundleKey = `skill:${skill.id}`;
      activeKeys.add(bundleKey);
      if (existing.get(bundleKey) !== skill.updatedAt) {
        toFetch.push({ kind: 'skill', bundleKey, version: skill.updatedAt, skill });
      }
    }

    const upserts = await mapBounded(toFetch, DOWNLOAD_CONCURRENCY, async (task): Promise<BundleUpsert> => {
      const zipBytes = await this.#deps.authed(profile, async () => {
        const tok = await this.#deps.tokenInfo(profile);
        const api = { fetchFn: this.#deps.fetch, token: tok.accessToken, orgUuid, signal };
        return task.kind === 'plugin'
          ? downloadPluginZip(api, task.plugin.id, task.plugin.version)
          : downloadSkillZip(api, task.skill.id);
      });
      const entries = parseZip(zipBytes, { skipOversizeEntries: true });
      if (task.kind === 'plugin') {
        const extracted = extractPluginArchive(entries, {
          pluginId: task.plugin.id,
          pluginName: task.plugin.name,
          marketplace: task.plugin.marketplace,
          version: task.plugin.version,
        });
        return {
          bundleKey: task.bundleKey,
          kind: 'org-plugin',
          dirName: task.plugin.name,
          version: task.version,
          bundleFiles: extracted.bundleFiles,
          skills: extracted.skills,
        };
      }
      const extracted = extractStandaloneArchive(entries, {
        skillId: task.skill.id,
        name: task.skill.name,
        description: task.skill.description,
        updatedAt: task.skill.updatedAt,
      });
      return {
        bundleKey: task.bundleKey,
        kind: 'custom-skill',
        dirName: task.skill.name,
        version: task.version,
        bundleFiles: extracted.bundleFiles,
        skills: extracted.skills,
      };
    });

    const removeBundleKeys = [...existing.keys()].filter(key => !activeKeys.has(key));
    this.#deps.cache.applySync(profile, { syncedAt: this.#deps.now(), upserts, removeBundleKeys });
    return this.#deps.cache.listSummaries(profile);
  }

  async list(profile: string, { refresh = false, signal }: { refresh?: boolean; signal?: AbortSignal } = {}): Promise<{
    readonly profile: string;
    readonly skills: SkillSummary[];
    readonly syncedAt: number | null;
  }> {
    const skills = await this.sync(profile, { force: refresh, signal });
    return { profile, skills, syncedAt: this.#deps.cache.lastSyncedAt(profile) };
  }

  async read(
    profile: string,
    skillQuery: string,
    file?: string,
    { signal }: { signal?: AbortSignal } = {},
  ): Promise<SkillReadOutput> {
    let summaries = this.#deps.cache.listSummaries(profile);
    if (this.#deps.cache.lastSyncedAt(profile) === null) {
      summaries = await this.sync(profile, { signal });
    }
    let found = resolveSkillQuery(summaries, skillQuery);
    if (!found.ok && found.reason === 'not-found') {
      summaries = await this.sync(profile, { signal });
      found = resolveSkillQuery(summaries, skillQuery);
    }
    if (!found.ok) {
      if (found.reason === 'ambiguous') {
        throw new UserFacingError(`Skill "${skillQuery}" is ambiguous. Specify one of: ${found.matches.join(', ')}.`);
      }
      const available = summaries.map(s => s.id).join(', ') || 'none';
      throw new UserFacingError(`No org skill "${skillQuery}" in profile "${profile}". Available: ${available}.`);
    }

    // Org plugin skills may reference sibling skills via `../<sibling>/...` inside the same plugin's skills/ dir.
    const jailRoot = found.skill.origin.kind === 'org-plugin'
      ? dirname(found.skill.skillDir)
      : found.skill.skillDir;

    let resolvedPath: { readonly absolutePath: string; readonly displayPath: string };
    try {
      resolvedPath = resolveSkillFilePath(found.skill.skillDir, file, { jailRoot });
    } catch (error) {
      throw new UserFacingError(error instanceof Error ? error.message : String(error));
    }

    const entry = this.#deps.cache.readFile(resolvedPath.absolutePath, jailRoot);
    if (!entry) {
      throw new UserFacingError(
        `Skill "${found.skill.id}" has no file "${resolvedPath.displayPath}". Available files: ${found.skill.files.join(', ') || 'none'}.`,
      );
    }

    const text = decodeTextFile(entry.content);
    const siblingFiles = resolvedPath.displayPath === 'SKILL.md' ? found.skill.files : undefined;
    if (text === null) {
      return {
        profile,
        skill: found.skill.id,
        skillDir: found.skill.skillDir,
        file: resolvedPath.displayPath,
        binary: true,
        size: entry.size,
        ...(siblingFiles ? { files: siblingFiles } : {}),
      };
    }
    return {
      profile,
      skill: found.skill.id,
      skillDir: found.skill.skillDir,
      file: resolvedPath.displayPath,
      content: text,
      size: entry.size,
      ...(siblingFiles ? { files: siblingFiles } : {}),
    };
  }
}
