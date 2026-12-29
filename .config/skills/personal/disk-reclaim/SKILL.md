---
name: disk-reclaim
description: >-
  Finds what is consuming disk space on this Mac and reclaims it safely. Use
  when the disk is low or full, or the user asks to empty the trash, free up
  space, run disk cleanup, make space for an update, analyse disk usage, find
  what's eating space, or clean up their Mac - including mentions of ncdu, du,
  dust, or "startup disk full". Not for pruning a single project's build output
  or inspecting disk on a remote server.
---

# Disk reclaim

Recover useful free space quickly while preserving work the user still needs.
A cleaner's target list is one input, not the boundary of the search.

```mermaid
flowchart LR
    A[Fast triage] --> B[Rank & separate by risk]
    B --> C[Reclaim approved batches]
    C --> D[Verify physical recovery]
    D --> B
```

## Turn 1 triage (time-boxed)

Return an actionable shortlist quickly - target **60-90 seconds** on Turn 1.
Never run an exhaustive census of `~/git`, `~/Library/Containers` or every worktree before giving the user a first plan.

1. Run `scripts/triage.sh` (EXECUTE, relative to this skill directory) as your first command. It runs the baseline probes in parallel (~25-30s, bounded output, read-only):
   - `df -k /System/Volumes/Data` (consistent GiB units; `du` and cleaner estimates are logical candidates, not physical savings), `sysctl vm.swapusage` (separate Data growth from 10-25 GiB swap on VM; never delete swapfiles), local APFS snapshot count and `/usr/local/bin/empty-trash` availability.
   - `~/.cache/disk-janitor.log` last summary and recent errors (surface recurring failures such as Backblaze `403 storage_cap_exceeded` or permission errors).
   - Active `bb thread list` disk/cleanup threads so two agents do not race on worktrees or Trash.
   - High-yield roots (`DARWIN_USER_TEMP_DIR`, `$TMPDIR`, `/private/tmp`, `/private/tmp/claude-$UID`, `~/.bb/thread-storage`, `~/.trees`) with repeated-prefix grouping on temp roots.
   - Upfront Finder Trash listing (with invisibles) so one approval can cover move + empty, plus `cleanup --dry-run --json` preview.
   - Pass `--no-trash` or `--no-cleanup` or `--timeout <sec>` if needed. If `scripts/triage.sh` is unavailable or a probe times out, mark that probe **unknown** and continue with individual probes.
2. If the user asks to "just run cleanup", execute the safe non-destructive cache targets (omitting `nix` rollback deletion and `chrome` if running unless asked) and report back without a broad audit.
3. On follow-up turns ("more?", "go wider"), widen systematically into `~/git`, `~/Library/Caches`, `~/Library/Application Support`, named third-party `~/Library/Containers`, `~/.local/share/mise`, pnpm stores, `~/.gemini/antigravity-cli`, `~/.colima` and `~/Downloads`. Probe `/Library` and `/opt/homebrew` when home totals leave substantial Data usage unexplained (`diskutil apfs list`).

Maintain one compact private working inventory in thread storage (path, measured size, owner, recovery class, outcome) and one receipt file per batch - never one file per command. A failed, timed-out or TCC-blocked probe stays **unknown**, never zero.

## Authority and batching

| Recovery class | Authority |
|---|---|
| Verified caches and rebuildable output | Proceed where local rules permit after checking active ownership |
| Downloadable packages, models, games or offline copies | Name content and size; obtain a nod |
| Authored work, thread checkouts, recordings, session state or unique history | Standalone approval line naming the data loss |

Never bundle an authored checkout, active/idle BB thread directory or unbacked-up history into a cache or GC batch. Check the owning BB thread (`bb thread show <id>`) and git push/release state *yourself* before proposing deletion; do not punt that check to the user. Absence of open files, age or clean Git status alone does not prove abandonment.

| You will think... | Do this instead |
|---|---|
| "I should scan every repo and container before replying" | Time-box Turn 1 to ~90s on the top roots and present the biggest wins first |
| "I'll bundle this idle checkout into Batch C to save a section" | Keep every thread checkout and authored directory on its own approval line |
| "I'll route `/private/tmp` and `$TMPDIR` through `trash -v` to be safe" | Inside permitted temp roots, use `rm -r -- <named-paths>` (never `-f`) so Trash stays small and reclaim is immediate |
| "I'll run cleanup before `transcript-backup` to save 30 seconds" | Always run and verify `transcript-backup` *before* pruning transcript or brain roots |
| "Swap is 20 GB, so I'll tell them to reboot first" | Exhaust non-restart candidates first; before recommending a reboot, scan `$TMPDIR` and `/private/tmp` for dirty or staged Git checkouts |

Carry user exclusions into every later batch. Refresh ownership and file identities immediately before executing an approved batch. A rejected action is not permission to evade it through `/tmp` or another deletion route.

## High-risk traps and always-protected paths

- **Claude profiles (`~/.claude-profiles/code/*`).** Never delete or trash a profile directory until bound BB threads are drained with `bb claude-profiles migrate <from> <to> --include-archived`. Native session `.jsonl` files live only inside the bound profile. Stop before emptying Trash if a profile directory sits inside `~/.Trash`.
- **Active KB index (`~/.cache/qmd`).** Keep intact unless explicitly asked; it backs local KB search.
- **Declaratively managed apps (`~/.config/nix`).** Check Nix declarations *before* uninstalling a Homebrew cask so it does not silently return on rebuild; edit Nix config only when asked.
- **Real data inside build-like dirs.** Inspect contents before removing `dist/`, `build/`, `.cache/` or gitignored paths; they can hold tracked media, recordings or pipeline datasets. Preserve source and tool binaries when only caches or images are selected.
- **Live test processes inside `worktree-build`.** `cleanup --target worktree-build` protects BB threads from `bb.db`, not ad-hoc shell processes such as running `vitest` suites. Inspect its candidate list before executing.
- **Shared APFS blocks and hardlinks.** `du` overstates savings on APFS clones (`pnpm/store/v11`, Chrome `.code_sign_clone`, `node_modules` sharing `workerd`). Read the KB's APFS accounting note before budgeting clone savings; verify real recovery only with before/after `df`.
- **Local rollback snapshots.** Treat `~/.local/state/bb-deploy/snapshots/*` as protected until rollback need is confirmed.

## Where to search and tool-specific gotchas

### Temporary roots (`$TMPDIR`, `/private/tmp`, `/private/tmp/claude-$UID`)

- Group repeated directories by stable prefix and sum allocated size; trace the producer before proposing removal. Separate sparse source fixtures from large copied outputs.
- `cleanup --target claude-temp` covers only inactive UUID session dirs, not ad-hoc directories inside `/private/tmp/claude-$(id -u)`. Propose named inactive directories rather than sweeping the root.
- Check live ownership (`lsof -nP -Fpcn` filtered to private output; avoid recursive `lsof +D` on huge trees).
- Delete approved named targets strictly inside permitted temp roots (`$TMPDIR`, `DARWIN_USER_TEMP_DIR`, `/private/tmp`) with `rm -r -- <paths>` (never `-f`).

### BB threads, Antigravity and transcripts

- Default `cleanup` includes `bb-thread-storage` (archived >7d, preserving live, pinned, pending-proposal and `keep/` dirs) and `antigravity` (empty 0-step probes and archived spill).
- For large active or recent threads, split intermediate renders/frames/fixtures (verified via the run harness) from final releases, harnesses, real application databases and reports after inspecting the owning thread.
- `transcript-backup` owns Claude, Codex and Antigravity transcript archiving (run daily by `disk-janitor`, protecting live BB threads). Never manually delete transcripts or lower `cleanupPeriodDays` silently; surface resume and cost-reporting trade-offs, quote age buckets, and run and verify `transcript-backup` before pruning.
- Account for growing state DBs (`~/.bb/bb.db`, `~/.codex/thread_history_1.sqlite`) separately rather than treating them as caches.

### Projects, worktrees and package stores

- `wt-sweep --dry-run` lists managed trees under `~/.trees` safe to remove; `wt list --format=json` classifies the rest (note untracked `mise.lock` can block clean removal). Verify branch tips, pending decisions and `RUN.md`/`PAUSED.md` before retiring worktrees or BB environments; missing Git registrations offer metadata cleanup, not checkout-sized savings.
- Check editable patches, local links, CLI shims, enabled plugins and hooks before classifying project dependencies as unused.
- `cleanup --target cargo` covers registry cache; `cargo-target` is opt-in (`CLEANUP_CARGO_ROOTS`).
- For pnpm stores, inspect `storeDir` in `node_modules/.modules.yaml` (may be JSON) and check `pnpm --dir /private/tmp --store-dir <root> store path` before pruning; pnpm majors append different layout versions (`v10` vs `v11`), and `pnpm store prune` does not prune `package-manager-store` self-versions or nested repo `.pnpm-store` dirs.
- For `mise`, `mise prune` leaves `~/.local/share/mise/downloads` and `mise cache clear` leaves `~/Library/Caches/mise`. Check active project scripts before declaring a pruned tool's cache (e.g. `rattler`) orphaned.
- For `nix`, `/nix/store` is mostly live and `nix` is opt-in (`cleanup --nix --yes`) so routine cleanup keeps rollback generations intact. When dead store paths are large, `cleanup --nix --yes` skips `com.apple.macl`-locked paths and deletes the rest; also check for stale `~/result` GC roots.
- For `brew`, use `brew cleanup --prune=all -n` when default age policy hides large downloads. For Playwright, check `cleanup --target playwright --dry-run --json` rather than age. For optional toolchain docs (`rust-docs`, old Elan/Lean toolchains, dead-PID `~/.cache/codex-runtimes`), use the owning manager's lifecycle.

### Applications, VMs and recordings

- Inspect HTTP caches separately from `Service Worker/CacheStorage`, `WebStorage`, `File System`, IndexedDB and VM disks; offline copies need approval.
- For `*-updater` and `*.ShipIt`, compare staged vs installed versions: equal/older is stale; newer is pending (removing forces re-download).
- Check usage, not bundle timestamps (null Spotlight last-used means unknown; an absent app bundle does not prove its CLI is unused). Uninstall Steam games in Steam.
- A stopped VM is not empty; explain writable disk loss before `colima delete` or VM bundle removal. For non-destructive Docker reclaim, check guest discard support and run `colima ssh -- sudo fstrim -v /var/lib/docker`, measuring host `df` recovery and comparing container/image/volume inventories before and after. Check `LIMA_HOME=~/.colima/_lima limactl disk list` (resolve `limactl` if off PATH) after VM deletion.
- Ask before selecting anything in `~/Downloads` or removing original recordings. For `vox`, check `vox compact`. For MacWhisper: select strictly by verified database creation dates (converted from user timezone, never mtimes), make a consistent SQLite backup with `PRAGMA quick_check`, export readable transcripts (resolving indirect meeting/session links) and verify exports before removing approved audio, defer open files, keep transcript text out of tool output, and report in-app UI access as unverified unless checked live.

## Moving to Trash and emptying Trash

Outside permitted temporary roots, use `/usr/bin/trash -v` - never recursive-force `rm` or another permanent-deletion API. Moving to Trash frees no space.

1. **Inspect Trash upfront** (before proposing a batch, and again immediately before emptying). Direct `ls ~/.Trash` is often TCC-blocked and `du ~/.Trash` can report zero; Finder's normal item count omits dot-directories, and `every item of trash` can time out. Use this exact AppleScript to list **all** items including hidden files:

```applescript
with timeout of 180 seconds
  tell application "Finder"
    set allNames to list folder (path to trash folder from user domain) with invisibles
  end tell
  set AppleScript's text item delimiters to linefeed
  return allNames as text
end timeout
```

2. **Obtain explicit approval to empty all Trash** (naming pre-existing unrelated items and noting mounted-volume Trash). If new unrelated items appear between approval and emptying, stop and confirm before emptying.
3. **Empty Trash in this order:**
   - If `/usr/local/bin/empty-trash` exists and is executable, run `/usr/local/bin/empty-trash check`, then `/usr/local/bin/empty-trash empty` without sudo.
   - Otherwise, run `osascript -e 'with timeout of 600 seconds' -e 'tell application "Finder" to empty trash' -e 'end timeout'`.
4. **Verify after emptying** with the `with invisibles` AppleScript and immediate `df -k /System/Volumes/Data`. A timeout or denied Automation consent leaves the result **unknown** - inspect progress before retrying, and do not report cleanup as complete.

## Verify, recover and report

- Verify each approved path, deliberately retained work and immediate before/after `df -k`. Compare device/inode identities if a cache path returns; report new growth separately from removal.
- Save cleaner exit status and output before verification; a non-zero exit can still remove some targets, and a verification failure does not justify rerunning cleanup.
- **Post-`ENOSPC` health check.** Whenever starting from critical disk pressure (<2 GiB free or >=99% used) or seeing `ENOSPC`, run `bb plugin list` after reclaiming space. Zero-space restarts truncate SQLite `data.db-shm` files (`SQLITE_IOERR_SHMSIZE`), leaving plugins dead until `bb plugin reload <name>`.
- If deletion frees no physical space, inspect Trash, open handles, APFS shared blocks and `tmutil listlocalsnapshots /`.
- For a stalled cleaner, compare target size over time (flat size + sustained CPU identifies a stall; elapsed time alone does not), ask to stop it, and rerun unaffected targets explicitly.
- In multi-step turns or after a user steer, report outcomes for **every** executed batch and answer the steer directly - never report only the last command. Keep chat concise with a link to the private receipt, reporting candidate size, observed interval `df` change and current free space separately.
- When pressure recurs, attribute the writer across both main and active scratch checkouts and propose the smallest prevention change separately from one-off cleanup.
