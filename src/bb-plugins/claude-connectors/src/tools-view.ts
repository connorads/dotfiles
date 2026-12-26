import type { ToolRow } from '../contracts.ts';
import { inScope } from './choice.ts';
import { connectorPolicyKey, DEFAULT_CONNECTOR_MODE, type ConnectorMode, type ConnectorModes } from './policy.ts';

export type ToolFilter = 'all' | 'writes' | 'allowed';

export type ToolSummary = {
  total: number;
  allowed: number;
  ask: number;
  off: number;
  writes: number;
  writesAllowed: number;
  overridden: number;
};

export const CONNECTOR_MODES: readonly { value: ConnectorMode; label: string; shortLabel: string }[] = [
  { value: 'allow-all', label: 'Allow all', shortLabel: 'Allow all' },
  { value: 'ask-writes', label: 'Ask writes', shortLabel: 'Ask' },
  { value: 'read-only', label: 'Read-only', shortLabel: 'Read-only' },
  { value: 'off', label: 'Off', shortLabel: 'Off' },
];

export function connectorModeLabel(mode: ConnectorMode): string {
  return CONNECTOR_MODES.find(item => item.value === mode)?.label ?? 'Ask writes';
}

export function connectorModeShortLabel(mode: ConnectorMode): string {
  return CONNECTOR_MODES.find(item => item.value === mode)?.shortLabel ?? 'Ask';
}

/** True when a tool has an explicit per-tool override rather than following its connector mode default. */
export function isCustomOverride(tool: Pick<ToolRow, 'readOnly' | 'access' | 'overridden'>): boolean {
  if (typeof tool.overridden === 'boolean') return tool.overridden;
  return tool.readOnly ? tool.access !== 'allow' : tool.access !== 'ask';
}

/** Matches connector names case-insensitively. */
export function filterConnectors(names: readonly string[], query: string): string[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...names];
  return names.filter(name => name.toLowerCase().includes(needle));
}

/** Matches query against both tool name and description, then filters by access mode. */
export function filterTools(tools: readonly ToolRow[], query: string, mode: ToolFilter): ToolRow[] {
  const needle = query.trim().toLowerCase();
  return tools.filter(tool => {
    if (mode === 'writes' && tool.readOnly) return false;
    if (mode === 'allowed' && tool.access !== 'allow') return false;
    if (!needle) return true;
    return tool.name.toLowerCase().includes(needle) || tool.description.toLowerCase().includes(needle);
  });
}

export function summarizeTools(tools: readonly ToolRow[]): ToolSummary {
  let allowed = 0;
  let ask = 0;
  let off = 0;
  let writes = 0;
  let writesAllowed = 0;
  let overridden = 0;
  for (const tool of tools) {
    if (tool.access === 'allow') allowed++;
    else if (tool.access === 'ask') ask++;
    else off++;
    if (!tool.readOnly) {
      writes++;
      if (tool.access === 'allow') writesAllowed++;
    }
    if (isCustomOverride(tool)) overridden++;
  }
  return { total: tools.length, allowed, ask, off, writes, writesAllowed, overridden };
}

type ConnectorStatus = { list: string[]; modes?: ConnectorModes; error: string | null } | 'loading' | undefined;

/**
 * A profile's connector modes. The shared state leaves out a profile whose connectors all use the default,
 * so the list loaded with the connectors counts only when the state carries no modes at all.
 */
export function modesFor(
  profile: string | null,
  modes: Record<string, ConnectorModes> | undefined,
  connectors: ConnectorStatus,
): ConnectorModes {
  if (!profile) return {};
  if (modes) return modes[profile] ?? {};
  return connectors && connectors !== 'loading' && connectors.error === null ? connectors.modes ?? {} : {};
}

export function modeIn(modes: ConnectorModes, connector: string): ConnectorMode {
  return modes[connectorPolicyKey(connector)] ?? DEFAULT_CONNECTOR_MODE;
}

/** What a connector's policy changes for this thread, or null when the default applies. */
export function connectorPolicyTag(mode: ConnectorMode, inheritedReadOnly: boolean): 'off in Tools' | 'read-only' | 'allow all' | null {
  if (mode === 'off') return 'off in Tools';
  // Writes stay blocked in an inherited thread whatever the profile allows.
  if (inheritedReadOnly || mode === DEFAULT_CONNECTOR_MODE) return null;
  return mode === 'read-only' ? 'read-only' : 'allow all';
}

/** The connectors a thread can call: in its scope, and not off in Tools. */
export function usableConnectors(names: readonly string[], only: string[] | null, modes: ConnectorModes): string[] {
  return names.filter(name => inScope(only, name) && modeIn(modes, name) !== 'off');
}

/** How many of a profile's connectors a thread can call. `reduced` is when that is not all of them. */
export function connectorTally(
  names: readonly string[], only: string[] | null, modes: ConnectorModes,
): { usable: number; total: number; reduced: boolean } {
  const usable = usableConnectors(names, only, modes).length;
  return { usable, total: names.length, reduced: usable < names.length };
}

/**
 * The chip's dot. `exposed` counts the connectors the thread can use, or is null until they load.
 * A healthy dot is `collapsedOnly` while the chip has a value, because a narrow pane can hide that value on any screen.
 */
export function chipDot({ fault, compact, profile, exposed }: {
  fault: boolean; compact: boolean; profile: string | null; exposed: number | null;
}): { tone: 'warn' | 'ok'; collapsedOnly: boolean } | null {
  if (fault) return { tone: 'warn', collapsedOnly: false };
  return profile !== null && exposed !== 0 ? { tone: 'ok', collapsedOnly: !compact } : null;
}

/** Where an arrow, Home or End key moves the active connector, or null when the key does not apply. */
export function nextConnector(
  names: readonly string[], active: string, key: string, axis: 'horizontal' | 'vertical',
): string | null {
  const index = names.indexOf(active);
  if (index < 0) return null;
  const [back, forward] = axis === 'vertical' ? ['ArrowUp', 'ArrowDown'] : ['ArrowLeft', 'ArrowRight'];
  const next = key === forward ? (index + 1) % names.length
    : key === back ? (index - 1 + names.length) % names.length
      : key === 'Home' ? 0
        : key === 'End' ? names.length - 1
          : -1;
  return names[next] ?? null;
}

/**
 * Picks the most useful starting profile for Settings: global default, then an active project
 * default without an error, then the first non-errored profile, else the first profile.
 */
export function pickDefaultProfile(
  profiles: readonly string[],
  defaultChoice: string | undefined,
  projects: readonly { choice: string | null }[],
  connectors: ReadonlyMap<string, ConnectorStatus>,
): string {
  if (profiles.length === 0) return '';
  const hasError = (profile: string) => {
    const state = connectors.get(profile);
    return state !== undefined && state !== 'loading' && state.error !== null;
  };
  if (defaultChoice && profiles.includes(defaultChoice) && !hasError(defaultChoice)) return defaultChoice;
  for (const project of projects) {
    if (project.choice && profiles.includes(project.choice) && !hasError(project.choice)) return project.choice;
  }
  const healthy = profiles.find(profile => !hasError(profile));
  return healthy ?? profiles[0]!;
}
