import { z } from 'zod';
import { record, type Repair } from './repair.ts';

const uriSchema = z
  .string()
  .max(512)
  .regex(/^ui:\/\/[^\s]+$/);
const ui = z.object({ _meta: z.object({ ui: z.object({ resourceUri: uriSchema }) }) });

export function appUri(result: unknown) {
  return ui.safeParse(result).data?._meta.ui.resourceUri ?? null;
}

export const appSchema = z.object({
  id: z.string().uuid(),
  uri: uriSchema,
  name: z.string(),
  input: z.record(z.string(), z.json()),
  tools: z.array(z.string()),
  result: z.json(),
});
export type AppView = z.infer<typeof appSchema>;
const repairSchema = z.object({ before: z.json(), after: z.json(), rulesApplied: z.array(z.string()) });
export const viewSchema = z.object({ apps: z.array(appSchema), repair: repairSchema.optional() });
export type View = z.infer<typeof viewSchema>;

export function displayRepair(repair: Repair) {
  if (!repair.rulesApplied.length) return;
  const sensitive = /password|secret|authorization|token|api[_-]?key|cookie|^code$/i;
  const preview = (value: unknown) => {
    const json = JSON.stringify(value, (key, v: unknown) =>
      sensitive.test(key) ||
      (typeof v === 'string' && /^\s*[[{]/.test(v) && (sensitive.test(v) || /"code"\s*:/.test(v) || /\\u/.test(v)))
        ? '[hidden]'
        : v,
    );
    return json.length > 4096 ? json.slice(0, 4096) + '…' : JSON.parse(json);
  };
  return repairSchema.parse({ ...repair, before: preview(repair.before), after: preview(repair.after) });
}

const toolName = z
  .string()
  .min(1)
  .max(128)
  .refine((name) => name !== 'resume');
const call = z.object({
  method: z.literal('tools/call'),
  params: z.object({
    name: toolName,
    arguments: z.record(z.string(), z.json()).optional(),
  }),
});
const read = z.object({ method: z.literal('resources/read'), params: z.object({ uri: uriSchema }) });
export const appRequest = z.discriminatedUnion('method', [call, read]);
export type AppRequest = z.infer<typeof appRequest>;
export const viewKey = z.object({ id: z.string().uuid(), threadId: z.string().min(1) });
export const requestSchema = z.intersection(viewKey, appRequest);
export type RequestApp = (id: string, request: AppRequest) => Promise<unknown>;

const envelope = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.number(), z.string().max(100)]).optional(),
  method: z.string(),
});
const initialise = z.object({ method: z.literal('ui/initialize'), params: z.object({}).optional() });
const requests = z.discriminatedUnion('method', [initialise, call, read]);
const notifications = z.discriminatedUnion('method', [
  z.object({ method: z.literal('ui/notifications/initialized') }),
  z.object({
    method: z.literal('ui/notifications/size-changed'),
    params: z.object({ height: z.number().positive() }),
  }),
]);

/** Only parse messages received on the shell's private port. Notifications never get replies. */
export function frameRequest(data: unknown) {
  const rpc = envelope.safeParse(data).data;
  if (!rpc) return null;
  const { id, method } = rpc;
  const invalid = id === undefined ? null : { id, error: { code: -32602, message: 'Invalid params' } };
  try {
    if (JSON.stringify(data).length > 32_768) return invalid;
    if (id === undefined) return notifications.safeParse(data).data ?? null;
    if (!requests.options.some(option => option.shape.method.value === method)) {
      return { id, error: { code: -32601, message: 'Method not found' } };
    }
    const request = requests.safeParse(data);
    return request.success ? { id, ...request.data } : invalid;
  } catch {
    return invalid;
  }
}

const resource = z.object({
  uri: uriSchema,
  mimeType: z.string().regex(/^text\/html(?:;|$)/),
  text: z.string().max(8_000_000),
});
export function htmlResource(result: unknown, uri: string) {
  if (!record(result)) return;
  const parts: unknown[] = Array.isArray(result.contents)
    ? result.contents
    : Array.isArray(result.content)
      ? result.content.map((part) => (record(part) ? part.resource : null))
      : [];
  for (const part of parts) {
    const parsed = resource.safeParse(part);
    if (parsed.success && parsed.data.uri === uri) return parsed.data;
  }
}

// The outer policy also governs inner self-navigation. Executor compiles components with
// new Function inside the opaque sandbox. Neither document can load external scripts.
// A frame whose color-scheme differs from its host gets an opaque canvas, so both documents follow the host.
export interface FrameTheme {
  scheme: 'light' | 'dark';
  color: string;
}
export function documentFor(html: string, nonce: string, title: string, theme: FrameTheme) {
  const literal = (text: unknown) => JSON.stringify(text).replaceAll('<', '\\u003c');
  const app = `<!doctype html><meta name="referrer" content="no-referrer">
    <style>:where(:root){color-scheme:var(--bb-scheme);color:var(--bb-color)}</style>
    <script>{
      const paint = theme => {
        document.documentElement.style.setProperty('--bb-scheme', theme.scheme);
        document.documentElement.style.setProperty('--bb-color', theme.color);
      };
      paint(${literal(theme)});
      addEventListener('message', e => {
        if (e.source !== parent || !e.data?.bbTheme) return;
        e.stopImmediatePropagation();
        paint(e.data.bbTheme);
      });
      addEventListener('keydown', e => {
        if (e.key === 'Escape' && e.isTrusted) parent.postMessage('escape', '*');
      }, true);
    }</script>${html}`;
  return `<!doctype html>
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; frame-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'">
    <meta name="referrer" content="no-referrer">
    <style>body{margin:0}iframe{display:block;width:100%;height:100vh;border:0}</style>
    <body><script>
      const app = document.createElement('iframe');
      app.sandbox = 'allow-scripts';
      app.title = ${literal(title)};
      const paint = theme => { document.documentElement.style.colorScheme = app.style.colorScheme = theme.scheme; };
      paint(${literal(theme)});
      const {port1, port2} = new MessageChannel();
      parent.postMessage(${literal(nonce)}, '*', [port2]);
      port1.onmessage = event => {
        if (event.data.bbTheme) paint(event.data.bbTheme);
        app.contentWindow.postMessage(event.data, '*');
      };
      addEventListener('message', event => {
        if (event.source === app.contentWindow && event.origin === 'null') port1.postMessage(event.data);
      });
      app.srcdoc = ${literal(app)};
      document.body.append(app);
    </script>`;
}
