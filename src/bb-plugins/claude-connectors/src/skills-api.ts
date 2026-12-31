import { z } from 'zod';
import { API_BASE, HttpError, type FetchLike } from './mcp.ts';

const USER_AGENT = 'bb-claude-connectors/0.1';
const MAX_PLUGIN_PAGES = 10;
const PAGE_LIMIT = 100;

export interface OrgApiContext {
  readonly fetchFn: FetchLike;
  readonly token: string;
  readonly orgUuid: string;
  readonly signal?: AbortSignal;
}

function orgHeaders(ctx: OrgApiContext): Record<string, string> {
  return {
    Authorization: `Bearer ${ctx.token}`,
    'x-organization-uuid': ctx.orgUuid,
    'anthropic-version': '2023-06-01',
    'User-Agent': USER_AGENT,
  };
}

const marketplaceRowSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  scope: z.string().optional(),
  is_org_native: z.boolean().optional(),
}).passthrough();

const marketplacesResponseSchema = z.object({
  marketplaces: z.array(marketplaceRowSchema),
}).passthrough();

const pluginRowSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  version: z.string().nullish(),
  updated_at: z.string().nullish(),
  description: z.string().nullish(),
  marketplace_id: z.string().nullish(),
  marketplace_name: z.string().nullish(),
  marketplace_kind: z.string().nullish(),
  presents_as: z.string().nullish(),
  enabled: z.boolean().nullish(),
  installable: z.boolean().nullish(),
}).passthrough();

const pluginsResponseSchema = z.object({
  plugins: z.array(pluginRowSchema),
  has_more: z.boolean().optional(),
  next_cursor: z.string().nullish(),
}).passthrough();

const skillRowSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().nullish(),
  source: z.string().nullish(),
  shared_via: z.string().nullish(),
  enabled: z.boolean().nullish(),
  updated_at: z.string().nullish(),
  disable_model_invocation: z.boolean().nullish(),
  backing_plugin_id: z.string().nullish(),
}).passthrough();

const skillsResponseSchema = z.object({
  skills: z.array(skillRowSchema),
}).passthrough();

const skillSearchResponseSchema = z.object({
  results: z.array(skillRowSchema),
}).passthrough();

export interface RemoteOrgMarketplace {
  readonly id: string;
  readonly name: string;
  readonly isOrgNative: boolean;
}

export interface RemoteOrgPlugin {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly marketplace: string;
  readonly marketplaceKind?: string;
  readonly presentsAs?: string;
  readonly enabled: boolean;
  readonly description: string;
}

export interface RemoteCustomSkill {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly updatedAt: string;
  readonly enabled: boolean;
  readonly disableModelInvocation: boolean;
  readonly sharedVia?: string;
  readonly backingPluginId?: string;
}

export interface OrgPluginCatalogPage {
  readonly plugins: RemoteOrgPlugin[];
  readonly truncated: boolean;
}

export function isOrgPluginRow(
  row: { readonly marketplace_id?: string | null; readonly marketplace_name?: string | null; readonly marketplace_kind?: string | null },
  orgMarketplaces: readonly RemoteOrgMarketplace[],
  orgMarketplaceNames?: ReadonlySet<string>,
): boolean {
  if (row.marketplace_kind === 'org_marketplace' || row.marketplace_kind === 'org_library') return true;
  if (row.marketplace_id && orgMarketplaces.some(m => m.id === row.marketplace_id)) return true;
  const name = row.marketplace_name ?? '';
  if (!name) return false;
  if (orgMarketplaceNames?.has(name)) return true;
  return orgMarketplaces.some(m => m.name === name);
}

export async function listOrgMarketplaceDetails(ctx: OrgApiContext): Promise<RemoteOrgMarketplace[]> {
  const res = await ctx.fetchFn(`${API_BASE}/api/oauth/organizations/${encodeURIComponent(ctx.orgUuid)}/marketplaces`, {
    signal: ctx.signal,
    headers: orgHeaders(ctx),
  });
  if (!res.ok) throw new HttpError(res.status, `Listing org marketplaces failed with HTTP ${res.status}.`);
  const parsed = marketplacesResponseSchema.parse(await res.json());
  return parsed.marketplaces
    .filter(m => m.scope === 'org')
    .map(m => ({ id: m.id, name: m.name, isOrgNative: m.is_org_native === true }));
}

export async function listOrgMarketplaces(ctx: OrgApiContext): Promise<ReadonlySet<string>> {
  const details = await listOrgMarketplaceDetails(ctx);
  return new Set(details.map(m => m.name));
}

export async function listOrgPlugins(ctx: OrgApiContext, orgMarketplaces: ReadonlySet<string>): Promise<RemoteOrgPlugin[]> {
  const results: RemoteOrgPlugin[] = [];
  let offset = 0;
  for (let page = 0; page < MAX_PLUGIN_PAGES; page++) {
    const url = `${API_BASE}/api/oauth/organizations/${encodeURIComponent(ctx.orgUuid)}`
      + `/plugins/list-plugins?enabled_only=true&compact=true&limit=${PAGE_LIMIT}&offset=${offset}`;
    const res = await ctx.fetchFn(url, { signal: ctx.signal, headers: orgHeaders(ctx) });
    if (!res.ok) throw new HttpError(res.status, `Listing org plugins failed with HTTP ${res.status}.`);
    const parsed = pluginsResponseSchema.parse(await res.json());
    for (const row of parsed.plugins) {
      if (row.enabled === false) continue;
      if (!isOrgPluginRow(row, [], orgMarketplaces)) continue;
      results.push({
        id: row.id,
        name: row.name,
        version: row.version || row.updated_at || '0',
        marketplace: row.marketplace_name ?? '',
        ...(row.marketplace_kind ? { marketplaceKind: row.marketplace_kind } : {}),
        ...(row.presents_as ? { presentsAs: row.presents_as } : {}),
        enabled: true,
        description: row.description ?? '',
      });
    }
    offset += parsed.plugins.length;
    if (!parsed.has_more || parsed.plugins.length === 0) break;
  }
  return results;
}

/** Lists all plugins (enabled and unenabled) belonging to a single org marketplace via cursor pagination. */
export async function listMarketplacePlugins(
  ctx: OrgApiContext,
  marketplace: RemoteOrgMarketplace,
  enabledIds: ReadonlySet<string>,
): Promise<OrgPluginCatalogPage> {
  const results: RemoteOrgPlugin[] = [];
  let cursor: string | null = null;
  let truncated = false;
  for (let page = 0; page < MAX_PLUGIN_PAGES; page++) {
    const params = new URLSearchParams({ limit: String(PAGE_LIMIT) });
    if (cursor) params.set('cursor', cursor);
    const url = `${API_BASE}/api/oauth/organizations/${encodeURIComponent(ctx.orgUuid)}`
      + `/marketplaces/${encodeURIComponent(marketplace.id)}/plugins?${params.toString()}`;
    const res = await ctx.fetchFn(url, { signal: ctx.signal, headers: orgHeaders(ctx) });
    if (!res.ok) throw new HttpError(res.status, `Listing marketplace "${marketplace.name}" plugins failed with HTTP ${res.status}.`);
    const parsed = pluginsResponseSchema.parse(await res.json());
    for (const row of parsed.plugins) {
      const enabled = typeof row.enabled === 'boolean' ? row.enabled : enabledIds.has(row.id);
      results.push({
        id: row.id,
        name: row.name,
        version: row.version || row.updated_at || '0',
        marketplace: row.marketplace_name ?? marketplace.name,
        marketplaceKind: row.marketplace_kind ?? (marketplace.isOrgNative ? 'org_library' : 'org_marketplace'),
        ...(row.presents_as ? { presentsAs: row.presents_as } : {}),
        enabled,
        description: row.description ?? '',
      });
    }
    const nextCursor = parsed.next_cursor ?? null;
    if (!nextCursor || parsed.plugins.length === 0) {
      truncated = false;
      break;
    }
    cursor = nextCursor;
    truncated = page === MAX_PLUGIN_PAGES - 1;
  }
  return { plugins: results, truncated };
}

/**
 * Lists all org plugins (enabled and unenabled) by combining org marketplace catalogs
 * with enabled org plugins. Avoids `list-plugins?enabled_only=false`, which paginates
 * through thousands of public directory plugins before reaching org items.
 */
export async function listOrgPluginCatalog(
  ctx: OrgApiContext,
  orgMarketplaces: readonly RemoteOrgMarketplace[],
): Promise<OrgPluginCatalogPage> {
  const orgNames = new Set(orgMarketplaces.map(m => m.name));
  const enabledPlugins = await listOrgPlugins(ctx, orgNames);
  const enabledById = new Map(enabledPlugins.map(p => [p.id, p]));
  const enabledIds = new Set(enabledById.keys());

  const pages = await Promise.all(
    orgMarketplaces.map(marketplace => listMarketplacePlugins(ctx, marketplace, enabledIds)),
  );

  const byId = new Map<string, RemoteOrgPlugin>();
  let truncated = false;
  for (const page of pages) {
    if (page.truncated) truncated = true;
    for (const plugin of page.plugins) {
      const enabledRow = enabledById.get(plugin.id);
      byId.set(plugin.id, enabledRow ? {
        ...plugin,
        enabled: true,
        description: plugin.description || enabledRow.description,
      } : plugin);
    }
  }
  for (const plugin of enabledPlugins) {
    if (!byId.has(plugin.id)) byId.set(plugin.id, plugin);
  }
  return { plugins: [...byId.values()], truncated };
}

/**
 * Fetches metadata for a single plugin by ID and verifies it belongs to an organisation marketplace
 * or org library before returning it. Returns `null` on 404 or non-org catalog items.
 */
export async function getOrgPluginDetail(
  ctx: OrgApiContext,
  pluginId: string,
  orgMarketplaces: readonly RemoteOrgMarketplace[],
): Promise<RemoteOrgPlugin | null> {
  const url = `${API_BASE}/api/oauth/organizations/${encodeURIComponent(ctx.orgUuid)}`
    + `/plugins/${encodeURIComponent(pluginId)}`;
  const res = await ctx.fetchFn(url, { signal: ctx.signal, headers: orgHeaders(ctx) });
  if (res.status === 404) return null;
  if (!res.ok) throw new HttpError(res.status, `Fetching plugin "${pluginId}" failed with HTTP ${res.status}.`);
  const row = pluginRowSchema.parse(await res.json());
  if (!isOrgPluginRow(row, orgMarketplaces)) return null;
  return {
    id: row.id,
    name: row.name,
    version: row.version || row.updated_at || '0',
    marketplace: row.marketplace_name ?? '',
    ...(row.marketplace_kind ? { marketplaceKind: row.marketplace_kind } : {}),
    ...(row.presents_as ? { presentsAs: row.presents_as } : {}),
    enabled: row.enabled === true,
    description: row.description ?? '',
  };
}

export async function downloadPluginZip(ctx: OrgApiContext, pluginId: string, version: string): Promise<Uint8Array> {
  const query = version && version !== '0' ? `?version=${encodeURIComponent(version)}` : '';
  const url = `${API_BASE}/api/oauth/organizations/${encodeURIComponent(ctx.orgUuid)}`
    + `/plugins/${encodeURIComponent(pluginId)}/download${query}`;
  const res = await ctx.fetchFn(url, { signal: ctx.signal, headers: orgHeaders(ctx) });
  if (!res.ok) throw new HttpError(res.status, `Downloading plugin "${pluginId}" failed with HTTP ${res.status}.`);
  return new Uint8Array(await res.arrayBuffer());
}

/** Lists custom/org standalone skills, excluding Anthropic's generic built-ins. */
export async function listCustomSkills(
  ctx: OrgApiContext,
  { enabledOnly = true, includeModelDisabled = false }: { enabledOnly?: boolean; includeModelDisabled?: boolean } = {},
): Promise<RemoteCustomSkill[]> {
  const url = `${API_BASE}/api/oauth/organizations/${encodeURIComponent(ctx.orgUuid)}/skills/list-skills?include_wiggle_skills=true`;
  const res = await ctx.fetchFn(url, { signal: ctx.signal, headers: orgHeaders(ctx) });
  if (!res.ok) throw new HttpError(res.status, `Listing synced skills failed with HTTP ${res.status}.`);
  const parsed = skillsResponseSchema.parse(await res.json());
  return parsed.skills
    .filter(s => {
      if (s.source !== 'plugin') return false;
      if (enabledOnly && s.enabled === false) return false;
      if (!includeModelDisabled && s.disable_model_invocation === true) return false;
      return true;
    })
    .map(s => ({
      id: s.id,
      name: s.name,
      description: s.description ?? '',
      updatedAt: s.updated_at ?? '0',
      enabled: s.enabled !== false,
      disableModelInvocation: s.disable_model_invocation === true,
      ...(s.shared_via ? { sharedVia: s.shared_via } : {}),
      ...(s.backing_plugin_id ? { backingPluginId: s.backing_plugin_id } : {}),
    }));
}

/**
 * Searches org standalone / org-library skills (including unenabled ones) by keywords via `POST /skills/search`.
 * Keeps only org-shared `source === 'plugin'` rows and excludes Anthropic built-ins and personal uploads.
 */
export async function searchOrgSkills(ctx: OrgApiContext, keywords: readonly string[]): Promise<RemoteCustomSkill[]> {
  const cleaned = keywords.map(k => k.trim()).filter(Boolean);
  if (cleaned.length === 0) return [];
  const url = `${API_BASE}/api/oauth/organizations/${encodeURIComponent(ctx.orgUuid)}/skills/search`;
  const res = await ctx.fetchFn(url, {
    method: 'POST',
    signal: ctx.signal,
    headers: { ...orgHeaders(ctx), 'Content-Type': 'application/json' },
    body: JSON.stringify({ keywords: cleaned }),
  });
  if (!res.ok) throw new HttpError(res.status, `Searching org skills failed with HTTP ${res.status}.`);
  const parsed = skillSearchResponseSchema.parse(await res.json());
  return parsed.results
    .filter(s => s.source === 'plugin' && (!s.shared_via || s.shared_via === 'organization'))
    .map(s => ({
      id: s.id,
      name: s.name,
      description: s.description ?? '',
      updatedAt: s.updated_at ?? '0',
      enabled: s.enabled === true,
      disableModelInvocation: s.disable_model_invocation === true,
      ...(s.shared_via ? { sharedVia: s.shared_via } : {}),
      ...(s.backing_plugin_id ? { backingPluginId: s.backing_plugin_id } : {}),
    }));
}

export async function downloadSkillZip(ctx: OrgApiContext, skillId: string): Promise<Uint8Array> {
  const url = `${API_BASE}/api/oauth/organizations/${encodeURIComponent(ctx.orgUuid)}`
    + `/skills/${encodeURIComponent(skillId)}/download`;
  const res = await ctx.fetchFn(url, { signal: ctx.signal, headers: orgHeaders(ctx) });
  if (!res.ok) throw new HttpError(res.status, `Downloading skill "${skillId}" failed with HTTP ${res.status}.`);
  return new Uint8Array(await res.arrayBuffer());
}
