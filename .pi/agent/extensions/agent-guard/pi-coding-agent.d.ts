// Ambient shim for the pi extension host API (install-free convention, as in
// ../workflows). Only the tool_call surface this extension uses is declared.
declare module "@earendil-works/pi-coding-agent" {
  export interface ToolCallEvent {
    readonly type: "tool_call";
    readonly toolCallId: string;
    readonly toolName: string;
    readonly input: Record<string, unknown>;
  }

  export interface ToolCallEventResult {
    readonly block?: boolean;
    readonly reason?: string;
  }

  export interface ExtensionUIContext {
    confirm(title: string, message: string): Promise<boolean>;
  }

  export interface ExtensionContext {
    readonly cwd: string;
    /** Whether dialog-capable UI is available (true in TUI and RPC modes). */
    readonly hasUI: boolean;
    readonly ui: ExtensionUIContext;
  }

  export interface ExtensionAPI {
    on(
      event: "session_start",
      handler: (event: unknown, ctx: ExtensionContext) => void | Promise<void>,
    ): void;
    on(
      event: "tool_call",
      handler: (
        event: ToolCallEvent,
        ctx: ExtensionContext,
      ) => ToolCallEventResult | void | Promise<ToolCallEventResult | void>,
    ): void;
  }
}
