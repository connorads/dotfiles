import { expect, test } from "bun:test"
import { fixMishearings } from "./fixes.ts"

test("a word glued to .file or .files becomes the word and dotfile(s)", () => {
  expect(fixMishearings("We'll need to push my.files because")).toBe("We'll need to push my dotfiles because")
  expect(fixMishearings("Is it in.files? Like.files is one word")).toBe("Is it in dotfiles? Like dotfiles is one word")
  expect(fixMishearings("check my.file setup and foo.file.txt")).toBe("check my dotfile setup and foo.file.txt")
})

test("fnox comes out lowercase however it was heard", () => {
  expect(fixMishearings("F Knox Fnox FNOX f-nox")).toBe("fnox fnox fnox fnox")
})

test("other dotted words and Knox alone stay", () => {
  expect(fixMishearings("open hex.config.ts and opencode.ai at Fort Knox")).toBe("open hex.config.ts and opencode.ai at Fort Knox")
})

test("public tool names get their official spelling", () => {
  expect(fixMishearings("use superbase with tanstack, posthog and sqlite")).toBe("use Supabase with TanStack, PostHog and SQLite")
  expect(fixMishearings("Pypi, Elevenlabs, hyperframes, macwhisper, coderabbit, openapi, nixos, foldkit"))
    .toBe("PyPI, ElevenLabs, HyperFrames, MacWhisper, CodeRabbit, OpenAPI, NixOS, Foldkit")
  expect(fixMishearings("check dependabot, upgrade AGY, run DRS, open Claude code, Claude connectors and T3 code"))
    .toBe("check Dependabot, upgrade agy, run drs, open Claude Code, Claude Connectors and T3 Code")
  expect(fixMishearings("read agents MD and the agent's MD on workers dev"))
    .toBe("read AGENTS.md and the AGENTS.md on workers.dev")
  expect(fixMishearings("open anti-gravity, check SOC2 and SOC to, query snowflake, use tailscale and Dora"))
    .toBe("open Antigravity, check SOC 2 and SOC 2, query Snowflake, use Tailscale and DORA")
  expect(fixMishearings("put Cloudflare access over durable objects, check hugging face, run playwright CLI, HK and TY"))
    .toBe("put Cloudflare Access over Durable Objects, check Hugging Face, run playwright-cli, hk and ty")
  expect(fixMishearings("install Fnox app, use FNOX app, read global agents.md"))
    .toBe("install Fnox.app, use Fnox.app, read global AGENTS.md")
  expect(fixMishearings("use Tmux, PsychoScript, backblaze, Openclaw, PassKey, co-pilot, Py and Claude chat"))
    .toBe("use tmux, Psychoscript, Backblaze, OpenClaw, Passkey, Copilot, Pi and Claude Chat")
  expect(fixMishearings("run PNPM and ask deep mind"))
    .toBe("run pnpm and ask DeepMind")
})

test("file names, packages and paths keep their spelling", () => {
  expect(fixMishearings("edit openapi.yaml, add @tanstack/query, run sqlite3, supabase-js, agy-swarm and dependabot.yml"))
    .toBe("edit openapi.yaml, add @tanstack/query, run sqlite3, supabase-js, agy-swarm and dependabot.yml")
  expect(fixMishearings("open foo/agents.md, run hk-test, check ty.toml and agentsXmd"))
    .toBe("open foo/agents.md, run hk-test, check ty.toml and agentsXmd")
  expect(fixMishearings("edit script.py, tmux.conf, py-test, pnpm-workspace.yaml and passkey.json"))
    .toBe("edit script.py, tmux.conf, py-test, pnpm-workspace.yaml and passkey.json")
})
