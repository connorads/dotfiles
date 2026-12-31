import { execFile } from 'node:child_process';
import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import {
  APPROVAL_RENDERER_ID, APPROVAL_TIMEOUT_MS, approvalResponseSchema,
  boundApprovalArgs, describeApprovalSubmission, ThreadApprovalQueue,
  type ApprovalPayload,
} from './src/approval.ts';
import { ARTIFACT_CONNECTOR, NativeArtifacts } from './src/artifacts.ts';
import { NativeChrome } from './src/chrome.ts';
import { CHANGED, connectorModeSchema, rpcContract, type SkillSummaryRow } from './contracts.ts';
import { inScope, isProfileName, OFF, ownerOf, resolveChoice, type Choice, type Resolved } from './src/choice.ts';
import {
  connectorGrantKey, decide, DEFAULT_CONNECTOR_MODE, policyKey, refusal,
  type Access, type ConnectorMode, type ConnectorModes, type Overrides,
} from './src/policy.ts';
import { PolicyStore } from './src/policy-store.ts';
import { resolveProfileLocation } from './src/profile.ts';
import { bounded as boundText, deliverToolResult, formatConnectorToolList } from './src/result.ts';
import { ConnectorService, UserFacingError, type Run } from './src/service.ts';
import { formatSkillsInstruction, type SkillSummary } from './src/skill-format.ts';
import { SKILLS_CACHE_MIGRATIONS, SqliteSkillCache } from './src/skills-cache.ts';
import {
  decodeSkillMentionId, formatResolvedSkillMention, searchSkillMentions, SKILLS_MENTION_PROVIDER_ID,
} from './src/skills-mention.ts';
import { readProfileOrgUuid, SkillsService } from './src/skills-service.ts';
import { ThreadGrantStore } from './src/thread-grants.ts';

const MAX_OUTPUT = 60_000;
const expandHome = (path: string) => (path === '~' || path.startsWith('~/') ? homedir() + path.slice(1) : path);

const run: Run = async (file, args, { env, timeoutMs }) =>
  (await promisify(execFile)(file, args, { env, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 })).stdout;

function toSkillRow(skill: SkillSummary): SkillSummaryRow {
  return {
    id: skill.id,
    name: skill.name,
    description: skill.description,
    plugin: skill.origin.kind === 'org-plugin' ? skill.origin.pluginName : null,
    fileCount: skill.files.length,
  };
}

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    profileRoot: { type: 'string', label: 'Claude profile root', default: '~/.claude-profiles/code',
      description: 'Each folder inside is one CLAUDE_CONFIG_DIR, such as ~/.claude-profiles/code/<name>.' },
    executable: { type: 'string', label: 'Native Claude executable', default: 'claude',
      description: 'Runs `claude mcp list` to renew connector logins, `claude mcp serve` for artefact tools and `claude --claude-in-chrome-mcp` for browser tools. No model request.' },
  });
  const initial = await settings.get();
  let claudePath = initial.executable || 'claude';
  const homeDir = homedir();
  const profilesRoot = expandHome(initial.profileRoot || '~/.claude-profiles/code');
  const profileLocation = (profile: string) => resolveProfileLocation(profile, { profilesRoot, homeDir });
  const hasDesktopDisplay = process.platform === 'darwin' || Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
  const chrome = hasDesktopDisplay ? new NativeChrome({ executable: () => claudePath, profileLocation }) : undefined;
  if (chrome) bb.onDispose(() => chrome.close());
  const service = new ConnectorService({
    run, fetch, now: Date.now, user: userInfo().username,
    platform: process.platform,
    readFile: path => readFile(path, 'utf8'),
    artifacts: new NativeArtifacts({ executable: () => claudePath, profileLocation }),
    chrome,
    listDir: async path => (await readdir(path, { withFileTypes: true })).filter(d => d.isDirectory()).map(d => d.name),
    hasDefaultDir: async path => stat(path).then(s => s.isDirectory(), () => false),
    profilesRoot,
    homeDir,
    claudePath: () => claudePath,
  });

  const db = bb.storage.database();
  bb.storage.migrate(db, SKILLS_CACHE_MIGRATIONS);
  try { db.exec('PRAGMA incremental_vacuum;'); } catch { /* best effort */ }
  const skillsCacheRoot = join(homedir(), '.cache', 'bb-claude-connectors', 'skills');
  const skillsCache = new SqliteSkillCache(db, skillsCacheRoot);
  const skillsService = new SkillsService({
    tokenInfo: (profile, force) => service.tokenInfo(profile, force),
    authed: (profile, fn) => service.authed(profile, fn),
    readOrgUuid: profile => readProfileOrgUuid(service.profileLocation(profile)),
    fetch,
    cache: skillsCache,
    now: Date.now,
  });

  // configure() is synchronous, so choices, skills toggles and policies live in memory, backed by kv.
  const kv = bb.storage.kv;
  const threads = new Map<string, Choice>();
  const projects = new Map<string, Choice>();
  /** A new-thread composer's pick, applied to that project's next thread at its first dispatch. */
  const drafts = new Map<string, Choice>();
  const threadSkills = new Map<string, boolean>();
  const draftSkills = new Map<string, boolean>();
  const policies = new Map<string, Overrides>();
  const modes = new Map<string, ConnectorModes>();
  /** Each started thread's owner, recorded at its first dispatch. */
  const owners = new Map<string, string>();
  /** A thread's own connector list; absent means every connector of its profile. */
  const onlys = new Map<string, string[]>();
  /** Threads that pass nothing on to the threads they start. */
  const unshared = new Set<string>();
  let fallback: Choice | undefined;
  let skillsDefault = true;
  for (const key of await kv.list('thread:')) { const v = await kv.get<Choice>(key); if (v) threads.set(key.slice(7), v); }
  for (const key of await kv.list('project:')) { const v = await kv.get<Choice>(key); if (v) projects.set(key.slice(8), v); }
  for (const key of await kv.list('draft:')) { const v = await kv.get<Choice>(key); if (v) drafts.set(key.slice(6), v); }
  for (const key of await kv.list('skills:')) { const v = await kv.get<boolean>(key); if (typeof v === 'boolean') threadSkills.set(key.slice(7), v); }
  for (const key of await kv.list('draft-skills:')) { const v = await kv.get<boolean>(key); if (typeof v === 'boolean') draftSkills.set(key.slice(13), v); }
  for (const key of await kv.list('policy:')) { const v = await kv.get<Overrides>(key); if (v) policies.set(key.slice(7), v); }
  for (const key of await kv.list('modes:')) { const v = await kv.get<ConnectorModes>(key); if (v) modes.set(key.slice(6), v); }
  for (const key of await kv.list('owner:')) { const v = await kv.get<string>(key); if (v) owners.set(key.slice(6), v); }
  for (const key of await kv.list('only:')) { const v = await kv.get<string[]>(key); if (v) onlys.set(key.slice(5), v); }
  for (const key of await kv.list('unshared:')) unshared.add(key.slice(9));
  fallback = await kv.get<Choice>('default');
  const savedSkillsDefault = await kv.get<boolean>('skillsDefault');
  if (typeof savedSkillsDefault === 'boolean') skillsDefault = savedSkillsDefault;

  const threadGrants = new ThreadGrantStore(kv);
  await threadGrants.load();
  const approvalQueue = new ThreadApprovalQueue();

  bb.events.on('thread.archived', ({ thread }) => { void threadGrants.clear(thread.id); });
  bb.events.on('thread.deleted', ({ thread }) => { void threadGrants.clear(thread.id); });

  const resolve = (threadId: string, projectId: string, seen = new Set<string>()): Resolved => {
    const ownerId = owners.get(threadId);
    seen.add(threadId);
    const owner = ownerId && !seen.has(ownerId) ? { resolved: resolve(ownerId, projectId, seen), share: !unshared.has(ownerId) } : undefined;
    return resolveChoice(threads.get(threadId), projects.get(projectId), fallback, {
      only: onlys.get(threadId) ?? null,
      owner,
      skills: threadSkills.get(threadId),
      skillsDefault,
    });
  };
  const resolveComposer = (threadId: string | null, projectId: string | null): Resolved => {
    if (threadId && projectId) return resolve(threadId, projectId);
    if (projectId) {
      return resolveChoice(drafts.get(projectId), projects.get(projectId), fallback, {
        skills: draftSkills.get(projectId),
        skillsDefault,
      });
    }
    return resolveChoice(undefined, undefined, fallback, { skillsDefault });
  };
  const policyStore = new PolicyStore(policies, kv, modes);
  const policy = (profile: string) => policyStore.get(profile);

  const changed = () => bb.realtime.publish(CHANGED, {});
  const warmSkills = (profile: string | null | undefined) => {
    if (!profile || profile === OFF || profile === 'inherit') return;
    void skillsService.sync(profile).then(() => changed(), () => {});
  };
  // Warm cached org skills for configured defaults without blocking startup.
  const startupProfiles = new Set<string>();
  if (fallback && fallback !== OFF) startupProfiles.add(fallback);
  for (const choice of projects.values()) { if (choice && choice !== OFF) startupProfiles.add(choice); }
  for (const profile of startupProfiles) warmSkills(profile);

  async function setChoice(map: Map<string, Choice>, prefix: string, id: string, value: string) {
    if (value === 'inherit') { await kv.delete(prefix + id); map.delete(id); }
    else { await kv.set(prefix + id, value); map.set(id, value); }
    // Connector names and thread grants belong to one profile, so switching profiles resets both.
    if (map === threads) {
      if (onlys.has(id)) { await kv.delete(`only:${id}`); onlys.delete(id); }
      await threadGrants.clear(id);
    }
    warmSkills(value);
    changed();
  }
  async function setSkillsOverride(map: Map<string, boolean>, prefix: string, id: string, value: 'on' | 'off' | 'inherit') {
    if (value === 'inherit') { await kv.delete(prefix + id); map.delete(id); }
    else { const enabled = value === 'on'; await kv.set(prefix + id, enabled); map.set(id, enabled); }
    changed();
  }
  async function setSkillsDefault(enabled: boolean) {
    await kv.set('skillsDefault', enabled);
    skillsDefault = enabled;
    changed();
  }
  async function setOnly(threadId: string, only: string[] | null) {
    if (only === null) { await kv.delete(`only:${threadId}`); onlys.delete(threadId); }
    else { await kv.set(`only:${threadId}`, only); onlys.set(threadId, only); }
    changed();
  }
  async function setShare(threadId: string, share: boolean) {
    if (share) { await kv.delete(`unshared:${threadId}`); unshared.delete(threadId); }
    else { await kv.set(`unshared:${threadId}`, true); unshared.add(threadId); }
    changed();
  }
  async function setDefault(value: string) {
    if (value === 'inherit') value = OFF;
    await kv.set('default', value);
    fallback = value;
    warmSkills(value);
    changed();
  }
  async function setAccess({ profile, connector: connectorName, tool: toolName, access, signal }:
    { profile: string; connector: string; tool: string; access: Access; signal?: AbortSignal }) {
    const found = await service.connector(profile, connectorName, signal);
    if (!(await service.tools(profile, found, signal)).some(t => t.name === toolName))
      throw new UserFacingError(`${found.name} has no tool "${toolName}".`);
    if (policyStore.getMode(profile, found.name) === 'off' && access !== 'off') {
      await policyStore.setConnectorMode(profile, found.name, DEFAULT_CONNECTOR_MODE);
    }
    await policyStore.setAccess(profile, policyKey(found.name, toolName), access);
    changed();
    return found.name;
  }
  async function setConnectorMode({ profile, connector: connectorName, mode, clearOverrides = true, keepOffOverrides = false, signal }:
    { profile: string; connector: string; mode: ConnectorMode; clearOverrides?: boolean; keepOffOverrides?: boolean; signal?: AbortSignal }) {
    const found = await service.connector(profile, connectorName, signal);
    await policyStore.setConnectorMode(profile, found.name, mode, { clearOverrides, keepOffOverrides });
    changed();
    return found.name;
  }
  async function clearConnectorOverrides({ profile, connector: connectorName, signal }:
    { profile: string; connector: string; signal?: AbortSignal }) {
    const found = await service.connector(profile, connectorName, signal);
    await policyStore.clearConnectorOverrides(profile, found.name);
    changed();
    return found.name;
  }

  const message = (error: unknown) => error instanceof Error ? error.message : String(error);
  async function checkProfile(value: string, { allowSentinels = true } = {}) {
    if (allowSentinels && (value === OFF || value === 'inherit')) return;
    if (!isProfileName(value) || !(await service.profiles()).includes(value))
      throw new UserFacingError(`Unknown profile "${value}". Profiles: ${(await service.profiles()).join(', ')}.`);
  }

  const bounded = (value: unknown) => boundText(value, MAX_OUTPUT);
  const failure = (error: unknown) => ({
    content: [{ type: 'text' as const, text: error instanceof UserFacingError ? error.message : `Claude Connectors error: ${error instanceof Error ? error.message : String(error)}` }],
    isError: true,
  });
  const accessOf = (threadId: string, projectId: string) => {
    const { profile, readOnly, only, skills } = resolve(threadId, projectId);
    if (!profile) throw new UserFacingError('Claude connectors are off for this thread. The person can turn them on with `bb claude-connectors use <profile>`.');
    return { profile, readOnly, only, skills };
  };
  const skillsAccessOf = (threadId: string, projectId: string) => {
    const access = accessOf(threadId, projectId);
    if (!access.skills) {
      throw new UserFacingError(
        `Profile skills are off for this thread. The person can turn them on from the Claude connectors chip (s) or with \`bb claude-connectors skills-toggle on\`.`,
      );
    }
    return access;
  };
  /** Refuses a connector outside the thread's list; the name is the profile's own spelling. */
  const requireInScope = (only: string[] | null, connector: string) => {
    if (!inScope(only, connector)) throw new UserFacingError(`${connector} is not enabled for this thread. The person chooses its connectors from the connectors chip.`);
  };

  bb.agents.registerTool({
    name: 'claude_connectors_list',
    description: 'List the claude.ai connectors (Slack, Snowflake, HubSpot, Claude in Chrome, ...) available to this thread, or with `connector` set, that connector\'s tools, access ("allow", "ask", or "off") and input schemas. Pass `tool` with `connector` to inspect one tool\'s full inputSchema when a large connector omits schemas. Off unless the person turns connectors on for this thread; try it when asked to use one of these apps or browser tools.',
    presentation: { label: { pending: 'Listing Claude connectors', completed: 'Listed Claude connectors' } },
    parameters: z.object({
      connector: z.string().min(1).optional().describe('Connector name, such as "Slack" or "Claude in Chrome". Omit to list connectors.'),
      tool: z.string().min(1).optional().describe('Optional tool name (requires `connector`) to return just that tool and its full inputSchema.'),
    }),
    async execute({ connector, tool }, ctx) {
      try {
        const { profile, readOnly, only } = accessOf(ctx.threadId, ctx.projectId);
        if (!connector) {
          const list = await service.connectors(profile, ctx.signal);
          return bounded({
            profile,
            readOnlyThread: readOnly,
            connectors: list.map(c => c.name).filter(name => inScope(only, name)),
            next: 'Call again with `connector` to see its tools.',
          });
        }
        const found = await service.connector(profile, connector, ctx.signal);
        requireInScope(only, found.name);
        const mode = policyStore.getMode(profile, found.name);
        const tools = await service.toolViews({
          profile,
          connector: found,
          overrides: policy(profile),
          mode,
          threadGrants: threadGrants.get(ctx.threadId),
          readOnly,
          withSchema: true,
          signal: ctx.signal,
        });
        const visible = tools.map(({ overridden: _overridden, ...rest }) => rest);
        const filtered = tool
          ? visible.filter(t => t.name === tool || t.name.toLowerCase() === tool.toLowerCase())
          : visible;
        if (tool && filtered.length === 0) {
          throw new UserFacingError(`${found.name} has no tool "${tool}". Call claude_connectors_list with only \`connector\` to list its tools.`);
        }
        return formatConnectorToolList({
          profile,
          connector: found.name,
          mode,
          readOnlyThread: readOnly,
          tools: filtered,
          note: 'Tools marked access "ask" prompt the person for approval inline when called via claude_connectors_call. Tools marked access "off" are blocked for the listed reason.',
        }, MAX_OUTPUT);
      } catch (error) { return failure(error); }
    },
  });

  /** Resolves the thread's local workspace path on the BB server host for native artefact calls. */
  async function localWorkspaceDir(threadId: string, signal?: AbortSignal): Promise<string | undefined> {
    try {
      const [{ primaryHostId }, thread] = await Promise.all([
        bb.sdk.system.config({ signal }),
        bb.sdk.threads.get({ threadId, signal }),
      ]);
      if (!primaryHostId || !thread.environmentId) return undefined;
      const environment = await bb.sdk.environments.get({ environmentId: thread.environmentId, signal });
      if (environment.hostId !== primaryHostId || !environment.path) return undefined;
      const dir = environment.path;
      return await stat(dir).then(s => (s.isDirectory() ? dir : undefined), () => undefined);
    } catch {
      return undefined;
    }
  }

  bb.agents.registerTool({
    name: 'claude_connectors_call',
    description: 'Call one tool on a claude.ai connector. Check its input schema with claude_connectors_list first. Tools marked access "ask" pause for inline user approval when called; tools marked access "off" are refused.',
    presentation: { label: { pending: 'Calling a Claude connector', completed: 'Called a Claude connector' } },
    parameters: z.object({
      connector: z.string().min(1).describe('Connector name, such as "Slack".'),
      tool: z.string().min(1).describe('Tool name from claude_connectors_list.'),
      arguments: z.record(z.string(), z.unknown()).default({}),
    }),
    async execute({ connector: connectorName, tool: toolName, arguments: args }, ctx) {
      let askedUser = false;
      let resolvedConnectorName = connectorName;
      try {
        const { profile, readOnly, only } = accessOf(ctx.threadId, ctx.projectId);
        const { connector, tool } = await service.resolveTool(profile, connectorName, toolName, ctx.signal);
        resolvedConnectorName = connector.name;
        requireInScope(only, connector.name);

        const evaluate = () => decide(connector.name, tool, policy(profile), {
          readOnly,
          mode: policyStore.getMode(profile, connector.name),
          threadGrants: threadGrants.get(ctx.threadId),
        });

        const initialDecision = evaluate();
        if (initialDecision.access === 'off') {
          throw new UserFacingError(refusal(connector.name, tool.name, initialDecision.reason));
        }

        if (initialDecision.access === 'ask') {
          const outcome = await approvalQueue.enqueue(ctx.threadId, async () => {
            const current = evaluate();
            if (current.access === 'allow') return { status: 'approved' as const };
            if (current.access === 'off') {
              throw new UserFacingError(refusal(connector.name, tool.name, current.reason));
            }
            askedUser = true;
            const preview = boundApprovalArgs(args);
            const payload: ApprovalPayload = {
              profile,
              connector: connector.name,
              tool: tool.name,
              ...(tool.description ? { description: tool.description.slice(0, 240) } : {}),
              arguments: preview.arguments,
              ...(preview.truncated ? { truncated: true } : {}),
            };
            const reply = await bb.ui.requestInput({
              threadId: ctx.threadId,
              rendererId: APPROVAL_RENDERER_ID,
              title: `Allow ${connector.name} / ${tool.name}?`,
              payload,
              timeoutMs: APPROVAL_TIMEOUT_MS,
              presentation: {
                label: {
                  pending: `Waiting to approve ${connector.name}/${tool.name}`,
                  completed: `Reviewed ${connector.name}/${tool.name}`,
                },
              },
              describeSubmission: value => describeApprovalSubmission(connector.name, tool.name, value),
            }, { signal: ctx.signal });

            if (reply.outcome !== 'submitted') {
              return { status: 'cancelled' as const, reason: reply.reason };
            }
            const parsed = approvalResponseSchema.safeParse(reply.value);
            if (!parsed.success) {
              return { status: 'denied' as const, note: undefined };
            }
            const choice = parsed.data;
            if (choice.action === 'deny') {
              return { status: 'denied' as const, note: choice.note?.trim() || undefined };
            }
            if (choice.action === 'allow-thread') {
              const grantKey = choice.scope === 'connector'
                ? connectorGrantKey(connector.name)
                : policyKey(connector.name, tool.name);
              await threadGrants.grant(ctx.threadId, grantKey);
            } else if (choice.action === 'always-allow') {
              if (choice.scope === 'connector') {
                await policyStore.setConnectorMode(profile, connector.name, 'allow-all', {
                  clearOverrides: true,
                  keepOffOverrides: true,
                });
              } else {
                await policyStore.setAccess(profile, policyKey(connector.name, tool.name), 'allow');
              }
              changed();
            }
            return { status: 'approved' as const };
          });

          if (outcome.status === 'cancelled') {
            return failure(new UserFacingError(
              outcome.reason === 'timeout'
                ? `Approval for ${connector.name}/${tool.name} timed out without a response.`
                : `Approval for ${connector.name}/${tool.name} was cancelled.`,
            ));
          }
          if (outcome.status === 'denied') {
            // Return a non-error JSON payload so detached idle threads always wake up with the user's decline.
            return bounded({
              status: 'denied',
              connector: connector.name,
              tool: tool.name,
              message: `The user declined ${connector.name}/${tool.name}.`,
              ...(outcome.note ? { note: outcome.note } : {}),
            });
          }
        }

        const cwd = connector.id === ARTIFACT_CONNECTOR.id
          ? await localWorkspaceDir(ctx.threadId, ctx.signal)
          : undefined;
        const result = await service.executeTool({ profile, connector, tool, args, readOnly, cwd, signal: ctx.signal });
        return deliverToolResult(result, { askedUser, connector: connector.name, tool: tool.name, maxChars: MAX_OUTPUT });
      } catch (error) {
        if (askedUser) {
          // After requestInput detached the tool call, return non-error JSON so an idle thread still receives the error.
          return bounded({
            status: 'error',
            connector: resolvedConnectorName,
            tool: toolName,
            error: error instanceof UserFacingError ? error.message : `Claude Connectors error: ${message(error)}`,
          });
        }
        return failure(error);
      }
    },
  });

  const formatBoundedCatalog = (
    catalog: Awaited<ReturnType<typeof skillsService.discoverOrgCatalog>>,
  ): string => {
    const next = 'Call claude_skills_list with `plugin` (id, https://claude.ai/plugins/id/... URL, or name) to inspect a plugin bundle on demand, or claude_skills_read with `scope: "org"` and `skill` for a standalone org skill.';
    const fullPayload = { ...catalog, next };
    const pretty = JSON.stringify(fullPayload, null, 1);
    if (pretty.length <= MAX_OUTPUT) return pretty;
    const compact = JSON.stringify(fullPayload);
    if (compact.length <= MAX_OUTPUT) return compact;

    const keptPlugins: typeof catalog.plugins[number][] = [];
    const keptSkills: typeof catalog.standaloneSkills[number][] = [];
    const makePayload = () => JSON.stringify({
      ...catalog,
      truncated: true,
      totalPlugins: catalog.plugins.length,
      returnedPlugins: keptPlugins.length,
      totalStandaloneSkills: catalog.standaloneSkills.length,
      returnedStandaloneSkills: keptSkills.length,
      plugins: keptPlugins,
      standaloneSkills: keptSkills,
      next,
    });
    // Interleave plugins and standalone skills so neither list starves the other under MAX_OUTPUT.
    let pi = 0;
    let si = 0;
    let pluginsFull = false;
    let skillsFull = false;
    while ((!pluginsFull && pi < catalog.plugins.length) || (!skillsFull && si < catalog.standaloneSkills.length)) {
      if (!pluginsFull && pi < catalog.plugins.length) {
        keptPlugins.push(catalog.plugins[pi]!);
        if (makePayload().length > MAX_OUTPUT) {
          keptPlugins.pop();
          pluginsFull = true;
        } else {
          pi++;
        }
      }
      if (!skillsFull && si < catalog.standaloneSkills.length) {
        keptSkills.push(catalog.standaloneSkills[si]!);
        if (makePayload().length > MAX_OUTPUT) {
          keptSkills.pop();
          skillsFull = true;
        } else {
          si++;
        }
      }
    }
    return makePayload();
  };

  const formatBoundedInspectedPlugin = (
    inspected: Awaited<ReturnType<typeof skillsService.inspectOrgPlugin>>,
  ): string => {
    const next = 'Call claude_skills_read with `plugin` and `skill` (or `file`) to read any file inside this bundle.';
    const full = { ...inspected, next };
    const pretty = JSON.stringify(full, null, 1);
    if (pretty.length <= MAX_OUTPUT) return pretty;
    const compact = JSON.stringify(full);
    if (compact.length <= MAX_OUTPUT) return compact;

    const keptFiles: string[] = [];
    const makePayload = () => JSON.stringify({
      ...inspected,
      plugin: {
        ...inspected.plugin,
        filesTruncated: true,
        totalFiles: inspected.plugin.files.length,
        files: keptFiles,
      },
      next,
    });
    for (const file of inspected.plugin.files) {
      keptFiles.push(file);
      if (makePayload().length > MAX_OUTPUT) { keptFiles.pop(); break; }
    }
    const candidate = makePayload();
    return candidate.length <= MAX_OUTPUT ? candidate : bounded(full);
  };

  bb.agents.registerTool({
    name: 'claude_skills_list',
    description: 'List synced org skills or inspect one skill\'s files. Only when the user asks to search the org catalogue or shares a claude.ai plugin link, ID, or name, pass `scope: "org"`, `query`, or `plugin` to inspect unenabled org items on demand; never proactively browse unenabled bundles.',
    presentation: { label: { pending: 'Listing Claude org skills', completed: 'Listed Claude org skills' } },
    parameters: z.object({
      skill: z.string().min(1).optional().describe('Synced skill id (e.g. "org-eng:pr-review") to inspect its bundled files.'),
      scope: z.enum(['enabled', 'org']).optional().describe('"enabled" (default) lists synced skills; "org" searches all org plugins and standalone skills (including unenabled ones) when explicitly requested.'),
      plugin: z.string().min(1).optional().describe('Org plugin id (plugin_...), https://claude.ai/plugins/id/plugin_... URL, or plugin name to inspect on demand without enabling it.'),
      query: z.string().min(1).optional().describe('Filter org plugins and standalone skills by id, name, marketplace, or description (implies scope "org").'),
      refresh: z.boolean().optional().describe('Set true to force a fresh fetch from claude.ai.'),
    }),
    async execute({ skill, scope, plugin, query, refresh }, ctx) {
      try {
        if (plugin) {
          const { profile } = accessOf(ctx.threadId, ctx.projectId);
          const inspected = await skillsService.inspectOrgPlugin(profile, plugin, { refresh, signal: ctx.signal });
          return formatBoundedInspectedPlugin(inspected);
        }
        if (scope === 'org' || query) {
          const { profile } = accessOf(ctx.threadId, ctx.projectId);
          const catalog = await skillsService.discoverOrgCatalog(profile, { query, refresh, signal: ctx.signal });
          return formatBoundedCatalog(catalog);
        }
        const { profile } = skillsAccessOf(ctx.threadId, ctx.projectId);
        const listed = await skillsService.list(profile, { refresh, signal: ctx.signal });
        if (skill) {
          const wanted = skill.trim().toLowerCase();
          const match = listed.skills.find(s => s.id.toLowerCase() === wanted || s.name.toLowerCase() === wanted);
          if (!match) {
            throw new UserFacingError(`No org skill "${skill}" in profile "${profile}". Available: ${listed.skills.map(s => s.id).join(', ') || 'none'}.`);
          }
          return bounded({
            profile,
            skill: match.id,
            name: match.name,
            description: match.description,
            plugin: match.origin.kind === 'org-plugin' ? match.origin.pluginName : null,
            skillDir: match.skillDir,
            files: match.files,
          });
        }
        return bounded({
          profile,
          syncedAt: listed.syncedAt,
          skills: listed.skills.map(s => ({
            id: s.id,
            name: s.name,
            plugin: s.origin.kind === 'org-plugin' ? s.origin.pluginName : null,
            description: s.description,
            skillDir: s.skillDir,
            files: s.files,
          })),
          next: 'Read SKILL.md directly from skillDir on disk when accessible, or call claude_skills_read with a skill id.',
        });
      } catch (error) { return failure(error); }
    },
  });

  bb.agents.registerTool({
    name: 'claude_skills_read',
    description: 'Read SKILL.md or another file from a synced org skill, or when explicitly requested by the user, from an unenabled org plugin (`plugin` id, URL, or name) or standalone org skill (`scope: "org"`).',
    presentation: { label: { pending: 'Reading Claude org skill', completed: 'Read Claude org skill' } },
    parameters: z.object({
      skill: z.string().min(1).optional().describe('Synced skill id (e.g. "org-eng:pr-review"), short skill name with `plugin`, or standalone org skill id/name with `scope: "org"`.'),
      plugin: z.string().min(1).optional().describe('Org plugin id (plugin_...), https://claude.ai/plugins/id/plugin_... URL, or name to read from on demand without enabling it.'),
      file: z.string().min(1).optional().describe('Relative path inside the skill directory (default "SKILL.md"), or relative to bundle root when `plugin` is set without `skill`.'),
      scope: z.enum(['enabled', 'org']).optional().describe('Set "org" with `skill` (no `plugin`) to read an unenabled standalone org skill.'),
    }),
    async execute({ skill, plugin, file, scope }, ctx) {
      try {
        if (plugin) {
          const { profile } = accessOf(ctx.threadId, ctx.projectId);
          const result = await skillsService.readOrgPluginFile(profile, plugin, { skill, file, signal: ctx.signal });
          return bounded(result);
        }
        if (scope === 'org') {
          const { profile } = accessOf(ctx.threadId, ctx.projectId);
          if (!skill) throw new UserFacingError('Specify `skill` (id or name) when reading a standalone org skill with `scope: "org"`.');
          const result = await skillsService.readStandaloneOrgSkillFile(profile, skill, file, { signal: ctx.signal });
          return bounded(result);
        }
        const { profile } = skillsAccessOf(ctx.threadId, ctx.projectId);
        if (!skill) throw new UserFacingError('Specify `skill` to read a synced org skill, or `plugin` to read from an org plugin.');
        const result = await skillsService.read(profile, skill, file, { signal: ctx.signal });
        return bounded(result);
      } catch (error) { return failure(error); }
    },
  });

  bb.ui.registerMentionProvider({
    id: SKILLS_MENTION_PROVIDER_ID,
    label: 'Claude org skills',
    triggers: ['$', '@'],
    search: async ({ trigger, query, projectId, threadId }) => {
      const resolved = resolveComposer(threadId, projectId);
      if (!resolved.profile || !resolved.skills) return [];
      if (trigger === '@' && query.trim() === '') return [];
      let summaries = skillsService.cachedSummaries(resolved.profile);
      if (skillsService.lastSyncedAt(resolved.profile) === null) {
        try {
          summaries = (await skillsService.list(resolved.profile, { signal: AbortSignal.timeout(1_600) })).skills;
        } catch {
          return [];
        }
      }
      return searchSkillMentions(resolved.profile, summaries, query);
    },
    resolve: async itemId => {
      const target = decodeSkillMentionId(itemId);
      if (!target) throw new Error(`Unreadable org skill mention ${JSON.stringify(itemId)}.`);
      const result = await skillsService.read(target.profile, target.skillId, 'SKILL.md', { signal: AbortSignal.timeout(9_000) });
      return { context: formatResolvedSkillMention(result) };
    },
  });

  // Every session gets the tools: a Codex thread keeps its start-time tool list for life, even across resume.
  // The tools check access per call, so turning connectors or skills on works from the thread's next call.
  bb.agents.configure(ctx => {
    const tools = ['claude_connectors_list', 'claude_connectors_call', 'claude_skills_list', 'claude_skills_read'];
    const resolved = resolve(ctx.thread.id, ctx.project.id);
    if (!resolved.profile) return { tools, skills: [] };
    const parts = [
      `Claude connectors from the "${resolved.profile}" Claude profile are available through claude_connectors_list and claude_connectors_call. `
        + 'They act as the person in that workspace. '
        + (resolved.readOnly ? 'This thread has read-only access from the thread that started it. '
          : 'Write tools marked access "ask" prompt the person for inline approval with your exact arguments when called; invoke them directly when asked rather than sending the person to settings. For auto-allowed write tools, confirm unexpected writes before calling. ')
        + 'These tools answer only during this thread\'s own turn. A background sub-agent or a built-in Workflow worker that outlives the turn gets an error or no reply. '
        + 'Call them in this turn or from a foreground sub-agent. For workers that need connectors, use a BB workflow: its workers get this thread\'s connectors read-only.',
    ];
    if (resolved.skills) {
      const summaries = skillsService.cachedSummaries(resolved.profile);
      if (skillsService.lastSyncedAt(resolved.profile) === null) warmSkills(resolved.profile);
      parts.push(formatSkillsInstruction(resolved.profile, summaries));
    }
    return {
      tools,
      skills: [],
      instructions: parts.join('\n\n'),
    };
  });

  bb.experimental_hooks.on('message.dispatch', async ctx => {
    if (ctx.thread.status !== 'pending') return { action: 'proceed' };
    const owner = ownerOf(ctx.thread);
    if (owner && !owners.has(ctx.thread.id)) { owners.set(ctx.thread.id, owner); await kv.set(`owner:${ctx.thread.id}`, owner); }
    const draftSkill = draftSkills.get(ctx.project.id);
    if (draftSkill !== undefined && !threadSkills.has(ctx.thread.id)) {
      draftSkills.delete(ctx.project.id); await kv.delete(`draft-skills:${ctx.project.id}`);
      await setSkillsOverride(threadSkills, 'skills:', ctx.thread.id, draftSkill ? 'on' : 'off');
    }
    const draft = drafts.get(ctx.project.id);
    if (draft === undefined || threads.has(ctx.thread.id)) return { action: 'proceed' };
    drafts.delete(ctx.project.id); await kv.delete(`draft:${ctx.project.id}`);
    await setChoice(threads, 'thread:', ctx.thread.id, draft);
    return { action: 'proceed' };
  });

  bb.rpc.register(rpcContract, {
    state: async () => {
      const list = await bb.sdk.projects.list();
      const profileNames = await service.profiles();
      const profileModes: Record<string, ConnectorModes> = {};
      for (const p of profileNames) {
        const m = policyStore.getModes(p);
        if (Object.keys(m).length > 0) profileModes[p] = { ...m };
      }
      return {
        profiles: profileNames,
        defaultChoice: fallback ?? OFF,
        skillsDefault,
        projects: list.map(p => ({ id: p.id, name: p.name, choice: projects.get(p.id) ?? null })),
        modes: profileModes,
      };
    },
    thread: async ({ threadId, projectId }) => {
      const ownerId = owners.get(threadId);
      const ownerResolved = ownerId ? resolve(ownerId, projectId) : null;
      const owner = ownerId && ownerResolved
        ? { profile: ownerResolved.profile, share: !unshared.has(ownerId), skills: ownerResolved.skills }
        : null;
      return {
        threadId,
        own: threads.get(threadId) ?? null,
        ownSkills: threadSkills.get(threadId) ?? null,
        resolved: resolve(threadId, projectId),
        share: !unshared.has(threadId),
        owner,
      };
    },
    setOnly: async ({ threadId, only }) => { await setOnly(threadId, only); return null; },
    setShare: async ({ threadId, share }) => { await setShare(threadId, share); return null; },
    setThread: async ({ threadId, value }) => { await checkProfile(value); await setChoice(threads, 'thread:', threadId, value); return null; },
    setThreadSkills: async ({ threadId, value }) => { await setSkillsOverride(threadSkills, 'skills:', threadId, value); return null; },
    draft: async ({ projectId }) => ({
      projectId,
      own: drafts.get(projectId) ?? null,
      ownSkills: draftSkills.get(projectId) ?? null,
      resolved: resolveChoice(drafts.get(projectId), projects.get(projectId), fallback, {
        skills: draftSkills.get(projectId),
        skillsDefault,
      }),
    }),
    setDraft: async ({ projectId, value }) => { await checkProfile(value); await setChoice(drafts, 'draft:', projectId, value); return null; },
    setDraftSkills: async ({ projectId, value }) => { await setSkillsOverride(draftSkills, 'draft-skills:', projectId, value); return null; },
    setProject: async ({ projectId, value }) => { await checkProfile(value); await setChoice(projects, 'project:', projectId, value); return null; },
    setDefault: async ({ value }) => { await checkProfile(value); await setDefault(value); return null; },
    setSkillsDefault: async ({ enabled }) => { await setSkillsDefault(enabled); return null; },
    connectors: async ({ profile }) => {
      try {
        await checkProfile(profile, { allowSentinels: false });
        const list = await service.connectors(profile);
        return { connectors: list.map(c => c.name), modes: { ...policyStore.getModes(profile) }, error: null };
      } catch (error) {
        return { connectors: [], modes: {}, error: message(error) };
      }
    },
    skills: async ({ profile, refresh }) => {
      try {
        await checkProfile(profile, { allowSentinels: false });
        const listed = await skillsService.list(profile, { refresh });
        return { skills: listed.skills.map(toSkillRow), syncedAt: listed.syncedAt, error: null };
      } catch (error) {
        return { skills: [], syncedAt: skillsService.lastSyncedAt(profile), error: message(error) };
      }
    },
    tools: async ({ profile, connector }) => {
      try {
        await checkProfile(profile, { allowSentinels: false });
        const found = await service.connector(profile, connector);
        const mode = policyStore.getMode(profile, found.name);
        const rows = await service.toolViews({
          profile,
          connector: found,
          overrides: policy(profile),
          mode,
          readOnly: false,
          withSchema: false,
        });
        return {
          mode,
          tools: rows.map(({ name, description, readOnly, access, overridden }) => ({
            name, description, readOnly, access, overridden,
          })),
          error: null,
        };
      } catch (error) {
        return { mode: DEFAULT_CONNECTOR_MODE, tools: [], error: message(error) };
      }
    },
    setAccess: async ({ profile, connector, tool, access }) => {
      await checkProfile(profile, { allowSentinels: false });
      await setAccess({ profile, connector, tool, access });
      return null;
    },
    setConnectorMode: async ({ profile, connector, mode }) => {
      await checkProfile(profile, { allowSentinels: false });
      await setConnectorMode({ profile, connector, mode, clearOverrides: true });
      return null;
    },
    clearConnectorOverrides: async ({ profile, connector }) => {
      await checkProfile(profile, { allowSentinels: false });
      await clearConnectorOverrides({ profile, connector });
      return null;
    },
  });

  const usage = [
    'bb claude-connectors status',
    'bb claude-connectors use <profile|off|inherit> [--project] [--thread <id>]',
    'bb claude-connectors default <profile|off>',
    'bb claude-connectors connectors [--profile <name>]',
    'bb claude-connectors tools <connector> [--profile <name>]',
    'bb claude-connectors allow <connector> <tool> [--ask|--off] [--profile <name>]',
    'bb claude-connectors mode <connector> <allow-all|ask-writes|read-only|off> [--profile <name>]',
    'bb claude-connectors skills [--profile <name>] [--refresh]',
    'bb claude-connectors skills-toggle <on|off|inherit> [--thread <id>]',
    'bb claude-connectors skills-default <on|off>',
    'bb claude-connectors catalog [query] [--profile <name>] [--plugins|--skills] [--unenabled] [--refresh] [--json]',
    'bb claude-connectors inspect <plugin-id|url|name|skill-id> [--profile <name>] [--skill <name>] [--file <path>] [--standalone] [--refresh] [--json]',
  ];
  const flag = (argv: string[], name: string) => {
    const i = argv.indexOf(name);
    if (i < 0) return undefined;
    const value = argv[i + 1];
    argv.splice(i, value === undefined || value.startsWith('--') ? 1 : 2);
    return value === undefined || value.startsWith('--') ? '' : value;
  };
  const boolFlag = (argv: string[], name: string) => {
    const i = argv.indexOf(name);
    if (i < 0) return false;
    argv.splice(i, 1);
    return true;
  };

  bb.cli.register({
    name: 'claude-connectors',
    summary: 'Choose which Claude profile\'s claude.ai connectors and org skills a thread or project uses',
    commands: [
      { name: 'status', summary: 'Show the profile this thread resolves to, and why', usage: usage[0] },
      { name: 'use', summary: 'Pick a profile for this thread, or with --project for the project', usage: usage[1] },
      { name: 'default', summary: 'Set the global default profile', usage: usage[2] },
      { name: 'connectors', summary: 'List a profile\'s connectors', usage: usage[3] },
      { name: 'tools', summary: 'List a connector\'s tools and their access', usage: usage[4] },
      { name: 'allow', summary: 'Set a tool to allow, or --ask / --off', usage: usage[5] },
      { name: 'mode', summary: 'Set a connector\'s write policy (allow-all, ask-writes, read-only, off)', usage: usage[6] },
      { name: 'skills', summary: 'List synced organisation skills for a profile', usage: usage[7] },
      { name: 'skills-toggle', summary: 'Turn profile org skills on, off or inherit for a thread', usage: usage[8] },
      { name: 'skills-default', summary: 'Set the global default for including profile org skills', usage: usage[9] },
      { name: 'catalog', summary: 'Search all org plugins and standalone skills (enabled and unenabled)', usage: usage[10] },
      { name: 'inspect', summary: 'Inspect or read files from an org plugin or standalone skill on demand', usage: usage[11] },
    ],
    async run(input, ctx) {
      const argv = [...input];
      const out = (text: string) => ({ exitCode: 0, stdout: `${text}\n` });
      try {
        claudePath = (await settings.get()).executable || 'claude';
        const command = argv.shift();
        const profileFlag = flag(argv, '--profile');
        const profileArg = async () => {
          if (profileFlag) { await checkProfile(profileFlag); return profileFlag; }
          const resolved = ctx.threadId && ctx.projectId ? resolve(ctx.threadId, ctx.projectId).profile : fallback && fallback !== OFF ? fallback : null;
          if (!resolved) throw new UserFacingError('No profile selected here. Add --profile <name>.');
          return resolved;
        };
        switch (command) {
          case 'status': {
            const lines = [
              `Profiles: ${(await service.profiles()).join(', ') || 'none found'}`,
              `Global default: ${fallback ?? 'off'}`,
              `Profile skills default: ${skillsDefault ? 'on' : 'off'}`,
            ];
            if (ctx.projectId) lines.push(`Project default: ${projects.get(ctx.projectId) ?? 'inherit'}`);
            if (ctx.threadId && ctx.projectId) {
              const r = resolve(ctx.threadId, ctx.projectId);
              lines.push(`This thread: ${r.profile ?? 'off'} (from ${r.source}${r.readOnly ? ', read-only' : ''})`);
              if (r.profile) lines.push(`Profile skills: ${r.skills ? 'on' : 'off'}`);
              if (r.profile && r.only) lines.push(`Connectors: ${r.only.join(', ') || 'none'}`);
              lines.push(`Shares with the threads it starts: ${unshared.has(ctx.threadId) ? 'no' : 'yes, read-only'}`);
            }
            return out(lines.join('\n'));
          }
          case 'use': {
            const projectScope = flag(argv, '--project') !== undefined;
            const threadId = flag(argv, '--thread') || ctx.threadId;
            const value = argv[0];
            if (!value) throw new UserFacingError(`Usage: ${usage[1]}`);
            await checkProfile(value);
            if (projectScope) {
              if (!ctx.projectId) throw new UserFacingError('No project here. Run it inside a BB thread or project.');
              await setChoice(projects, 'project:', ctx.projectId, value);
              return out(`Project default set to ${value}.`);
            }
            if (!threadId) throw new UserFacingError('No thread here. Add --thread <id>.');
            await setChoice(threads, 'thread:', threadId, value);
            return out(`Thread ${threadId} set to ${value}. A newly enabled thread gets the tools from its next turn.`);
          }
          case 'default': {
            const value = argv[0];
            if (!value || value === 'inherit') throw new UserFacingError(`Usage: ${usage[2]}`);
            await checkProfile(value);
            await setDefault(value);
            return out(`Global default set to ${value}.`);
          }
          case 'connectors': {
            const profile = await profileArg();
            return out(`${profile}: ${(await service.connectors(profile, ctx.signal)).map(c => c.name).join(', ')}`);
          }
          case 'tools': {
            const profile = await profileArg();
            if (!argv[0]) throw new UserFacingError(`Usage: ${usage[4]}`);
            const found = await service.connector(profile, argv[0], ctx.signal);
            const mode = policyStore.getMode(profile, found.name);
            const views = await service.toolViews({
              profile, connector: found, overrides: policy(profile), mode, readOnly: false, withSchema: false, signal: ctx.signal,
            });
            const mark = (access: Access) => access === 'allow' ? '✓' : access === 'ask' ? '?' : '·';
            const header = `${found.name} (${mode})`;
            return out([header, ...views.map(v => `${mark(v.access)} ${v.name}${v.readOnly ? '' : '  (writes)'}`)].join('\n'));
          }
          case 'allow': {
            const profile = await profileArg();
            const off = flag(argv, '--off') !== undefined;
            const ask = flag(argv, '--ask') !== undefined;
            if (off && ask) throw new UserFacingError('Choose either --ask or --off, not both.');
            const [connectorName, toolName] = argv;
            if (!connectorName || !toolName) throw new UserFacingError(`Usage: ${usage[5]}`);
            const access: Access = off ? 'off' : ask ? 'ask' : 'allow';
            const name = await setAccess({ profile, connector: connectorName, tool: toolName, access, signal: ctx.signal });
            return out(`${profile}: ${name}/${toolName} is now ${access}.`);
          }
          case 'mode': {
            const profile = await profileArg();
            const [connectorName, rawMode] = argv;
            const parsedMode = connectorModeSchema.safeParse(rawMode);
            if (!connectorName || !parsedMode.success) throw new UserFacingError(`Usage: ${usage[6]}`);
            const name = await setConnectorMode({ profile, connector: connectorName, mode: parsedMode.data, clearOverrides: true, signal: ctx.signal });
            return out(`${profile}: ${name} mode is now ${parsedMode.data}.`);
          }
          case 'skills': {
            const profile = await profileArg();
            const refresh = flag(argv, '--refresh') !== undefined;
            const listed = await skillsService.list(profile, { refresh, signal: ctx.signal });
            if (listed.skills.length === 0) return out(`${profile}: no org skills synced.`);
            const synced = listed.syncedAt ? new Date(listed.syncedAt).toISOString() : 'never';
            const rows = listed.skills.map(s => `  ${s.id} (${s.files.length} file${s.files.length === 1 ? '' : 's'})`);
            return out(`${profile}: ${listed.skills.length} skill${listed.skills.length === 1 ? '' : 's'} (synced ${synced})\n${rows.join('\n')}`);
          }
          case 'skills-toggle': {
            const threadId = flag(argv, '--thread') || ctx.threadId;
            const value = argv[0];
            if (value !== 'on' && value !== 'off' && value !== 'inherit') throw new UserFacingError(`Usage: ${usage[8]}`);
            if (!threadId) throw new UserFacingError('No thread here. Add --thread <id>.');
            await setSkillsOverride(threadSkills, 'skills:', threadId, value);
            return out(`Thread ${threadId} profile skills set to ${value}.`);
          }
          case 'skills-default': {
            const value = argv[0];
            if (value !== 'on' && value !== 'off') throw new UserFacingError(`Usage: ${usage[9]}`);
            await setSkillsDefault(value === 'on');
            return out(`Global profile skills default set to ${value}.`);
          }
          case 'catalog': {
            const profile = await profileArg();
            const onlyPlugins = boolFlag(argv, '--plugins');
            const onlySkills = boolFlag(argv, '--skills');
            if (onlyPlugins && onlySkills) throw new UserFacingError('Choose either --plugins or --skills, not both.');
            const unenabledOnly = boolFlag(argv, '--unenabled');
            const refresh = boolFlag(argv, '--refresh');
            const asJson = boolFlag(argv, '--json');
            const unknownFlag = argv.find(a => a.startsWith('--'));
            if (unknownFlag) throw new UserFacingError(`Unknown flag "${unknownFlag}". Usage: ${usage[10]}`);
            const query = argv.join(' ').trim() || undefined;
            const discovered = await skillsService.discoverOrgCatalog(profile, { query, refresh, signal: ctx.signal });
            const plugins = onlySkills
              ? []
              : unenabledOnly
                ? discovered.plugins.filter(p => !p.enabled)
                : discovered.plugins;
            const standaloneSkills = onlyPlugins
              ? []
              : unenabledOnly
                ? discovered.standaloneSkills.filter(s => !s.enabled)
                : discovered.standaloneSkills;
            if (asJson) {
              return out(JSON.stringify({
                ...discovered,
                plugins,
                standaloneSkills,
              }, null, 2));
            }
            const lines: string[] = [
              `${profile}: ${plugins.length} org plugin${plugins.length === 1 ? '' : 's'}, ${standaloneSkills.length} standalone org skill${standaloneSkills.length === 1 ? '' : 's'}${discovered.truncated ? ' (plugin list truncated at page cap)' : ''}`,
            ];
            if (plugins.length > 0) {
              lines.push('Plugins:');
              for (const p of plugins) {
                const mark = p.enabled ? '✓' : '·';
                const mkt = p.marketplace ? ` [${p.marketplace}]` : '';
                const desc = p.description ? ` - ${p.description.replace(/\s+/g, ' ').slice(0, 100)}` : '';
                lines.push(`  ${mark} ${p.name} (${p.id}${mkt}, v${p.version})${desc}`);
              }
            }
            if (standaloneSkills.length > 0) {
              lines.push('Standalone skills:');
              for (const s of standaloneSkills) {
                const mark = s.enabled ? '✓' : '·';
                const hidden = s.disableModelInvocation ? ' [disable-model-invocation]' : '';
                const backing = s.backingPluginId ? `, plugin ${s.backingPluginId}` : '';
                const desc = s.description ? ` - ${s.description.replace(/\s+/g, ' ').slice(0, 100)}` : '';
                lines.push(`  ${mark} ${s.name} (${s.id}${backing})${hidden}${desc}`);
              }
            }
            return out(lines.join('\n'));
          }
          case 'inspect': {
            const profile = await profileArg();
            const skillName = flag(argv, '--skill');
            const filePath = flag(argv, '--file');
            const standalone = boolFlag(argv, '--standalone');
            const refresh = boolFlag(argv, '--refresh');
            const asJson = boolFlag(argv, '--json');
            const unknownFlag = argv.find(a => a.startsWith('--'));
            if (unknownFlag) throw new UserFacingError(`Unknown flag "${unknownFlag}". Usage: ${usage[11]}`);
            const target = argv[0];
            if (!target) throw new UserFacingError(`Usage: ${usage[11]}`);

            const formatReadOut = (
              read: { readonly file: string; readonly size: number; readonly binary?: true; readonly content?: string },
            ) => {
              if (asJson) return out(JSON.stringify(read, null, 2));
              if (read.binary) return out(`[binary file: ${read.file}, ${read.size} bytes]`);
              return { exitCode: 0, stdout: read.content ?? '' };
            };

            const isStandalone = standalone || /^skill_[A-Za-z0-9_-]+$/.test(target.trim());
            if (isStandalone) {
              if (filePath !== undefined) {
                const read = await skillsService.readStandaloneOrgSkillFile(profile, target, filePath || 'SKILL.md', { refresh, signal: ctx.signal });
                return formatReadOut(read);
              }
              const inspected = await skillsService.inspectStandaloneOrgSkill(profile, target, { refresh, signal: ctx.signal });
              if (asJson) return out(JSON.stringify(inspected, null, 2));
              const s = inspected.skill;
              const lines = [
                `${s.name} (${s.id})`,
                `Enabled: ${s.enabled ? 'yes' : 'no'}${s.disableModelInvocation ? ' (disable-model-invocation)' : ''}`,
                `Updated: ${s.updatedAt}`,
                ...(s.description ? [`Description: ${s.description}`] : []),
                `Files (${s.files.length}): ${s.files.join(', ') || 'none'}`,
              ];
              return out(lines.join('\n'));
            }

            if (skillName !== undefined || filePath !== undefined) {
              const read = await skillsService.readOrgPluginFile(profile, target, {
                skill: skillName || undefined,
                file: filePath || undefined,
                refresh,
                signal: ctx.signal,
              });
              return formatReadOut(read);
            }

            const inspected = await skillsService.inspectOrgPlugin(profile, target, { refresh, signal: ctx.signal });
            if (asJson) return out(JSON.stringify(inspected, null, 2));
            const p = inspected.plugin;
            const kindTag = p.presentsAs ? `  Presents as: ${p.presentsAs}` : '';
            const lines = [
              `${p.name} (${p.id})`,
              `Marketplace: ${p.marketplace || 'org'}${p.marketplaceKind ? ` (${p.marketplaceKind})` : ''}  Version: ${p.version}  Enabled: ${p.enabled ? 'yes' : 'no'}${kindTag}`,
              ...(p.description ? [`Description: ${p.description}`] : []),
              `Skills (${p.skills.length}): ${p.skills.map(s => `${s.id}${s.disableModelInvocation ? ' [disable-model-invocation]' : ''}`).join(', ') || 'none'}`,
              `Components: agents=${p.components.agents.length}, commands=${p.components.commands.length}, hooks=${p.components.hooks.length}, mcp=${p.components.mcpConfigs.length}`,
              `Files (${p.files.length}):`,
              ...p.files.map(f => `  ${f}`),
            ];
            return out(lines.join('\n'));
          }
          default:
            return { exitCode: command ? 2 : 0, stdout: `${usage.join('\n')}\n` };
        }
      } catch (error) {
        return { exitCode: 1, stderr: `${error instanceof Error ? error.message : String(error)}\n` };
      }
    },
  });
}
