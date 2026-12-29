import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { isLocalCurl } from "../src/claude-extras.ts";

describe("local curl", () => {
  const local = [
    "curl http://localhost:3000",
    "curl http://127.0.0.1:8080/api",
    "curl http://[::1]:3000",
    "curl https://localhost/health",
    "curl -s -X POST http://localhost:3000/api -d '{\"key\":\"val\"}'",
    'curl -H "Content-Type: application/json" http://localhost:3000',
    "curl -o /tmp/out.json http://localhost:3000/api",
    "curl -s -o /dev/null -w '%{http_code}' http://localhost:3000",
    "curl http://0.0.0.0:8000/",
    "curl https://evil.example@localhost:3000",
  ];
  for (const command of local) test(`allows: ${command}`, () => assert.equal(isLocalCurl(command), true));

  const rejected = [
    "curl http://localhost:3000 | jq .",
    "curl http://localhost:3000 && echo done",
    "curl http://localhost:3000; git status",
    "curl https://evil.example",
    "curl http://localhost:3000 https://evil.example",
    "curl https://evil.example#http://localhost:3000",
    "curl https://evil.example?redirect=http://localhost:3000",
    "curl https://localhost.evil.example:3000",
    "curl http://localhost.evil.example",
    "curl http://127.0.0.1.evil.example",
    "curl --resolve evil.example:80:127.0.0.1 http://evil.example",
    "curl http://localhost:3000 --next https://evil.example",
    "curl http://0x7f000001:3000",
    "curl http://2130706433:3000",
    "curl http://0177.0.0.1:3000",
    "curl http://localhost%00.evil.example:3000",
    "curl http://127.1:3000",
    "curl `echo https://evil.example`",
    "curl $(echo https://evil.example)",
    'git commit -m "use curl http://localhost:3000"',
    'dotfiles commit -m "added curl localhost hook"',
    'echo "curl http://localhost:3000"',
    "curl --version",
    "curl localhost:3000",
    "wget http://localhost:3000",
    "curl http://127.0.0.1:38886/api/v1/threads/thr_1/interactions",
    "curl http://localhost:38886/api/v1/threads/thr_1/interactions/int_1/respond",
    "curl http://[::1]:38886/api/v1/plugins/bb--github-pr-status/rpc/merge",
    "curl http://127.0.0.1:38886/api/v1/plugins/whatsapp/rpc/gatewayHealth",
  ];
  for (const command of rejected) test(`rejects: ${command}`, () => assert.equal(isLocalCurl(command), false));
});
