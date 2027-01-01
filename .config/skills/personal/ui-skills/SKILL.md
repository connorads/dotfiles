---
name: ui-skills
description: >-
  Router for the user's UI and design skill catalogue. Use first when creating
  or redesigning a user-facing web or app screen, page, dashboard, modal, or
  visual HTML/video surface; when asked to make an interface look good, feel
  polished, or be reviewed without naming a specific skill; or when the user
  asks for "my UI skills", "the design skills", or "all my skills". Picks a
  small, ordered set of catalogue skills and says which ones it loaded. Skip
  for trivial one-line copy or prop tweaks, or when the user names one skill
  directly.
---

# UI skills router

The user keeps many UI skills in a catalogue that does not autoload. Generic
requests ("use my UI skills", "make it look sick") must load a consistent,
small set instead of whichever names happen to come to mind.

## Procedure

1. Classify the request with the table below. Pick one row; add a second only
   when the task clearly spans both.
2. Read each listed `SKILL.md` in full, in order, before acting. Read its
   references only when that skill tells you to.
3. Load at most four skills at once. Load conditional skills only when their
   condition holds.
4. Tell the user, in one line, which skills you loaded and why. If you skip a
   listed skill, say which and why.

## Routes

| Task | Load in this order | Conditional |
| --- | --- | --- |
| Build or redesign an app screen, dashboard, settings, tool UI | `ui-design` → `ui-design-playbook` → `interface-taste` → `accessibility` | `shadcn` if `components.json` exists; `modern-web-guidance` for native dialogs, popovers, forms, anchor positioning |
| Build or redesign a public page: landing, marketing, portfolio, product page | `ui-design-playbook` → `no-ai-design-slop` → `accessibility` | `brand-positioning` + `voice` first when copy is open; check the KB `notes/design-specimens.md` (read saved `.webp` stills) and `taste/` canvases alongside `inspo` when references or direction are open |
| Conceptual or animated diagrams | `diagram-design` | `explainer-motion` or `canvas-film` when animated |
| Add or fix motion | `emil-design-eng` → `improve-animations` (`performance`) | `choreograph` for several elements moving together; `gestures` for drag, swipe or sheets; `apple-design` for momentum and spring physics |
| Review a screen or page that exists | `better-interface` (it loads its `better-*` owners) | `break-ui` for worst-case data; `improve-animations` (`review`) for motion; `audit-ai-design-slop` when it looks generic or AI-made |
| Review a diff or pull request with UI changes | `interface-review` | `improve-animations` (`review`) when the diff changes motion |
| Polish over many unattended rounds | `ui-hill-climb` | Each round still uses the build or review rows above |
| Explore alternatives for one component | `variant` | - |
| Interface copy: labels, errors, empty states | `better-writing` | - |
| Extract a visual style from a reference (URL, image, video, app) or build from `taste/` | `extract-taste` | `extract-piece` when isolating 1-4 specific widgets/moves from a noisy page or preserving a heavy WebGPU/3D spectacle |

## Skill locations

| Skill | Path |
| --- | --- |
| ui-design | `~/skills/ui-design/SKILL.md` |
| ui-design-playbook | `~/.config/skills/personal/ui-design-playbook/SKILL.md` |
| interface-taste | `~/.config/skills/personal/interface-taste/SKILL.md` |
| accessibility | `~/skills/accessibility/SKILL.md` |
| inspo | `~/skills/inspo/SKILL.md` |
| ui-hill-climb | `~/skills/ui-hill-climb/SKILL.md` |
| canvas-film | `~/skills/canvas-film/SKILL.md` |
| brand-positioning | `~/.config/skills/personal/brand-positioning/SKILL.md` |
| diagram-design | `~/.config/skills/vendor/.agents/skills/diagram-design/SKILL.md` |
| explainer-motion | `~/.config/skills/vendor/.agents/skills/explainer-motion/SKILL.md` |
| extract-taste | `~/.config/skills/vendor/.agents/skills/extract-taste/SKILL.md` |
| extract-piece | `~/.config/skills/personal/extract-piece/SKILL.md` |
| shadcn | `~/.config/skills/vendor/.agents/skills/shadcn/SKILL.md` |
| modern-web-guidance | `~/.config/skills/vendor/.agents/skills/modern-web-guidance/SKILL.md` |
| emil-design-eng, improve-animations, choreograph, gestures, break-ui, apple-design | `~/.config/skills/vendor/emilkowalski/.agents/skills/<name>/SKILL.md` |
| better-interface, interface-review, variant, better-writing | `~/.config/skills/vendor/jakubkrehel/.agents/skills/<name>/SKILL.md` |
| audit-ai-design-slop, no-ai-design-slop | `~/.config/skills/vendor/mengto/.agents/skills/<name>/SKILL.md` |

If a path is missing, run `skl path <name>` and use its result. If that also
fails, tell the user the skill is unavailable and continue with the rest.

## Conflicts

- **Text density:** Keep screens sparse. Cut filler prose, eyebrow kickers,
  decorative `01/02` numbering, card subtitles and prose that repeats what a
  visual already shows.
- **Motion values:** Emil Kowalski's skills (`emil-design-eng` and its siblings) are
  the default. Use `better-motion` values only inside a `better-interface`
  review, where that suite owns motion.
- **Project rules win:** an existing design system, `DESIGN.md` or brand guide
  outranks every catalogue skill.

## Anti-slop gate (new screens, pages and visual surfaces)

Apply to any new or redesigned screen, page, dashboard, modal or visual
HTML/video surface. Skip for narrow component edits or review-only requests.

1. **Pre-code anchor:** Before writing markup or CSS, inspect one concrete
   visual reference (an existing screen in the app, a supplied reference, or a
   `hero.webp` from the KB `notes/design-specimens.md`) and state three
   explicit bans for the task (for example: no nested cards, no eyebrow
   kickers, no glowing borders).
2. **Post-render blind critic:** Before handing back, capture desktop
   (`1440x900`) and mobile (`390x844`) PNGs via `playwright-cli` into
   `mktemp -d` (or a contact sheet for video) and launch one fresh,
   zero-context read-only subagent with only those screenshots, the anchor
   image and `audit-ai-design-slop`. Give it no source code or prior context.
   Fix substantiated P0/P1 findings (and clear P2 removals), recapture once,
   and close the disposable browser session.
