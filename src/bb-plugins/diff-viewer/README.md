# Diff Viewer

A side panel that shows every changed file of the thread's checkout in one
continuous scroll. It is a calm reader in the style of `critique`, drawn with
BB's own diff component.

Open it with `Cmd+Shift+D`, with **Open diff viewer** in the command palette,
or from the thread panel's new-tab list. On Linux the shortcut is
`Ctrl+Shift+D`. Rebind it in Settings → Keyboard.

## Scopes

| Scope | Compares | Notes |
| --- | --- | --- |
| Uncommitted | `HEAD` against the work tree, staged changes included | Untracked files appear in normal repositories. The home checkout shows tracked files only. |
| Unpushed | merge base of `@{upstream}` (else `origin/HEAD`) and `HEAD`, against `HEAD` | One cumulative diff. The commit list above the files narrows it to one commit. |
| Last turn | the checkout when the thread's latest turn started, against the work tree | Includes edits the turn committed, and edits anyone else made in the checkout since. See [Last turn](#last-turn). |
| Branch | merge base of the default branch and `HEAD`, against the work tree | The default branch is `origin/HEAD`, else `origin/main`, `origin/master`, `main` or `master`. A note says when Branch equals Unpushed or Uncommitted. |

`origin/HEAD` records the remote's default branch at clone time. If Branch
picks the wrong base, run `git remote set-head origin --auto`.

## Reading

- A compact file index sits at the top. Click a row to jump to its file. In a panel
  too narrow for split, **Collapse all** hides the index, because the collapsed headers
  already list the files. **Expand all** brings it back.
- Each file's header sticks while its diff scrolls past. The
  header shows the status letter, the path (old → new for a rename), the
  `+`/`−` counts, and tags for untracked files and lockfiles.
- Click a header to collapse or expand that file. The toolbar collapses or
  expands every file.
- The toolbar switches between unified and split views. The choice persists.
- Split needs 680px. A narrower panel shows unified, wraps long lines and hides the
  split button. `s` then does nothing, and a screen reader hears why. Split returns when the panel widens. The saved choice never changes. The view waits
  150ms for a resize to settle, and a 2px margin stops it flickering at the limit.
- The thread's own checkout is not named, because the page around the panel does that.
  Unpushed and Branch show the range they compare.
- The panel returns to where you left it when it reopens or the app reloads:
  the scope, the scroll position and the files you collapsed or expanded. It
  saves 3 seconds after you stop, at most 6 seconds after a change, and on
  closing. Each panel tab has its own place, kept in `sessionStorage`. Opening a
  checkout from a link or from Git Glance always shows the comparison it asks for.
- Toolbar controls wrap in narrow panels. On touch, toolbar controls, index rows and
  file headers have 44px targets.
- The scroll continues one panel height past the last file. A jump to the
  last file therefore puts its header at the top, even before its diff loads.

### Overview rail

A 14px rail at the right edge maps the whole scroll into 128 bands. Green marks
added lines and red marks removed ones. A band with both shows them side by side.

- The outlined lens is the part on screen. Drag it to scroll.
- Click anywhere to jump there. A click near a small change, four bands or
  fewer, lands on its first line.
- Hover for the file, line number and line counts at that point. Escape hides
  them until the pointer comes back.
- The rail hides when everything fits. A finger on it scrolls the diff, as
  anywhere else, and never jumps.
- With forced colours, removed lines sit in a left lane and added lines in a right one.

Files whose patch is not loaded take their space on the rail without marks.

| Key (focus in the panel) | Action |
| --- | --- |
| `j` or `n` | Next file |
| `k` or `p` | Previous file, or the top of the current file |
| `]` | Next change. Focus moves to its file, and a screen reader hears the file, line and counts |
| `[` | Previous change, in the same way |
| `x` | Collapse or expand the current file |
| `Shift+X` | Collapse or expand all files |
| `s` | Unified or split view, where split fits |
| `r` | Refresh |

Files appear in file-tree order: directories before files, natural name order,
lockfiles last.

| File | Handling |
| --- | --- |
| Lockfile (`pnpm-lock.yaml`, `Cargo.lock`, `*.lock` and similar) | Collapsed. Its patch loads when expanded. |
| Deleted | Collapsed. Expand to read the removed lines. |
| Binary | "Binary file", with no patch. |
| Pure rename, copy or mode change | One line, such as "Renamed without changes" or "Mode 100644 → 100755". |
| Over 1,000 lines or 200 KB | Truncated at a hunk boundary, with "Show all" (up to 25,000 lines or 2 MB). |
| Over 5,000 changed lines, or an untracked file over 512 KB | A "Load diff" button. |
| Past the first load's budget (40,000 lines, 100 untracked files) | Loads when scrolled near. |

## Refresh

The panel reloads when the scope changes and on the refresh button. While the
panel is open and visible, it also checks a fingerprint of the checkout every
4 seconds and when the window regains focus, and reloads only when the
fingerprint changed. The fingerprint is a hash of `git status --porcelain=v2
--branch` plus the size and mtime of each listed file, so it sees HEAD moves,
commits, new files and further edits to a modified file. A refresh keeps the
scroll position, collapse choices and any "Show all" expansions.

A failed load shows an alert with Retry. After a failed refresh the last loaded
changes stay, and the alert says so. The next fingerprint check retries the
load. Picking a commit keeps the commit list in place while that commit loads.

## Last turn

When a thread's turn starts, the host worker records the checkout as a git tree.
**Last turn** builds a second tree of the checkout now and compares the two.

- Records live in `~/.cache/bb-diff-viewer/turns`, one folder per thread, readable
  only by the user. The next turn replaces the record. Records of threads quiet for
  14 days are removed when any turn starts.
- Each turn has a number, and only the latest turn's own record is compared. While
  that record is being written, or when writing it failed, the scope says so. It
  never shows an earlier turn's start instead.
- Each refresh keeps its objects apart from the start's. The last three stay, so an
  open panel can still load a file from the diff it shows.
- Each tree uses a copy of the index and its own object folder, so the
  repository's index, objects and refs never change.
- Untracked files over 512 KB, or past 2,000 files, are left out of both sides,
  and a note counts each kind. A file that grows past 512 KB during the turn is
  left out too. The home checkout records tracked files only.
- BB reports a turn just after it starts and does not wait for the record. An
  edit in the turn's first moments can therefore be missing from the diff.
- Recording starts with the first turn after the plugin loads. Until then the
  scope says that no turn is recorded.

## How it works

```mermaid
flowchart LR
  Panel[Panel in the app] -- rpc load / file --> Server
  Server -- thread → environment → host and path --> Host[Host worker on the checkout's machine]
  Host -- execFile git argv --> Git[(Repository or ~/git/dotfiles)]
```

- The host worker runs every git command, so a remote checkout works the
  same as a local one. Commands use `execFile` with an argument array, never a
  shell string.
- One load runs `--name-status` and `--numstat`, plans which patches to read,
  then reads them in one `git diff`. Each untracked file is one
  `git diff --no-index`, eight at a time.
- Reads never write the index. A work-tree `git diff` refreshes stat data
  into the index even with `GIT_OPTIONAL_LOCKS=0`, so git also runs with
  `diff.autoRefreshIndex=false`. A file whose stat data changed but whose
  content did not appears in `--name-status` only, and is dropped.
- Every variable from `git rev-parse --local-env-vars` is removed from the
  child environment. A hook's `GIT_INDEX_FILE` therefore cannot redirect git.
- Output ignores user diff config: no colour, no external diff, short
  submodule lines, fixed `a/` and `b/` prefixes, rename detection on and
  literal pathspecs.
- A whole-file read of an untracked path succeeds only for a file that
  `ls-files --others --exclude-standard` lists, so an ignored file such as
  `.env` is never read.
- The home checkout is not a repository, so BB's own Changes panel reports
  `non_git_environment` for it. When the checkout is `~` itself, this plugin
  uses `--git-dir ~/git/dotfiles --work-tree ~`, as `lgdf` does. It never
  lists untracked files there, because that would scan all of `~`.

## Code

| Module | Behaviour |
| --- | --- |
| `src/patch.ts` | Split a multi-file diff into per-file records: paths (quoted, renamed, binary), status, counts |
| `src/stat.ts` | Parse `--name-status -z`, `--numstat -z` and `ls-files --others -z` |
| `src/scope.ts` | Scope to git argv, unpushed base, default branch, Branch note |
| `src/files.ts` | Lockfile detection, file order, first-load plan |
| `src/truncate.ts` | Cut a patch at hunk boundaries, recounting a cut hunk's header |
| `src/repo.ts` | Find the checkout's repository and run git in it |
| `src/turn.ts` | Record a turn's start, and write a work tree as a git tree |
| `src/untracked.ts` | Which untracked files a turn's trees hold, and the note about the rest |
| `src/holds.ts` | Remove a superseded folder only after its last read ends |
| `src/hunks.ts` | Patch to hunks, and hunks to the rows each view draws |
| `src/overview.ts` | Rail bands, lens, click and drag targets, next change |
| `src/split-width.ts` | Split or unified for a width, with the settling and margin rules |
| `src/place.ts` | The saved place: its key, parsing and when it is written |
| `src/anchor.ts`, `src/open-requests.ts` | Find a linked line, and hand each open to its panel, mounted or not |
| `src/view.ts` | Collapse defaults, totals, next and previous file |
| `src/git.ts`, `host.ts` | Host-side git, tested on throwaway repositories and a bare dotfiles repository |
| `server.ts` | Thread to checkout, then a host call |
| `app.tsx`, `panel.tsx`, `file-card.tsx` | The registrations, the panel and each file's section |
| `rail.tsx`, `use-overview.ts`, `use-view-mode.ts` | The rail, its measurements and the view choice |
| `drawn-rows.ts` | Reads the rows BB's diff component drew, for linked and wrapped lines |
| `src/preview.tsx` | `DiffViewerPreview`: the real panel on made-up changes, for screenshots outside BB |

Run `pnpm test`, `pnpm typecheck` and `pnpm build` in this directory. The
components are checked by types only, because the workspace has no DOM test
runner for this plugin. Their rules live in `src`, where tests cover them.

## Limits

- Untracked files in the dotfiles checkout never appear.
- A checkout below `~` that no repository encloses shows "not a git work
  tree". The dotfiles fallback applies only to `~` itself.
- The diff renders from the patch alone. BB's expand-context controls need both
  full file sides (`experimental_fullFileContents`), which the plugin does not
  load.
- Binary images show no preview.
- BB's diff component does not report where it draws a line. The rail works out
  positions from the patch and each file's height, so a mark can sit a few pixels
  off. Highlighting a linked line and placing wrapped lines read the component's
  undocumented row attributes. Without them the panel still scrolls to the line,
  unhighlighted, and marks in a wrapped diff are approximate.

## Explicit Checkouts

Git Glance's **Open in Diff Viewer** button opens its selected checkout in this
panel. The panel stores the host, checkout path and comparison in its tab
parameters. It leaves the agent's working directory and Git branches unchanged.
The header shows the explicit checkout path.

Agents can emit a clickable inline-code review reference:
`git-review://host_example/work/project?scope=uncommitted`.
Use `scope=unpushed` for cumulative unpushed commits, `scope=branch` for the
branch comparison described above, or `scope=turn` for the last turn.

A reference can also name a place:
`git-review://host_example/work/project?scope=uncommitted&file=src/cache.ts&line=29&text=return%20entries`.

- `file` is the path in the checkout. A shorter path works when only one changed file ends with it.
- `line` is the line number in the new file, or in the old one for a deleted file.
- `text` is that line's whole text. It finds the line after edits move it: an
  exact match first, then one that ignores indentation, then the line number.
  A shortened patch loads whole before anything but an exact match on that line counts.
- The panel expands the file, stops three lines above the line and highlights it.
  When the line is not in the diff it goes to the nearest one and says so.
- A link is followed once. A failed load, or your own scroll, click or key press in the
  panel, drops it.
- `line` and `text` need `file`. A malformed reference stays plain text.

URI-encode reserved characters in path segments and parameter values. The
reference requires the message thread to be focused, a host matching that
thread, and an existing Git checkout root. Enter and Space also open the
reference. Diff Viewer contributes this format to agent instructions.

An unapplied patch has no working-tree diff. Apply it to a dedicated worktree
at the patch's recorded base, then link that checkout with `scope=uncommitted`.
The ordinary shortcut still opens the thread's checkout.

Other frontend plugins can dispatch a cancelable `diff-viewer:open` CustomEvent
on `window`, with `{ threadId, target: { hostId, path }, scope, anchor }` as its detail.
`scope` follows `scopeSchema` in `contracts.ts`. `anchor` is optional and holds
`{ file, line, text }`, with null for an unknown line or text. The listener prevents default
when it opens the panel. An uncancelled event means the viewer did not open.

The listener is a header row in each thread's pane, so a review opens in the side panel of
the thread that asked. In a split, BB shows the side panel of the focused pane only. If the
asking thread's pane is not focused, the viewer shows an alert and does not open. The row
needs BB 0.51.
