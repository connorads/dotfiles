# Machine Health

A header chip shows the health of the thread's machine. Click it or press
`Alt+H` to open a dialog that leads with memory, offers the best thread to
hibernate, and lists services, threads and apps. The **Machines** sidebar footer lists every
enrolled machine at once, or says `No machines enrolled.`

## Chip

- Memory, CPU and disk always show, each as an icon and a figure. On macOS
  memory is the fill of the compressor's binding arm (`21%`); `▲` marks warn or
  critical kernel pressure. On Linux, RAM% stands in.
- An unplugged low battery and a due reboot join them. A compact viewport keeps
  memory and any reading that is not ok.
- A reading that needs a look turns its figure and icon amber or red. The
  chip's border takes the worst reading's tone. On hover, and while the dialog is
  open, a critical figure turns plain for contrast and its icon stays red. The tooltip names every reading
  and the memory state.
- bb caps the header slot at 256 px. The chip clips at that width.
- A narrow header hides the figures and keeps the icons. A critical reading keeps its figure.
- A remote machine shows `⇄` and its name. A compact header keeps `⇄` alone.

| Reading | Warn | Critical |
| --- | --- | --- |
| Memory (macOS) | slots 60% or segments 70% | slots 80%, segments 85% or pressure 4 |
| RAM (Linux only) | 85% | 95% |
| CPU | 80% | 95% |
| Disk (`$HOME`) | 90% | 95% |
| Battery, unplugged | 20% | 10% |
| Reboot | always | - |

The reboot marker reads `/var/run/reboot-required` on Debian and Ubuntu. On
NixOS it compares the booted kernel, initrd and modules with
`/run/current-system`.

## Dialog

The first line answers whether the machine is in trouble, such as
`Memory 72% · 8 points to red`. It uses the same compressor arm as the chip's
figure, with ticks at that arm's amber and red lines. When kernel pressure sets
the state, the line says so. If the machine sample has no compressor reading, the
line uses the process sample's. On Linux it shows RAM %. An offline machine shows
when it was last seen.

When memory is amber or red, the next line offers one Hibernate button for the
heaviest thread that is safe to stop. It runs the same [checks](#hibernate) as
the Threads view, and reads `Hibernating…` while it runs. With no safe thread,
the line suggests ending an app.

One line then gives CPU, free disk and swap. A low battery and a due reboot join
it, because they also colour the chip. Only a reading that needs a look takes a
colour. **Details** expands both compressor arms, pressure, wired memory, swap
and the machine's vitals. RAM % stays out on macOS, where it counts reclaimable
pages. The sidebar's machine list adds a Memory row.

Three views keep each task in its own list:

- **Services** groups recognised Vite, Astro, Next.js, Python and Worker servers, and
  Playwright browser processes, by ancestry. Independent instances stay separate.
  Expand a row for its directory, listeners, ownership evidence and individual processes.
  Archived-thread services appear first, with their thread title and archive status.
  Active-thread services also show their thread title. Failed thread lookups leave status unknown.
  Age does not establish abandonment. Unknown ownership stays explicit.
- **Threads** ranks provider process trees and offers Hibernate for eligible threads.
- **Apps** ranks summed footprints. Expand an app for its individual processes.

Process stops require confirmation and matching PID, command and start time.
A process with no readable start time shows `start time unknown` and no Stop.
The host sends SIGTERM and polls for up to three seconds. It reports either
confirmed exit or an unconfirmed exit. It never escalates automatically.
Provider-tree processes, BB infrastructure, PID 1 and the host worker refuse Stop.
A process stop affects one PID; surviving workers remain visible after refresh.

Service recognition is heuristic, not a complete process inventory.
The view includes at most 50 groups, selected by footprint, even without a footprint reading.
Missing ages, directories and listeners remain unknown. Age alone never triggers cleanup.

Memory, threads, services and apps work on macOS and Linux. On Linux, RAM % leads
in place of the macOS compressor gauge, and swap reads from `/proc/meminfo` when
configured.
The dialog asks connected macOS and Linux machines for their processes. An offline machine shows
no process error. If it drops while the dialog is open, the last lists stay,
marked as the previous sample. They refresh when it returns.
The header holds Refresh and Close. Press `r` to refresh and `Esc` to close. `Esc` first backs out of an open Stop
or Hibernate confirmation. `Q` closes outside text fields. Ticks, expanded rows
and confirmations stay put when you switch views. One Stop or Hibernate runs
at a time per machine, across every thread's dialog in the window; the others
say so and wait. A running action shows a status line (`Stopping PID 41201…`)
below the views, which becomes its outcome. That line takes focus when the
control that started it has gone. Closing the dialog does not cancel it.
Reopened in the same thread, the dialog shows it still running, or its outcome
until the next close.

## Archive cleanup

Archiving or deleting a thread starts a 60-second grace window on its environment's machine.
Unarchiving cancels the pending cleanup. Re-archiving resets the grace window.
The server checks that the thread remains archived or deleted before calling the host.
A failed state lookup or unavailable host aborts cleanup safely.

On macOS and Linux, cleanup is fail-closed. It targets only processes carrying that thread's `BB_THREAD_ID` that either run inside a BB host-daemon thread terminal subtree or are detached recognised development services (Vite, Astro, Next.js, Python `http.server`, Wrangler/Workerd, Playwright browsers, plus narrow wrapper parents) or scripts referencing that exact thread's `/.bb/thread-storage/<threadId>` path.
It refuses desktop `.app` bundles, external terminal emulators and interactive shells, VM or system daemons, BB infrastructure, provider trees, PID 1, the host worker and processes without readable start times.
Before each SIGTERM, it checks the command, start time, thread attribution and ownership again.
Parents receive SIGTERM first, with up to three seconds to exit, followed by surviving children.
Cleanup never escalates to SIGKILL. Results log stopped and still-running commands alongside skipped counts.
Plugin disposal cancels pending timers. Other platforms skip archive cleanup.

The Services view labels survivors and services from older archived threads with `From archived thread: <title>`.
Active threads show `From active thread: <title>`. Older archives remain visible without a startup cleanup sweep.

```mermaid
flowchart LR
  Archive[Archive or delete] --> Grace[60-second grace]
  Unarchive[Unarchive] --> Cancel[Cancel pending cleanup]
  Grace --> Check[Recheck archive state]
  Check --> Parents[SIGTERM safe parents]
  Parents --> Children[SIGTERM surviving children]
```

## Hibernate

Hibernate calls `threads.stop` on the threads you tick. bb keeps the transcript
and resumes the session on the next message. Nothing hibernates automatically.

Before each stop the plugin checks again, in this order:

1. bb state: the thread is on the machine being triaged, is idle, has no
   queued message, pending question or background agent, and is not archived.
2. The machine: the thread's provider process still runs and has no live
   descendants.
3. bb state again. The process read takes a second or more, and a message
   sent meanwhile starts a turn before any child process exists.

A thread whose bb status is idle can still own running work. An idle thread's
`claude` process was seen running `zsh -c` → `git commit` → `hk` → a 1.9 GB
`nix eval`. A stop would have killed the commit. The plugin refuses such a
thread and names the command, for example
`running git commit -m wip (+2 more processes)`. The dialog shows the same
reason before you tick.

The check fails closed. An unreadable machine, or a thread with no provider
process there, is refused. A thread whose Claude session runs a stdio MCP server
or a channel plugin is always refused, because that server is a live
descendant. The telegram channel's `bun server.ts` is one such server.

After the stops, the server polls the machine every 750 ms for up to 6 s. Each
thread reports `hibernated`, `stopped but still running`, `refused` or
`failed`. Ticking more than one thread asks for confirmation; unticking them
all withdraws it. A thread that starts work before you press Hibernate loses its
tick at the next refresh. If the call fails, the ticks stay for a retry. A failure that
arrives after the dialog closed shows, with its ticks, on the next open.

### Unverified: does a stop free the Claude process?

`threads.stop` is documented as releasing the thread's loaded runtime. No one
has yet seen it end an idle thread's `claude` process. Run this test once:

1. Pick an idle Claude thread with a finished turn and no running tools. Copy
   its thread id from `bb thread list`.

2. Find its provider process. The `awk` prints only the pid, never the
   environment:

   ```sh
   ps -E -axo pid=,command= | awk -v id="BB_THREAD_ID=<thread-id>" 'index($0, id) { print $1 }'
   ps -o pid,ppid,command -p <pid>
   ```

   The process whose parent is `bb-provider-bridge-worker.mjs` is the provider.

3. Open the dialog in that thread with `Alt+H`. Tick the thread and press
   **Hibernate selected**.

4. Expect `1 hibernated`, and `ps -p <pid>` prints no process. `stopped but still
   running` that persists after a minute means a stop does not free it.

5. Send the thread a message. The session resumes with its transcript.

Codex threads without a `BB_THREAD_ID` mapping are not listed. A process command
cannot establish which thread owns it. Recognised `codex app-server` roots,
including absolute executable paths and daemon commands, and their descendants
refuse Stop even without a thread mapping. Bridge workers and their descendants
have the same protection. Thread attribution takes priority when available.

## Design

```mermaid
flowchart LR
  Chip[Header chip, polls 10 s] -- thread --> Server
  Footer[Machines footer] -- machines --> Server
  Server -- 5 s cache per machine --> Sample[host: sample]
  Dialog -- triage --> Triage[host: ps/top or /proc/ss]
  Dialog -- hibernate --> Gate[bb state, host: processes, bb state]
  Gate -- safe --> Stop[threads.stop]
  Stop -- poll 6 s --> Gate
```

- **Sample.** One host call reads CPU, RAM, disk, battery, SSH, reboot and, on
  macOS, the compressor counters. Each probe fails soft, so one failure costs
  only its own figure. Every chip, window and split pane shares one sample per
  machine for 5 s. A thread's chip and dialog share one poll, so the dialog opens
  with the chip's reading. Polls run only while the window is visible.
- **CPU.** The worker keeps the last `os.cpus()` tick counters and diffs
  against them. A cold call, or a baseline older than 60 s, measures a 250 ms
  window.
- **Compressor.** One `sysctl` call without `-n`, so each line names its key
  and a missing key zeroes only its own field. If either limit reads 0 (Linux,
  or a blocked `sysctl`), the machine has no gauge rather than a false `OK 0%`.
- **Footprint.** On macOS, `top -l 1 -stats pid,mem` reads `phys_footprint` for
  every process in about 0.8 s, without root. RSS swings as pages move in and
  out of the compressor: the `nix eval` above read 273 MB RSS and 2.9 GB
  footprint. On Linux, `/proc/<pid>/status` sums `VmRSS` and `VmSwap` in O(1)
  without walking VMAs. Sums over-count shared pages, so rankings are reliable
  and totals approximate.
- **Thread attribution.** bb's Claude provider runs one `claude` process per
  thread, a child of `bb-provider-bridge-worker.mjs`, with `BB_THREAD_ID` in its
  environment. On macOS the host reads `ps -E`; on Linux it reads
  `/proc/<pid>/environ` directly. Both keep only `BB_THREAD_ID` and drop the
  rest of the environment, secrets included. Thread terminals inherit the same
  variable but hang off the daemon and survive a stop, so they are not counted.
- **Stop process.** The host signals a PID only if its command and start time still match
  the sample shown (macOS `ps` `lstart`, or Linux monotonic `/proc/<pid>/stat`
  start ticks). It refuses provider-tree processes, bb's own processes (the
  macOS app bundle, `npm:bb-app` server/daemon, plugin host workers and
  toolchain daemons), pid 1 and itself. Protection uses the current process
  table and ancestry, including provider roots with no footprint reading or
  thread mapping.
- **Tools.** The host runs tools with `LC_ALL=C` and a `PATH` of the system
  dirs, then `/run/current-system/sw/bin` (NixOS keeps `ss` there on the rpi5),
  then the inherited `PATH`. Tools never see the worker's other variables.

The pure core lives in `src/` with `node:test` tests; `host.ts`, `server.ts`,
`app.tsx` and `dialog.tsx` are thin shells. `contracts.ts` fails to compile if
a zod schema drifts from a core type.

## Shortcuts

| Command | Default |
| --- | --- |
| Toggle machine health | `Alt+H` |
| Toggle full hostname | none; `Alt+Shift+H` is BB's previous thread |

`Alt+M` is BB's model cycle, so the dialog uses `Alt+H`. Rebind in Settings →
Keyboard. The hostname mode is stored per window. It applies to a remote
machine's chip and the sidebar list, and only the command changes it.

## Gaps

- bb gives no thread-to-process mapping. Attribution relies on `BB_THREAD_ID`
  and the bridge worker's script name, which are internal.
- The only header slot is per thread, so split panes on one machine show one
  chip each.
- The sidebar footer item is an icon button with a disclosure; no surface gives
  an always-visible fleet line.
- No plugin API raises an OS notification. memwatch stays a launchd daemon for
  banners and its headless-Chrome kill.
- One bb state read passes between the final process check and the stop.
  Work that starts in that gap without a new turn dies with the stop.
- The host can only send signals, so it cannot quit an app gracefully as
  `pclose` does.
- Archived threads whose provider process still runs are refused, so their
  memory stays held until bb ends the process.
- Not yet verified live: a remote machine and Linux/NixOS hosts (covered by
  fixtures and synthetic `/proc` trees).

## Development

Run `pnpm test`, `pnpm typecheck` and `pnpm build` from this directory. The
host test that reads `ps` and `top` skips under the agent sandbox, which
refuses `ps`. Install with `bb plugin install path:~/src/bb-plugins/machine-health`.
