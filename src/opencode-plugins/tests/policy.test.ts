import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"
import { decide, evaluateOpenCode, type Decision, type Request } from "../src/policy.ts"

type Case = { readonly name: string; readonly request: Request; readonly decision: Decision["kind"]; readonly policy?: string }
const cases = JSON.parse(await readFile(new URL("../fixtures/policy-cases.json", import.meta.url), "utf8")) as Case[]

for (const item of cases) {
  test(item.name, () => {
    const actual = decide(item.request)
    assert.equal(actual.kind, item.decision)
    if (item.policy !== undefined && actual.kind !== "pass") assert.equal(actual.policy, item.policy)
  })
}

test("OpenCode may read its own auth token but not another agent's", () => {
  assert.equal(decide({ kind: "path", path: "~/.local/share/opencode/auth.json" }).kind, "pass")
  assert.equal(decide({ kind: "path", path: "~/.codex/auth.json" }).kind, "deny")
})

test("evaluateOpenCode guards write actions and keeps the strongest decision", () => {
  assert.equal(evaluateOpenCode({ action: "write", resources: ["~/.aws/credentials"] }).kind, "deny")
  assert.equal(evaluateOpenCode({ action: "shell", resources: ["pwd", "pnpm install --ignore-scripts=false"] }).kind, "ask")
  assert.equal(evaluateOpenCode({ action: "webfetch", resources: ["~/.ssh/id_example"] }).kind, "pass")
})
