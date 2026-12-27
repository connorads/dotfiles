---
name: colab-cli
description: >-
  Operates remote Google Colab CPU, GPU, and TPU runtimes via google-colab-cli
  (`colab`), including detached background jobs, timeout handling, SSH commands,
  port tunnels, and teardown guards. Use when running code, training models,
  rendering media, or offloading CUDA work on Google Colab from a terminal, or
  when `colab exec`, `colab run`, or `colab ssh` times out, hangs, or
  disconnects, or `colab new` is refused or leaves a `[?]` session. Not for
  interactive browser notebook editing.
---

# Colab CLI

Every `colab` command runs synchronously over a single WebSocket, while the rented VM keeps billing until stopped.
Pick the execution lane that matches the job's duration, isolate state per task, and arm an automatic stop guard before long work starts.

Run `colab skill` or `colab <cmd> --help` for full CLI flag syntax.
Execute the bundled helper `scripts/colab_job.sh` (EXECUTE) from this skill directory for preflight, GPU grabbing, dead-man fuses, detached jobs, tunnels, and verified teardown.

## Standing guardrails

- **Isolate every task with `--config`.** Pass an absolute scratch path such as `--config /tmp/colab-task.json` and an explicit `-s <name>` on every command. A `[?]` session is one this config does not track. Treat it as someone else's, unless it appeared during your own cut-off `new`; then `adopt` it instead of stopping it. Never run `colab stop --all`.
- **Preflight without opening a browser.** Run `scripts/colab_job.sh preflight <cfg>` before provisioning. If it exits `3` (`AUTH_MISSING`), stop and ask the user to run `colab usage` once in a terminal. If it prints `AUTH_IS_ADC` instead, export `COLAB_AUTH=adc` and add `--auth=adc` to every direct `colab` command.
- **Avoid TTY commands.** Never run `colab auth`, `colab drivemount`, `colab repl`, or bare `colab ssh` without `-- CMD` from an agent. They wait on a TTY and hang, and bare `colab ssh` auto-creates a billable VM when no session exists. Redirect stdin from `/dev/null` on `colab` commands that do not read piped code.
- **Pass explicit timeouts.** `colab exec` and `colab run` default to a 30-second silence timeout (`--timeout 30`). Silent downloads, installs, compiles, and quiet training epochs fail with `TimeoutError` while the remote code keeps running.
- **Never cut `colab new` short.** A card can take minutes to arrive, and `new` saves the name only when the reply comes. An outer `timeout`, or the CLI's own 120-second limit, can leave a billed VM as `[?]` that blocks the next request. Use `grab`, or set `COLAB_CLI_REQUEST_TIMEOUT=420 COLAB_CLI_ASSIGN_RETRIES=0` and wait longer than that.
- **Keep the card you have.** Accelerators run out without warning, even the T4. Do not stop a working card to ask for a better one unless the user accepts losing it.
- **Do not use `colab ssh` plus `tmux` for background jobs.** Closing SSH removes Colab's live-connection signal and risks idle VM reclaim, and reconnecting SSH frequently hits plan-capped HTTP 429 limits. Use detached kernel spawns instead.
- **Never run `colab pay`.** Gate expensive accelerators (`A100`, `G4`, `H100`, `--high-mem`, TPU) on explicit user approval in the current task.

## Choose the execution lane

| Workload | Default lane | Why |
| --- | --- | --- |
| One-shot script under 10 min | `colab --config <cfg> run --timeout 0 [--gpu L4] script.py [args...]` | Provisions, forwards `sys.argv`, writes `[colab]` status to stderr (clean stdout for pipes), and tears down even on error. |
| Short iterative step on a kept VM | `colab --config <cfg> exec -s <name> --timeout 300 -f step.py` | Reuses the live Jupyter kernel in `/content` without losing imports or GPU memory. |
| Long or quiet job over 1 min | `scripts/colab_job.sh spawn` + periodic `tail` | Survives WebSocket drops, avoids 30s timeouts, captures exit code, and keeps the VM alive on each poll. |
| One-shot remote shell check | `colab --config <cfg> ssh -s <name> -- 'nvidia-smi' </dev/null` | Runs in `/content` with real shell exit status; requires `~/.ssh/id_ed25519` or `id_ecdsa` (RSA is rejected). |

### Standard flow for long jobs

```bash
JOB="scripts/colab_job.sh"
TASK="my-job"
CFG="$(mktemp -d)/$TASK.json"

"$JOB" preflight "$CFG"
"$JOB" grab "$CFG" "$TASK" L4 T4
"$JOB" fuse "$CFG" 90
colab --config "$CFG" ssh -s "$TASK" -- 'nvidia-smi --query-gpu=name,memory.total --format=csv' </dev/null
colab --config "$CFG" upload -s "$TASK" ./run.py /content/run.py </dev/null
"$JOB" spawn "$CFG" "$TASK" /content/run.py /content/run.log EPOCHS=3
"$JOB" tail "$CFG" "$TASK" /content/run.log 40
colab --config "$CFG" download -s "$TASK" /content/out.json ./out.json </dev/null
"$JOB" teardown "$CFG"
```

1. **Arm the fuse right after provisioning.** Set minutes to roughly `1.5x` the expected runtime (capped sensibly). The fuse is a local `nohup` process that stops only sessions in `<cfg>` if the agent dies.
2. **Poll every 1-3 minutes with `tail`.** Each `tail` call refreshes the runtime proxy token, keeps the VM active, reaps the child when done, and ends with `JOB_RUNNING pid=<pid>` or `JOB_EXITED code=<rc>`. Verify `code=0` before downloading artifacts; non-zero means the job failed.
3. **Treat transient `tail` errors as retries.** A single `RuntimeError: Connection was lost.` comes from the control WebSocket, not the detached job. Retry on the next poll and wait for `JOB_EXITED`.
4. **Abort a runaway job without killing the VM.** Run `"$JOB" cancel "$CFG" "$TASK" /content/run.log` to send `SIGTERM` to the detached process group.

## Operational traps

- **Use `spawn` and `tail` instead of hand-rolled `Popen` loops.** A `Popen` child spawned from the Jupyter kernel lingers as a zombie in `/proc/<pid>` until reaped with `os.waitpid`, and `--env` keys persist in the kernel's `os.environ` unless popped. `scripts/colab_job.sh` handles reaping, exit-code capture, and env cleanup.
- **`colab exec` has no `-c` or positional code argument.** Always pass `-f local_script.py` or pipe code on stdin. Passing inline code prints a Rich error panel echoing the snippet back without executing anything.
- **Explicit `/content/...` paths for file commands.** Relative remote paths in `colab upload` can land at `/` instead of `/content`, and missing parent directories fail with HTTP 500. Create `/content/...` directories first and pass absolute paths.
- **Large uploads and source trees.** Pack multi-file repos into a `.tar.gz`, upload once, and extract on the VM. Base64 Contents API uploads above ~24 MB can silently drop; pull large weights directly inside the VM (`curl`, `aria2c`, `hf download`) or verify remote size and checksum after upload.
- **Read the refusal.** `precondition failed` (412) usually means the account is full, so stop asking and free a session. One paid account refused a second GPU of any kind and a fourth session (observed 2026-12). HTTP 503 means no capacity, so try another card or ask again later.
- **Plan for the end of the session.** Colab ends a VM after 24 hours at most, mid-job or not. Bring results back as they finish.
- **Check what is slow before asking for a better card.** Sample `nvidia-smi` and `/proc/stat` together for 20 seconds. If the processors are full while the card idles, run fewer jobs at once or move light ones to a CPU session.
- **Verify hardware after allocation.** Run `nvidia-smi` before heavy work so a silent CPU fallback or wrong card is caught immediately.
- **Cold-start handshake hangs.** If a `colab exec` fails during initial connect and stalls instead of exiting, kill that local `colab exec` process and retry; do not run `colab new` before checking `colab sessions`.
- **Port forwarding.** For remote services bound to VM `127.0.0.1`, run `"$JOB" tunnel "$CFG" "$TASK" <local-port> <remote-port>` (binds local `127.0.0.1` only).
- **Mandatory teardown and billing lag.** On success or failure, run `"$JOB" teardown "$CFG"` and confirm zero owned sessions remain. Balance updates in `colab usage` lag by roughly 10 minutes.

## Helper script reference

`scripts/colab_job.sh` subcommands (all require an absolute `<config>` path):

- `preflight <cfg>` - verify cached auth (`whoami`), print balance (`usage`) and sessions.
- `grab <cfg> <name> <target>...` - loop targets (`CPU`, `T4`, `L4`, `G4`, `A100`, `H100`, optional `+hm` for `--high-mem`) waiting up to `GRAB_REQUEST_SECONDS` (420) per request. Adopts a GPU left by its own timed-out request, and exits `6` with the endpoint if ownership is unclear.
- `adopt <cfg> <name> <endpoint>` - track a `[?]` VM that your own cut-off request created.
- `fuse <cfg> <minutes>` - arm or re-arm a local `nohup` auto-stop timer scoped to `<cfg>`.
- `spawn <cfg> <name> <remote-script> <remote-log> [KEY=VALUE...]` - launch a remote `.py` or `.sh` script detached (`start_new_session=True`), pass per-job env vars without leaking them into the kernel, and record exit code to `<remote-log>.exit`.
- `tail <cfg> <name> <remote-log> [lines]` - print bounded log tail plus `JOB_RUNNING` or `JOB_EXITED code=<rc>`.
- `cancel <cfg> <name> <remote-log>` - send `SIGTERM` to the detached job's process group.
- `tunnel <cfg> <name> <local-port> <remote-port>` - open a loopback-only SSH tunnel via `colab ssh --proxy-mode`.
- `teardown <cfg>` - stop owned sessions, close tunnels, verify empty via `colab sessions`, and disarm the fuse.

`evals/` holds regression prompts and assertions; `tests/` holds Bats checks for `scripts/colab_job.sh`.
