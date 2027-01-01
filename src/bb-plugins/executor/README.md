# Executor

Give BB threads the tools from your [Executor](https://executor.sh) scoped
connections. BB signs in once per connection, so Claude threads on any account,
Codex and other providers share the same tools with no MCP config in each agent.
Each thread uses the default connection, another connection, or none.

Executor is the catalogue. Its Connect page defines each scoped connection: the
apps it allows, the account each app runs as, and which tools. This plugin
passes Executor's own MCP tools through with an `executor_` prefix
(`executor_search`, `executor_execute`, ...).

## Repairs and MCP Apps

Executor uses the selected tool schema to repair unambiguous input shapes before calling the tool.
A successful repair adds a short `<tool-repair>` note. Expand **Tool repair** to compare the inputs.
Direct calls return a `::executor-view{id="<id>"}` directive for the agent to include on its own line.
Code Mode shows these details inside its run card.

Executor advertises support for `text/html;profile=mcp-app`.
The tool definition declares its `ui://` resource through `_meta.ui.resourceUri`.
If absent, Executor checks the result and its content blocks.
Executor reads embedded HTML or requests it from the original connection.
Views last up to 30 minutes in memory. A deck holds up to eight views.

1. Step through views with the arrows or press `[` and `]` on the deck controls.
2. Select **Hide** to collapse the deck or **Show** to reopen it.
3. Save drafts first if the deck warns that switching panels reloads the app.
4. Select **Pop out** to open the thread panel.
5. Select **Return** or press Escape in the panel to restore the inline view and keyboard focus.

Each app runs inside two scripts-only sandboxes with opaque origins.
The outer frame blocks external navigation and connects to BB over a private message channel.
Both frames follow BB's light or dark colour scheme. Apps receive the same theme in `hostContext`.
Apps can compile components locally. They must include scripts and styles inline.
External script loads and fetch requests are blocked.

After initialisation, the host sends the repaired arguments followed by the tool result.
Apps can read their own resource. Follow-up calls require the original connection and fresh one-off consent in BB.
Other tools must share the resource URI and explicitly allow app access.
App-only tools stay hidden from the model. Executor's normal approval checks still apply.

The approval bar tracks the actual deadline and shows the time left.
Without a deadline it shows the time waited against a 20-minute reference.
The time turns red in the final fifth of the wait, up to two minutes. Screen readers hear one warning then.
Ordinary Executor requests wait up to 15 minutes. App follow-up consent waits up to one minute.

## Use

1. In Executor, open **Connect**, create or pick a scoped connection, and copy
   its MCP URL. Hosted (`mcp.executor.sh`) and self-hosted Executors both
   work: the plugin reads every endpoint from the server's OAuth metadata.
2. In BB, press `⌥E` and paste the URL, or press `a` and fill it in. The name
   is optional. **Add and sign in** selects the connection for the thread or
   draft and starts its sign-in. Open the sign-in page, approve, and the browser
   returns to BB. The first connection becomes the default. Settings → Executor
   has the same form.
3. Before starting a thread, use the composer chip or `⌥E` to choose:
   `d` default, `1`-`9` a connection, `o` off. The choice applies before the
   agent receives tools. Off disables Executor tools only.
4. In a thread, the header chip shows the Executor mark and the active
   connection name. It shows just the mark when there is no connection and
   **Off** when tools are explicitly disabled. Click it or press `⌥E` to
   switch. Picking a signed-out connection, or a default that resolves to
   one, starts its sign-in.
5. In the popover, the line at the bottom lists the focused connection's apps,
   or says what is wrong with the one action that fixes it. `r` runs **Sign in**
   or **Retry** when that line offers it. `c` checks every connection. While
   the add form is open, the pick, `p` and `r` keys wait. `Esc` closes the form.

New drafts start with the configured default. Sending successfully or leaving
the composer resets its choice; a failed send keeps it. Enter, Cmd/Ctrl+Enter
and the normal send button carry the choice with the submission. The server
saves it at the dispatch checkpoint before starting the agent. Existing threads
keep their saved choices.
Other plugins that submit the draft directly do not carry this choice.

Settings → Executor also signs a connection out or removes it (press
**Remove** twice). Its **Global default** select sets the default for every
project without its own. **Use a code** signs in with a device code
instead, for a browser that cannot reach BB, such as BB on another machine.
Rebind `⌥E` in Settings → Keyboard.

## Model

```mermaid
flowchart LR
  Thread[BB thread] -->|choice: default, a connection, or off| Plugin[executor plugin]
  Plugin -->|Bearer token for that connection| Conn["mcp.executor.sh/mcp?connection=..."]
  Conn --> Executor[Executor apps and accounts]
```

- **Connection**: a name and the MCP URL from Executor's Connect page. The
  plugin keeps its `connection` and optional `elicitation_mode=browser`
  parameters, which Executor binds the sign-in to.
- **Sign-in**: OAuth authorization code with PKCE (S256). The callback uses
  BB's HTTPS `BB_APP_URL` when the browser is opened on that same origin, and
  otherwise uses BB's loopback route,
  `/api/v1/plugins/executor/http/oauth/callback`. Both validate a single-use
  `state` and, per RFC 9207, the issuer. When a remote browser cannot reach the
  callback directly, the sign-in panel accepts the redirected URL (or query
  string) pasted back into BB without burning the pending state on typos.
  **Use a code** runs the device grant instead when the server exposes it; a
  self-hosted Executor behind an access proxy may keep `device-authorization`
  behind sign-in, in which case browser sign-in plus paste-back still works.
  Executor API keys are not used: they ignore connection limits.
- **Choice inheritance**: threads resolve in this order: the thread's own pick,
  then its parent or BB workflow origin thread, then its project default, then
  the global default (which can also be Off). Press `p` in the `⌥E` popover to
  make the focused connection the project's default or to clear it, or use
  **Project defaults** in Settings → Executor to bind a project (for example
  Acme) to its own scoped connection. No CLI switch command is exposed so
  agents stay within the human-configured connection.
  Connections with the same approval mode share tool schemas. Model and browser
  modes use separate tool names, schemas and instructions. Turning a thread off
  also removes the tools from its next session.

## Behaviour

- Tokens live in one secret setting, `vault` (a 0600 file BB never sends to a
  browser). Refresh tokens rotate, and each new one is saved before any other
  refresh. Access tokens refresh a minute before they expire.
- A 401 means Executor ran nothing, so the plugin refreshes and retries once.
  A second 401 (or `invalid_grant` / `invalid_client` on refresh) revokes the
  local grant immediately, marks the connection as needing re-authentication,
  and surfaces a one-click **Sign in** action in the popover and Settings.
  Any other failure is never retried, because a retry could repeat side
  effects. Calls time out after 330 s, above Executor's 5-minute program limit.
- Live health checks verify signed-in connections read-only (`listTools`, plus
  `search({ limit: 1 })` when exposed) to surface live status dots, connected
  apps and accounts, `unavailableApps` warnings, and offline states without
  wiping saved grants. Results cache for two minutes and refresh on demand with
  **Check all** or `c`. The popover names each broken app and how to fix it.
  **Open accounts** goes to the Accounts tab of an app that needs reconnecting,
  when the connection includes the Executor app. **Copy details** copies
  Executor's full errors. A check you ask for reports its failure. When BB cannot
  refresh, the last rows stay with **Could not refresh** and **Try again**.
- Tool schemas and instructions are cached separately for model and browser
  approval modes. The plugin reloads when either changes, including changes
  that keep the same tool names. Loading never waits on the network.
- MCP `2026-07-28` (stateless) through `@modelcontextprotocol/client`, with
  fallback to older revisions. Each result's JSON goes to the agent once.

## Approvals

Approval delivery is optional per connection.

### Inline BB approval cards (default `model` mode)

Existing URLs use Executor's `model` mode. The plugin hides `executor_resume`
from the agent and intercepts `approval-required` and `input-required` pauses
internally:

- **Inline composer card:** When an Executor tool pauses for approval, BB shows
  an inline card above the composer with the connection, app, tool, linked
  account, message and bounded arguments. Choose **`1` Allow once**, **`2` This
  thread**, **`3` Always this tool**, **`4` Always all `<app>`**, or **`Esc`
  Deny**. The pencil beside **Deny** adds an optional steering note.
  Narrow cards set the two **Always** answers apart between dividers and use 44px targets.
- **Approval keys:** The card ignores held keys, keys typed in the composer or
  any other field, and keys pressed while a dialog, menu or list is open. When
  several cards are open, only the one that holds focus answers.
  `src/approval-keys.ts` decides this. The claude-connectors plugin holds an
  identical copy.
- **Approval memory:** Thread grants clear when the thread switches connections,
  is archived or deleted, or after 14 days. Persistent **Always allow** rules
  apply per connection and can be removed under **Settings → Executor → Allowed
  tools**.
- **Form prompts:** Tools that pause with `input-required` render their form
  fields inside the same inline card and forward the submitted values to
  Executor in the same turn.

### Browser delivery (`elicitation_mode=browser`)

1. Copy the scoped connection URL from Executor's Connect page.
2. Append `&elicitation_mode=browser` when the URL already has a query, or
   `?elicitation_mode=browser` for a plain `/mcp` URL.
3. Add it as a separate connection in Settings → Executor and sign in.
   Executor fixes approval mode in the new OAuth grant. Editing an issued
   grant's URL does not change its mode.
4. Select the browser connection. If a tool requests approval or input, open
   its `approvalUrl`, sign in to Executor and answer there. Desktop and phone
   use the same web flow, subject to the deployment's sign-in requirements.

Browser connections expose `executor_browser_*` tools. Their resume tool takes
only `requestId` and collects the answer saved in the browser. Model connections
keep `executor_*` tools and their existing schemas. A tool from the wrong mode
fails before reaching Executor. Start a new turn after changing approval modes
so the agent receives the matching tools and instructions.

```mermaid
flowchart LR
  Agent[Agent requests tool] --> Pending[Executor saves approval request]
  Pending --> Browser[Person opens approvalUrl and answers]
  Browser --> Resume[Agent resumes with requestId]
  Resume --> Executor[Executor continues the saved call]
```

Browser mode changes where approval appears. App tool policies determine which
actions request approval. It does not require approval for every write or stop
connection switching. An agent that can operate the signed-in browser may also
submit approval. BB does not show its own approval form. Native elicitation mode
is unsupported.

## Checks

```zsh
pnpm test        # core: fake Executor with OAuth and MCP over the real SDK; ui: BB slot harness
pnpm typecheck
pnpm build
```

## Component preview

Mount the named `CodeModePreview` export from [preview.tsx](preview.tsx) without props.
It uses the production run card and approval controls with synthetic data.
Code Mode imports the deck and approval clock from this directory.
BB's server bundler rejects imports from another plugin, so Code Mode keeps copies of `src/apps.ts` and `src/repair.ts` under `src/embedded`.
Tests in both plugins check that the copies match.
The preview gives the popped-out app its own column on wide screens and stacks it on narrow ones.
