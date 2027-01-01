# Git Glance

A header chip shows the thread checkout's branch, ahead/behind counts and the
number of changed files. Click it or press `Alt+G` to open a pop-up with:

- pull, push and fetch, with git's own progress and a hint when one fails
- a branch switcher on the branch name: filter, then switch, or track a remote branch
- stashes, each openable for its files, with apply, pop and hold-to-drop
- whole-file stage and unstage controls, with a staged-only commit composer
- discard for unstaged edits and untracked paths, held, clicked twice or pressed twice
- the repository and branch, an upstream of a different name, and any merge or rebase in progress
- conflicted, staged, unstaged and untracked files with line counts
- an inline diff for each file, in BB's diff viewer. It opens three lines above the first
  change, whatever `diff.context` says, and wraps long lines. The large view keeps all
  the context git sends.
- Before and After previews for PNG, JPEG, GIF, WebP, AVIF, SVG, BMP and ICO images.
  Previews use the selected commit, index or working file, with a 2 MiB limit per side.
  Working-file previews reject symbolic links.
- the last 30 commits with a lane graph; filled nodes are not on any remote, and the
  checked-out commit has a ring. Other branches and tags sit on their commits.
  A narrow list shows one per commit and counts the rest, as in **+2**.
  Click a commit for its message, author and changed files, each with a diff.
- diffs use BB's own viewer, which is built on Pierre diffs
- **Open in Diff Viewer** in the header opens every uncommitted change in one
  continuous panel, using the selected checkout's repository, from its root even
  when the thread works in a folder below it. The local Diff Viewer plugin
  must be enabled and the source thread focused.
- the same button beside an open file starts Diff Viewer at that file
- **Last turn** in the header opens what changed since the thread's
  latest turn started, committed or not. It shows only for the thread's own
  checkout, the only one where Diff Viewer records turns.

On the New thread screen, `Alt+G` opens the pop-up for the picked project's
default checkout. That screen shows no chip.

Keys in the pop-up: `↑`/`↓` or `j`/`k` move, `↵` opens a diff, `p` pulls,
`⇧P` pushes, `f` fetches, `c` opens the commit form, `b` switches branch, `o` chooses a repository, `R` resynchronises, `l` opens
lazygit, and `q` or `esc` closes. While the folder browser, branch picker or commit form is open, `esc` closes that first, wherever focus is. Clicking or tabbing elsewhere also closes the branch picker. On a file row `d` arms discard, which then reads **Discard?**, and a second `d` confirms; on a
file row `Space` stages or unstages the complete file; on a
stash row `a` applies and `g` pops. The pop-up shows no key list: each control's tooltip names its key.

`+` expands to a large two-pane view, `_` restores the pop-up, and the size is remembered. The lists sit
on the left; the selected file's side-by-side diff, or a stash or commit with
its files, fills the right, and the selection follows the arrow keys. Rebind `Alt+G`
in Settings → Keyboard. Narrow panels stack the lists above the selected detail.
Sync controls wrap. On touch screens, row actions stay visible and controls are 44 px high.
With reduced motion, running work pulses instead of moving.
For anything else, press `l` to open lazygit through its
own plugin.

## Commit hashes in chat

Click a hash shown as inline code to open its message, author, files and diffs.
Enter and Space work too. Git Glance checks the message thread's selected repository
first, including the dotfiles fallback. On a miss, it checks other known checkouts
on the same host. If those miss too, BB discovers repositories on that host and
Git Glance retries the hash in newly found paths. Opening a hash does not fetch or switch branches.

```mermaid
flowchart LR
  Hash[Inline hash in chat] --> Repository[Check selected repository]
  Repository -->|Found| Commit[Commit details and file diffs]
  Repository -->|Missing| Known[Check known repositories on the same host]
  Known -->|One complete match| Commit
  Known -->|Multiple matches or incomplete search| Choose[Choose a matching checkout]
  Known -->|Missing| Discover[BB repository discovery]
  Discover --> Retry[Check newly discovered repositories]
  Retry -->|One complete match| Commit
  Retry -->|Multiple matches or incomplete search| Choose
  Choose --> Commit
```

- Candidates contain 7-64 hexadecimal characters and at least one letter.
- Commands, code blocks, existing links and ordinary text retain their normal behaviour.
- Commits outside the recent history list open if they exist in the local repository.
- A sole match opens automatically when every candidate was checked. Multiple
  matches show checkout paths to choose from. An incomplete search requires a choice.
- A missing hash shows a hint to use a longer hash or choose a repository in
  **Git status**, then click the hash again.
- Opening a match selects that checkout in Git Glance for the message thread.
  The header shows its repository, with the path in the tooltip. The thread's working directory stays the same.
- Discovery uses existing BB project sources, up to 128 ready environments and
  the last 64 checkouts selected through Git Glance first.
- A miss then calls BB's bounded repository discovery on the same host. Each miss
  starts a fresh discovery call, so newly created repositories can be found without registration.
  BB scans visible home-directory folders, skips generated and system folders,
  and stops below repositories. Hidden folders and nested repositories are outside its coverage.
  Activity, depth, result and time limits also apply. This scan creates no BB projects.
- Recent checkout paths and recent picks live only in BB's private plugin key-value app data.
  No path inventory or commit index is written into a repository.
- Lookup checks at most 128 known paths and 128 newly discovered paths with four concurrent Git processes.
  Each path has a two-second Git deadline; each search batch has a five-second deadline.
  The BB discovery request has a five-second deadline.
  Missing, unavailable, ambiguous or truncated candidates mark the search incomplete.
- Reads disable [Git's lazy fetching](https://git-scm.com/docs/git#Documentation/git.txt-GITNOLAZYFETCH), including in partial clones.

The inline-code decoration uses BB's content-script API. It depends on BB's rendered
timeline markup and removes its attributes and listeners when the plugin unloads.

## Sidebar worktree warnings

Turn on **Organize → Rows → Metadata** in BB (`showRowMetadata`) to see the badge.
It checks the thread's own BB-managed Git worktree, even if the header shows another repository.
In environments with multiple folders, it checks only the main worktree. Changes in sibling worktrees do not trigger a warning.
Project checkouts and adopted worktrees have no badge.
Threads sharing a worktree share its warning. BB schedules cleanup when you archive the last live thread.

`3 dirty` counts distinct conflicted, staged, unstaged and untracked files.
Hover for exact counts above `999+`. Conflicts and active merges, rebases, cherry-picks, reverts or bisects take priority.
An operation alone triggers a warning.

Git Glance refreshes after completed or failed turns, on matching checkout updates and every 30 seconds while watched.
It checks the first 200 distinct worktrees in sidebar order.
A failed check keeps the last dirty warning. A blank row can mean clean or unknown.

The badge does not block archiving. Removing a worktree also deletes ignored files, which the badge excludes.

## Dirty-archive alerts

Git Glance tracks files dirtied during each top-level visible thread's turns (in both regular repositories and the bare dotfiles checkout at `~`).
When you archive a thread while files it dirtied remain uncommitted, Git Glance sends a BB push notification naming the repository and up to three stranded paths, linking back to the archived thread.
Pre-existing dirt from sibling threads in a shared checkout is ignored. On exclusive BB-managed worktrees, remaining dirty files alert even if the plugin reloaded mid-session.
Toggle this behaviour in plugin settings with `archiveDirtyAlert` (on by default).

Rows with an active GitHub pull request also show the repository name from the PR URL immediately before BB's PR number badge, using BB's cached `bb--github-pr-status` data with no extra network calls.

## Live updates

```mermaid
flowchart LR
  App[Chip in a window] -- watch lease every 30s --> Server
  Server -- first lease --> Host[Host monitor]
  Host -- FSEvents --> Filter[git-dir rules and check-ignore]
  Filter --> Refresh[one refresh at a time]
  Refresh -- changed snapshot --> Server
  Server -- realtime --> App
```

- A window leases each thread it shows. The server keeps one host watch per
  checkout while any lease lives; unrenewed leases expire after 75 seconds.
- The host watches the git dir, the common dir for linked worktrees, and the
  work tree minus its ignored top-level entries. In the git dir, lock files,
  objects and logs never trigger a refresh. In the work tree,
  `git check-ignore` drops ignored paths.
- Refreshes run one at a time; changes during a run queue one more. A snapshot
  is sent only when it differs from the last one.
- Reads run with `GIT_OPTIONAL_LOCKS=0` and `diff.autoRefreshIndex=false`, so
  they never write the index. A refresh therefore cannot trigger the watcher
  again or block an agent's commit.
- After a realtime reconnect or window focus, the app renews its leases, which
  returns a fresh snapshot.

## Pull, push and fetch

- Pull is `git pull --ff-only`. A diverged branch disables both Pull and Push,
  because neither can succeed. **Open lazygit** beside them closes the pop-up and
  opens lazygit to rebase or merge. Fetch stays available.
- Push publishes a branch with no upstream to `origin`, or to the only remote.
- Opening the pop-up fetches, unless a fetch or other operation ran in the last
  two minutes.
- Counts use cached remote data. The **Fetch** tooltip shows when Git Glance last fetched
  successfully in this server session. Before that, the header shows **Remote not checked**.
- Failed automatic and manual fetches warn on the chip and beside the sync
  controls, with **Retry fetch** and error details in the pop-up. The warning survives
  local operations and clears after a successful fetch. On the chip, conflicts and
  operations in progress outrank it.
- A footer appears only when the status cannot be trusted: **Out of date**, with the reason, after a failed
  local read, and **Reconnecting…** while live updates are down.
- One operation runs per checkout. Click the running button to cancel it.
  From a click until the server answers, the action shows as running and its
  controls are disabled, so a repeat click or key sends nothing.
  An action requested while another runs starts nothing; the pop-up names the
  running operation and shows its progress and cancel until it finishes, and the
  commit form keeps the draft for another try. A cancelled operation shows no failure.
- Git never prompts. Credential helpers and a running ssh-agent work; anything
  that needs a prompt fails with a hint to authenticate in a terminal.

## Destructive actions

Every mutating action is one typed operation: one runs per checkout at a time,
with progress, a result line and cancel. The result line shows for six seconds.

- Discard saves unstaged edits as a git blob first, named in the result, so
  `git cat-file -p <blob>` recovers them. Untracked paths move to the Trash.
- Discard checks the file's live status first; a stale row discards nothing.
- Stash actions name the stash by sha and look up `stash@{n}` when they run, so
  a stash pushed or dropped meanwhile can never redirect a drop.

## Repository discovery

When the checkout has no repository, the header chip offers **Choose repo**, and
the pop-up opens straight to a folder browser starting at the thread checkout.
The repository name in Git status opens the same browser, where **Back to Git** or `esc` returns.
**Close** in its header closes the pop-up.

- Quick jumps return to **Thread folder**, open **Home**, step **Up** one folder,
  or select **Dotfiles** directly when `~/git/dotfiles` is present.
- Search finds repositories in subfolders of the displayed folder, up to four levels down
  (within the thread checkout or Home), alongside dotfiles, host-wide recent checkouts and
  same-host BB projects under **Elsewhere on this host**.
  Name matches rank above path matches. `Enter` selects the top match; `↑`/`↓` move between rows.
- Typing a path starting with `~` or `/` opens that folder directly on `Enter`.
- `→` on a folder or repository row opens it. `←`, or `Backspace` in an empty search,
  goes up one folder (including above the thread checkout) and focuses the row just left.
  Inside a repository, `Enter` on an empty search uses it.
- Deep subfolder search skips symlinks, `node_modules` and `Library`, never enters a repository or a hidden folder,
  and pauses outside the thread checkout and Home so browsing `/` never crawls the host.
  It stops after 1,000 repositories or 50,000 folders, and then says so.
- With an empty search, the browser lists the current folder's immediate subfolders.
- At the thread folder, an empty search lists the last eight picks under **Recent**, so `Enter` reopens the latest,
  and surfaces dotfiles, host-wide recent checkouts and same-host BB projects under **Elsewhere on this host**.
  Every thread on the same checkout shares the **Recent** list. A recent pick reruns the same checks as a new one.
- Git rows select a repository. Their arrow browses inside it.
- Ordinary folders open for deeper browsing. Clickable ancestor breadcrumbs jump directly to any parent folder.
- **Use this repository** (or **Use dotfiles** at Home) selects the displayed folder's repository.
- **Use thread checkout** restores the thread's default repository.
- Selection is saved per thread and checkout. It changes Git Glance's reads,
  watches and actions; the thread's working directory stays the same.
- The repository button's tooltip shows the selected path. Selection waits for running Git
  operations to finish. Stale actions fail instead of targeting another repo.
- Browsing stays on the thread's host and omits symlink directories and `.git`.
  Browsing and search show a hidden folder only when it is a repository, such as `.github`.
- Browse a repository with its row's arrow to list its registered checkouts and worktrees.
  Each entry shows its branch and full path. Detached worktrees show **Detached HEAD**.
- Worktree selection can reach outside the thread checkout. Git must register the
  path with the browsed repository, and both must share the same Git common directory.
  Missing, prunable and unrelated worktrees cannot be selected.
- The `l` shortcut opens lazygit for the selected checkout, with a separate terminal
  for each path. The New thread screen has no lazygit action.

```mermaid
flowchart LR
  Chip[Choose repo or repository name] --> Browser[Browse and filter subfolders]
  Browser --> Worktrees[Repository's registered worktrees]
  Worktrees --> Selected[Selected checkout's Git status]
  Browser --> Selected
  Selected --> Browser
```

The home-directory checkout has no enclosing repository, so the plugin falls
back to the bare dotfiles repository at `~/git/dotfiles`, as `lgdf` does.

Run `pnpm test`, `pnpm typecheck`, and `pnpm build` from this directory.

## Staging and commits

Use **Stage** or **Unstage** beside a file or in the expanded detail pane.
The `Space` key applies the same action on a focused file row. Staging uses the
complete working file, including edits outside any existing staged version.
Unstaging preserves working files. An open diff follows its file; a closed one stays closed. Renames restore both index paths.
Unborn repositories support staging, unstaging and their first commit.
Untracked files appear individually. Directory, conflict and submodule index
actions are refused. Ignored files are never force-added.

`c` or the commit button opens an inline message field. The button counts the staged files,
as in **Commit 2 staged files**, and turns quiet when nothing is staged. Click it again to close the form. Its first line must
contain a subject; further lines provide the body. The review shows the complete
staged-file count, including files outside the 400-row display limit.
The commit includes the complete index, including changes staged elsewhere.
It never stages files automatically or includes unstaged edits.

```mermaid
flowchart LR
  File[Choose file] --> Stage[Stage complete file]
  Stage --> Review[Review staged diff and complete count]
  Review --> Message[Write subject and body]
  Message --> Commit[Commit with hooks and signing]
  Commit --> Refresh[Refresh status]
```

- Enter submits. Shift+Enter inserts a newline. Primary modifier plus Enter also submits. Escape closes
  the form and retains the draft.
- Drafts persist in this browser's local storage, scoped by host and resolved
  worktree Git directory. Closing, failure and cancellation retain them.
  Confirmed success clears the submitted draft.
- Empty indexes, conflicts and active repository operations prevent commits.
  Continue merge or rebase operations and answer signing prompts in a terminal.
- HEAD and index content must match the review before execution. **Review index again**
  appears when the commit is blocked, staged files change under the open form, or a review
  or generation fails. External writers can still race the preflight check; Git's native
  locks remain authoritative.
- Normal Git hooks, clean filters and signing run. Commit hooks have a ten-minute
  timeout. Failure output remains visible. No retries or hook bypass occur.
- Cancellation reconciles HEAD before reporting failure. If HEAD changes, review
  history before retrying because the commit may have completed.
- Host operations serialise by resolved Git directory, including root aliases.
  Linked worktrees retain separate indexes. Background reads never refresh index
  stat entries; dotfiles clean-only churn is excluded through filtered diffs.
- Bulk and hunk actions are unavailable. The display cap cannot define complete
  bulk scope, and the SDK diff viewer provides no staging-selection callback.

## AI message drafts

**Generate message** explicitly sends the complete staged diff and file summary to installed Codex.
The button replaces the message only after successful generation. Edit it before submitting the commit.
Generation never stages files or commits. Failure, cancellation and stale responses preserve the draft.
Edits, close and repository changes cancel generation. Duplicate clicks cannot start another request.

```mermaid
flowchart LR
  Generate[Generate message] --> Capture[Check HEAD and capture staged diff]
  Capture --> Codex[Isolated Codex completion]
  Codex --> Check[Check HEAD and index again]
  Check --> Draft[Editable draft]
  Draft --> Confirm[User submits commit]
```

Settings → Installed plugins → Git Glance exposes:

- `messageModel` defaults to `gpt-6-luna`. Model availability depends on the host's Codex account.
- `codexExecutable` defaults to `codex` on the host's PATH. Set an absolute executable path when needed.
  This value names one executable; it accepts no shell arguments.

Codex must already be installed and signed in on the repository's host.
The plugin uses Codex authentication without reading credential files itself.
It passes prompts through stdin and arguments directly, without a shell.
The process runs outside the repository in `/tmp`, with `--ephemeral`, `--ignore-user-config`,
`--ignore-rules`, `--strict-config`, `--skip-git-repo-check` and `--sandbox read-only`.
It disables instruction discovery, user hooks, configured MCP servers, plugins, apps, shell execution,
agents, skill search, image tools and web search through verified CLI configuration.
The read-only sandbox remains active. No bypass flags are used.

- Generation refuses staged patches above 64 KiB or summaries above 16 KiB. It never sends a partial patch.
- Git reads have ten-second limits. Codex has a sixty-second limit and a 256 KiB combined output cap.
  Cancellation terminates its process group, then kills remaining processes after 500 milliseconds.
- HEAD and index fingerprints must match the review before capture, before completion and after completion.
  External writers can still race these checks; a changed fingerprint discards the response.
- Binary content is omitted by Git's textual patch. Binary file paths and summary remain visible to the model.
- Codex errors show a retry hint. Authentication and model access must be fixed through Codex itself.
- CLI flags and configuration were verified with Codex 0.163.0.
  Unsupported CLI configuration fails rather than enabling user configuration.

`gpt-6-luna` passed a synthetic completion smoke test. This does not establish globally lowest pricing.
CLI behaviour follows [OpenAI's non-interactive documentation](https://learn.chatgpt.com/docs/non-interactive-mode).

## Checkout references in chat

Write an exact checkout reference as inline code:

`git-checkout://host_example/trees/example/review`

Click it, or focus it and press Enter or Space, to select that checkout and open
Git status. The repository and branch appear in the panel. The action changes neither
the thread workspace nor the checkout's branch. Changes inside unapplied patch
files remain separate from checkout status.

```mermaid
flowchart LR
  Reference[Chat checkout reference] --> Adapter[Parse host and absolute path]
  Adapter --> Action[Open checkout action]
  Action --> Validate[Validate host and Git checkout root]
  Validate --> Panel[Select checkout and open Git status]
```

- Use the checkout's host ID and absolute root path. Encode spaces as `%20`,
  `#` as `%23`, `?` as `%3F` and `%` as `%25` within path segments.
- References inside commands, fenced blocks and existing links remain ordinary text.
- Modified clicks and text selection keep their normal behaviour.
- Missing paths, non-root folders and hosts different from the thread's host show
  an error. Failed validation preserves the previous repository selection.
- The plugin contributes the reference convention to agent instructions. Existing
  provider sessions can need an explicit prompt before they know the convention.

The Git action is independent of the chat format. Other UI integrations dispatch
`git-glance:open-checkout` on `window`, with a `CustomEvent` detail object containing
`threadId`, `hostId` and `path`. Git Glance validates the request, selects the
checkout and opens the panel. Backend callers use RPC `openCheckout` with those
same fields to select a checkout; the backend RPC does not open a window.
