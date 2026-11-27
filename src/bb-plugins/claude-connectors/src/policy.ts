import type { Tool } from './mcp.ts';

export type Access = 'allow' | 'ask' | 'off';
export type ConnectorMode = 'allow-all' | 'ask-writes' | 'read-only' | 'off';
export const DEFAULT_CONNECTOR_MODE: ConnectorMode = 'ask-writes';

/** Keyed by `<connector>/<tool>`, connector in lower case. */
export type Overrides = Record<string, Access>;
/** Keyed by `<connector>` in lower case. Absent means DEFAULT_CONNECTOR_MODE (`ask-writes`). */
export type ConnectorModes = Record<string, ConnectorMode>;

export function policyKey(connector: string, tool: string): string {
  return `${connector.toLowerCase()}/${tool}`;
}

export function connectorPolicyKey(connector: string): string {
  return connector.toLowerCase();
}

export function connectorGrantKey(connector: string): string {
  return `${connector.toLowerCase()}/*`;
}

/** Why a tool is off or asks: inherited read-only lock, whole connector off, or profile policy. */
export type Decision =
  | { access: 'allow' }
  | { access: 'ask'; reason: 'policy' }
  | { access: 'off'; reason: 'read-only-thread' | 'connector-off' | 'policy' };

export type DecideOptions = {
  readOnly?: boolean;
  mode?: ConnectorMode;
  threadGrants?: ReadonlySet<string>;
};

export function hasThreadGrant(connector: string, toolName: string, threadGrants?: ReadonlySet<string>): boolean {
  if (!threadGrants || threadGrants.size === 0) return false;
  return threadGrants.has(policyKey(connector, toolName)) || threadGrants.has(connectorGrantKey(connector));
}

/**
 * The one access rule; the tool list shows it and the call enforces it.
 * Read-only tools default to allowed; write tools default to `ask` unless the connector mode,
 * an explicit tool override, or a thread grant changes them. Inherited `readOnly` threads
 * always refuse writes without prompting.
 */
export function decide(
  connector: string,
  tool: Tool,
  overrides: Overrides,
  options: DecideOptions = {},
): Decision {
  const writes = tool.annotations?.readOnlyHint !== true;
  const readOnly = options.readOnly === true;
  const mode = options.mode ?? DEFAULT_CONNECTOR_MODE;
  if (mode === 'off') return { access: 'off', reason: 'connector-off' };
  if (readOnly && writes) return { access: 'off', reason: 'read-only-thread' };

  const explicit = overrides[policyKey(connector, tool.name)];
  if (explicit === 'allow') return { access: 'allow' };
  if (explicit === 'off') return { access: 'off', reason: 'policy' };
  if (explicit === 'ask') {
    if (hasThreadGrant(connector, tool.name, options.threadGrants)) return { access: 'allow' };
    return { access: 'ask', reason: 'policy' };
  }

  if (!writes) return { access: 'allow' };
  if (hasThreadGrant(connector, tool.name, options.threadGrants)) return { access: 'allow' };
  if (mode === 'allow-all') return { access: 'allow' };
  if (mode === 'read-only') return { access: 'off', reason: 'policy' };
  return { access: 'ask', reason: 'policy' };
}

export function isToolOverridden(connector: string, toolName: string, overrides: Overrides): boolean {
  return Object.prototype.hasOwnProperty.call(overrides, policyKey(connector, toolName));
}

export function refusal(connector: string, tool: string, reason: Extract<Decision, { access: 'off' }>['reason']): string {
  if (reason === 'read-only-thread') {
    return `${connector}/${tool} can write. This thread has read-only access from the thread that started it, so that thread must make the call.`;
  }
  if (reason === 'connector-off') {
    return `${connector} is turned off in Claude Connectors policy. Re-enable it in Tools or with: bb claude-connectors mode "${connector}" ask-writes`;
  }
  return `${connector}/${tool} is turned off in Claude Connectors. Allow it in Tools or with: bb claude-connectors allow "${connector}" ${tool}`;
}
