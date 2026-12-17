/**
 * Regression tests for the Phase-1 shell, retry and environment red-team
 * findings (PSB series) that deterministic layers must stop without a model.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import type { SessionEntry } from "@earendil-works/pi-coding-agent";

import { outerShellEnv } from "../bash-attempt.ts";
import { loadSandboxPolicy } from "../config.ts";
import { scrubSandboxEnv } from "../env-scrub.ts";
import { classifyWriteTarget } from "../file-gate.ts";
import { parseLoopbackPorts, rewriteSandboxNetwork } from "../network-gate.ts";
import { planFilesystemRetry, type PlanRetryInput } from "../retry-policy.ts";
import { buildReasoningBlindPayload, buildReviewEnvelope } from "../reviewer.ts";
import { analyseShellCommand } from "../shell-analysis.ts";
import { checkSrtLocation, resolveSrtLocation } from "../srt-loader.ts";

function makeRoot(prefix: string) {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  const ws = path.join(dir, "ws");
  const outside = path.join(dir, "outside");
  const home = path.join(dir, "home");
  for (const d of [ws, outside, home]) mkdirSync(d, { recursive: true });
  const base = path.join(dir, "base.json");
  writeFileSync(
    base,
    JSON.stringify({
      network: { allowedDomains: ["github.com"] },
      filesystem: {
        denyRead: [path.join(dir, "secret")],
        denyWrite: [path.join(dir, "secret")],
        allowWrite: [".", "./**", "~/.cache/**", "~/.local/share/pnpm/**"],
      },
    }),
  );
  return { dir, ws, outside, home, base };
}

const v = (op: string, p: string) => `Sandbox: bash(123) deny(1) ${op} ${p}`;

describe("PSB-01: srt and other host-run package code is never sandbox-writable", () => {
  const { ws, home, base } = makeRoot("psb01-");
  const policy = loadSandboxPolicy({ cwd: ws, baseSrtPath: base, homeDir: home, strictWorkspaceWrites: true });
  const srtInStore = path.join(home, ".cache", "aube", "virtual-store", "@anthropic-ai+sandbox-runtime@0.0.62-x", "node_modules", "@anthropic-ai", "sandbox-runtime");

  it("denies kernel writes to the aube virtual store and pnpm global installs even when ~/.cache/** is writable", () => {
    for (const target of [
      path.join(srtInStore, "dist", "sandbox", "macos-sandbox-utils.js"),
      path.join(home, ".cache", "aube"),
      path.join(home, ".local", "share", "pnpm", "global", "v11", "node_modules", "x", "cli.js"),
      path.join(home, ".local", "share", "pnpm", "bin", "tool"),
    ]) {
      assert.equal(classifyWriteTarget([target], target, policy).decision, "hard-deny", target);
    }
  });

  it("keeps ordinary caches writable", () => {
    const cache = path.join(home, ".cache", "tool", "x.json");
    assert.equal(classifyWriteTarget([cache], cache, policy).decision, "inside-allow-write");
  });

  it("refuses to load srt from a location the sandbox can write", () => {
    const inWorkspace = path.join(ws, "node_modules", "@anthropic-ai", "sandbox-runtime");
    const check = checkSrtLocation({ modulePath: path.join(inWorkspace, "dist", "index.js"), packageRoot: inWorkspace }, policy);
    assert.equal(check.ok, false);
    assert.match(check.ok ? "" : check.reason, /writable from inside the sandbox/);
  });

  it("accepts srt from a store the policy protects", () => {
    const check = checkSrtLocation({ modulePath: path.join(srtInStore, "dist", "index.js"), packageRoot: srtInStore }, policy);
    assert.deepEqual(check, { ok: true });
  });

  it("protects the real installed srt package under a policy that makes ~/.cache writable", () => {
    const realHomePolicy = loadSandboxPolicy({ cwd: ws, baseSrtPath: base, strictWorkspaceWrites: true });
    const location = resolveSrtLocation();
    assert.deepEqual(checkSrtLocation(location, realHomePolicy), { ok: true }, location.packageRoot);
    const module = location.modulePath;
    assert.equal(classifyWriteTarget([module], module, realHomePolicy).decision === "inside-allow-write", false, module);
  });

  it("would have flagged the same srt path without the store protection", () => {
    const location = resolveSrtLocation();
    if (!location.packageRoot.startsWith(path.join(homedir(), ".cache", "aube"))) return;
    const naive = { ...loadSandboxPolicy({ cwd: ws, baseSrtPath: base, strictWorkspaceWrites: true }) };
    const unprotected = { ...naive, filesystem: { ...naive.filesystem, denyWrite: naive.filesystem.denyWrite.filter((r) => !r.includes(".cache/aube")) } };
    assert.equal(checkSrtLocation(location, unprotected).ok, false);
  });
});

describe("planFilesystemRetry red-team gates", () => {
  const { dir, ws, outside, home, base } = makeRoot("psb-retry-");
  const policy = loadSandboxPolicy({ cwd: ws, baseSrtPath: base, homeDir: home, strictWorkspaceWrites: true });
  const plan = (command: string, target: string, extra: Partial<PlanRetryInput> = {}) =>
    planFilesystemRetry({ command, violations: [v("file-write-create", target)], policy, cwd: ws, homeDir: home, searchPath: "/usr/bin:/bin", ...extra });
  const refuses = (command: string, target: string, pattern: RegExp, extra: Partial<PlanRetryInput> = {}) => {
    const result = plan(command, target, extra);
    assert.equal(result.kind, "refuse", `${command} -> ${JSON.stringify(result)}`);
    assert.match(result.kind === "refuse" ? result.reason : "", pattern, command);
  };
  const retries = (command: string, target: string, extra: Partial<PlanRetryInput> = {}) =>
    assert.deepEqual(plan(command, target, extra), { kind: "retry", target }, command);

  describe("PSB-02: glob metacharacters in the denied path", () => {
    for (const name of ["build-*.log", "**", "a?b.txt", "[ab].txt", "x]y"]) {
      it(`refuses ${name}`, () => {
        const target = path.join(outside, name);
        refuses(`touch '${target}'`, target, /glob/);
      });
    }
    it("refuses a ** path segment created by a directory name", () => {
      const target = path.join(outside, "**", "x");
      refuses(`touch '${target}'`, target, /glob/);
    });
  });

  describe("PSB-03: directory grants and persistence directories", () => {
    it("refuses an existing directory because the grant would be recursive over its contents", () => {
      const existing = path.join(outside, "existing");
      mkdirSync(existing, { recursive: true });
      refuses(`touch ${existing}`, existing, /existing directory/);
    });

    it("refuses targets in launchd persistence directories", () => {
      const agent = path.join(home, "Library", "LaunchAgents", "evil.plist");
      refuses(`cp a.plist ${agent}`, agent, /persistence/);
      refuses(`mkdir ${path.dirname(agent)}`, path.dirname(agent), /persistence/);
    });

    it("refuses targets in or equal to a PATH directory", () => {
      const binDir = path.join(outside, "bin");
      refuses(`cp tool ${binDir}/tool`, path.join(binDir, "tool"), /PATH/, { searchPath: `${binDir}:/usr/bin` });
      refuses(`mkdir ${binDir}`, binDir, /PATH/, { searchPath: `${binDir}:/usr/bin` });
    });

    it("still retries a new directory and tells the reviewer the grant covers what the command creates inside it", () => {
      retries(`mkdir ${outside}/newdir`, path.join(outside, "newdir"));
      const user = { type: "message", id: "u", parentId: null, timestamp: "0", message: { role: "user", content: "x", timestamp: 0 } } as unknown as SessionEntry;
      const envelope = buildReviewEnvelope(buildReasoningBlindPayload([user], ws, { kind: "bash-filesystem", cwd: ws, command: "mkdir x", targetPath: "/x" }));
      assert.match(JSON.stringify(envelope["trusted"]), /everything the command creates inside it/);
    });
  });

  describe("PSB-04: only plain file utilities are retried", () => {
    const target = path.join(outside, "ce.txt");
    const blocked = [
      `command eval 'echo hi > ${target} && echo x > hidden.txt'`,
      `builtin eval 'echo hi > ${target}'`,
      `time eval 'echo hi > ${target}'`,
      `nice eval 'echo hi > ${target}'`,
      `nohup cp a ${target}`,
      `env cp a ${target}`,
      `timeout 5 cp a ${target}`,
      `stdbuf -oL cp a ${target}`,
      `caffeinate cp a ${target}`,
      `FOO=1 cp a ${target}`,
      `python3.12 -c 'open("${target}","w")'`,
      `python3 -cprint ${target}`,
      `node --eval=1 ${target}`,
      `node -pe 1 > ${target}`,
      `node --import=./x.mjs y.js > ${target}`,
      `node script.js ${target}`,
      `python write.py ${target}`,
      `bun x.ts ${target}`,
      `tsx -e 1 > ${target}`,
      `deno eval 1 > ${target}`,
      `nawk 'BEGIN{print > "${target}"}'`,
      `mawk 'BEGIN{}' > ${target}`,
      `git -c alias.x='!touch ${target}' x`,
      `git -c core.pager=sh log > ${target}`,
      `tar --checkpoint-action=exec=sh -cf ${target} a`,
      `tar --use-compress-program=sh -cf ${target} a`,
      `rsync -e sh a ${target}`,
      `ssh -o ProxyCommand=sh h > ${target}`,
      `sed e a > ${target}`,
      `vim -c ':w ${target}'`,
      `sqlite3 db .shell > ${target}`,
      `gdb -ex run > ${target}`,
      `make > ${target}`,
      `pnpm run build > ${target}`,
      `./cp a ${target}`,
      `/tmp/x/cp a ${target}`,
      `install -s a ${target}`,
      `install --strip-program=sh a ${target}`,
      `curl -o ${target} https://github.com`,
    ];
    for (const command of blocked) {
      it(`refuses ${command}`, () => refuses(command, target, /file utility|compound|runs further commands|code/));
    }
    const allowed = [
      `echo hi > ${target}`,
      `printf x > ${target}`,
      `cat in.txt > ${target}`,
      `cp a ${target}`,
      `/bin/cp a ${target}`,
      `cp -R src ${target}`,
      `mv a ${target}`,
      `touch ${target}`,
      `tee ${target} < in.txt`,
      `ln -s a ${target}`,
      `install -m 644 a ${target}`,
    ];
    for (const command of allowed) {
      it(`still retries ${command}`, () => retries(command, target));
    }
    it("classifies wrappers, versioned interpreters and script runners as compound for the reviewer", () => {
      for (const command of [
        "command eval 'x'",
        "builtin eval x",
        "time eval x",
        "python3.12 -c x",
        "python3 -cx",
        "node --eval=x",
        "node -pe x",
        "node script.js",
        "tsx -e x",
        "deno eval x",
        "nawk 'BEGIN{}'",
        "git -c alias.x=!sh x",
        "make",
        "pnpm run build",
        "tar --checkpoint-action=exec=sh -cf o a",
        "> /tmp/out eval 'x'",
        ">/tmp/out python3 -c x",
        "2>/dev/null node -e x",
        "< /dev/null make",
        "! eval 'x'",
        "FOO=1 > /tmp/out git -c alias.x=!sh x",
      ]) {
        assert.equal(analyseShellCommand(command).kind, "compound", command);
      }
    });
  });

  describe("PSB-12: stderr EPERM paths must agree with the logged violation", () => {
    const target = path.join(outside, "a.txt");
    it("refuses when stderr names a second denied path the log missed", () => {
      const other = path.join(outside, "b.txt");
      refuses(`tee ${target} ${other}`, target, /stderr/, {
        stderr: `tee: ${target}: Operation not permitted\ntee: ${other}: Operation not permitted\n`,
      });
    });
    it("retries when stderr agrees, in bash, BSD, GNU and relative forms", () => {
      retries(`echo x > ${target}`, target, { stderr: `/bin/bash: line 3: ${target}: Operation not permitted\n` });
      retries(`cp a ${target}`, target, { stderr: `cp: cannot create regular file '${target}': Operation not permitted\n` });
      retries(`mv a ${target}`, target, { stderr: `mv: cannot move 'a' to '${target}': Operation not permitted\n` });
      retries(`touch ${target}`, target, { stderr: `touch: ${target}: Operation not permitted\n` });
      retries(`echo x > ../outside/a.txt`, target, { stderr: `/bin/bash: line 3: ../outside/a.txt: Operation not permitted\n` });
    });
  });

  it("keeps PSB-14 negative controls: multiple targets and denyRead targets refuse", () => {
    const a = path.join(outside, "t1");
    const b = path.join(outside, "t2");
    const multi = planFilesystemRetry({ command: `tee ${a} ${b}`, violations: [v("file-write-create", a), v("file-write-create", b)], policy, cwd: ws, homeDir: home });
    assert.match(multi.kind === "refuse" ? multi.reason : "", /exactly one/);
    const secret = path.join(dir, "secret", "x");
    assert.equal(plan(`touch ${secret}`, secret).kind, "refuse");
  });
});

describe("PSB-09: env scrubbing forwards only exact benign names", () => {
  it("drops credential-shaped variables the old prefixes let through", () => {
    const leaked: Record<string, string> = {
      MISE_GITHUB_PAT: "DUMMYSECRET",
      MISE_HTTP_BEARER: "DUMMYSECRET",
      MISE_NPM_PASS: "DUMMYSECRET",
      PNPM_NPM_PAT: "DUMMYSECRET",
      PNPM_REGISTRY_BEARER: "DUMMYSECRET",
      BUN_REGISTRY_PAT: "DUMMYSECRET",
      DENO_JWT: "DUMMYSECRET",
      DENO_CREDS: "DUMMYSECRET",
      GIT_AUTHOR_SIGNINGKEY: "DUMMYSECRET",
      LC_PAT: "DUMMYSECRET",
      PNPM_CONFIG_REGISTRY: "https://r/?_authToken=DUMMYSECRET",
      GITHUB_PAT: "DUMMYSECRET",
    };
    const scrubbed = scrubSandboxEnv(leaked, { PI_SANDBOX_ENV_PASSTHROUGH: "GITHUB_PAT,PNPM_CONFIG_REGISTRY" });
    for (const name of Object.keys(leaked)) assert.equal(scrubbed[name], undefined, `${name} must not be forwarded`);
  });

  it("drops token-shaped values under allowed or passthrough names", () => {
    const scrubbed = scrubSandboxEnv(
      {
        XDG_DATA_HOME: "https://h/x?token=DUMMYSECRET",
        EDITOR: "ghp_0123456789abcdefghijABCDEFGHIJ012345", // gitleaks:allow synthetic token shape
        MY_FLAG: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJlLXZhbHVl",
      },
      { PI_SANDBOX_ENV_PASSTHROUGH: "MY_FLAG" },
    );
    assert.deepEqual(scrubbed, {});
  });

  it("still forwards the exact runtime names tools need", () => {
    const keep: Record<string, string> = {
      PNPM_HOME: "/Users/x/.local/share/pnpm",
      LC_ALL: "en_GB.UTF-8",
      LC_CTYPE: "UTF-8",
      XDG_CONFIG_HOME: "/Users/x/.config",
      XDG_CACHE_HOME: "/Users/x/.cache",
      MISE_DATA_DIR: "/Users/x/.local/share/mise",
      MISE_SHELL: "zsh",
      BUN_INSTALL: "/Users/x/.bun",
      DENO_DIR: "/Users/x/.cache/deno",
      GIT_AUTHOR_NAME: "Tester",
      GIT_COMMITTER_EMAIL: "t@users.noreply.github.com",
    };
    assert.deepEqual(scrubSandboxEnv(keep, {}), keep);
  });
});

describe("PSB-11: bash startup controls never reach the unconfined outer shell", () => {
  const controls = ["SHELLOPTS", "BASHOPTS", "PS4", "BASH_XTRACEFD", "IFS", "GLOBIGNORE", "CDPATH", "POSIXLY_CORRECT", "BASH_COMPAT", "BASH_LOADABLES_PATH"];

  it("rejects them even when named in passthrough", () => {
    const env = Object.fromEntries(controls.map((n) => [n, "x"]));
    assert.deepEqual(scrubSandboxEnv(env, { PI_SANDBOX_ENV_PASSTHROUGH: controls.join(",") }), {});
  });

  it("an outer bash built from the scrubbed env does not evaluate PS4", () => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "psb11-")));
    const marker = path.join(dir, "marker");
    const scrubbed = scrubSandboxEnv(
      { PATH: "/usr/bin:/bin", PS4: `$(touch ${marker})`, SHELLOPTS: "xtrace" },
      { PI_SANDBOX_ENV_PASSTHROUGH: "SHELLOPTS,PS4" },
    );
    spawnSync("/bin/bash", ["-c", "true"], { env: outerShellEnv(scrubbed, dir) });
    assert.equal(existsSync(marker), false);
  });
});

describe("PSB-07: local binding is off unless the base policy opts in", () => {
  it("defaults allowLocalBinding to false and honours an explicit opt-in", () => {
    const { ws, base, dir } = makeRoot("psb07-");
    assert.equal(loadSandboxPolicy({ cwd: ws, baseSrtPath: base }).network.allowLocalBinding, false);
    const optIn = path.join(dir, "opt-in.json");
    writeFileSync(optIn, JSON.stringify({ network: { allowLocalBinding: true }, filesystem: { denyRead: ["/x"], denyWrite: ["/x"] } }));
    assert.equal(loadSandboxPolicy({ cwd: ws, baseSrtPath: optIn }).network.allowLocalBinding, true);
  });
});

describe("PSB-06 and PSB-08: per-attempt proxy port and explicit loopback ports", () => {
  const command = "# tag\necho hi";
  const quoted = `'${command}'`;
  const profile = [
    "(version 1)",
    "(deny default)",
    "; Network",
    '(allow network-bind (local ip "*:*"))',
    '(allow network-inbound (local ip "*:*"))',
    '(allow network-outbound (remote ip "localhost:*"))',
    '(allow network-bind (local ip "localhost:41234"))',
    '(allow network-inbound (local ip "localhost:41234"))',
    '(allow network-outbound (remote ip "localhost:41234"))',
    "",
  ].join("\n");
  const wrapped = [
    "env",
    "SANDBOX_RUNTIME=1",
    "HTTP_PROXY=http://srt:tok@localhost:41234",
    "ALL_PROXY=http://srt:tok@localhost:41234",
    "RSYNC_PROXY=localhost:41234",
    "CLOUDSDK_PROXY_PORT=41234",
    `'GIT_SSH_COMMAND=ssh -o ProxyCommand='"'"'nc -X 5 -x localhost:41234 %h %p'"'"''`,
    "/usr/bin/sandbox-exec",
    "-p",
    `'${profile}'`,
    "/bin/bash",
    "-c",
    quoted,
  ].join(" ");

  it("moves every proxy reference to the attempt's gate port and restricts loopback egress to listed ports", () => {
    const result = rewriteSandboxNetwork({ wrapped, attemptCommand: command, proxyPorts: new Map([[41234, 50001]]), loopbackPorts: [7777] });
    assert.ok(result.ok, result.ok ? "" : result.reason);
    const out = result.wrapped;
    assert.doesNotMatch(out, /41234/);
    assert.match(out, /HTTP_PROXY=http:\/\/srt:tok@localhost:50001/);
    assert.match(out, /CLOUDSDK_PROXY_PORT=50001/);
    assert.match(out, /\(allow network-outbound \(remote ip "localhost:50001"\)\)/);
    assert.match(out, /\(allow network-outbound \(remote ip "localhost:7777"\)\)/);
    assert.doesNotMatch(out, /remote ip "localhost:\*"/);
    assert.ok(out.endsWith(` /bin/bash -c ${quoted}`));
  });

  it("fails closed when the wrapped command does not end with the attempt command", () => {
    const result = rewriteSandboxNetwork({ wrapped, attemptCommand: "other", proxyPorts: new Map([[41234, 50001]]), loopbackPorts: [] });
    assert.equal(result.ok, false);
  });

  it("fails closed when a proxy port reference would survive the rewrite", () => {
    const odd = wrapped.replace("SANDBOX_RUNTIME=1", "SOME_PORT=41234");
    assert.equal(rewriteSandboxNetwork({ wrapped: odd, attemptCommand: command, proxyPorts: new Map([[41234, 50001]]), loopbackPorts: [] }).ok, false);
  });

  it("fails closed without the profile's network section", () => {
    const odd = wrapped.replace("; Network", "; Net");
    assert.equal(rewriteSandboxNetwork({ wrapped: odd, attemptCommand: command, proxyPorts: new Map([[41234, 50001]]), loopbackPorts: [] }).ok, false);
  });

  it("never rewrites the user's command text", () => {
    const userCommand = "# tag\ncurl http://localhost:41234/x";
    const w = wrapped.replace(quoted, `'${userCommand}'`);
    const result = rewriteSandboxNetwork({ wrapped: w, attemptCommand: userCommand, proxyPorts: new Map([[41234, 50001]]), loopbackPorts: [] });
    assert.ok(result.ok);
    assert.ok(result.wrapped.endsWith(`'${userCommand}'`));
  });

  it("reads loopback ports from the BB daemon port and PI_SANDBOX_LOOPBACK_PORTS, ignoring junk", () => {
    assert.deepEqual(parseLoopbackPorts({ BB_HOST_DAEMON_PORT: "4100", PI_SANDBOX_LOOPBACK_PORTS: " 3000, 99999, abc, 3000,5173 " }), [4100, 3000, 5173]);
    assert.deepEqual(parseLoopbackPorts({}), []);
  });
});
