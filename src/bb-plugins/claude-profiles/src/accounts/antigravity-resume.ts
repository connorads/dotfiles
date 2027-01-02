/**
 * BB sends its instructions to Antigravity on `session/new` but not on `session/resume` or
 * `session/load`, so a resumed agent loses them: https://github.com/get-bb/bb/issues/10857
 *
 * When a resume fails, BB retries with a `session/new` that carries the current instructions.
 * This refuses the resume, then turns that retry back into a resume of the same session.
 */
type Json = Record<string, unknown>;

const isJson = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const child = (value: unknown, key: string): unknown => (isJson(value) ? value[key] : undefined);

function parse(line: string): Json {
  try {
    const message: unknown = JSON.parse(line);
    return isJson(message) ? message : {};
  } catch {
    return {};
  }
}

const hasInstructions = (params: unknown) =>
  typeof child(child(child(child(params, '_meta'), 'antigravity'), 'systemPrompt'), 'append') === 'string';

const refusal = (id: unknown, message: string) =>
  JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32002, message: `agy-bb: ${message}` } });

export type Routed = { to: 'agy' | 'bb'; line: string };

/** Translates session setup. Once `settled`, every later line passes through untouched. */
export class ResumeTranslator {
  #refusedSessionId: string | undefined;
  #resumeRequestId: unknown;
  requestsSettled = false;
  responsesSettled = false;

  request(line: string): Routed {
    const message = parse(line);
    const { id, method, params } = message;
    if (method === 'session/resume' || method === 'session/load') {
      const sessionId = child(params, 'sessionId');
      if (hasInstructions(params) || typeof sessionId !== 'string') return this.#settle(line);
      this.#refusedSessionId = sessionId;
      return { to: 'bb', line: refusal(id, 'retry as session/new to send the current instructions') };
    }
    if (method !== 'session/new') return { to: 'agy', line };
    if (this.#refusedSessionId === undefined) return this.#settle(line);
    if (!isJson(params) || !hasInstructions(params)) {
      return { to: 'bb', line: refusal(id, `BB sent no instructions, so session ${this.#refusedSessionId} was not resumed`) };
    }
    this.#resumeRequestId = id;
    this.requestsSettled = true;
    const resumed = { ...message, method: 'session/resume', params: { ...params, sessionId: this.#refusedSessionId } };
    return { to: 'agy', line: JSON.stringify(resumed) };
  }

  /** BB expects a `session/new` reply, which names the session. A `session/resume` reply does not. */
  response(line: string): string {
    if (this.#resumeRequestId === undefined) return line;
    const message = parse(line);
    if (message.method !== undefined || message.id !== this.#resumeRequestId) return line;
    this.responsesSettled = true;
    if (!isJson(message.result)) return line;
    return JSON.stringify({ ...message, result: { ...message.result, sessionId: this.#refusedSessionId } });
  }

  #settle(line: string): Routed {
    this.requestsSettled = true;
    this.responsesSettled = true;
    return { to: 'agy', line };
  }
}
