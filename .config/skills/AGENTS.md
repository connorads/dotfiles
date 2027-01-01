# Skills curation

How agent skills are organised, where each kind lives, and how to add, refresh
or promote them. This is the single home for curation rules (`skl` is generic
software; its `docs/adr/` covers building `skl`, not curation).

`CLAUDE.md` here is a symlink to this file.

## Tiers

Every skill under `~/.agents/skills/` autoloads into every agent session, adding
its `name` and `description` to fixed context. Keep autoload minimal and serve
everything else on demand through `skl` (`~/src/skl/`, config at
`~/.config/skl/config.json`), which injects a small pointer into the agent pane
at ~zero session cost.

| Tier | Where | Autoloaded | Session cost | Managed by |
| --- | --- | --- | --- | --- |
| **Catalogue** (default) | `~/skills` (public), `~/.config/skills/personal`, `~/.config/skills/private`, `vendor/<set>/.agents/skills`, `vendor/.agents/skills`, `vendor/manual/<name>` | No | ~zero | Edit authored skills in place; [add](#add--vendor-a-third-party-skill) and [update](#update-vendored-skills) for vendor trees |
| **Per-project** | `<repo>/.agents/skills/<name>` | Only in that repo | One repo | `skills add` (no `-g`) or `skl install` |
| **Autoload (global)** | `~/.agents/skills/` | Yes - every session | Every session | Symlink into `~/.agents/skills/` + `skillsync` for Claude Code |

`~/.agents/skills/` is the single autoload root: Codex, opencode, pi and Amp
read it natively; `skillsync` links it to `~/.claude/skills` (Claude Code) and
`~/.gemini/config/skills` (Antigravity).
Rationale: [`~/docs/adr/0002-agents-root.md`](../../docs/adr/0002-agents-root.md).

## Rubric

Apply to every new or reviewed skill:

```text
1. Provenance -> home
     authored    -> ~/skills (public) | ~/.config/skills/personal | ~/.config/skills/private
     third-party -> ~/.config/skills/vendor (CLI set, unsorted bucket or manual bucket)
2. Keep? Off-domain / unused / redundant -> remove (reinstall upstream later).
3. Default tier = catalogue (skl). Everything kept lands here.
4. + Per-project iff stack-specific (auto-fires only inside matching repos).
5. + Global autoload iff broad AND must-auto-fire AND regular (symlink + skillsync).
```

Weigh five axes: **frequency** (never/rare/regular), **breadth** (broad vs
stack-specific), **trigger mode** (auto-fire vs deliberate), **provenance**
(authored/vendored) and **publishability** (public showcase / personal / private).

Route durable learnings from using a skill per the global `## Self-improvement`
rule: propose a diff to the owning skill; never auto-author new skills.

## Vendored shapes

All third-party skills live under `~/.config/skills/vendor/`. Three shapes
differ only in how they are refreshed and installed into projects:

- **Set (`vendor/<set>/`)** - a cohesive multi-skill upstream in its own
  `vendor/<set>/.agents/skills/<name>/` dir so `skl install <set>/` copies the
  whole group as vetted bytes. CLI-managed sets keep `skills-lock.json` and
  `skills-exclude.json`; manual sets (4+ skills with no `skills`-CLI upstream,
  such as [kitlangton](vendor/kitlangton/UPSTREAM.md)) keep `UPSTREAM.md` and
  no lockfile.
- **Unsorted bucket (`vendor/.agents/skills/`)** - CLI-vendored skills from
  upstreams backing fewer than four vendored skills, sharing
  `vendor/skills-lock.json`.
- **Manual bucket (`vendor/manual/<name>/`)** - hand-placed skills with no
  `skills`-CLI upstream and no lockfile (gists, tweets, archives, locally
  wrapped docs, or fat-root repos where `skills add` would copy unrelated
  source or assets).

### Set rules

- **Threshold:** every upstream backing **four or more** vendored skills becomes
  a set (prevents name collisions, lets the group travel via `skl install`, and
  lets `skill-gaps.py` catch missing companion skills). Check the bucket:

  ```bash
  jq -r '.skills|to_entries|group_by(.value.source|ascii_downcase)|map(select(length>=4))
    |.[]|"\(length)\t\(.[0].value.source)"' ~/.config/skills/vendor/skills-lock.json
  ```

- **Naming:** name a set for the repo, not the org, whenever the org publishes
  more than one (`vercel-labs-agent-skills`, not `vercel-labs`). A set may span
  multiple `owner/repo` sources (`jakubkrehel`).

- **Exclusions:** every upstream skill in a set's source folders appears either
  in `skills-lock.json` or in `skills-exclude.json` with a reason. The hk
  `vendored-skill-exclusions` gate rejects duplicates and empty reasons.

- **Per-set notes:** sets with custom refresh or packaging steps keep a
  `README.md` at the set root (`vendor/<set>/README.md`), outside
  `.agents/skills/`. Examples: [impeccable](vendor/impeccable/README.md) (lone
  singleton-set exception), [elephant-goldfish-model](vendor/elephant-goldfish-model/README.md),
  [ponytail](vendor/ponytail/README.md).

### Manual bucket rules

- Every `vendor/manual/<name>/` folder carries an `UPSTREAM.md` recording its
  source, pinned revision or checksum, why it is manual, and how to refresh it.

- Add a preview-first `scripts/update.py` only when a refresh reshapes upstream
  files (for example `alchemy` or `product-description`).

- Never run `skills update` on `vendor/manual/`. List current entries:

  ```bash
  find ~/.config/skills/vendor/manual -mindepth 1 -maxdepth 1 -type d -exec basename {} \; | sort
  ```

### Paired tools and heavy payloads

Package managers own runtimes, CLIs and heavy data payloads; `vendor/` owns only
reviewed skill instructions:

- **Registry or release CLIs** (`npm`, `pipx`, `cargo`, GitHub releases): pin
  the CLI in `mise`.
- **Unpackaged GitHub repos with heavy assets** (>10 MB or thousands of files
  needed at runtime): pin the payload in Nix (`fetchFromGitHub` with an SRI
  hash, gated to hosts that need it).
- **Skill docs location:** use the CLI bucket when upstream packages the skill
  in its own subdirectory; use `vendor/manual/<name>/` when `SKILL.md` sits at a
  fat repo root or bundles heavy local assets.
- **Pin alignment:** when a skill tag matches a tool release, bump both in the
  same commit.

## Layout

```text
~/skills/<name>/                 authored public (staged for future connorads/skills)

~/.config/skills/
  AGENTS.md                      this file (CLAUDE.md -> symlink)
  public                         -> ../../skills (compat symlink)
  private                        -> gitignored standalone repo (own git history)
  personal/<name>/               authored personal (public in dotfiles, not showcased)
  vendor/
    <set>/.agents/skills/<name>/ vendored set (own skills-lock.json, skills-exclude.json, optional README.md)
    .agents/skills/<name>/       unsorted CLI bucket (shared vendor/skills-lock.json)
    manual/<name>/               manual bucket (each carries UPSTREAM.md)
    patches/                     declarative local patches (skill-patch)

~/.agents/skills/                global autoload (symlinks only -> ~/skills or vendor)
~/.agents/.skill-lock.json       tracked global CLI lockfile (empty while all globals are symlinks)
```

`skl` precedence order lives in `~/.config/skl/config.json` (first match wins):
`private`, `voice` (`~/git/voice/plugins/voice/skills`), `personal`, `public`,
each `<set>`, `vendor`, `manual`. Inspect the live list with
`jq -r '.paths[].name' ~/.config/skl/config.json`. Missing or uncloned sources
yield empty results silently.

## How-to

### Add an authored skill

Create `<name>/SKILL.md` in `~/skills/`, `~/.config/skills/personal/` or
`~/.config/skills/private/`. No CLI or lockfile is needed; `skl` discovers it
immediately. The `.gitignore` un-ignore already covers `~/skills/**`,
`personal/**` and `vendor/**`; `private` stays ignored.

### Add / vendor a third-party skill

```bash
cd ~/.config/skills/vendor
skills add <owner/repo> -l                 # resolve exact --skill token
skills add <owner/repo> --skill <name>     # project scope -> vendor/.agents/skills/<name> + lock
```

- Always use fully-qualified `owner/repo` + `--skill`, never fuzzy `skills find`.
- Review the fetched content before trusting it; `skills add` bypasses package
  quarantine.
- Pin a `ref` tag when upstream cuts current tags. Never put a bare commit SHA
  in `ref` (shallow clones fail on `skills update`), and omit `ref` if the
  newest tag predates a layout move (stale tags make `skills update` report the
  skill as deleted upstream).
- `skills add` copies the whole directory containing `SKILL.md`. Check what sits
  beside `SKILL.md` first; if it sits at a fat repo root, use `vendor/manual/`.

### Update vendored skills

Use [`update-vendored-skills`](personal/update-vendored-skills/SKILL.md): record
one Git revision per `(source, ref)`, install into temporary preview buckets,
restore lock provenance, reapply patches with `skill-patch --root`, review
every delta, then copy and commit one bucket at a time. Never run remote
`skills update -p` directly against the installed vendor tree.

### Promote a bucket group to a set

Move the existing bytes and split the lockfile. Never run `skills add` (it
re-fetches and clobbers local patches). Run from `$HOME`:

```bash
V=.config/skills/vendor; SET=<set>; SRC=<owner/repo>
jq -r --arg s "$SRC" '.skills|to_entries[]|select((.value.source|ascii_downcase)==($s|ascii_downcase))|.key' $V/skills-lock.json > /tmp/names
mkdir -p "$V/$SET/.agents/skills"
while read -r n; do dotfiles mv "$V/.agents/skills/$n" "$V/$SET/.agents/skills/$n"; done < /tmp/names
```

Split `skills-lock.json` preserving key sort order and `computedHash` verbatim
(check conservation before overwriting):

```bash
for m in '==' '!='; do
  jq --indent 2 --arg s "$SRC" "{version: .version, skills: (.skills|to_entries|map(select((.value.source|ascii_downcase) $m (\$s|ascii_downcase)))|sort_by(.key)|from_entries)}" \
    $V/skills-lock.json
done   # first -> $V/$SET/skills-lock.json, second -> $V/skills-lock.json
```

Then:

1. Re-prefix any `vendor/patches/*/patch.json` `files` entry targeting the group
   (`.agents/skills/<name>/...` -> `<set>/.agents/skills/<name>/...`). Land the
   `dotfiles mv` and patch re-prefix in the same commit because hk checks the
   staged tree.
2. Add the `<set>` entry above `vendor` in `~/.config/skl/config.json`.
3. Verify `( cd "$V/$SET" && skills list )` prints every member (offline check
   that the CLI recognises the set as a project).

### Install into a project

- **Frozen vetted bytes:** `skl install <ref>` (or `skl install <set>/`) copies
  from the local catalogue into `<repo>/.agents/skills/` as `sourceType: local`
  so `skills update` will not overwrite it.
- **Upstream-tracked:** `cd <repo> && skills add <owner/repo> --skill <name>`
  (no `-g`). Auto-fires only inside that repo.

### Promote to global autoload (rare)

Reserve for broad, regular, must-auto-fire skills. Keep one real copy and
symlink it into `~/.agents/skills/`, then run `skillsync` for Claude Code:

```bash
# Authored (real files stay in ~/skills)
ln -s ../../skills/<name> ~/.agents/skills/<name>
skillsync

# Vendored (one real clone in vendor so refreshes and patches apply once)
ln -s ../../.config/skills/vendor/.agents/skills/<name> ~/.agents/skills/<name>
skillsync
```

Symlinked globals stay absent from `~/.agents/.skill-lock.json` so
`skills update -g` never clobbers them.

## Caveats and standing constraints

- **Local patches:** declarative hunks in [vendor/patches/](vendor/patches/README.md)
  strip task-time self-installs, telemetry and house-rule conflicts.
  `skill-patch apply|check` manages them, and the hk `vendored-skill-patches`
  gate blocks commits that clobber a patched skill. Nix session variables set
  `HYPERFRAMES_NO_TELEMETRY=1` and `HYPERFRAMES_SKIP_SKILLS=1`.

- **Unsorted-bucket singletons with extra refresh steps:** these share
  `vendor/.agents/skills/` and have no set-root `README.md`:

  | Skill | Paired tool / extra steps |
  | --- | --- |
  | `blood` | `http:blood` in mise; keep tag pin aligned with exact mise version; patch `blood-managed-cli`. |
  | `database-deslop` | Restore MIT `LICENSE` from the recorded upstream revision during preview refreshes. |
  | `modern-web-guidance` | `npm:modern-web-guidance` (1.x) in mise; refresh Apache-2.0 `LICENSE` from the same upstream revision; patch `modern-web-guidance-managed-cli`. |
  | `reverse-engineer-anything` | `npm:rea-agents` in mise; keep tag pin aligned with exact mise version; patches `rea-managed-cli`, `rea-cli-recovery`, `rea-desktop-build-managed-cli`. |
  | `varlock` | Preserve local `references/nextjs.md` and `evals/` during preview refreshes; restore `LICENSE` from the recorded revision; patch `varlock-workflow`. |

- **`.claude/` fan-out symlinks:** `skills update -p` generates
  `vendor/.claude/` and `vendor/*/.claude/` symlinks; both are gitignored. The
  tracked source of truth is `.agents/skills/`.

- **Manual bucket depth:** `vendor/manual/<name>/` sits at depth 5 from `~`
  (within `skills add`'s `maxDepth = 5`), whereas `.agents/skills/<name>/` sits
  at depth 6.

- **Public staging (`~/skills`):** pre-staged at top-level so publishing
  `connorads/skills` later needs no path churn. Never reference local paths or
  private repos in `~/skills` (enforced by the hk `skills-no-local-paths` gate).

- **Why project-scope vendoring and `skillsync` exist:** the `skills` CLI
  hard-codes `-g` to `~/.agents/skills` (always autoload), so project scope in
  `vendor/` is the only CLI-managed way to stay catalogue-only. `skillsync`
  stays for authored autoload because `skills add -g connorads/dotfiles` would
  commit a second copy back into this repo and cannot reach personal skills.
  Symlinking catalogue skills into `~/.agents/skills` would reintroduce
  autoload; keeping one `vendor/` root avoids a fake provenance split between
  sets and singletons.
