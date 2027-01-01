import { randomUUID } from 'node:crypto';
import { appSchema, appUri, displayRepair, htmlResource, type View } from './apps.ts';
import { record, type Repair } from './repair.ts';
import type { CallToolResult, Tool } from '@modelcontextprotocol/client';
import type { ApprovalMode } from './connections.ts';

interface Origin {
  threadId: string;
  projectId: string | null;
  connectionId: string;
  mode: ApprovalMode;
  name: string;
}

function visibility(tool: Tool) {
  const ui = tool._meta?.ui;
  return record(ui) ? ui.visibility : undefined;
}

export function modelVisible(tool: Tool) {
  const roles = visibility(tool);
  return roles === undefined || (Array.isArray(roles) && roles.includes('model'));
}

export function allowsApp(tool: Tool, name: string, uri: string) {
  if (tool.name === 'resume') return false;
  const roles = visibility(tool);
  const declared = appUri(tool);
  // A result-only view may call its issuing tool. Siblings require an explicit app grant.
  if (tool.name === name && roles === undefined) return !declared || declared === uri;
  return declared === uri && Array.isArray(roles) && roles.includes('app');
}

function appViews(origin: Origin, tools: Tool[], result: CallToolResult, args: unknown) {
  const declared = appUri(tools.find(tool => tool.name === origin.name));
  const uris = declared
    ? [declared]
    : [...new Set([appUri(result), ...result.content.map(appUri)].filter(uri => uri !== null))];
  if (!uris.length) return [];

  const content = result.content.flatMap(part => part.type === 'text' ? [{ type: 'text', text: part.text }] : []);
  const data = { content, ...(result.structuredContent ? { structuredContent: result.structuredContent } : {}) };
  const parsed = appSchema.shape.result.safeParse(JSON.stringify(data).length <= 64_000 ? data : { content: [] });
  const input = appSchema.shape.input.safeParse(args);
  if (!parsed.success || !input.success) return [];

  return uris.slice(0, 8).map(uri => ({
    id: randomUUID(),
    uri,
    name: origin.name,
    input: input.data,
    result: parsed.data,
    tools: origin.mode === 'model'
      ? tools.filter(tool => allowsApp(tool, origin.name, uri)).map(tool => tool.name)
      : [],
  }));
}

export class Views {
  readonly #rows = new Map<
    string,
    Origin & { view: View; resource?: ReturnType<typeof htmlResource>; expires: number }
  >();

  capture(origin: Origin, tools: Tool[], result: CallToolResult, repair: Repair) {
    if (result.isError) return;
    const apps = appViews(origin, tools, result, repair.after);
    if (!apps.length && !repair.rulesApplied.length) return;
    const id = apps[0]?.id ?? randomUUID();
    const view: View = { apps };
    if (repair.rulesApplied.length) view.repair = displayRepair(repair);
    const expires = Date.now() + 1_800_000;
    if (!apps.length) this.#rows.set(id, { ...origin, view, expires });
    for (const app of apps) {
      this.#rows.set(app.id, {
        ...origin,
        view: app.id === id ? view : { apps: [app] },
        resource: htmlResource(result, app.uri),
        expires,
      });
    }
    while (this.#rows.size > 48) this.#rows.delete(this.#rows.keys().next().value ?? '');
    return { id, view };
  }

  get(id: string, threadId: string) {
    const row = this.#rows.get(id);
    return row && row.threadId === threadId && row.expires > Date.now() ? row : null;
  }

  clearConnection(connectionId: string) {
    for (const [id, row] of this.#rows) if (row.connectionId === connectionId) this.#rows.delete(id);
  }

  clearThread(threadId: string) {
    for (const [id, row] of this.#rows) if (row.threadId === threadId) this.#rows.delete(id);
  }
}
