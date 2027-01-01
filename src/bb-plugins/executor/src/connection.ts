import {
  Client,
  SdkError,
  SdkHttpError,
  StreamableHTTPClientTransport,
  UnauthorizedError,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/client";

type FetchLike = (url: string | URL, init?: RequestInit) => Promise<Response>;

/** Executor caps one program at 5 minutes; leave room for the round trip. */
export const CALL_TIMEOUT_MS = 330_000;
const CONNECT_TIMEOUT_MS = 10_000;
const LIST_TIMEOUT_MS = 10_000;

export class CallCancelledError extends Error {
  constructor() {
    super("Cancelled before Executor answered. Earlier tool calls in the program may already have run.");
  }
}

/**
 * One lazily connected MCP client for an Executor endpoint. A failed
 * connection is dropped and the next call builds a fresh transport, since a
 * started transport cannot be restarted.
 */
export class ExecutorConnection {
  readonly #url: URL;
  readonly #token: () => Promise<string>;
  readonly #fetch: FetchLike | undefined;
  #client: Promise<Client> | undefined;
  #tools: Tool[] | undefined;

  /** `token` is asked before each request, so a refreshed token is used at once. */
  constructor(url: URL, token: () => Promise<string>, options: { fetch?: FetchLike } = {}) {
    this.#url = url;
    this.#token = token;
    this.#fetch = options.fetch;
  }

  get cachedTools() {
    return this.#tools;
  }

  async listTools(): Promise<Tool[]> {
    try {
      const client = await this.#connected();
      const { tools } = await client.listTools(undefined, { timeout: LIST_TIMEOUT_MS });
      this.#tools = tools;
      return tools;
    } catch (error) {
      if (error instanceof UnauthorizedError || (error instanceof SdkError && error.code !== "REQUEST_TIMEOUT")) {
        void this.close();
      }
      throw error;
    }
  }

  async readResource(uri: string) {
    const client = await this.#connected();
    return client.readResource({ uri }, { timeout: LIST_TIMEOUT_MS });
  }

  async instructions(): Promise<string | undefined> {
    return (await this.#connected()).getInstructions();
  }

  /**
   * Never retried after it reaches the server: a dropped stream cancels the
   * program, and a blind retry could repeat its side effects. The one retry
   * is a legacy session expiry (HTTP 404), where the server ran nothing.
   */
  async callTool(name: string, args: Record<string, unknown>, signal: AbortSignal, timeoutMs = CALL_TIMEOUT_MS): Promise<CallToolResult> {
    try {
      return await this.#call(name, args, signal, timeoutMs);
    } catch (error) {
      if (signal.aborted) throw new CallCancelledError();
      if (error instanceof UnauthorizedError) {
        void this.close();
        throw error;
      }
      if (error instanceof SdkHttpError && error.status === 404) {
        void this.close();
        return await this.#call(name, args, signal, timeoutMs);
      }
      if (error instanceof SdkError && error.code !== "REQUEST_TIMEOUT") void this.close();
      throw error;
    }
  }

  async close(): Promise<void> {
    const client = this.#client;
    this.#client = undefined;
    this.#tools = undefined;
    await client?.then((c) => c.close(), () => undefined);
  }

  async #call(name: string, args: Record<string, unknown>, signal: AbortSignal, timeoutMs: number): Promise<CallToolResult> {
    const client = await this.#connected();
    const result = await client.callTool(
      { name, arguments: args },
      { signal, timeout: timeoutMs, maxTotalTimeout: timeoutMs },
    );
    return result as CallToolResult;
  }

  #connected(): Promise<Client> {
    this.#client ??= this.#connect().catch((error: unknown) => {
      this.#client = undefined;
      throw error;
    });
    return this.#client;
  }

  async #connect(): Promise<Client> {
    const client = new Client(
      { name: "bb-plugin-executor", version: "0.1.0" },
      {
        versionNegotiation: { mode: "auto" },
        capabilities: {
          extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } },
        },
      },
    );
    client.onclose = () => void this.close();
    const transport = new StreamableHTTPClientTransport(this.#url, {
      authProvider: { token: this.#token },
      ...(this.#fetch ? { fetch: this.#fetch } : {}),
    });
    await client.connect(transport, { timeout: CONNECT_TIMEOUT_MS });
    return client;
  }
}
