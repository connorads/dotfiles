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
}).passthrough();

const marketplacesResponseSchema = z.object({
  marketplaces: z.array(marketplaceRowSchema),
}).passthrough();

const pluginRowSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  version: z.string().nullish(),
  updated_at: z.string().nullish(),
  marketplace_name: z.string().nullish(),
  marketplace_kind: z.string().nullish(),
  enabled: z.boolean().nullish(),
}).passthrough();

const pluginsResponseSchema = z.object({
  plugins: z.array(pluginRowSchema),
  has_more: z.boolean().optional(),
}).passthrough();

const skillRowSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().nullish(),
  source: z.string().nullish(),
  enabled: z.boolean().nullish(),
  updated_at: z.string().nullish(),
  disable_model_invocation: z.boolean().nullish(),
}).passthrough();

const skillsResponseSchema = z.object({
  skills: z.array(skillRowSchema),
}).passthrough();

export interface RemoteOrgPlugin {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly marketplace: string;
}

export interface RemoteCustomSkill {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly updatedAt: string;
}

export async function listOrgMarketplaces(ctx: OrgApiContext): Promise<ReadonlySet<string>> {
  const res = await ctx.fetchFn(`${API_BASE}/api/oauth/organizations/${encodeURIComponent(ctx.orgUuid)}/marketplaces`, {
    signal: ctx.signal,
    headers: orgHeaders(ctx),
  });
  if (!res.ok) throw new HttpError(res.status, `Listing org marketplaces failed with HTTP ${res.status}.`);
  const parsed = marketplacesResponseSchema.parse(await res.json());
  return new Set(parsed.marketplaces.filter(m => m.scope === 'org').map(m => m.name));
}

export async function listOrgPlugins(ctx: OrgApiContext, orgMarketplaces: ReadonlySet<string>): Promise<RemoteOrgPlugin[]> {
  const results: RemoteOrgPlugin[] = [];
  for (let page = 0; page < MAX_PLUGIN_PAGES; page++) {
    const offset = page * PAGE_LIMIT;
    const url = `${API_BASE}/api/oauth/organizations/${encodeURIComponent(ctx.orgUuid)}`
      + `/plugins/list-plugins?enabled_only=true&compact=true&limit=${PAGE_LIMIT}&offset=${offset}`;
    const res = await ctx.fetchFn(url, { signal: ctx.signal, headers: orgHeaders(ctx) });
    if (!res.ok) throw new HttpError(res.status, `Listing org plugins failed with HTTP ${res.status}.`);
    const parsed = pluginsResponseSchema.parse(await res.json());
    for (const row of parsed.plugins) {
      if (row.enabled === false) continue;
      const marketplace = row.marketplace_name ?? '';
      const isOrg = row.marketplace_kind === 'org_marketplace' || (marketplace !== '' && orgMarketplaces.has(marketplace));
      if (!isOrg) continue;
      results.push({
        id: row.id,
        name: row.name,
        version: row.version || row.updated_at || '0',
        marketplace,
      });
    }
    if (!parsed.has_more || parsed.plugins.length < PAGE_LIMIT) break;
  }
  return results;
}

export async function downloadPluginZip(ctx: OrgApiContext, pluginId: string, version: string): Promise<Uint8Array> {
  const query = version && version !== '0' ? `?version=${encodeURIComponent(version)}` : '';
  const url = `${API_BASE}/api/oauth/organizations/${encodeURIComponent(ctx.orgUuid)}`
    + `/plugins/${encodeURIComponent(pluginId)}/download${query}`;
  const res = await ctx.fetchFn(url, { signal: ctx.signal, headers: orgHeaders(ctx) });
  if (!res.ok) throw new HttpError(res.status, `Downloading plugin "${pluginId}" failed with HTTP ${res.status}.`);
  return new Uint8Array(await res.arrayBuffer());
}

/** Lists enabled custom/org standalone skills, excluding Anthropic's generic built-ins. */
export async function listCustomSkills(ctx: OrgApiContext): Promise<RemoteCustomSkill[]> {
  const url = `${API_BASE}/api/oauth/organizations/${encodeURIComponent(ctx.orgUuid)}/skills/list-skills?include_wiggle_skills=true`;
  const res = await ctx.fetchFn(url, { signal: ctx.signal, headers: orgHeaders(ctx) });
  if (!res.ok) throw new HttpError(res.status, `Listing synced skills failed with HTTP ${res.status}.`);
  const parsed = skillsResponseSchema.parse(await res.json());
  return parsed.skills
    .filter(s => s.enabled !== false && s.source === 'plugin' && s.disable_model_invocation !== true)
    .map(s => ({
      id: s.id,
      name: s.name,
      description: s.description ?? '',
      updatedAt: s.updated_at ?? '0',
    }));
}

export async function downloadSkillZip(ctx: OrgApiContext, skillId: string): Promise<Uint8Array> {
  const url = `${API_BASE}/api/oauth/organizations/${encodeURIComponent(ctx.orgUuid)}`
    + `/skills/${encodeURIComponent(skillId)}/download`;
  const res = await ctx.fetchFn(url, { signal: ctx.signal, headers: orgHeaders(ctx) });
  if (!res.ok) throw new HttpError(res.status, `Downloading skill "${skillId}" failed with HTTP ${res.status}.`);
  return new Uint8Array(await res.arrayBuffer());
}
