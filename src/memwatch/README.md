# Memory-pressure monitoring (custom subsystem)

macOS-only memory gauge, parallel in shape to the agent dots: one shared lib and
three surfaces speaking one vocabulary - `OK | BUSY | CRITICAL`, encoded as
colour plus glyph plus a compressor-fill percentage, with a `▲` pressure marker
before the figure under kernel warn or critical pressure. Every surface is
built to answer three questions at a glance - what the number is, how far it
is from the line that changes the colour, and what lowers it - because a figure
without its line and its lever is not actionable: the popup marks the lines on
the bar and names the distance and the action, the banner carries the
distance, and the help section reads as a procedure. Change as a set:

- [`scripts/mem-lib.sh`](mem-lib.sh) - **canonical** thresholds
  (`MEM_BUSY_SLOTS_PCT` 60 / `MEM_CRITICAL_SLOTS_PCT` 80 / `MEM_BUSY_SEGS_PCT`
  70 / `MEM_CRITICAL_SEGS_PCT` 85), state mapping (`mem_state` /
  `mem_state_from PRESSURE SLOTS SEGS`), the colour/glyph language
  (`mem_state_colour` / `mem_state_glyph`), and the figure-slot logic
  (`mem_cause` over `none | pressure | slots | segments`, `mem_token`,
  `MEM_CAUSE_GLYPH`): the token is always the binding arm's `NN%`, prefixed
  with `▲` whenever the kernel pressure level is 2 or 4 (`▲33%`).
  State comes from the compressor's **two ceilings**, both hard kernel limits it
  panics at: slots (`vm.compressor.pages_compressed` over
  `.pages_compressed_limit`; a swapout never releases one, only a process free
  or exit does; a kernel panic has been observed with this arm at 100%) and segments
  (`vm.compressor.segment.total` over `.segment.limit`; relieved by swapout and
  compaction). Swap tracks the segments arm only, so `mem_swap_*` stays a figure
  for the popup and the log and is not an input to the state. Pressure 4
  (critical) makes the state CRITICAL on its own and is then the cause;
  pressure 2 (warn) is this machine's resting level under ordinary load
  (measured: on all day at 30% fill), so it changes no state and only adds the
  marker - `pressure` is impossible as a BUSY cause. Per-arm helpers for the
  popup: `mem_arm_state PCT BUSY CRIT`, `mem_arm_gap PCT BUSY CRIT` (`NN to
  amber` / `NN to red` / `NN over red`), `mem_bar_marked PCT WIDTH BUSY CRIT`
  (a `│` tick between cells at each line, so a bar is WIDTH+2 wide and the
  fill is lossless). Helpers: `mem_compressor_raw` (four counters, one fork, a
  short answer collapses to `0 0 0 0` because `sysctl -n` drops a missing key's
  line rather than printing a placeholder), `mem_pct_from VALUE LIMIT`,
  `mem_ratio_from PAGES SEGS` (pages per segment; above ~8 slots fill first),
  `mem_compressor_pcts`, `mem_binding_arm` (the arm at its line binds; both or
  neither over → the higher percentage, ties to slots). Sourced, never run.
  On Linux the macOS sysctls are absent → fill 0, pressure 1 → flat `OK`.
- [`scripts/status-right.sh`](../../.config/tmux/scripts/status-right.sh) - `mem_segment()`, the
  quiet-when-healthy pill (width ≥ 80 only). It gathers pressure and the four
  compressor counters in one `sysctl` fork (five keys; anything but five lines
  back zeroes the fill), then uses the lib's pure `*_from` derivations.
  `ram_percentage()` parses one `vm_stat` capture directly on macOS and renders
  **alongside** it by design - RAM% is the total-used headline, mem_segment the
  compressor/pressure signal.
  CPU is stale-while-revalidate: a render returns cached data (or `--%`) at
  once, while one lock-guarded, five-second-bounded sampler writes atomically in
  the background. Fresh data appears on the next native status tick; never force
  a refresh from the sampler.
- [`scripts/mem-popup.sh`](../../.config/tmux/scripts/mem-popup.sh) - `prefix + Alt+m` bounded
  triage (top 5 sampled `phys_footprint` apps + 3 agents). The header is
  built to answer three questions without the docs: what the number is, how
  far it is from the line that changes colour, and what lowers it. It gathers
  the compressor counters once, then renders each ceiling through `render_arm`
  as its own state glyph and figure (coloured by that arm's standing, via
  `mem_arm_state`, while the header glyph stays the overall state), a 20-wide
  `mem_bar_marked` bar with a `│` tick at the amber and red lines, the
  `mem_arm_gap` distance (`27 to amber`, `3 to red`, `2 over red`), and the
  logical size (`x of y GiB`: pages × `hw.pagesize`, segments ×
  `vm.compressor_segment_buffer_size`, defaults 16384 / 65536). A gloss under
  each arm names what it holds and what lowers it; swap sits on the segments
  gloss because only a swapout releases a segment, wired on the state line
  beside `pressure N/4` and its `▲ warn` / `▲ critical` marker. The ratio row
  compares pages-per-segment against the limits' own ratio and says which arm
  fills first. The `Action` row names the heaviest idle/done pane `h` would
  stop first, or the `k` fallback. `render_arm` pads only ASCII fields: POSIX
  printf pads by bytes, so a width on `▓ │ ⬡` or an escape misaligns the row.
  `render()` gathers `mem_hibernate_rows` in the background alongside the app
  snapshot, uncapped ("heaviest" needs every candidate measured), into
  `CURRENT_HIB_ROWS`, which both the action row and `h` read - so the picker
  opens at once. `k` chooses a visible app then a process before handing to
  `pclose --pid`; `a`/`g` open scrollable sampled-app/all-agent details. `h`
  opens a multi-select list of idle/done Claude panes, ranked by the largest
  physical footprint in each pane's process tree. One selection hibernates
  directly; several require confirmation. Every selected pane is attempted,
  and one result line reports hibernated, refused and failed counts. `r`
  refreshes and `q` closes.
- [`../zsh/functions/macos/memwatch`](../../.config/zsh/functions/macos/memwatch) - launchd
  watcher (desktop-only, [`darwin-desktop.nix`](../../.config/nix/modules/darwin-desktop.nix)).
  Every 5 s (`MEMWATCH_INTERVAL`) it reads the pressure level and the four
  compressor counters, derives state and cause through the lib, and on a
  transition into BUSY/CRITICAL posts a banner - `slots 62% (18 to red) · segs
  27% (43 to amber) · swap 6.0G · wired 3.6G · WS 2.0G · top: <app>`, the
  distance via `mem_arm_gap` - and appends `<ts>  state=  cause=  pressure=
  swap=  wired=  ws=  slots=  segs=  ratio=` plus the top-5 footprint rows to `~/.cache/memwatch.log`. A sustained bad
  state is re-logged and re-bannered only once per `MEMWATCH_COOLDOWN` (600 s)
  *and* only when the reading has moved against the last line written: state
  or cause differs, or either arm by `MEMWATCH_DELTA_PCT` (3) points or more.
  The reference advances only on a write, so slow drift accumulates rather than
  hiding under the delta. There is no heartbeat: a quiet log means nothing
  moved, and the stall probe is the liveness signal. Pressure 2 with both arms
  under their lines is OK and logs nothing; the `pressure=` key is what shows,
  after a week, whether warn pressure really is this machine's resting level.
  The sleep doubles as a
  **liveness probe**: a wake later than `MEMWATCH_STALL_LOG_SECS` (2) logs
  `<ts>  stall=Ns  interval=Ns`, and one later than
  `MEMWATCH_STALL_CRITICAL_SECS` (5) makes the next tick CRITICAL with the
  memwatch-local cause `stall`. Wired memory (`mem_wired_mb`, one `vm_stat`
  fork a tick) at or over `MEMWATCH_WIRED_CRITICAL_MB` (12288) makes the tick
  CRITICAL with the memwatch-local cause `wired`: wired pages are neither
  compressed nor swapped, so a GPU-heavy process can exhaust RAM with the
  compressor nearly empty. `ws=` is WindowServer's footprint from `top`'s MEM
  column (`mem_top_mem_mb`), since `footprint` needs root for WindowServer and
  the top-5 rows never show it. Its RSS is no substitute: GPU and IOSurface
  memory sits outside RSS. An observed compressor panic was preceded by
  ~2 min of userspace stall, which a 5 s sleeper sees as it starts; the probe measures
  memwatch's own scheduling, a proxy for watchdogd's thread and not that
  thread, so the thresholds sit well inside the kernel's ~90 s deadline.
  `MEMWATCH_TICKS` bounds the loop (`--once` = 1, and never sleeps). Its one
  automatic action ([ADR 0020](../../docs/adr/0020-memwatch-kills-headless-chrome-at-critical.md)):
  on every CRITICAL tick, any cause, it SIGKILLs every `chrome-headless-shell`,
  logs `<ts>  killed=chrome-headless-shell  n=  rss=  cause=` and posts a
  "Memory CRITICAL: killed headless Chrome" banner. `MEMWATCH_KILL=0` turns it
  off. It never hibernates a pane. Reload after edits:
  `launchctl kickstart -k "gui/$(id -u)/dev.connorads.memwatch"`; a dry run is
  `MEMWATCH_KILL=0 MEM_CRITICAL_SLOTS_PCT=1 memwatch --once`.

Tests: [`../zsh/tests/mem-lib.bats`](../../.config/zsh/tests/mem-lib.bats) (lib vocabulary,
including the gather under zsh with `no_unset`),
[`../zsh/tests/mem-popup.bats`](../../.config/zsh/tests/mem-popup.bats) (bounded summary,
the two-arm header and the hibernate flow),
[`../zsh/tests/memwatch.bats`](../../.config/zsh/tests/memwatch.bats) (the watcher: log
grammar, banner, the top-5 rows with no leaked parameter echo, the stall
probe against a real overrunning `sleep` stub, `--once`, the `wired` cause,
and the headless Chrome kill against `pgrep` / `pkill` stubs),
and the RAM/mem
pills in [`../zsh/tests/status-right.bats`](../../.config/zsh/tests/status-right.bats).
Keep the gauge legend in [`help.md`](../../.config/tmux/help.md) in sync with the lib.

## Browser and graphics history

Both Macs declare `org.nixos.memory-trace`. It records system counters every five seconds and process footprints every minute outside
BB and the desktop session. The service starts at boot after FileVault unlock.
The recorder never signals applications. Nix activation installs or restarts the service.
A running Python process retains its loaded code until restart.
After updating the Mini, restart its existing recorder explicitly:
`sudo launchctl kickstart -k system/org.nixos.memory-trace`.
Nix may leave an unchanged service declaration running when only Python source changes.

```mermaid
flowchart LR
    P[Browser trees and graphics processes] --> R[Private recorder]
    C[Compressor and wired memory] --> R
    R --> J[Versioned JSONL ring]
    J --> S[Agent inspection and summary]
```

Version 2 writes to `~/Library/Logs/memory-trace-v2/samples.jsonl`.
The old `~/Library/Logs/memory-trace/` directory remains intact.
There is no data migration or reader compatibility requirement.
One writer holds a lock. Files have mode `0600`; the directory requires `0700`.
The recorder rejects symlink files and unsafe ownership or permissions.

The ring holds eight files of at most 16 MiB each. Retention depends on sample size,
not a guaranteed number of days. Records above 1 MiB fail instead of growing storage.
Each append flushes and calls `fsync`. A storage error ends the recorder;
launchd retries it. This does not guarantee survival of panic-time writes or renames.
Restart removes an incomplete final record before appending complete records.
The sequence and run ID expose collector restarts. UTC timestamps and separate
wall-clock and monotonic gaps expose timing discontinuities; they do not diagnose them.

Samples record the host, collector source hash, probe windows and failures,
boot time, RAM size, raw compressor counters, swap, wired bytes and process footprints.
Browser matches include descendants. Graphics selection includes WindowServer,
kernel_task, Wallpaper and VTDecoder names. Identity checks bracket footprint collection
using PID, second-resolution UTC process start and executable basename.
A missing or changed process has a null footprint, distinct from measured zero.
Each failed command affects only its probe. Missing sysctl keys remain null.

Footprints use bytes. Shared pages can contribute to multiple process footprints.
The recorder excludes arguments, executable directories, environments, URLs, window titles
and console usernames. It does not collect window counts or assign graphics allocations
to a client application. Process enumeration remains a sequence of observations,
not an atomic snapshot. PID reuse within one start-time second remains ambiguous.

Use the Nix Python interpreter or an installed Python 3.11+:

```sh
python3 ~/src/memory-trace/memory_trace.py --once
python3 ~/src/memory-trace/memory_trace.py --summary
python3 ~/src/memory-trace/memory_trace.py --samples 13
sudo launchctl print system/org.nixos.memory-trace
```

`--once` prints one read-only sample without writing history.
`--samples 13` records a one-minute trial and exits.
Unscheduled process probes have status `not_scheduled`; they are not failed readings.
`--summary` reports retained time bounds, delayed samples, failed probes and per-process
first, last and peak footprints. It ignores incomplete final lines and reports their count.
It separates process starts and hosts. It does not establish continuous coverage,
unique RAM ownership, an initiating fault or prevented crashes.
The service stderr is `~/Library/Logs/memory-trace-error.log`.

Compare repeated WindowServer growth with browser process activity during ordinary use.
An early-warning or automatic intervention policy requires separate validation.
The existing memwatch policy remains independent of this recording-only service.
