import type { ToolRow } from '../contracts.ts';
import type { ConnectorMode } from './policy.ts';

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

type ConnectorStatus = { list: string[]; error: string | null } | 'loading' | undefined;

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
