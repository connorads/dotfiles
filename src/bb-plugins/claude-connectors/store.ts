// One module store shared by header chips, the draft chip, the overlay and the settings
// section. State arrives by RPC; realtime only says "refetch".
import { useSyncExternalStore } from 'react';
import type { PluginRpcClient } from '@get-bb/plugin-sdk/app';
import type { DraftView, ResolvedView, rpcContract, SkillSummaryRow, StateView, ThreadView } from './contracts.ts';
import { connectorPolicyKey, DEFAULT_CONNECTOR_MODE, type ConnectorMode } from './src/policy.ts';

export type Rpc = PluginRpcClient<typeof rpcContract>;
export type Target = { kind: 'thread'; threadId: string; projectId: string } | { kind: 'draft'; projectId: string };
export type Anchor = { top: number; right: number; bottom: number; left: number } | null;
export type Open = { target: Target; anchor: Anchor; instant: boolean; from?: HTMLElement | null } | null;
export type Connectors = { list: string[]; modes?: Record<string, ConnectorMode>; error: string | null } | 'loading';
export type ProfileSkills = { list: SkillSummaryRow[]; syncedAt: number | null; error: string | null } | 'loading';
/** A popover save: `row` names what is saving; `error` is set once it fails. */
export type Save = { row: string; error: string | null };
/** A failed tool-permission change, kept across Back/tab switches until retried or dismissed. */
export type ToolError = { profile: string; connector: string; tool: string; error: string };

interface State {
  view: StateView | null;
  threads: ReadonlyMap<string, ThreadView & { projectId: string }>;
  drafts: ReadonlyMap<string, DraftView>;
  connectors: ReadonlyMap<string, Connectors>;
  skills: ReadonlyMap<string, ProfileSkills>;
  /** Monotonic counter bumped on realtime CHANGED events and explicit refreshes so ToolsPanel stays in sync. */
  revision: number;
  /** Why the last `state` load failed, until one succeeds. */
  stateError: string | null;
  /** Thread and draft choices whose last load failed, keyed by `loadKey`, until one loads. */
  loadErrors: ReadonlyMap<string, { target: Target; error: string }>;
  /** Popover saves per `loadKey`, in flight or failed. They outlive the popover, so a reopened
   *  popover still waits for a save, and a failure after Escape still shows on the chip. */
  saves: ReadonlyMap<string, Save>;
  /** Failed setAccess saves keyed by `profile\0connector\0tool`, surviving Back and tab switches. */
  toolErrors: ReadonlyMap<string, ToolError>;
  /** The new-thread composer on screen, for the keyboard command. */
  draftProject: string | null;
  open: Open;
}

function emptyState(): State {
  return {
    view: null,
    threads: new Map(),
    drafts: new Map(),
    connectors: new Map(),
    skills: new Map(),
    revision: 0,
    stateError: null,
    loadErrors: new Map(),
    saves: new Map(),
    toolErrors: new Map(),
    draftProject: null,
    open: null,
  };
}

let state: State = emptyState();
const listeners = new Set<() => void>();
const set = (patch: Partial<State>) => { state = { ...state, ...patch }; listeners.forEach(l => l()); };
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
export const snapshot = () => state;
export const useConnectors = () => useSyncExternalStore(subscribe, snapshot);

let client: Rpc | null = null;
export function setClient(rpcClient: Rpc) { client = rpcClient; }
export function rpc(): Rpc {
  if (!client) throw new Error('Claude Connectors is still loading.');
  return client;
}
export const message = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);

/** One key per thread or new-thread draft. */
const threadKey = (threadId: string) => `thread:${threadId}`;
export const loadKey = (target: Target) => target.kind === 'thread' ? threadKey(target.threadId) : `draft:${target.projectId}`;
export const toolErrorKey = (profile: string, connector: string, tool: string) => `${profile}\0${connector}\0${tool}`;

export function setToolError(profile: string, connector: string, tool: string, error: string | null) {
  const key = toolErrorKey(profile, connector, tool);
  const next = new Map(state.toolErrors);
  if (error === null) {
    if (!next.delete(key)) return;
  } else {
    next.set(key, { profile, connector, tool, error });
  }
  set({ toolErrors: next });
}

export function clearToolErrorsForProfile(profile: string) {
  let changed = false;
  const next = new Map(state.toolErrors);
  for (const [key, item] of next) {
    if (item.profile === profile) { next.delete(key); changed = true; }
  }
  if (changed) set({ toolErrors: next });
}

export function setConnectorModeLocal(profile: string, connector: string, mode: ConnectorMode) {
  const key = connectorPolicyKey(connector);
  const current = state.connectors.get(profile);
  const patch: Partial<State> = {};
  if (current && current !== 'loading' && current.error === null) {
    const nextModes: Record<string, ConnectorMode> = { ...current.modes };
    if (mode === DEFAULT_CONNECTOR_MODE) delete nextModes[key];
    else nextModes[key] = mode;
    patch.connectors = new Map(state.connectors).set(profile, { ...current, modes: nextModes });
  }
  if (state.view) {
    const allModes: Record<string, Record<string, ConnectorMode>> = { ...state.view.modes };
    const nextProfileModes: Record<string, ConnectorMode> = { ...allModes[profile] };
    if (mode === DEFAULT_CONNECTOR_MODE) delete nextProfileModes[key];
    else nextProfileModes[key] = mode;
    if (Object.keys(nextProfileModes).length === 0) delete allModes[profile];
    else allModes[profile] = nextProfileModes;
    patch.view = { ...state.view, modes: allModes };
  }
  if (Object.keys(patch).length > 0) set(patch);
}

/** Mounted targets ref-counted so reloadChoices stays bounded and targetFor works before loadThread finishes. */
const mountedTargets = new Map<string, { target: Target; count: number }>();
let usedRegistration = false;
export function registerTarget(target: Target): () => void {
  usedRegistration = true;
  const key = loadKey(target);
  const existing = mountedTargets.get(key);
  mountedTargets.set(key, { target, count: (existing?.count ?? 0) + 1 });
  return () => {
    const cur = mountedTargets.get(key);
    if (!cur) return;
    if (cur.count <= 1) mountedTargets.delete(key);
    else mountedTargets.set(key, { target: cur.target, count: cur.count - 1 });
  };
}

/** Monotonic request sequence per key so out-of-order responses never overwrite newer state. */
const loadSeq = new Map<string, number>();
function nextSeq(key: string): number {
  const n = (loadSeq.get(key) ?? 0) + 1;
  loadSeq.set(key, n);
  return n;
}
function isCurrentSeq(key: string, seq: number): boolean {
  return loadSeq.get(key) === seq;
}

/** Resets module store state; used by unit tests for isolation. */
export function resetStore() {
  state = emptyState();
  mountedTargets.clear();
  usedRegistration = false;
  loadSeq.clear();
  choicesPending = null;
  choicesQueued = false;
}

export function bumpRevision() {
  set({ revision: state.revision + 1 });
}

let choicesPending: Promise<void> | null = null;
let choicesQueued = false;

/**
 * Reloads profiles, defaults, and active choices with trailing coalescing so realtime CHANGED
 * events arriving mid-refresh are never dropped, and retries failed connector lists without
 * blocking subsequent choice refreshes.
 */
export function refresh(): Promise<void> {
  bumpRevision();
  const failed = [...state.connectors].filter(([, c]) => c !== 'loading' && c.error !== null).map(([profile]) => profile);
  const connectorRetries = failed.map(profile => loadConnectors(profile));
  const failedSkills = [...state.skills].filter(([, s]) => s !== 'loading' && s.error !== null).map(([profile]) => profile);
  const skillRetries = failedSkills.map(profile => loadSkills(profile));

  let choicesRun: Promise<void>;
  if (choicesPending) {
    choicesQueued = true;
    choicesRun = choicesPending;
  } else {
    const drain = async () => {
      do {
        choicesQueued = false;
        await reloadChoices();
      } while (choicesQueued);
    };
    const p = drain().finally(() => { if (choicesPending === p) choicesPending = null; });
    choicesPending = p;
    choicesRun = p;
  }

  return Promise.all([choicesRun, ...connectorRetries, ...skillRetries]).then(() => undefined);
}

/** Reloads profiles, defaults and active thread/draft choices; a save waits for this, not for connector lists. */
export async function reloadChoices() {
  const stateSeq = nextSeq('__state__');
  try {
    const view = await rpc().call('state', null);
    if (isCurrentSeq('__state__', stateSeq)) set({ view, stateError: null });
  } catch (cause) {
    if (isCurrentSeq('__state__', stateSeq)) set({ stateError: message(cause) });
  }
  const targets = new Map<string, Target>();
  for (const [key, failed] of state.loadErrors) targets.set(key, failed.target);
  if (state.open) targets.set(loadKey(state.open.target), state.open.target);
  if (usedRegistration) {
    for (const [key, entry] of mountedTargets) targets.set(key, entry.target);
  } else {
    for (const t of state.threads.values()) {
      const target: Target = { kind: 'thread', threadId: t.threadId, projectId: t.projectId };
      targets.set(loadKey(target), target);
    }
    for (const projectId of state.drafts.keys()) {
      const target: Target = { kind: 'draft', projectId };
      targets.set(loadKey(target), target);
    }
  }
  await Promise.all([...targets.values()].map(t => t.kind === 'thread' ? loadThread(t.threadId, t.projectId) : loadDraft(t.projectId)));
}

function loadResult(target: Target, error: string | null): Partial<State> {
  const key = loadKey(target);
  if (error === null && !state.loadErrors.has(key)) return {};
  const loadErrors = new Map(state.loadErrors);
  if (error === null) loadErrors.delete(key); else loadErrors.set(key, { target, error });
  return { loadErrors };
}

/** Errors are kept in `loadErrors`, not thrown; the last loaded value stays. */
export async function loadThread(threadId: string, projectId: string) {
  const target: Target = { kind: 'thread', threadId, projectId };
  const key = loadKey(target);
  const seq = nextSeq(key);
  try {
    const view = await rpc().call('thread', { threadId, projectId });
    if (!isCurrentSeq(key, seq)) return;
    set({ threads: new Map(state.threads).set(threadId, { ...view, projectId }), ...loadResult(target, null) });
  } catch (cause) {
    if (!isCurrentSeq(key, seq)) return;
    set(loadResult(target, message(cause)));
  }
}

export async function loadDraft(projectId: string) {
  const target: Target = { kind: 'draft', projectId };
  const key = loadKey(target);
  const seq = nextSeq(key);
  try {
    const view = await rpc().call('draft', { projectId });
    if (!isCurrentSeq(key, seq)) return;
    set({ drafts: new Map(state.drafts).set(projectId, view), ...loadResult(target, null) });
  } catch (cause) {
    if (!isCurrentSeq(key, seq)) return;
    set(loadResult(target, message(cause)));
  }
}
export function setDraftProject(projectId: string | null) { set({ draftProject: projectId }); }

/** Lists a profile's connectors once per session, and again after a failure; errors are shown, not thrown. */
export async function loadConnectors(profile: string, options: { silent?: boolean } = {}) {
  const cached = state.connectors.get(profile);
  if (cached === 'loading') return;
  if (!options.silent && cached && cached.error === null) return;
  if (!options.silent) {
    set({ connectors: new Map(state.connectors).set(profile, 'loading') });
  }
  try {
    const result = await rpc().call('connectors', { profile });
    if (options.silent && result.error !== null && cached && cached.error === null) return;
    set({
      connectors: new Map(state.connectors).set(profile, {
        list: result.connectors,
        modes: result.modes ?? {},
        error: result.error,
      }),
    });
  } catch (cause) {
    if (options.silent && cached && cached.error === null) return;
    set({ connectors: new Map(state.connectors).set(profile, { list: [], modes: {}, error: message(cause) }) });
  }
}

/** Lists a profile's synced org skills once per session (or on explicit refresh), and retries after failure. */
export async function loadSkills(profile: string, force = false) {
  const cached = state.skills.get(profile);
  if (cached === 'loading' || (!force && cached && cached.error === null)) return;
  set({ skills: new Map(state.skills).set(profile, 'loading') });
  try {
    const result = await rpc().call('skills', { profile, ...(force ? { refresh: true } : {}) });
    set({
      skills: new Map(state.skills).set(profile, {
        list: result.skills,
        syncedAt: result.syncedAt,
        error: result.error,
      }),
    });
  } catch (cause) {
    set({ skills: new Map(state.skills).set(profile, { list: [], syncedAt: null, error: message(cause) }) });
  }
}

/** value: a profile, "off", or "inherit". */
export async function choose(target: Target, value: string) {
  if (target.kind === 'thread') {
    await rpc().call('setThread', { threadId: target.threadId, value });
    await loadThread(target.threadId, target.projectId);
  } else {
    await rpc().call('setDraft', { projectId: target.projectId, value });
    await loadDraft(target.projectId);
  }
}

export async function setSkillsEnabled(target: Target, value: 'on' | 'off' | 'inherit') {
  if (target.kind === 'thread') {
    await rpc().call('setThreadSkills', { threadId: target.threadId, value });
    await loadThread(target.threadId, target.projectId);
  } else {
    await rpc().call('setDraftSkills', { projectId: target.projectId, value });
    await loadDraft(target.projectId);
  }
}

export async function setSkillsDefault(enabled: boolean) {
  await rpc().call('setSkillsDefault', { enabled });
  await reloadChoices();
}

/** Runs one popover save per target; false when another is in flight or this one fails. */
export async function save(target: Target, row: string, task: () => Promise<unknown>): Promise<boolean> {
  const key = loadKey(target);
  if (state.saves.get(key)?.error === null) return false;
  const put = (value: Save | null) => {
    const saves = new Map(state.saves);
    if (value) saves.set(key, value); else saves.delete(key);
    set({ saves });
  };
  put({ row, error: null });
  try { await task(); put(null); return true; }
  catch (cause) { put({ row, error: message(cause) }); return false; }
}

/** only: the thread's connector list, or null for every connector of its profile. */
export async function setOnly(target: Target & { kind: 'thread' }, only: string[] | null) {
  await rpc().call('setOnly', { threadId: target.threadId, only });
  await loadThread(target.threadId, target.projectId);
}
export async function setShare(target: Target & { kind: 'thread' }, share: boolean) {
  await rpc().call('setShare', { threadId: target.threadId, share });
  await loadThread(target.threadId, target.projectId);
}

export async function setProjectDefault(projectId: string, value: string) {
  await rpc().call('setProject', { projectId, value });
  await reloadChoices();
}

const chipSelector = '[data-cc-chip]';
export function visibleChip(target?: Target | null, preferred?: HTMLElement | null): HTMLElement | null {
  if (preferred && preferred.isConnected && preferred.getClientRects().length > 0) return preferred;
  const chips = Array.from(document.querySelectorAll<HTMLElement>(chipSelector))
    .filter(chip => chip.getClientRects().length > 0);
  if (target) {
    const wanted = loadKey(target);
    const exact = chips.find(chip => chip.dataset['ccChip'] === wanted);
    if (exact) return exact;
  }
  return chips[0] ?? null;
}

export function toggle(target: Target | null, via: 'pointer' | 'keyboard', from?: HTMLElement) {
  if (state.open) { close(); return; }
  if (!target) return;
  const chip = from ?? visibleChip(target);
  const box = chip?.getBoundingClientRect();
  set({
    open: {
      target,
      anchor: box ? { top: box.top, right: box.right, bottom: box.bottom, left: box.left } : null,
      instant: via === 'keyboard',
      from: chip ?? null,
    },
  });
  void refresh();
}
/** Closing a popover that showed a failed save dismisses that failure. */
export function close() {
  const key = state.open ? loadKey(state.open.target) : null;
  if (key === null || !state.saves.get(key)?.error) { set({ open: null }); return; }
  const saves = new Map(state.saves);
  saves.delete(key);
  set({ open: null, saves });
}

/** For the keyboard command: the thread view it was invoked from, else the new-thread composer. */
export function targetFor(threadId: string | null): Target | null {
  if (threadId) {
    const key = threadKey(threadId);
    const mounted = mountedTargets.get(key)?.target;
    if (mounted) return mounted;
    const known = state.threads.get(threadId) ?? state.loadErrors.get(key)?.target;
    return known ? { kind: 'thread', threadId, projectId: known.projectId } : null;
  }
  if (state.draftProject) return { kind: 'draft', projectId: state.draftProject };
  for (const entry of mountedTargets.values()) {
    if (entry.target.kind === 'draft') return entry.target;
  }
  return null;
}

export const sourceLabel = (source: ResolvedView['source'], kind: Target['kind']) =>
  source === 'thread' ? (kind === 'thread' ? 'this thread' : 'the new thread')
    : source === 'owner' ? 'read-only, from the thread that started it' : source === 'project' ? 'project default' : 'global default';
