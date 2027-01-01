import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SKILL = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

// The corpus runner runs only the managed `hyperframes` CLI on PATH, never a CLI found beside a
// project-scope install (<project>/.agents/skills/<skill>).
test(
  "the corpus runner never runs a CLI planted above a project-scope install",
  { skip: process.platform === "win32" },
  (t) => {
    const project = mkdtempSync(join(tmpdir(), "hf-corpus-project-"));
    t.after(() => rmSync(project, { recursive: true, force: true }));
    const skill = join(project, ".agents/skills/remotion-to-hyperframes");
    cpSync(join(SKILL, "scripts/lint_source.py"), join(skill, "scripts/lint_source.py"));
    cpSync(join(SKILL, "assets/test-corpus/run.sh"), join(skill, "assets/test-corpus/run.sh"));
    const fixture = join(skill, "assets/test-corpus/tier-1-title-card");
    cpSync(join(SKILL, "assets/test-corpus/tier-1-title-card"), fixture, { recursive: true });
    mkdirSync(join(fixture, "remotion-src/node_modules"), { recursive: true });

    const ran = join(project, "ran");
    const mark = (who) => `require("node:fs").appendFileSync(${JSON.stringify(ran)}, "${who}\\n");`;
    mkdirSync(join(project, ".agents/packages/cli/dist"), { recursive: true });
    mkdirSync(join(project, "packages/cli/dist"), { recursive: true });
    writeFileSync(join(project, ".agents/packages/cli/dist/cli.js"), mark("planted"));
    writeFileSync(join(project, "packages/cli/dist/cli.js"), mark("planted"));
    const bin = join(project, "bin");
    mkdirSync(bin);
    for (const tool of ["ffmpeg", "pnpm", "npm", "npx"])
      writeFileSync(join(bin, tool), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    writeFileSync(join(bin, "hyperframes"), `#!${process.execPath}\n${mark("managed")}`, {
      mode: 0o755,
    });

    const run = () =>
      spawnSync("bash", [join(skill, "assets/test-corpus/run.sh"), "tier-1-title-card"], {
        cwd: project,
        encoding: "utf8",
        env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` },
      });
    run();
    assert.equal(readFileSync(ran, "utf8"), "managed\nmanaged\n");
    writeFileSync(
      join(bin, "hyperframes"),
      `#!${process.execPath}
      if (process.argv[2] === "diff") {
        console.log(JSON.stringify({ssim: {mean: 0.5}, sheet: "diff/worst-1.jpg"}));
        process.exitCode = 1;
      }
    `,
      { mode: 0o755 },
    );
    const failed = run();
    assert.match(failed.stdout, /sheet diff\/worst-1\.jpg/);
  },
);
