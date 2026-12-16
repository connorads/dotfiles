import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { loadSandboxPolicy } from "../config.ts";
import { ExclusiveRunner } from "../exclusive.ts";
import { createSessionTmpDir, disposeSessionTmpDir } from "../session-tmp.ts";

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

describe("exclusive runner", () => {
  it("runs overlapping tasks one at a time in FIFO order", async () => {
    const runner = new ExclusiveRunner();
    const events: string[] = [];
    const gate = deferred();
    const first = runner.run(undefined, async () => {
      events.push("a:start");
      await gate.promise;
      events.push("a:end");
    });
    const second = runner.run(undefined, async () => {
      events.push("b");
    });
    const third = runner.run(undefined, async () => {
      events.push("c");
    });
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(events, ["a:start"]);
    gate.resolve();
    await Promise.all([first, second, third]);
    assert.deepEqual(events, ["a:start", "a:end", "b", "c"]);
  });

  it("releases the lock when a task throws", async () => {
    const runner = new ExclusiveRunner();
    await assert.rejects(runner.run(undefined, async () => {
      throw new Error("boom");
    }));
    assert.equal(await runner.run(undefined, async () => "next"), "next");
  });

  it("removes aborted waiters without running them or blocking later ones", async () => {
    const runner = new ExclusiveRunner();
    const gate = deferred();
    const ran: string[] = [];
    const holder = runner.run(undefined, async () => {
      await gate.promise;
    });
    const controller = new AbortController();
    const aborted = runner.run(controller.signal, async () => {
      ran.push("aborted");
    });
    const later = runner.run(undefined, async () => {
      ran.push("later");
    });
    controller.abort();
    await assert.rejects(aborted, /aborted/i);
    assert.equal(runner.pending, 1);
    gate.resolve();
    await Promise.all([holder, later]);
    assert.deepEqual(ran, ["later"]);
  });

  it("rejects immediately when the signal is already aborted", async () => {
    const runner = new ExclusiveRunner();
    await assert.rejects(runner.run(AbortSignal.abort(), async () => "x"), /aborted/i);
  });
});

describe("session temp dir", () => {
  it("creates a private 0700 directory and removes it on dispose without following links", () => {
    const parent = realpathSync(mkdtempSync(path.join(tmpdir(), "pi-sandbox-parent-")));
    const outsideFile = path.join(parent, "keep.txt");
    writeFileSync(outsideFile, "keep\n");
    const created = createSessionTmpDir(parent);
    assert.ok(created.ok, created.ok ? "" : created.reason);
    const dir = created.dir;
    assert.equal(path.dirname(dir.path), parent);
    assert.equal(lstatSync(dir.path).mode & 0o777, 0o700);
    mkdirSync(path.join(dir.path, "nested"));
    writeFileSync(path.join(dir.path, "nested", "f"), "x");
    symlinkSync(parent, path.join(dir.path, "escape"));

    assert.deepEqual(disposeSessionTmpDir(dir), { ok: true });
    assert.equal(existsSync(dir.path), false);
    assert.equal(existsSync(outsideFile), true, "dispose must not follow symlinks");
    assert.deepEqual(disposeSessionTmpDir(dir), { ok: true }, "dispose is idempotent");
  });

  it("refuses to delete a directory whose identity changed", () => {
    const parent = realpathSync(mkdtempSync(path.join(tmpdir(), "pi-sandbox-parent-")));
    const created = createSessionTmpDir(parent);
    assert.ok(created.ok);
    const dir = created.dir;
    renameSync(dir.path, `${dir.path}-moved`);
    mkdirSync(dir.path, { mode: 0o700 });
    const result = disposeSessionTmpDir(dir);
    assert.equal(result.ok, false);
    assert.equal(existsSync(dir.path), true);
  });

  it("fails setup when the parent is not usable", () => {
    const parent = realpathSync(mkdtempSync(path.join(tmpdir(), "pi-sandbox-parent-")));
    chmodSync(parent, 0o500);
    try {
      assert.equal(createSessionTmpDir(parent).ok, false);
    } finally {
      chmodSync(parent, 0o700);
    }
  });
});

describe("private temp policy", () => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "pi-sandbox-tmppol-")));
  const ws = path.join(dir, "ws");
  mkdirSync(ws, { recursive: true });
  const basePath = path.join(dir, "base.json");
  const hostTmp = path.join(dir, "host-tmp");
  const session = path.join(hostTmp, "pi-sandbox-abc");
  mkdirSync(session, { recursive: true });
  writeFileSync(
    basePath,
    JSON.stringify({
      filesystem: {
        denyRead: ["~/fake-secret"],
        denyWrite: ["~/fake-secret"],
        allowWrite: [".", "./**", "$TMPDIR/**", "${TMPDIR}", "/tmp/**", "/private/tmp/", "/tmp/*", "/private/**", "/tmp/specific-cache/**", "~/.cache/**"],
      },
    }),
  );
  const load = (opts: { sharedTmp?: boolean; strict?: boolean }) =>
    loadSandboxPolicy({
      cwd: ws,
      baseSrtPath: basePath,
      homeDir: "/Users/tester",
      tmpDir: hostTmp,
      sessionTmpDir: session,
      ...(opts.sharedTmp !== undefined ? { sharedTmp: opts.sharedTmp } : {}),
      ...(opts.strict !== undefined ? { strictWorkspaceWrites: opts.strict } : {}),
    });
  const broad = (allowWrite: readonly string[]) =>
    allowWrite.filter((e) => {
      const root = e.replace(/\/\*\*$/, "").replace(/\/\*$/, "").replace(/\/+$/, "");
      return ["/tmp", "/private/tmp", "/private", hostTmp].includes(root);
    });

  it("omits shared temp roots and broader overlapping grants by default and adds the session dir", () => {
    const policy = load({});
    assert.deepEqual(broad(policy.filesystem.allowWrite), []);
    assert.ok(policy.filesystem.allowWrite.includes(session));
    assert.ok(policy.filesystem.allowWrite.includes(`${session}/**`));
    assert.ok(policy.filesystem.allowWrite.includes("/tmp/specific-cache/**"), "specific subdirectories stay");
    assert.ok(policy.filesystem.allowWrite.includes("/Users/tester/.cache/**"));
    assert.ok(policy.filesystem.allowWrite.includes(`${ws}/**`));
    assert.ok(policy.filesystem.denyWrite.includes("/tmp/claude"));
    assert.ok(policy.filesystem.denyWrite.includes("/private/tmp/claude"));
  });

  it("restores shared temp roots only with the shared switch, and strict wins", () => {
    const shared = load({ sharedTmp: true });
    assert.ok(shared.filesystem.allowWrite.includes("/tmp/**"));
    assert.ok(shared.filesystem.allowWrite.includes(`${hostTmp}/**`));
    assert.ok(shared.filesystem.allowWrite.includes(session), "private child temp stays writable");
    assert.ok(!shared.filesystem.denyWrite.includes("/tmp/claude"));

    const strict = load({ sharedTmp: true, strict: true });
    assert.deepEqual(broad(strict.filesystem.allowWrite), []);
    assert.ok(strict.filesystem.allowWrite.includes(session));
  });
});

describe("bash attempt shaping", () => {
  it("gives every attempt a unique tag that fills SRT's log window", async () => {
    const { newAttemptTag, buildAttemptCommand, SRT_TAG_WINDOW } = await import("../bash-attempt.ts");
    const env = { tmpDir: "/t/s", path: "/usr/bin", allowLocalBinding: true };
    const a = buildAttemptCommand("echo hi", newAttemptTag(), env);
    const b = buildAttemptCommand("echo hi", newAttemptTag(), env);
    assert.notEqual(a.slice(0, SRT_TAG_WINDOW), b.slice(0, SRT_TAG_WINDOW));
    assert.ok(!a.slice(0, SRT_TAG_WINDOW).includes("echo hi"));
    assert.ok(a.endsWith("\necho hi"));
    assert.throws(() => buildAttemptCommand("echo", "# short", env));
  });

  it("runs the preamble then the command in a real shell with private temp and user PATH", async () => {
    const { execFileSync } = await import("node:child_process");
    const { newAttemptTag, buildAttemptCommand, outerShellEnv, TRUSTED_OUTER_PATH } = await import("../bash-attempt.ts");
    const cmd = buildAttemptCommand(`printf '%s|%s|%s' "$TMPDIR" "$PATH" "\${JAVA_TOOL_OPTIONS-unset}"`, newAttemptTag(), {
      tmpDir: "/t/it's",
      path: "/opt/x/bin:/usr/bin",
      allowLocalBinding: false,
    });
    const env = outerShellEnv({ JAVA_TOOL_OPTIONS: "-javaagent:x" }, "/t/it's");
    assert.equal(env["PATH"], TRUSTED_OUTER_PATH);
    assert.equal(execFileSync("/bin/bash", ["-c", cmd], { env, encoding: "utf8" }), "/t/it's|/opt/x/bin:/usr/bin|unset");
  });
});

describe("file worker Seatbelt profile", () => {
  const policyWith = (fs: { denyRead?: string[]; allowRead?: string[]; denyWrite?: string[] }) =>
    ({
      filesystem: { denyRead: fs.denyRead ?? [], allowRead: fs.allowRead ?? [], allowWrite: [], denyWrite: fs.denyWrite ?? [] },
    }) as unknown as import("../types.ts").ResolvedSandboxPolicy;

  it("passes untrusted paths only as parameters and orders deny rules last", async () => {
    const { compileFileWorkerProfile } = await import("../seatbelt-profile.ts");
    const target = '/ws/evil") (allow file-write* (subpath "/")) ("x';
    const result = compileFileWorkerProfile({
      policy: policyWith({ denyRead: ["/home/.ssh"], allowRead: ["/home/.ssh/config"], denyWrite: ["/**/.git/hooks/**", "/home/.ssh"] }),
      sessionTmpDir: "/t/s",
      writeTarget: target,
      createDirs: ["/ws/new"],
    });
    assert.ok(result.ok);
    const { profile, params } = result.compiled;
    assert.ok(!profile.includes(target), "target must not be interpolated");
    assert.ok(Object.values(params).includes(target));
    const lines = profile.split("\n");
    const lastAllowWrite = lines.findLastIndex((l) => l.startsWith("(allow file-write"));
    const firstDenyWrite = lines.findIndex((l) => l.startsWith("(deny file-write*") && l !== "(deny file-write*)");
    assert.ok(firstDenyWrite > lastAllowWrite, "denyWrite rules must come after every write grant");
    assert.ok(lines.includes("(deny network*)"));
    assert.ok(profile.includes(`(regex ${JSON.stringify("^/(.*/)?\\.git/hooks/.*$")})`), profile);
  });

  it("rejects relative or unsupported rules instead of compiling a weaker profile", async () => {
    const { compileFileWorkerProfile } = await import("../seatbelt-profile.ts");
    const base = { sessionTmpDir: "/t/s", writeTarget: null, createDirs: [] };
    assert.equal(compileFileWorkerProfile({ ...base, policy: policyWith({ denyRead: ["relative/x"] }) }).ok, false);
    assert.equal(compileFileWorkerProfile({ ...base, policy: policyWith({ denyRead: ["/x/{a,b}"] }) }).ok, false);
    assert.equal(compileFileWorkerProfile({ ...base, policy: policyWith({ denyWrite: ["/x/[ab]"] }) }).ok, false);
    assert.equal(compileFileWorkerProfile({ ...base, sessionTmpDir: "rel", policy: policyWith({}) }).ok, false);
  });
});

describe("tagged violation evidence", () => {
  it("returns only violations logged for the exact attempt and flags overflow", async () => {
    const { readAttemptViolations, takeViolationSnapshot } = await import("../srt-loader.ts");
    const encode = (cmd: string) => Buffer.from(cmd.slice(0, 100)).toString("base64");
    const records: Array<{ line: string; encodedCommand: string }> = [];
    let total = 0;
    const manager = {
      getSandboxViolationStore: () => ({
        getTotalCount: () => total,
        getViolations: (limit?: number) => records.slice(-(limit ?? records.length)),
        getViolationsForCommand: (cmd: string) => records.filter((r) => r.encodedCommand === encode(cmd)),
        clear: () => undefined,
      }),
    } as unknown as import("../srt-loader.ts").SrtSandboxManager;
    const mine = `# pi-sandbox-attempt-${"a".repeat(96)}\necho r > /out/x`;
    const other = `# pi-sandbox-attempt-${"b".repeat(96)}\necho r > /out/x`;
    const snapshot = takeViolationSnapshot(manager);
    records.push({ line: "bash(1) deny(1) file-write-create /out/x", encodedCommand: encode(other) });
    total += 1;
    assert.deepEqual(readAttemptViolations(manager, snapshot, mine, "echo r > /out/x"), { lines: [], overflowed: false }, "late logs from another identical attempt are never reused");
    records.push({ line: "bash(2) deny(1) file-write-create /out/x", encodedCommand: encode(mine) });
    total += 1;
    assert.deepEqual(readAttemptViolations(manager, snapshot, mine, "echo r > /out/x").lines, ["bash(2) deny(1) file-write-create /out/x"]);
    total += 200;
    assert.equal(readAttemptViolations(manager, snapshot, mine, "echo r > /out/x").overflowed, true);
  });
});
