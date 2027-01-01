/** What a pending interaction asks for. Anything unrecognised stays a neutral request. */
export type RequestCategory = 'approval' | 'question' | 'request';

export interface RequestKind {
  category: RequestCategory;
  label: string;
  /** One line naming what is wanted. */
  summary: string;
}

/** The fields read from BB's PendingInteraction. Plugin payloads are untyped, so each one is checked here. */
export interface InteractionLike {
  readonly origin?: unknown;
  readonly payload?: unknown;
}

type Fields = Readonly<Record<string, unknown>>;
const maxSummary = 200;

const isFields = (value: unknown): value is Fields => typeof value === 'object' && value !== null && !Array.isArray(value);
const fields = (value: unknown): Fields => isFields(value) ? value : {};

/** The first usable text, on one line. */
function line(...candidates: unknown[]) {
  for (const value of candidates) {
    if (typeof value !== 'string') continue;
    const flat = value.replace(/\s+/g, ' ').trim();
    if (flat) return flat.length > maxSummary ? flat.slice(0, maxSummary - 1) + '\u2026' : flat;
  }
  return null;
}

function approvalSummary(payload: Fields) {
  const subject = fields(payload.subject);
  const tool = line(subject.toolName);
  switch (subject.kind) {
    case 'command': return line(subject.command);
    case 'file_change': return 'a file change';
    case 'permission_grant': return tool ? 'permission for ' + tool : 'a permission grant';
    case 'plan': return 'a plan';
    case 'tool_use': return line(fields(subject.presentation).title, subject.title, subject.tool, subject.name) ?? 'a tool call';
    default: return null;
  }
}

/** One renderer draws Executor approvals and input forms, and Code Mode borrows it. Only the payload tells them apart. */
function executorCategory(data: Fields): RequestCategory {
  if (typeof data.appName !== 'string' || typeof data.tool !== 'string') return 'request';
  if (data.kind === 'approval' && isFields(data.arguments)) return 'approval';
  return data.kind === 'input' && Array.isArray(data.fields) ? 'question' : 'request';
}

function pluginKind({ pluginId, rendererId }: Fields, data: Fields): Pick<RequestKind, 'category' | 'label'> {
  if (rendererId === 'executor-approval' && (pluginId === 'executor' || pluginId === 'bb-codemode')) {
    const category = executorCategory(data);
    if (category !== 'request') return { category, label: category === 'approval' ? 'Executor approval' : 'Executor input' };
  }
  if (pluginId === 'claude-connectors' && rendererId === 'connector-approval' &&
    typeof data.connector === 'string' && typeof data.tool === 'string') return { category: 'approval', label: 'Connector approval' };
  if ((pluginId === 'provider-codex' && rendererId === 'async-question') ||
    (pluginId === 'ask-user-question' && rendererId === 'ask-user-question')) return { category: 'question', label: 'Question' };
  if (pluginId === 'secrets' && rendererId === 'secret-request') return { category: 'request', label: 'Secret request' };
  return { category: 'request', label: 'Request' };
}

/** Reads the origin and the payload together, because neither identifies every request alone. */
export function classifyInteraction(interaction: InteractionLike): RequestKind {
  const payload = fields(interaction.payload);
  const data = fields(payload.data);
  const title = line(payload.title) ?? 'a request';
  switch (payload.kind) {
    case 'approval':
      return { category: 'approval', label: 'Approval', summary: approvalSummary(payload) ?? line(payload.reason) ?? 'an action' };
    case 'user_question': {
      const first: unknown = Array.isArray(payload.questions) ? payload.questions[0] : undefined;
      return { category: 'question', label: 'Question', summary: line(fields(first).prompt) ?? 'a question' };
    }
    case 'provider-pi/extension-ui':
      return { category: 'question', label: 'Pi prompt', summary: title };
    case 'provider-codex/mcp-elicitation':
      return data.kind === 'computer_use' || data.kind === 'tool_approval'
        ? { category: 'approval', label: 'Codex approval', summary: title } : { category: 'request', label: 'Request', summary: title };
    case 'plugin':
      return { ...pluginKind(fields(interaction.origin), data), summary: title };
    default:
      return { category: 'request', label: 'Request', summary: title };
  }
}
