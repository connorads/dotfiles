import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.resolve(here, "../scripts/compare.mjs");

function makePng(outPath, width, height, color) {
  execFileSync("ffmpeg", [
    "-y",
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    `color=c=${color}:s=${width}x${height}:d=0.1`,
    "-frames:v",
    "1",
    outPath,
  ]);
}

function makeVideo(outPath, { width, height, color, seconds }) {
  execFileSync("ffmpeg", [
    "-y",
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    `color=c=${color}:s=${width}x${height}:r=25:d=${seconds}`,
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    outPath,
  ]);
}

function probe(filePath) {
  const out = execFileSync(
    "ffprobe",
    [
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-show_entries",
      "stream=width,height:format=duration",
      "-of",
      "json",
      filePath,
    ],
    { encoding: "utf8" },
  );
  const parsed = JSON.parse(out);
  return {
    width: Number(parsed.streams[0].width),
    height: Number(parsed.streams[0].height),
    duration: parsed.format.duration ? Number(parsed.format.duration) : null,
  };
}

function runCli(args, opts = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    ...opts,
  });
}

test("--help prints usage and exits 0", () => {
  const res = runCli(["--help"]);
  assert.equal(res.status, 0);
  assert.match(res.stdout, /usage: compare\.mjs/);
});

test("html generates real-pixel interactive showcase with metrics, screens, video, and rounds", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ui-ba-test-html-"));
  try {
    const capDir = path.join(tmp, "captures");
    fs.mkdirSync(capDir);
    makePng(path.join(capDir, "b-desk.png"), 320, 200, "0xdddddd");
    makePng(path.join(capDir, "a-desk.png"), 320, 200, "0x1f7a4c");
    makePng(path.join(capDir, "b-mob.png"), 180, 320, "0xdddddd");
    makePng(path.join(capDir, "a-mob.png"), 180, 340, "0x1f7a4c");
    makeVideo(path.join(tmp, "demo.mp4"), { width: 320, height: 180, color: "0x222222", seconds: 1 });

    const manifest = {
      title: 'Polish <script>alert(1)</script> "Test"',
      beforeLabel: "Before · main",
      afterLabel: "After · polish",
      metrics: [{ label: "CLS", before: "0.10", after: "0.00" }],
      screens: [
        {
          id: "desk",
          label: "Desktop",
          before: "captures/b-desk.png",
          after: "captures/a-desk.png",
          lead: "Hero",
          summary: "Zero CLS & clean underline",
        },
        {
          id: "mob",
          label: "Mobile",
          before: "captures/b-mob.png",
          after: "captures/a-mob.png",
          mobile: true,
        },
      ],
      videos: [
        {
          id: "vid",
          label: "Walkthrough",
          src: "demo.mp4",
          poster: "captures/a-desk.png",
        },
      ],
      rounds: {
        title: "Council findings",
        items: [
          { name: "Baseline", high: 4, med: 8, note: "4H · 8M" },
          { name: "Final", high: 0, med: 0, note: "0H · 0M" },
        ],
      },
    };
    const manifestPath = path.join(tmp, "manifest.json");
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));

    const outHtml = path.join(tmp, "showcase.html");
    const res = runCli(["html", manifestPath, "-o", outHtml]);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stderr, /dimension mismatch on 'Mobile'/);
    assert.match(res.stdout, /screens: 2, videos: 1, metrics: 1, embed: false/);

    const html = fs.readFileSync(outHtml, "utf8");
    assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
    assert.match(html, /captures\/b-desk\.png/);
    assert.match(html, /demo\.mp4/);
    assert.match(html, /Council findings/);

    // Verify embedded mode produces data URIs
    const outEmbed = path.join(tmp, "embedded.html");
    const resEmbed = runCli(["html", manifestPath, "-o", outEmbed, "--embed"]);
    assert.equal(resEmbed.status, 0, resEmbed.stderr);
    const embHtml = fs.readFileSync(outEmbed, "utf8");
    assert.match(embHtml, /data:image\/png;base64,/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("html fails fast when a referenced screenshot is missing", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ui-ba-test-missing-"));
  try {
    const manifestPath = path.join(tmp, "m.json");
    fs.writeFileSync(
      manifestPath,
      JSON.stringify({ screens: [{ before: "nope-b.png", after: "nope-a.png" }] }),
    );
    const res = runCli(["html", manifestPath, "-o", path.join(tmp, "out.html")]);
    assert.equal(res.status, 2);
    assert.match(res.stderr, /file not found/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("sheet composes multi-row PNG with crops, captions containing colons, and exact width", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ui-ba-test-sheet-"));
  try {
    makePng(path.join(tmp, "b1.png"), 600, 400, "0xeeeeee");
    makePng(path.join(tmp, "a1.png"), 600, 400, "0xdff5e6");
    makePng(path.join(tmp, "b2.png"), 600, 300, "0xcccccc");
    makePng(path.join(tmp, "a2.png"), 600, 300, "0xcce8ff");

    const manifest = {
      beforeLabel: "BEFORE (main @ 0ac590e)",
      afterLabel: "AFTER (polish @ d484318)",
      panelWidth: 400,
      rows: [
        {
          title: "1. ZOOMED CROP (2x) - Left: 1.09:1 borderless | Right: 3.25:1 border",
          before: "b1.png",
          after: "a1.png",
          crop: { x: 100, y: 50, w: 200, h: 100 },
        },
        {
          title: "2. FULL ROW - Left: old | Right: new",
          before: "b2.png",
          after: "a2.png",
        },
      ],
    };
    const manifestPath = path.join(tmp, "sheet.json");
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));

    const outPng = path.join(tmp, "out.png");
    const res = runCli(["sheet", manifestPath, "-o", outPng]);
    assert.equal(res.status, 0, res.stderr);
    const dims = probe(outPng);
    assert.equal(dims.width, 804); // 400 + 4 + 400
    // top banner (46) + row1 (200 + 38) + row2 (200 + 38) = 522
    assert.equal(dims.height, 522);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("video composes lockstep side-by-side MP4 with slowmo segment and timed chapter bar", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ui-ba-test-video-"));
  try {
    makeVideo(path.join(tmp, "before.mp4"), { width: 640, height: 360, color: "0x333333", seconds: 2 });
    makeVideo(path.join(tmp, "after.mp4"), { width: 640, height: 360, color: "0x1f7a4c", seconds: 2 });

    const manifest = {
      before: "before.mp4",
      after: "after.mp4",
      beforeLabel: "BEFORE (main)",
      afterLabel: "AFTER (polish)",
      panelWidth: 400,
      panelHeight: 226,
      segments: [
        {
          start: 0,
          end: 1.0,
          slowmo: 2,
          caption: "1/2 COLD LOAD (2x slow-mo) | Left: CLS 0.10 -> Right: 0.00",
        },
        {
          start: 1.0,
          caption: "2/2 INTERACTION | Left: static -> Right: hover lift",
        },
      ],
    };
    const manifestPath = path.join(tmp, "video.json");
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));

    const outMp4 = path.join(tmp, "out.mp4");
    const res = runCli(["video", manifestPath, "-o", outMp4]);
    assert.equal(res.status, 0, res.stderr);
    const info = probe(outMp4);
    assert.equal(info.width, 804); // 400 + 4 + 400
    assert.equal(info.height, 322); // 226 + 48 header + 48 caption
    // 1.0s * 2x + 1.0s * 1x = ~3.0s
    assert.ok(info.duration >= 2.8 && info.duration <= 3.3, `unexpected duration ${info.duration}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
