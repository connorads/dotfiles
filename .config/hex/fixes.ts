// Mishearings the vocabulary cannot fix. Parakeet hears "my dotfiles" as
// "my.files", and vocabulary rescoring leaves path-like tokens alone. It also
// never changes case, so "Fnox" and "FNOX" need a rule here. Only public tool
// names belong in this file; private names live in the private lexicon repo.

// Official spellings, matched ignoring case. "superbase", "anti-gravity", "co-pilot", "py" and "soc to" are mishearings.
const NAMES: Record<string, string> = {
  supabase: "Supabase", superbase: "Supabase", pypi: "PyPI", elevenlabs: "ElevenLabs",
  hyperframes: "HyperFrames", tanstack: "TanStack", macwhisper: "MacWhisper", posthog: "PostHog",
  coderabbit: "CodeRabbit", openapi: "OpenAPI", nixos: "NixOS", sqlite: "SQLite", foldkit: "Foldkit",
  dependabot: "Dependabot", tailscale: "Tailscale", snowflake: "Snowflake", dora: "DORA",
  backblaze: "Backblaze", openclaw: "OpenClaw", psychoscript: "Psychoscript", passkey: "Passkey",
  agy: "agy", drs: "drs", hk: "hk", pnpm: "pnpm", tmux: "tmux", ty: "ty", py: "Pi",
  "anti-gravity": "Antigravity", "co-pilot": "Copilot", soc2: "SOC 2", "soc to": "SOC 2",
  "claude connectors": "Claude Connectors", "claude code": "Claude Code", "claude chat": "Claude Chat", "t3 code": "T3 Code",
  "cloudflare access": "Cloudflare Access", "deep mind": "DeepMind", "hugging face": "Hugging Face",
  "durable object": "Durable Object", "durable objects": "Durable Objects",
  "playwright cli": "playwright-cli", "fnox app": "Fnox.app", "fnox.app": "Fnox.app",
  "agents md": "AGENTS.md", "agent's md": "AGENTS.md", "agents.md": "AGENTS.md", "workers dev": "workers.dev",
}
// A name next to . / - _ @ is part of a file, package or path: leave it.
const NAME = new RegExp(
  `(?<![./\\-_@\\w])(${Object.keys(NAMES).sort((a, b) => b.length - a.length).map(k => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})(?![./\\-_]?\\w)`,
  "gi",
)

export const fixMishearings = (text: string) =>
  text
    .replace(/\b([A-Za-z]+)\.(files?)\b(?!\.\w)/g, "$1 dot$2")
    .replace(/\bf[\s-]?k?nox\b/gi, "fnox")
    .replace(NAME, word => NAMES[word.toLowerCase()] ?? word)
