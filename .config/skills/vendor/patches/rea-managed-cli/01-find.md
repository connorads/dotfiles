## Connect only when needed

Installing this skill supplies instructions; it does not register the REA MCP
server, install analysis engines, or add tools to an already-running agent.
The exception is a Claude Code, Codex, or Cursor Marketplace plugin install:
the plugin bundles this skill and registers its own `rea` server, outside the
state that `rea setup` and `rea doctor` manage.

If REA tools are available and their registration is not known to be stale,
proceed directly to the target. Do not run diagnostics or setup before every
investigation. Use the connected server's actual tool list and input schemas;
a skill installed from repository main may describe capabilities absent from
an older npm release. Keep complete inline Evidence when that server does not
advertise retained references.

If tools are absent, a call is blocked by the client, or a required provider is
unavailable, read [connection and recovery](references/connection-and-recovery.md).
Diagnose the observed blocker, continue useful supported work, and resume the
original task after repair. Client approval, shell PATH, registration and engine
availability have different remedies; avoid repeating setup for all of them.
If the host times out without a REA result, do not repeat the unchanged call or
assume work stopped; read the guide's
[deadline distinction](references/connection-and-recovery.md#distinguish-client-and-server-deadlines).
When the MCP connection drops, REA could not start, or a call returns
`cleanup_incomplete`, a retryable capacity limit or `configuration_invalid`,
follow its [recovery ladder](references/connection-and-recovery.md#recovery-ladder)
before retrying, restarting or repairing. For a target failure, use the
[reported failure kind and retry class](references/connection-and-recovery.md#target-failures).

Choose the installation owner before repairing registration. Plugin installs use
[plugin recovery](references/connection-and-recovery.md#rea-installed-as-a-client-plugin);
only setup-owned registrations use the guide's
[registration repair plan](references/connection-and-recovery.md#repair-registration-when-needed).
A plugin-only doctor result of `missing` does not call for `rea setup`.

REA setup never installs or upgrades Node.js, npm, Homebrew, Java, Ghidra, IDA,
JADX, Kuna, Binwalk, or Unblob. Use existing prerequisites; do not install unrelated
software to repair MCP registration. For an unsupported client, use manual stdio
registration with an existing installation’s absolute runtime and entry script, or continue through the CLI.

When a person asks you to update REA, run `rea update` for a global npm or Bun
installation. Otherwise, including a setup made with `npx rea-agents setup`, run
`npx rea-agents@latest setup` from a trusted directory outside the target
project. Show its setup plan, apply it only after their approval, then ask them
to restart this agent so it loads the new version.

For a JavaScript tree or ASAR, save the complete result in the authorized workspace:

<!-- x-release-please-start-version -->

```bash
npx -y rea-agents@latest analyze-javascript-application /absolute/path/to/app --detail complete --json > app-evidence.json
```

<!-- x-release-please-end -->

<!-- x-release-please-start-version -->

Read a [summary or module page from the saved Evidence](references/connection-and-recovery.md#continue-through-an-installed-cli)
to inspect the graph, limitations, and unknowns. Omitting `--detail` applies the
agent result budget (32 KiB by default) and can return a summary that points to
the complete Evidence. This JavaScript workflow runs without MCP registration
or a native engine. Native CLI tasks still require their selected engine.
Prefer an existing `rea` CLI. When none is installed and REA package acquisition
is within the authorized scope, use `npx -y rea-agents@latest` in its place from a
trusted directory outside the target project, with absolute target paths. Managed
setup binds the current installation directly; retain its runtime and package
cache entry, or restore that installation before repairing its registration.
For setup-owned registration, configuration repair starts with a read-only setup plan; show paths, backups and
skill replacement before applying authorized changes. Preserve existing approval
and target-execution boundaries.
