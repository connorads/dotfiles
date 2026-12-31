import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { HttpError, type FetchLike } from './mcp.ts';
import type { ProfileLocation } from './profile.ts';
import { UserFacingError } from './service.ts';
import {
  decodeTextFile, extractPluginArchive, extractStandaloneArchive, filterOrgCatalog,
  parseOrgPluginRef, parseStandaloneSkillRef, resolveBundleFilePath, resolveSkillFilePath,
  resolveSkillQuery, summarizePluginBundle, type ExtractedBundle, type PluginComponentsSummary,
  type PluginManifestSummary, type SkillSummary,
} from './skill-format.ts';
import {
  downloadPluginZip, downloadSkillZip, getOrgPluginDetail, listCustomSkills,
  listOrgMarketplaceDetails, listOrgMarketplaces, listOrgPluginCatalog, listOrgPlugins,
  searchOrgSkills, type OrgApiContext, type RemoteCustomSkill, type RemoteOrgMarketplace,
  type RemoteOrgPlugin,
} from './skills-api.ts';
import type { BundleUpsert, SkillCache } from './skills-cache.ts';
import { PLUGINS_SCOPE, type Token } from './token.ts';
import { parseZip } from './zip.ts';

const SYNC_TTL_MS = 10 * 60_000;
const CATALOG_TTL_MS = 5 * 60_000;
const CATALOG_DETAIL_MAX_ENTRIES = 64;
const CATALOG_SEARCHED_MAX_ENTRIES = 200;
const INSPECT_TTL_MS = 10 * 60_000;
const INSPECT_MAX_ENTRIES = 8;
const INSPECT_MAX_BYTES = 32 * 1024 * 1024;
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
  readonly catalogTtlMs?: number;
  readonly inspectTtlMs?: number;
  readonly inspectMaxEntries?: number;
  readonly inspectMaxBytes?: number;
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

export interface OrgCatalogOutput {
  readonly profile: string;
  readonly fetchedAt: number;
  readonly query?: string;
  readonly truncated?: boolean;
  readonly plugins: readonly RemoteOrgPlugin[];
  readonly standaloneSkills: readonly RemoteCustomSkill[];
}

export interface InspectedPluginSkill {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly disableModelInvocation: boolean;
  readonly files: readonly string[];
}

export interface InspectedOrgPluginOutput {
  readonly profile: string;
  readonly plugin: {
    readonly id: string;
    readonly name: string;
    readonly version: string;
    readonly marketplace: string;
    readonly marketplaceKind?: string;
    readonly presentsAs?: string;
    readonly enabled: boolean;
    readonly description: string;
    readonly manifest?: PluginManifestSummary;
    readonly skills: readonly InspectedPluginSkill[];
    readonly components: PluginComponentsSummary;
    readonly files: readonly string[];
  };
}

export interface OrgPluginReadOutput {
  readonly profile: string;
  readonly plugin: {
    readonly id: string;
    readonly name: string;
    readonly version: string;
    readonly marketplace: string;
    readonly enabled: boolean;
  };
  readonly skill?: string;
  readonly enabled: boolean;
  readonly disableModelInvocation?: boolean;
  readonly file: string;
  readonly content?: string;
  readonly binary?: true;
  readonly size: number;
  readonly files?: readonly string[];
}

export interface InspectedStandaloneSkillOutput {
  readonly profile: string;
  readonly skill: {
    readonly id: string;
    readonly name: string;
    readonly description: string;
    readonly updatedAt: string;
    readonly enabled: boolean;
    readonly disableModelInvocation: boolean;
    readonly files: readonly string[];
  };
}

export interface StandaloneSkillReadOutput {
  readonly profile: string;
  readonly skill: string;
  readonly skillId: string;
  readonly enabled: boolean;
  readonly disableModelInvocation: boolean;
  readonly file: string;
  readonly content?: string;
  readonly binary?: true;
  readonly size: number;
  readonly files?: readonly string[];
}

interface CatalogCacheEntry {
  readonly at: number;
  readonly orgMarketplaces: readonly RemoteOrgMarketplace[];
  readonly plugins: readonly RemoteOrgPlugin[];
  readonly detailById: Map<string, RemoteOrgPlugin>;
  readonly customSkills: readonly RemoteCustomSkill[];
  readonly searchedSkills: Map<string, RemoteCustomSkill>;
  readonly pluginsTruncated: boolean;
}

interface InspectCacheEntry {
  readonly at: number;
  readonly byteSize: number;
  readonly bundle: ExtractedBundle;
}

function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
  if (map.has(key)) map.delete(key);
  while (map.size >= maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  map.set(key, value);
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return error instanceof Error && error.name === 'AbortError';
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value); },
      error => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

function bundleByteSize(bundle: ExtractedBundle): number {
  let total = 0;
  for (const bytes of bundle.bundleFiles.values()) total += bytes.byteLength;
  return total;
}

export class SkillsService {
  readonly #deps: SkillsServiceDeps;
  readonly #ttlMs: number;
  readonly #catalogTtlMs: number;
  readonly #inspectTtlMs: number;
  readonly #inspectMaxEntries: number;
  readonly #inspectMaxBytes: number;
  readonly #syncing = new Map<string, Promise<SkillSummary[]>>();
  readonly #catalogCache = new Map<string, CatalogCacheEntry>();
  readonly #catalogFetching = new Map<string, Promise<CatalogCacheEntry>>();
  readonly #knownSkillNames = new Map<string, Map<string, string>>();
  readonly #inspectCache = new Map<string, InspectCacheEntry>();
  #inspectTotalBytes = 0;

  constructor(deps: SkillsServiceDeps) {
    this.#deps = deps;
    this.#ttlMs = deps.ttlMs ?? SYNC_TTL_MS;
    this.#catalogTtlMs = deps.catalogTtlMs ?? CATALOG_TTL_MS;
    this.#inspectTtlMs = deps.inspectTtlMs ?? INSPECT_TTL_MS;
    this.#inspectMaxEntries = deps.inspectMaxEntries ?? INSPECT_MAX_ENTRIES;
    this.#inspectMaxBytes = deps.inspectMaxBytes ?? INSPECT_MAX_BYTES;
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

  #getInspectedBundle(key: string): ExtractedBundle | null {
    const entry = this.#inspectCache.get(key);
    if (!entry) return null;
    if (this.#deps.now() - entry.at >= this.#inspectTtlMs) {
      this.#inspectCache.delete(key);
      this.#inspectTotalBytes -= entry.byteSize;
      return null;
    }
    // Refresh LRU order
    this.#inspectCache.delete(key);
    this.#inspectCache.set(key, entry);
    return entry.bundle;
  }

  #setInspectedBundle(key: string, bundle: ExtractedBundle): void {
    const byteSize = bundleByteSize(bundle);
    if (byteSize > this.#inspectMaxBytes) return;

    const existing = this.#inspectCache.get(key);
    if (existing) {
      this.#inspectCache.delete(key);
      this.#inspectTotalBytes -= existing.byteSize;
    }

    while (
      this.#inspectCache.size > 0
      && (this.#inspectCache.size >= this.#inspectMaxEntries || this.#inspectTotalBytes + byteSize > this.#inspectMaxBytes)
    ) {
      const oldestKey = this.#inspectCache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.#inspectCache.get(oldestKey);
      this.#inspectCache.delete(oldestKey);
      if (oldest) this.#inspectTotalBytes -= oldest.byteSize;
    }

    this.#inspectCache.set(key, { at: this.#deps.now(), byteSize, bundle });
    this.#inspectTotalBytes += byteSize;
  }

  async #withOrgApi<T>(profile: string, signal: AbortSignal | undefined, run: (api: OrgApiContext) => Promise<T>): Promise<T> {
    const orgUuid = await this.#deps.readOrgUuid(profile);
    return this.#deps.authed(profile, async () => {
      const tok = await this.#deps.tokenInfo(profile);
      if (!tok.scopes.includes(PLUGINS_SCOPE)) {
        throw new UserFacingError(`Profile "${profile}" login lacks the ${PLUGINS_SCOPE} scope needed for org skills. Refresh its Claude Code login.`);
      }
      return run({ fetchFn: this.#deps.fetch, token: tok.accessToken, orgUuid, signal });
    });
  }

  async #fetchOrgCatalog(profile: string): Promise<CatalogCacheEntry> {
    const { orgMarketplaces, plugins, pluginsTruncated, customSkills } = await this.#withOrgApi(profile, undefined, async api => {
      const marketplaces = await listOrgMarketplaceDetails(api);
      const [pluginPage, skillsList] = await Promise.all([
        listOrgPluginCatalog(api, marketplaces),
        listCustomSkills(api, { enabledOnly: false, includeModelDisabled: true }),
      ]);
      return {
        orgMarketplaces: marketplaces,
        plugins: pluginPage.plugins,
        pluginsTruncated: pluginPage.truncated,
        customSkills: skillsList,
      };
    });
    const entry: CatalogCacheEntry = {
      at: this.#deps.now(),
      orgMarketplaces,
      plugins,
      detailById: new Map(),
      customSkills,
      searchedSkills: new Map(),
      pluginsTruncated,
    };
    this.#catalogCache.set(profile, entry);
    return entry;
  }

  async #getOrgCatalog(
    profile: string,
    { refresh = false, signal }: { refresh?: boolean; signal?: AbortSignal } = {},
  ): Promise<{ readonly entry: CatalogCacheEntry; readonly fromCache: boolean }> {
    const cached = this.#catalogCache.get(profile);
    if (!refresh && cached && this.#deps.now() - cached.at < this.#catalogTtlMs) {
      return { entry: cached, fromCache: true };
    }
    let pending = this.#catalogFetching.get(profile);
    if (!pending) {
      pending = this.#fetchOrgCatalog(profile).finally(() => {
        if (this.#catalogFetching.get(profile) === pending) this.#catalogFetching.delete(profile);
      });
      this.#catalogFetching.set(profile, pending);
    }
    return { entry: await raceWithAbort(pending, signal), fromCache: false };
  }

  async #searchSkillsSafe(
    profile: string,
    keywords: readonly string[],
    signal?: AbortSignal,
  ): Promise<RemoteCustomSkill[]> {
    try {
      return await this.#withOrgApi(profile, signal, api => searchOrgSkills(api, keywords));
    } catch (error) {
      if (error instanceof UserFacingError || isAbortError(error, signal)) throw error;
      return [];
    }
  }

  #rememberSearchedSkills(profile: string, entry: CatalogCacheEntry, skills: readonly RemoteCustomSkill[]): void {
    let names = this.#knownSkillNames.get(profile);
    if (!names) {
      names = new Map();
      this.#knownSkillNames.set(profile, names);
    }
    for (const skill of skills) {
      setBoundedMap(entry.searchedSkills, skill.id, skill, CATALOG_SEARCHED_MAX_ENTRIES);
      setBoundedMap(names, skill.id, skill.name, CATALOG_SEARCHED_MAX_ENTRIES);
    }
  }

  /** Lists all org marketplace plugins and standalone org skills (enabled + unenabled) without downloading zips or mutating the enabled cache. */
  async discoverOrgCatalog(
    profile: string,
    { query, refresh = false, signal }: { query?: string; refresh?: boolean; signal?: AbortSignal } = {},
  ): Promise<OrgCatalogOutput> {
    const { entry } = await this.#getOrgCatalog(profile, { refresh, signal });
    const trimmedQuery = query?.trim() || undefined;
    const filtered = filterOrgCatalog(
      { plugins: entry.plugins, standaloneSkills: entry.customSkills },
      trimmedQuery,
    );

    let standaloneSkills = filtered.standaloneSkills;
    if (trimmedQuery) {
      const terms = trimmedQuery.split(/\s+/).filter(Boolean);
      const searched = await this.#searchSkillsSafe(profile, terms, signal);
      this.#rememberSearchedSkills(profile, entry, searched);
      // POST /skills/search uses OR logic across keywords; re-filter locally with AND semantics.
      const matchedSearched = filterOrgCatalog(
        { plugins: [], standaloneSkills: searched },
        trimmedQuery,
      ).standaloneSkills;
      if (matchedSearched.length > 0) {
        const byId = new Map(standaloneSkills.map(s => [s.id, s]));
        for (const skill of matchedSearched) {
          if (!byId.has(skill.id)) byId.set(skill.id, skill);
        }
        standaloneSkills = [...byId.values()];
      }
    }

    return {
      profile,
      fetchedAt: entry.at,
      ...(trimmedQuery ? { query: trimmedQuery } : {}),
      ...(entry.pluginsTruncated ? { truncated: true } : {}),
      plugins: filtered.plugins,
      standaloneSkills,
    };
  }

  async #resolveOrgPlugin(
    profile: string,
    pluginRefRaw: string,
    { refresh = false, signal }: { refresh?: boolean; signal?: AbortSignal } = {},
  ): Promise<RemoteOrgPlugin> {
    const parsed = parseOrgPluginRef(pluginRefRaw);
    if (!parsed.ok) throw new UserFacingError(parsed.error);
    const ref = parsed.ref;

    const lookupInList = (plugins: readonly RemoteOrgPlugin[]): RemoteOrgPlugin | null => {
      if (ref.kind === 'id') {
        const wantedId = ref.pluginId;
        return plugins.find(p => p.id === wantedId) ?? null;
      }
      const wanted = ref.query.toLowerCase();
      const matches = plugins.filter(p =>
        p.name.toLowerCase() === wanted
        || (p.marketplace && `${p.marketplace}/${p.name}`.toLowerCase() === wanted),
      );
      if (matches.length === 1) return matches[0]!;
      if (matches.length > 1) {
        const list = matches.map(m => `${m.id} (${m.marketplace || 'org'})`).join(', ');
        throw new UserFacingError(`Org plugin "${pluginRefRaw}" is ambiguous. Specify one of: ${list}.`);
      }
      return null;
    };

    const lookup = (entry: CatalogCacheEntry): RemoteOrgPlugin | null => {
      const fromCatalog = lookupInList(entry.plugins);
      if (fromCatalog) return fromCatalog;
      if (ref.kind === 'id') return entry.detailById.get(ref.pluginId) ?? null;
      return lookupInList([...entry.detailById.values()]);
    };

    const fetchAndCacheDetail = async (entry: CatalogCacheEntry, pluginId: string): Promise<RemoteOrgPlugin | null> => {
      const detail = await this.#withOrgApi(profile, signal, api => getOrgPluginDetail(api, pluginId, entry.orgMarketplaces));
      if (detail) setBoundedMap(entry.detailById, detail.id, detail, CATALOG_DETAIL_MAX_ENTRIES);
      return detail;
    };

    const initial = await this.#getOrgCatalog(profile, { refresh, signal });
    let entry = initial.entry;
    let match = lookup(entry);

    if (!match && ref.kind === 'id') {
      // Try GET /plugins/:id directly against cached org marketplaces before busting the catalog cache.
      match = await fetchAndCacheDetail(entry, ref.pluginId);
      if (!match && initial.fromCache && !refresh) {
        const fresh = await this.#getOrgCatalog(profile, { refresh: true, signal });
        entry = fresh.entry;
        match = lookup(entry) ?? await fetchAndCacheDetail(entry, ref.pluginId);
      }
    }

    if (!match && ref.kind === 'name') {
      const wanted = ref.query.toLowerCase();
      let standaloneFallback: RemoteCustomSkill | null = null;
      const resolveFromSearched = async (candidates: readonly RemoteCustomSkill[]): Promise<RemoteOrgPlugin | null> => {
        const exact = candidates.filter(s => s.name.toLowerCase() === wanted);
        const withBacking = exact.filter(s => s.backingPluginId);
        if (withBacking.length > 1) {
          const list = withBacking.map(m => `${m.backingPluginId} (${m.name})`).join(', ');
          throw new UserFacingError(`Org plugin "${pluginRefRaw}" is ambiguous. Specify one of: ${list}.`);
        }
        if (withBacking.length === 1 && withBacking[0]!.backingPluginId) {
          const candidate = withBacking[0]!;
          const backingId = candidate.backingPluginId!;
          const detail = entry.detailById.get(backingId) ?? await fetchAndCacheDetail(entry, backingId);
          if (detail) return detail;
          standaloneFallback = candidate;
        } else if (exact.length === 1) {
          standaloneFallback = exact[0]!;
        }
        return null;
      };

      match = await resolveFromSearched([...entry.searchedSkills.values()]);
      if (!match) {
        const searched = await this.#searchSkillsSafe(profile, [ref.query], signal);
        this.#rememberSearchedSkills(profile, entry, searched);
        match = await resolveFromSearched(searched);
      }
      if (!match && initial.fromCache && !refresh) {
        const fresh = await this.#getOrgCatalog(profile, { refresh: true, signal });
        entry = fresh.entry;
        match = lookup(entry);
      }
      if (!match && standaloneFallback) {
        const s: RemoteCustomSkill = standaloneFallback;
        throw new UserFacingError(
          `"${s.name}" (${s.id}) is a standalone organisation skill whose backing plugin is not exposed as an org plugin. Inspect it as a standalone skill instead (CLI: --standalone, tool: scope "org" with skill "${s.name}").`,
        );
      }
    }

    if (!match) {
      throw new UserFacingError(
        `No organisation plugin matching "${pluginRefRaw}" in profile "${profile}". Only plugins from your organisation's marketplaces can be inspected.`,
      );
    }
    return match;
  }

  async #loadInspectedPlugin(
    profile: string,
    pluginRefRaw: string,
    { refresh = false, signal }: { refresh?: boolean; signal?: AbortSignal } = {},
  ): Promise<{ readonly plugin: RemoteOrgPlugin; readonly bundle: ExtractedBundle }> {
    const plugin = await this.#resolveOrgPlugin(profile, pluginRefRaw, { refresh, signal });
    const cacheKey = `${profile}:plugin:${plugin.id}@${plugin.version}`;
    if (!refresh) {
      const cached = this.#getInspectedBundle(cacheKey);
      if (cached) return { plugin, bundle: cached };
    }

    let zipBytes: Uint8Array;
    try {
      zipBytes = await this.#withOrgApi(profile, signal, api => downloadPluginZip(api, plugin.id, plugin.version));
    } catch (error) {
      if (error instanceof HttpError) {
        throw new UserFacingError(
          `Could not download org plugin "${plugin.name}" (${plugin.id}) from claude.ai (HTTP ${error.status}). It may have no published archive or require enabling in claude.ai first.`,
        );
      }
      throw error;
    }

    const entries = parseZip(zipBytes, { skipOversizeEntries: true });
    const bundle = extractPluginArchive(
      entries,
      {
        pluginId: plugin.id,
        pluginName: plugin.name,
        marketplace: plugin.marketplace,
        version: plugin.version,
      },
      { includeModelDisabled: true },
    );
    this.#setInspectedBundle(cacheKey, bundle);
    return { plugin, bundle };
  }

  /** Downloads and inspects an org plugin archive in memory without enabling it or touching the synced cache. */
  async inspectOrgPlugin(
    profile: string,
    pluginRefRaw: string,
    { refresh = false, signal }: { refresh?: boolean; signal?: AbortSignal } = {},
  ): Promise<InspectedOrgPluginOutput> {
    const { plugin, bundle } = await this.#loadInspectedPlugin(profile, pluginRefRaw, { refresh, signal });
    const summary = summarizePluginBundle(bundle);
    return {
      profile,
      plugin: {
        id: plugin.id,
        name: plugin.name,
        version: plugin.version,
        marketplace: plugin.marketplace,
        ...(plugin.marketplaceKind ? { marketplaceKind: plugin.marketplaceKind } : {}),
        ...(plugin.presentsAs ? { presentsAs: plugin.presentsAs } : {}),
        enabled: plugin.enabled,
        description: plugin.description || summary.manifest?.description || '',
        ...(summary.manifest ? { manifest: summary.manifest } : {}),
        skills: bundle.skills.map(s => ({
          id: s.id,
          name: s.name,
          description: s.description,
          disableModelInvocation: s.disableModelInvocation === true,
          files: s.files.map(f => f.relPath),
        })),
        components: summary.components,
        files: summary.files,
      },
    };
  }

  /** Reads a file from an inspected org plugin archive in memory with strict path-jailing. */
  async readOrgPluginFile(
    profile: string,
    pluginRefRaw: string,
    { skill, file, refresh = false, signal }: { skill?: string; file?: string; refresh?: boolean; signal?: AbortSignal } = {},
  ): Promise<OrgPluginReadOutput> {
    const { plugin, bundle } = await this.#loadInspectedPlugin(profile, pluginRefRaw, { refresh, signal });
    const pluginHeader = {
      id: plugin.id,
      name: plugin.name,
      version: plugin.version,
      marketplace: plugin.marketplace,
      enabled: plugin.enabled,
    };

    if (skill) {
      const wanted = skill.trim().toLowerCase();
      const byId = bundle.skills.find(s => s.id.toLowerCase() === wanted);
      let found = byId;
      if (!found) {
        const byName = bundle.skills.filter(s => s.name.toLowerCase() === wanted);
        if (byName.length === 1) found = byName[0];
        else if (byName.length > 1) {
          throw new UserFacingError(`Skill "${skill}" in plugin "${plugin.name}" is ambiguous. Specify one of: ${byName.map(s => s.id).join(', ')}.`);
        }
      }
      if (!found) {
        const available = bundle.skills.map(s => s.id).join(', ') || 'none';
        throw new UserFacingError(`Plugin "${plugin.name}" (${plugin.id}) has no skill "${skill}". Available skills: ${available}.`);
      }

      let resolved: { readonly bundlePath: string; readonly displayPath: string };
      try {
        resolved = resolveBundleFilePath(found.skillRelDir, file, { jailDir: 'skills', defaultFile: 'SKILL.md' });
      } catch (error) {
        throw new UserFacingError(error instanceof Error ? error.message : String(error));
      }

      const bytes = bundle.bundleFiles.get(resolved.bundlePath);
      if (!bytes) {
        const availableFiles = found.files.map(f => f.relPath).join(', ') || 'none';
        throw new UserFacingError(`Skill "${found.id}" has no file "${resolved.displayPath}". Available files: ${availableFiles}.`);
      }
      const text = decodeTextFile(bytes);
      const siblingFiles = resolved.displayPath === 'SKILL.md' ? found.files.map(f => f.relPath) : undefined;
      return {
        profile,
        plugin: pluginHeader,
        skill: found.id,
        enabled: plugin.enabled,
        disableModelInvocation: found.disableModelInvocation === true,
        file: resolved.displayPath,
        ...(text === null ? { binary: true as const } : { content: text }),
        size: bytes.byteLength,
        ...(siblingFiles ? { files: siblingFiles } : {}),
      };
    }

    if (!file?.trim()) {
      const skillNames = bundle.skills.map(s => s.name).join(', ') || 'none';
      const topFiles = [...bundle.bundleFiles.keys()].sort().slice(0, 12).join(', ') || 'none';
      throw new UserFacingError(
        `Specify \`skill\` or \`file\` to read from plugin "${plugin.name}" (${plugin.id}). Skills: ${skillNames}. Files: ${topFiles}.`,
      );
    }

    let resolved: { readonly bundlePath: string; readonly displayPath: string };
    try {
      resolved = resolveBundleFilePath('', file, { jailDir: '' });
    } catch (error) {
      throw new UserFacingError(error instanceof Error ? error.message : String(error));
    }

    const bytes = bundle.bundleFiles.get(resolved.bundlePath);
    if (!bytes) {
      const available = [...bundle.bundleFiles.keys()].sort().slice(0, 20).join(', ') || 'none';
      throw new UserFacingError(`Plugin "${plugin.name}" (${plugin.id}) has no file "${resolved.displayPath}". Available files: ${available}.`);
    }
    const text = decodeTextFile(bytes);
    return {
      profile,
      plugin: pluginHeader,
      enabled: plugin.enabled,
      file: resolved.displayPath,
      ...(text === null ? { binary: true as const } : { content: text }),
      size: bytes.byteLength,
    };
  }

  async #resolveStandaloneOrgSkill(
    profile: string,
    skillRefRaw: string,
    { refresh = false, signal }: { refresh?: boolean; signal?: AbortSignal } = {},
  ): Promise<RemoteCustomSkill> {
    const parsed = parseStandaloneSkillRef(skillRefRaw);
    if (!parsed.ok) throw new UserFacingError(parsed.error);
    const ref = parsed.ref;

    const lookup = (entry: CatalogCacheEntry): RemoteCustomSkill | null => {
      const all = new Map<string, RemoteCustomSkill>();
      for (const s of entry.customSkills) all.set(s.id, s);
      for (const [id, s] of entry.searchedSkills) {
        if (!all.has(id)) all.set(id, s);
      }
      const skills = [...all.values()];
      if (ref.kind === 'id') {
        const wantedId = ref.skillId;
        return skills.find(s => s.id === wantedId) ?? null;
      }
      const wanted = ref.query.toLowerCase();
      const matches = skills.filter(s => s.name.toLowerCase() === wanted);
      if (matches.length === 1) return matches[0]!;
      if (matches.length > 1) {
        throw new UserFacingError(`Standalone org skill "${skillRefRaw}" is ambiguous. Specify one of: ${matches.map(m => m.id).join(', ')}.`);
      }
      return null;
    };

    const priorKnownName = ref.kind === 'id'
      ? (this.#catalogCache.get(profile)?.searchedSkills.get(ref.skillId)?.name
        ?? this.#knownSkillNames.get(profile)?.get(ref.skillId))
      : undefined;

    const initial = await this.#getOrgCatalog(profile, { refresh, signal });
    let entry = initial.entry;
    let match = lookup(entry);
    if (!match && ref.kind === 'name') {
      const searched = await this.#searchSkillsSafe(profile, [ref.query], signal);
      this.#rememberSearchedSkills(profile, entry, searched);
      match = lookup(entry);
    }
    if (!match && ref.kind === 'id') {
      const searchTerms = priorKnownName
        ? [...new Set([priorKnownName, ...priorKnownName.split(/[-_\s]+/).filter(Boolean)])]
        : [ref.skillId];
      const searched = await this.#searchSkillsSafe(profile, searchTerms, signal);
      this.#rememberSearchedSkills(profile, entry, searched);
      match = lookup(entry);
    }
    if (!match && initial.fromCache && !refresh) {
      const fresh = await this.#getOrgCatalog(profile, { refresh: true, signal });
      entry = fresh.entry;
      match = lookup(entry);
    }
    if (!match) {
      if (ref.kind === 'id') {
        throw new UserFacingError(
          `No cached or enabled standalone organisation skill matching "${skillRefRaw}" in profile "${profile}". Search by skill name first (or inspect its plugin_... ID), because claude.ai exposes no direct single-skill lookup endpoint.`,
        );
      }
      throw new UserFacingError(
        `No standalone organisation skill matching "${skillRefRaw}" in profile "${profile}".`,
      );
    }
    return match;
  }

  async #loadInspectedStandaloneSkill(
    profile: string,
    skillRefRaw: string,
    { refresh = false, signal }: { refresh?: boolean; signal?: AbortSignal } = {},
  ): Promise<{ readonly skill: RemoteCustomSkill; readonly bundle: ExtractedBundle }> {
    const skill = await this.#resolveStandaloneOrgSkill(profile, skillRefRaw, { refresh, signal });
    const cacheKey = `${profile}:skill:${skill.id}@${skill.updatedAt}`;
    if (!refresh) {
      const cached = this.#getInspectedBundle(cacheKey);
      if (cached) return { skill, bundle: cached };
    }

    let zipBytes: Uint8Array;
    try {
      zipBytes = await this.#withOrgApi(profile, signal, api => downloadSkillZip(api, skill.id));
    } catch (error) {
      if (error instanceof HttpError) {
        throw new UserFacingError(`Could not download standalone org skill "${skill.name}" (${skill.id}) from claude.ai (HTTP ${error.status}).`);
      }
      throw error;
    }

    const entries = parseZip(zipBytes, { skipOversizeEntries: true });
    const bundle = extractStandaloneArchive(
      entries,
      {
        skillId: skill.id,
        name: skill.name,
        description: skill.description,
        updatedAt: skill.updatedAt,
      },
      { includeModelDisabled: true },
    );
    this.#setInspectedBundle(cacheKey, bundle);
    return { skill, bundle };
  }

  /** Downloads and inspects a standalone org skill archive in memory without touching the synced cache. */
  async inspectStandaloneOrgSkill(
    profile: string,
    skillRefRaw: string,
    { refresh = false, signal }: { refresh?: boolean; signal?: AbortSignal } = {},
  ): Promise<InspectedStandaloneSkillOutput> {
    const { skill, bundle } = await this.#loadInspectedStandaloneSkill(profile, skillRefRaw, { refresh, signal });
    const extracted = bundle.skills[0];
    const files = [...bundle.bundleFiles.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return {
      profile,
      skill: {
        id: skill.id,
        name: extracted?.name ?? skill.name,
        description: extracted?.description || skill.description,
        updatedAt: skill.updatedAt,
        enabled: skill.enabled,
        disableModelInvocation: skill.disableModelInvocation || extracted?.disableModelInvocation === true,
        files,
      },
    };
  }

  /** Reads a file from a standalone org skill archive in memory with strict path-jailing. */
  async readStandaloneOrgSkillFile(
    profile: string,
    skillRefRaw: string,
    file?: string,
    { refresh = false, signal }: { refresh?: boolean; signal?: AbortSignal } = {},
  ): Promise<StandaloneSkillReadOutput> {
    const { skill, bundle } = await this.#loadInspectedStandaloneSkill(profile, skillRefRaw, { refresh, signal });
    const extracted = bundle.skills[0];
    let resolved: { readonly bundlePath: string; readonly displayPath: string };
    try {
      resolved = resolveBundleFilePath('', file, { jailDir: '', defaultFile: 'SKILL.md' });
    } catch (error) {
      throw new UserFacingError(error instanceof Error ? error.message : String(error));
    }

    const bytes = bundle.bundleFiles.get(resolved.bundlePath);
    const files = [...bundle.bundleFiles.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    if (!bytes) {
      throw new UserFacingError(`Skill "${skill.name}" (${skill.id}) has no file "${resolved.displayPath}". Available files: ${files.join(', ') || 'none'}.`);
    }
    const text = decodeTextFile(bytes);
    const siblingFiles = resolved.displayPath === 'SKILL.md' ? files : undefined;
    return {
      profile,
      skill: extracted?.name ?? skill.name,
      skillId: skill.id,
      enabled: skill.enabled,
      disableModelInvocation: skill.disableModelInvocation || extracted?.disableModelInvocation === true,
      file: resolved.displayPath,
      ...(text === null ? { binary: true as const } : { content: text }),
      size: bytes.byteLength,
      ...(siblingFiles ? { files: siblingFiles } : {}),
    };
  }
}
