#!/usr/bin/env node
// compare.mjs: build real-pixel before/after UI comparisons.
//   html  - interactive split-slider / side-by-side showcase.html
//   sheet - annotated zoomed-crop comparison PNG (requires ffmpeg/ffprobe)
//   video - lockstep side-by-side MP4 with slow-mo & chapter bar (requires ffmpeg/ffprobe)
// Zero external npm dependencies. Prints output path and compact summary.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function usage() {
  return `usage: compare.mjs <command> [args]

  html  <manifest.json> -o <showcase.html> [--embed]
      Build a zero-dependency interactive before/after HTML showcase from real
      captured images (and optional lockstep video, KPI metrics, round bars).
      --embed   inline PNG/JPG/WebP captures as data URIs (single-file HTML)

  sheet <manifest.json> -o <out.png> [--font <path>]
      Compose a labelled side-by-side PNG with BEFORE/AFTER headers, per-row
      captions, and optional 1:1 or zoomed crops via ffmpeg.

  video <manifest.json> -o <out.mp4> [--font <path>]
      Compose a lockstep side-by-side H.264 MP4 from two recordings with
      BEFORE/AFTER headers, optional slow-mo segments, and timed chapter bar.

Pass '-' as <manifest.json> to read the manifest from stdin (paths resolve from CWD).`;
}

function die(message, code = 1) {
  process.stderr.write(`compare.mjs: ${message}\n`);
  process.exit(code);
}

function parseArgs(argv) {
  const cmd = argv[0];
  if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
    process.stdout.write(usage() + "\n");
    process.exit(0);
  }
  const opts = { cmd, manifest: null, out: null, embed: false, font: null };
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-o" || arg === "--out") {
      opts.out = argv[++i];
      if (!opts.out) die("missing value for -o/--out", 2);
    } else if (arg === "--embed") {
      opts.embed = true;
    } else if (arg === "--font") {
      opts.font = argv[++i];
      if (!opts.font) die("missing value for --font", 2);
    } else if (arg === "-h" || arg === "--help") {
      process.stdout.write(usage() + "\n");
      process.exit(0);
    } else if (arg.startsWith("-") && arg !== "-") {
      die(`unknown option: ${arg}`, 2);
    } else if (!opts.manifest) {
      opts.manifest = arg;
    } else {
      die(`unexpected argument: ${arg}`, 2);
    }
  }
  if (!opts.manifest) die("missing <manifest.json>", 2);
  if (!opts.out) die("missing required -o <output-path>", 2);
  return opts;
}

function loadManifest(manifestArg) {
  let raw;
  let baseDir;
  if (manifestArg === "-") {
    raw = fs.readFileSync(0, "utf8");
    baseDir = process.cwd();
  } else {
    const abs = path.resolve(manifestArg);
    if (!fs.existsSync(abs)) die(`manifest not found: ${manifestArg}`, 2);
    raw = fs.readFileSync(abs, "utf8");
    baseDir = path.dirname(abs);
  }
  try {
    const data = JSON.parse(raw);
    if (!data || typeof data !== "object") die("manifest must be a JSON object", 2);
    return { data, baseDir };
  } catch (err) {
    die(`invalid JSON manifest: ${err.message}`, 2);
  }
}

function resolveInput(filePath, baseDir, label) {
  if (!filePath || typeof filePath !== "string") {
    die(`missing path for ${label}`, 2);
  }
  const abs = path.isAbsolute(filePath) ? filePath : path.resolve(baseDir, filePath);
  if (!fs.existsSync(abs)) {
    die(`file not found for ${label}: ${abs}`, 2);
  }
  return abs;
}

function checkBin(name) {
  try {
    execFileSync(name, ["-version"], { stdio: "ignore" });
  } catch {
    die(`${name} not found on PATH (install ffmpeg, e.g. 'brew install ffmpeg')`, 3);
  }
}

function probeMedia(filePath) {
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
  const stream = parsed.streams?.[0];
  if (!stream?.width || !stream?.height) {
    die(`ffprobe could not read video/image dimensions from ${filePath}`);
  }
  const duration = parsed.format?.duration ? Number(parsed.format.duration) : null;
  return { width: Number(stream.width), height: Number(stream.height), duration };
}

function readPngSize(filePath) {
  try {
    const fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(24);
    const bytes = fs.readSync(fd, buf, 0, 24, 0);
    fs.closeSync(fd);
    if (bytes < 24) return null;
    if (buf.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") return null;
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  } catch {
    return null;
  }
}

function findFont(explicitFont) {
  if (explicitFont) {
    const abs = path.resolve(explicitFont);
    if (!fs.existsSync(abs)) die(`font not found: ${explicitFont}`, 2);
    return { type: "file", value: abs };
  }
  const candidates = [
    "/System/Library/Fonts/Helvetica.ttc",
    "/System/Library/Fonts/Supplemental/Arial.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
    "/usr/share/fonts/TTF/DejaVuSans.ttf",
    "/usr/share/fonts/noto/NotoSans-Regular.ttf",
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return { type: "file", value: c };
  }
  try {
    const matched = execFileSync("fc-match", ["-f", "%{file}", "sans"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (matched && fs.existsSync(matched)) return { type: "file", value: matched };
  } catch {
    // Fall back to fontconfig name inside ffmpeg.
  }
  return { type: "name", value: "Sans" };
}

function escapeFilterValue(val) {
  return String(val).replace(/\\/g, "\\\\").replace(/:/g, "\\:").replace(/'/g, "\\'");
}

function drawtextArgs(fontSpec, textfilePath, { color, size, x, y, enable }) {
  const parts = [];
  if (fontSpec.type === "file") {
    parts.push(`fontfile='${escapeFilterValue(fontSpec.value)}'`);
  } else {
    parts.push(`font='${escapeFilterValue(fontSpec.value)}'`);
  }
  parts.push(`textfile='${escapeFilterValue(textfilePath)}'`);
  parts.push(`fontcolor=${color}`);
  parts.push(`fontsize=${size}`);
  parts.push(`x=${x}`);
  parts.push(`y=${y}`);
  if (enable) parts.push(`enable='${enable}'`);
  return `drawtext=${parts.join(":")}`;
}

function even(n) {
  const r = Math.max(2, Math.round(n));
  return r % 2 === 0 ? r : r + 1;
}

function toPosixRel(fromDir, targetAbs) {
  return path.relative(fromDir, targetAbs).split(path.sep).join("/");
}

function mimeForImage(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  if (ext === ".gif") return "image/gif";
  return "application/octet-stream";
}

function toDataUri(filePath) {
  const b64 = fs.readFileSync(filePath).toString("base64");
  return `data:${mimeForImage(filePath)};base64,${b64}`;
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeJsonForScript(obj) {
  return JSON.stringify(obj)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function cmdHtml(opts) {
  const { data, baseDir } = loadManifest(opts.manifest);
  const outAbs = path.resolve(opts.out);
  const outDir = path.dirname(outAbs);
  fs.mkdirSync(outDir, { recursive: true });

  const screens = Array.isArray(data.screens) ? data.screens : [];
  const videos = Array.isArray(data.videos) ? data.videos : [];
  if (screens.length === 0 && videos.length === 0) {
    die("html manifest needs at least one entry in 'screens' or 'videos'", 2);
  }

  const warnings = [];
  const resolvedScreens = screens.map((s, idx) => {
    const id = s.id || `screen-${idx + 1}`;
    const label = s.label || id;
    const beforeAbs = resolveInput(s.before, baseDir, `screens[${idx}].before`);
    const afterAbs = resolveInput(s.after, baseDir, `screens[${idx}].after`);

    const bSize = readPngSize(beforeAbs);
    const aSize = readPngSize(afterAbs);
    if (bSize && aSize && (bSize.width !== aSize.width || bSize.height !== aSize.height)) {
      warnings.push(
        `dimension mismatch on '${label}': before=${bSize.width}x${bSize.height} vs after=${aSize.width}x${aSize.height} (split slider aligns best with equal dimensions)`,
      );
    }

    return {
      kind: "image",
      id,
      label,
      beforeSrc: opts.embed ? toDataUri(beforeAbs) : toPosixRel(outDir, beforeAbs),
      afterSrc: opts.embed ? toDataUri(afterAbs) : toPosixRel(outDir, afterAbs),
      viewport: s.viewport || (aSize ? `${aSize.width}x${aSize.height}` : ""),
      lead: s.lead || "",
      summary: s.summary || "",
      mobile: Boolean(s.mobile),
    };
  });

  const resolvedVideos = videos.map((v, idx) => {
    const id = v.id || `video-${idx + 1}`;
    const label = v.label || "Video";
    const srcAbs = resolveInput(v.src, baseDir, `videos[${idx}].src`);
    let posterSrc = "";
    if (v.poster) {
      const posterAbs = resolveInput(v.poster, baseDir, `videos[${idx}].poster`);
      posterSrc = opts.embed ? toDataUri(posterAbs) : toPosixRel(outDir, posterAbs);
    }
    return {
      kind: "video",
      id,
      label,
      src: toPosixRel(outDir, srcAbs),
      posterSrc,
      viewport: v.viewport || "",
      lead: v.lead || "",
      summary: v.summary || "",
    };
  });

  const payload = {
    beforeLabel: data.beforeLabel || "Before",
    afterLabel: data.afterLabel || "After",
    metrics: Array.isArray(data.metrics) ? data.metrics : [],
    items: [...resolvedScreens, ...resolvedVideos],
    rounds: data.rounds && Array.isArray(data.rounds.items) && data.rounds.items.length > 0 ? data.rounds : null,
  };

  const title = data.title || "Before & After Visual Comparison";
  const html = renderShowcaseHtml(title, payload);
  fs.writeFileSync(outAbs, html, "utf8");

  for (const w of warnings) {
    process.stderr.write(`warning: ${w}\n`);
  }
  process.stdout.write(`${outAbs}\n`);
  process.stdout.write(
    `screens: ${resolvedScreens.length}, videos: ${resolvedVideos.length}, metrics: ${payload.metrics.length}, embed: ${opts.embed}\n`,
  );
}

function renderShowcaseHtml(title, payload) {
  const metricsHtml =
    payload.metrics.length === 0
      ? ""
      : `<div class="metrics">\n${payload.metrics
          .map((m) => {
            const beforeSpan =
              m.before !== undefined && m.before !== null && m.before !== ""
                ? `<span class="metric-before">${escapeHtml(m.before)}</span>`
                : "";
            const toneClass =
              m.tone === "warn" ? "metric-warn" : m.tone === "neutral" ? "" : "metric-good";
            return `  <div class="metric">
    <div class="metric-label">${escapeHtml(m.label)}</div>
    <div class="metric-val">${beforeSpan}<span class="${toneClass}">${escapeHtml(m.after ?? m.value ?? "")}</span></div>
  </div>`;
          })
          .join("\n")}\n</div>`;

  const roundsHtml = !payload.rounds
    ? ""
    : `<div class="chart-card">
  <div class="chart-hdr">
    <span class="chart-title">${escapeHtml(payload.rounds.title || "Findings per frozen build")}</span>
    ${payload.rounds.subtitle ? `<span class="chart-sub">${escapeHtml(payload.rounds.subtitle)}</span>` : ""}
  </div>
  <div class="round-rows" id="roundRows"></div>
  <div class="legend">
    <span><span class="dot" style="background:#c81e4a"></span>High</span>
    <span><span class="dot" style="background:#b45309"></span>Medium</span>
    ${payload.rounds.footnote ? `<span>${escapeHtml(payload.rounds.footnote)}</span>` : ""}
  </div>
</div>`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)}</title>
<style>
  *, *::before, *::after { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    background: transparent;
    color: var(--foreground, #0f172a);
    font-family: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
    font-size: 13px;
    line-height: 1.45;
  }
  .wrap { display: flex; flex-direction: column; gap: 14px; width: 100%; }

  .metrics {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(120px, 1fr));
    gap: 8px;
  }
  .metric {
    background: var(--card, rgba(127,127,127,0.06));
    border: 1px solid var(--border, rgba(127,127,127,0.2));
    border-radius: var(--radius, 8px);
    padding: 10px 12px;
  }
  .metric-label { font-size: 11px; color: var(--muted-foreground, #64748b); margin-bottom: 3px; }
  .metric-val {
    font-family: var(--font-mono, ui-monospace, monospace);
    font-size: 15px;
    font-weight: 700;
    font-variant-numeric: tabular-nums;
    display: flex;
    align-items: baseline;
    gap: 6px;
    flex-wrap: wrap;
  }
  .metric-before {
    font-size: 12px;
    font-weight: 500;
    color: var(--muted-foreground, #64748b);
    text-decoration: line-through;
  }
  .metric-good { color: var(--success, #15803d); }
  .metric-warn { color: var(--warning-text, #b45309); }

  .toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .tabs, .modes { display: flex; flex-wrap: wrap; gap: 4px; }
  button.pill {
    appearance: none;
    border: 1px solid var(--border, rgba(127,127,127,0.25));
    background: var(--card, transparent);
    color: var(--foreground, inherit);
    border-radius: 6px;
    padding: 5px 10px;
    font-size: 12px;
    font-weight: 500;
    cursor: pointer;
    font-family: inherit;
    transition: background 0.12s ease, border-color 0.12s ease;
  }
  button.pill:hover { background: var(--accent, rgba(127,127,127,0.12)); }
  button.pill[aria-pressed="true"] {
    background: var(--primary, #0f172a);
    color: var(--primary-foreground, #ffffff);
    border-color: var(--primary, #0f172a);
  }
  button.pill:focus-visible { outline: 2px solid var(--ring, #2563eb); outline-offset: 1px; }

  .stage-card {
    background: var(--surface-recessed, rgba(127,127,127,0.06));
    border: 1px solid var(--border, rgba(127,127,127,0.22));
    border-radius: var(--radius, 8px);
    padding: 12px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .stage-note {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-size: 12px;
    color: var(--muted-foreground, #475569);
  }
  .stage-note strong { color: var(--foreground, #0f172a); }
  .badge {
    font-family: var(--font-mono, ui-monospace, monospace);
    font-size: 11px;
    padding: 2px 7px;
    border-radius: 999px;
    border: 1px solid var(--border, rgba(127,127,127,0.25));
    background: var(--card, transparent);
    color: var(--foreground, inherit);
  }

  .split-outer { display: flex; justify-content: center; width: 100%; }
  .split-box {
    position: relative;
    width: 100%;
    overflow: hidden;
    border-radius: 6px;
    border: 1px solid var(--border, rgba(127,127,127,0.25));
    background: #ffffff;
    user-select: none;
    touch-action: none;
    cursor: ew-resize;
  }
  .split-box.mobile-frame { max-width: 375px; }
  .split-box img { display: block; width: 100%; height: auto; pointer-events: none; }
  .split-before-wrap {
    position: absolute;
    inset: 0;
    overflow: hidden;
    clip-path: inset(0 calc(100% - var(--pos, 50%)) 0 0);
  }
  .split-divider {
    position: absolute;
    top: 0;
    bottom: 0;
    left: var(--pos, 50%);
    width: 2px;
    background: var(--brand, #ea4220);
    transform: translateX(-1px);
    pointer-events: none;
    box-shadow: 0 0 0 1px rgba(255,255,255,0.85);
  }
  .split-handle {
    position: absolute;
    top: 50%;
    left: var(--pos, 50%);
    transform: translate(-50%, -50%);
    width: 30px;
    height: 30px;
    border-radius: 999px;
    background: var(--brand, #ea4220);
    color: #ffffff;
    border: 2px solid #ffffff;
    box-shadow: 0 2px 8px rgba(0,0,0,0.3);
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 12px;
    font-weight: 700;
    pointer-events: none;
  }
  .corner-tag {
    position: absolute;
    top: 8px;
    padding: 3px 8px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.01em;
    pointer-events: none;
    box-shadow: 0 1px 4px rgba(0,0,0,0.22);
  }
  .tag-before { left: 8px; background: rgba(15, 23, 42, 0.86); color: #f8fafc; }
  .tag-after { right: 8px; background: #1f7a4c; color: #ffffff; }
  .slider-input-row {
    display: flex;
    align-items: center;
    gap: 10px;
    font-size: 11px;
    color: var(--muted-foreground, #64748b);
  }
  .slider-input-row input[type="range"] { flex: 1; accent-color: var(--brand, #ea4220); }

  .side-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
  @media (max-width: 560px) { .side-grid { grid-template-columns: 1fr; } }
  .side-pane { display: flex; flex-direction: column; gap: 5px; }
  .side-pane img {
    width: 100%;
    height: auto;
    border-radius: 6px;
    border: 1px solid var(--border, rgba(127,127,127,0.25));
    background: #ffffff;
    display: block;
  }
  .side-pane.mobile-frame img { max-width: 320px; margin: 0 auto; }
  .pane-cap { font-size: 11px; font-weight: 600; color: var(--muted-foreground, #64748b); }

  .single-box { display: flex; flex-direction: column; align-items: center; gap: 6px; }
  .single-box img, .single-box video {
    width: 100%;
    height: auto;
    border-radius: 6px;
    border: 1px solid var(--border, rgba(127,127,127,0.25));
    background: #000000;
    display: block;
  }
  .single-box img { background: #ffffff; }
  .single-box.mobile-frame img { max-width: 375px; }

  .chart-card {
    background: var(--card, rgba(127,127,127,0.05));
    border: 1px solid var(--border, rgba(127,127,127,0.2));
    border-radius: var(--radius, 8px);
    padding: 12px 14px;
  }
  .chart-hdr {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    flex-wrap: wrap;
    gap: 8px;
    margin-bottom: 10px;
  }
  .chart-title { font-size: 12px; font-weight: 600; }
  .chart-sub { font-size: 11px; color: var(--muted-foreground, #64748b); }
  .round-rows { display: flex; flex-direction: column; gap: 7px; }
  .round-row {
    display: grid;
    grid-template-columns: 96px 1fr 112px;
    align-items: center;
    gap: 10px;
    font-size: 12px;
  }
  .round-name { font-weight: 600; white-space: nowrap; }
  .bar-track {
    height: 16px;
    border-radius: 4px;
    background: var(--surface-recessed, rgba(127,127,127,0.12));
    overflow: hidden;
    display: flex;
  }
  .bar-high { background: #c81e4a; height: 100%; }
  .bar-med { background: #b45309; height: 100%; }
  .round-meta {
    font-family: var(--font-mono, ui-monospace, monospace);
    font-size: 11px;
    text-align: right;
    color: var(--muted-foreground, #64748b);
    font-variant-numeric: tabular-nums;
  }
  .legend {
    display: flex;
    flex-wrap: wrap;
    gap: 14px;
    font-size: 11px;
    color: var(--muted-foreground, #64748b);
    margin-top: 8px;
  }
  .dot {
    display: inline-block;
    width: 8px;
    height: 8px;
    border-radius: 2px;
    margin-right: 4px;
    vertical-align: middle;
  }
</style>
</head>
<body>
<div class="wrap">
  ${metricsHtml}
  <div class="toolbar">
    <div class="tabs" id="screenTabs" role="group" aria-label="Choose view"></div>
    <div class="modes" id="modeTabs" role="group" aria-label="Comparison mode">
      <button type="button" class="pill" data-mode="split" aria-pressed="true">Split slider</button>
      <button type="button" class="pill" data-mode="side" aria-pressed="false">Side by side</button>
      <button type="button" class="pill" data-mode="before" aria-pressed="false">Before</button>
      <button type="button" class="pill" data-mode="after" aria-pressed="false">After</button>
    </div>
  </div>
  <div class="stage-card">
    <div class="stage-note">
      <span id="screenSummary"></span>
      <span class="badge" id="screenViewport"></span>
    </div>
    <div id="viewerMount"></div>
    <div class="slider-input-row" id="sliderRow">
      <span id="beforeRangeLbl"></span>
      <input id="rangeSlider" type="range" min="0" max="100" value="50" aria-label="Split comparison position" />
      <span id="afterRangeLbl"></span>
    </div>
  </div>
  ${roundsHtml}
</div>
<script>
const DATA = ${safeJsonForScript(payload)};
let activeItem = DATA.items[0];
let activeMode = 'split';
let splitPos = 50;

const screenTabsEl = document.getElementById('screenTabs');
const modeTabsEl = document.getElementById('modeTabs');
const viewerMount = document.getElementById('viewerMount');
const sliderRow = document.getElementById('sliderRow');
const rangeSlider = document.getElementById('rangeSlider');
const screenSummary = document.getElementById('screenSummary');
const screenViewport = document.getElementById('screenViewport');
document.getElementById('beforeRangeLbl').textContent = DATA.beforeLabel;
document.getElementById('afterRangeLbl').textContent = DATA.afterLabel;

function el(tag, attrs, children) {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'className') node.className = v;
      else if (k === 'textContent') node.textContent = v;
      else node.setAttribute(k, String(v));
    }
  }
  if (children) {
    for (const c of children) {
      if (c === null || c === undefined || c === false) continue;
      node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    }
  }
  return node;
}

function renderTabs() {
  screenTabsEl.textContent = '';
  for (const item of DATA.items) {
    const btn = el('button', {
      type: 'button',
      className: 'pill',
      'aria-pressed': String(item.id === activeItem.id),
      textContent: item.label,
    });
    btn.addEventListener('click', () => {
      activeItem = item;
      renderTabs();
      renderViewer();
    });
    screenTabsEl.appendChild(btn);
  }
}

function updateSplit(pct) {
  splitPos = Math.max(0, Math.min(100, pct));
  rangeSlider.value = String(Math.round(splitPos));
  const box = viewerMount.querySelector('.split-box');
  if (box) box.style.setProperty('--pos', splitPos + '%');
}

function renderSummary(item) {
  screenSummary.textContent = '';
  if (item.lead) {
    screenSummary.appendChild(el('strong', { textContent: item.lead + ': ' }));
  }
  if (item.summary) {
    screenSummary.appendChild(document.createTextNode(item.summary));
  }
  screenViewport.textContent = item.viewport || '';
  screenViewport.style.display = item.viewport ? '' : 'none';
}

function renderViewer() {
  renderSummary(activeItem);
  viewerMount.textContent = '';

  if (activeItem.kind === 'video') {
    modeTabsEl.style.display = 'none';
    sliderRow.style.display = 'none';
    const video = el('video', {
      src: activeItem.src,
      poster: activeItem.posterSrc || undefined,
      controls: 'controls',
      playsinline: 'playsinline',
      preload: 'metadata',
    });
    viewerMount.appendChild(el('div', { className: 'single-box' }, [video]));
    return;
  }

  modeTabsEl.style.display = 'flex';
  sliderRow.style.display = activeMode === 'split' ? 'flex' : 'none';
  const frameCls = activeItem.mobile ? ' mobile-frame' : '';

  if (activeMode === 'split') {
    const box = el(
      'div',
      { className: 'split-box' + frameCls, style: '--pos:' + splitPos + '%' },
      [
        el('img', { src: activeItem.afterSrc, alt: DATA.afterLabel + ': ' + activeItem.label }),
        el('div', { className: 'split-before-wrap' }, [
          el('img', { src: activeItem.beforeSrc, alt: DATA.beforeLabel + ': ' + activeItem.label }),
        ]),
        el('div', { className: 'split-divider' }),
        el('div', { className: 'split-handle', 'aria-hidden': 'true', textContent: '↔' }),
        el('span', { className: 'corner-tag tag-before', textContent: DATA.beforeLabel }),
        el('span', { className: 'corner-tag tag-after', textContent: DATA.afterLabel }),
      ],
    );
    let dragging = false;
    const setFromClientX = (clientX) => {
      const rect = box.getBoundingClientRect();
      if (rect.width <= 0) return;
      updateSplit(((clientX - rect.left) / rect.width) * 100);
    };
    box.addEventListener('pointerdown', (e) => {
      dragging = true;
      box.setPointerCapture(e.pointerId);
      setFromClientX(e.clientX);
    });
    box.addEventListener('pointermove', (e) => {
      if (dragging) setFromClientX(e.clientX);
    });
    box.addEventListener('pointerup', () => { dragging = false; });
    box.addEventListener('pointercancel', () => { dragging = false; });
    viewerMount.appendChild(el('div', { className: 'split-outer' }, [box]));
  } else if (activeMode === 'side') {
    viewerMount.appendChild(
      el('div', { className: 'side-grid' }, [
        el('div', { className: 'side-pane' + frameCls }, [
          el('div', { className: 'pane-cap', textContent: DATA.beforeLabel }),
          el('img', { src: activeItem.beforeSrc, alt: DATA.beforeLabel + ': ' + activeItem.label }),
        ]),
        el('div', { className: 'side-pane' + frameCls }, [
          el('div', { className: 'pane-cap', textContent: DATA.afterLabel }),
          el('img', { src: activeItem.afterSrc, alt: DATA.afterLabel + ': ' + activeItem.label }),
        ]),
      ]),
    );
  } else if (activeMode === 'before') {
    viewerMount.appendChild(
      el('div', { className: 'single-box' + frameCls }, [
        el('div', { className: 'pane-cap', textContent: DATA.beforeLabel }),
        el('img', { src: activeItem.beforeSrc, alt: DATA.beforeLabel + ': ' + activeItem.label }),
      ]),
    );
  } else {
    viewerMount.appendChild(
      el('div', { className: 'single-box' + frameCls }, [
        el('div', { className: 'pane-cap', textContent: DATA.afterLabel }),
        el('img', { src: activeItem.afterSrc, alt: DATA.afterLabel + ': ' + activeItem.label }),
      ]),
    );
  }
}

modeTabsEl.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-mode]');
  if (!btn) return;
  activeMode = btn.dataset.mode;
  for (const b of modeTabsEl.querySelectorAll('button[data-mode]')) {
    b.setAttribute('aria-pressed', String(b === btn));
  }
  renderViewer();
});

rangeSlider.addEventListener('input', (e) => updateSplit(Number(e.target.value)));

if (DATA.rounds) {
  const roundRowsEl = document.getElementById('roundRows');
  const maxTotal = Math.max(1, ...DATA.rounds.items.map((r) => (r.high || 0) + (r.med || 0)));
  for (const r of DATA.rounds.items) {
    const highPct = (((r.high || 0) / maxTotal) * 100).toFixed(1);
    const medPct = (((r.med || 0) / maxTotal) * 100).toFixed(1);
    roundRowsEl.appendChild(
      el('div', { className: 'round-row' }, [
        el('div', { className: 'round-name', textContent: r.name }),
        el('div', { className: 'bar-track', title: r.name + ': ' + (r.note || '') }, [
          el('div', { className: 'bar-high', style: 'width:' + highPct + '%' }),
          el('div', { className: 'bar-med', style: 'width:' + medPct + '%' }),
        ]),
        el('div', { className: 'round-meta', textContent: r.note || '' }),
      ]),
    );
  }
}

renderTabs();
renderViewer();
</script>
</body>
</html>
`;
}

function normalizeCrop(crop, dims, label) {
  if (!crop) return null;
  const x = Number(crop.x ?? 0);
  const y = Number(crop.y ?? 0);
  const w = Number(crop.w);
  const h = Number(crop.h);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0 || x < 0 || y < 0) {
    die(`invalid crop on ${label}: expected { x, y, w, h } with positive w, h`, 2);
  }
  if (x + w > dims.width || y + h > dims.height) {
    die(
      `crop (${w}x${h}+${x}+${y}) exceeds image size (${dims.width}x${dims.height}) on ${label}`,
      2,
    );
  }
  return { x, y, w, h };
}

function cmdSheet(opts) {
  checkBin("ffmpeg");
  checkBin("ffprobe");
  const { data, baseDir } = loadManifest(opts.manifest);
  const rows = Array.isArray(data.rows) ? data.rows : [];
  if (rows.length === 0) die("sheet manifest needs at least one entry in 'rows'", 2);

  const panelW = even(Number(data.panelWidth || 800));
  const dividerW = 4;
  const totalW = panelW * 2 + dividerW;
  const headerH = 46;
  const rowHeaderH = 38;
  const fontSpec = findFont(opts.font);
  const outAbs = path.resolve(opts.out);
  fs.mkdirSync(path.dirname(outAbs), { recursive: true });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ui-ba-sheet-"));
  try {
    const tf = (name, text) => {
      const p = path.join(tmpDir, `${name}.txt`);
      fs.writeFileSync(p, String(text), "utf8");
      return p;
    };

    const beforeLblFile = tf("lbl-before", data.beforeLabel || "BEFORE");
    const afterLblFile = tf("lbl-after", data.afterLabel || "AFTER");

    const inputs = [];
    const filters = [
      `color=c=0x2b2a27:s=${panelW}x${headerH}[hb]`,
      `[hb]${drawtextArgs(fontSpec, beforeLblFile, { color: "0xe7e6e2", size: 19, x: 24, y: 14 })}[hb2]`,
      `color=c=0x1f7a4c:s=${panelW}x${headerH}[ha]`,
      `[ha]${drawtextArgs(fontSpec, afterLblFile, { color: "white", size: 19, x: 24, y: 14 })}[ha2]`,
      `[hb2]pad=${panelW + dividerW}:${headerH}:0:0:0x121210[hbd]`,
      `[hbd][ha2]hstack=inputs=2[topbanner]`,
    ];

    const stackLabels = ["[topbanner]"];

    rows.forEach((row, i) => {
      const beforeAbs = resolveInput(row.before, baseDir, `rows[${i}].before`);
      const afterAbs = resolveInput(row.after, baseDir, `rows[${i}].after`);
      const bIdx = i * 2;
      inputs.push("-i", beforeAbs);
      const aIdx = i * 2 + 1;
      inputs.push("-i", afterAbs);

      const bDims = probeMedia(beforeAbs);
      const aDims = probeMedia(afterAbs);
      const bCrop = normalizeCrop(row.beforeCrop || row.crop, bDims, `rows[${i}].before`);
      const aCrop = normalizeCrop(row.afterCrop || row.crop, aDims, `rows[${i}].after`);

      const srcW = bCrop ? bCrop.w : bDims.width;
      const srcH = bCrop ? bCrop.h : bDims.height;
      const panelH = row.height ? even(Number(row.height)) : even((panelW * srcH) / srcW);

      const bChain = [];
      if (bCrop) bChain.push(`crop=${bCrop.w}:${bCrop.h}:${bCrop.x}:${bCrop.y}`);
      bChain.push(`scale=${panelW}:${panelH}:flags=lanczos`);

      const aChain = [];
      if (aCrop) aChain.push(`crop=${aCrop.w}:${aCrop.h}:${aCrop.x}:${aCrop.y}`);
      aChain.push(`scale=${panelW}:${panelH}:flags=lanczos`);

      const titleText = row.title || `${i + 1}. Row ${i + 1}`;
      const rowLblFile = tf(`row-${i}`, titleText);

      filters.push(`[${bIdx}:v]${bChain.join(",")}[r${i}b]`);
      filters.push(`[${aIdx}:v]${aChain.join(",")}[r${i}a]`);
      filters.push(`[r${i}b]pad=${panelW + dividerW}:${panelH}:0:0:0x121210[r${i}bd]`);
      filters.push(
        `[r${i}bd][r${i}a]hstack=inputs=2,pad=${totalW}:${panelH + rowHeaderH}:0:${rowHeaderH}:0xf0efeb,${drawtextArgs(
          fontSpec,
          rowLblFile,
          { color: "0x121210", size: 15, x: 20, y: 11 },
        )}[row${i}]`,
      );
      stackLabels.push(`[row${i}]`);
    });

    filters.push(`${stackLabels.join("")}vstack=inputs=${stackLabels.length}[imgout]`);

    execFileSync(
      "ffmpeg",
      [
        "-y",
        "-v",
        "error",
        ...inputs,
        "-filter_complex",
        filters.join(";"),
        "-map",
        "[imgout]",
        "-frames:v",
        "1",
        outAbs,
      ],
      { stdio: "inherit" },
    );

    const finalDims = probeMedia(outAbs);
    process.stdout.write(`${outAbs}\n`);
    process.stdout.write(`size: ${finalDims.width}x${finalDims.height}, rows: ${rows.length}\n`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function cmdVideo(opts) {
  checkBin("ffmpeg");
  checkBin("ffprobe");
  const { data, baseDir } = loadManifest(opts.manifest);
  const beforeAbs = resolveInput(data.before, baseDir, "before");
  const afterAbs = resolveInput(data.after, baseDir, "after");

  const bInfo = probeMedia(beforeAbs);
  const aInfo = probeMedia(afterAbs);
  const minDur =
    bInfo.duration && aInfo.duration
      ? Math.min(bInfo.duration, aInfo.duration)
      : bInfo.duration || aInfo.duration;
  if (!minDur || minDur <= 0) die("could not determine video duration via ffprobe");

  const panelW = even(Number(data.panelWidth || 800));
  const panelH = data.panelHeight
    ? even(Number(data.panelHeight))
    : even((panelW * bInfo.height) / bInfo.width);
  const dividerW = 4;
  const headerH = 48;
  const totalW = panelW * 2 + dividerW;
  const crf = Number.isFinite(Number(data.crf)) ? String(data.crf) : "19";
  const fontSpec = findFont(opts.font);
  const outAbs = path.resolve(opts.out);
  fs.mkdirSync(path.dirname(outAbs), { recursive: true });

  const rawSegments =
    Array.isArray(data.segments) && data.segments.length > 0
      ? data.segments
      : [{ start: 0, end: minDur, slowmo: 1, caption: data.caption || "" }];

  const segments = rawSegments.map((seg, i) => {
    const start = Number(seg.start ?? 0);
    const end = seg.end !== undefined && seg.end !== null ? Number(seg.end) : minDur;
    const slowmo = Number(seg.slowmo ?? 1);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
      die(`invalid segment[${i}] bounds: start=${start}, end=${end}`, 2);
    }
    if (!Number.isFinite(slowmo) || slowmo <= 0) {
      die(`invalid segment[${i}] slowmo factor: ${slowmo}`, 2);
    }
    return { start, end: Math.min(end, minDur), slowmo, caption: seg.caption || "" };
  });

  const hasCaption = segments.some((s) => s.caption.length > 0);
  const captionH = hasCaption ? 48 : 0;
  const totalH = panelH + headerH + captionH;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ui-ba-video-"));
  try {
    const tf = (name, text) => {
      const p = path.join(tmpDir, `${name}.txt`);
      fs.writeFileSync(p, String(text), "utf8");
      return p;
    };

    const beforeLblFile = tf("lbl-before", data.beforeLabel || "BEFORE");
    const afterLblFile = tf("lbl-after", data.afterLabel || "AFTER");

    const filters = [];
    for (const [streamIdx, prefix] of [
      [0, "a"],
      [1, "b"],
    ]) {
      const baseScale = `[${streamIdx}:v]scale=${panelW}:${panelH}:flags=lanczos`;
      if (segments.length === 1) {
        const s = segments[0];
        const pts = s.slowmo === 1 ? "PTS-STARTPTS" : `${s.slowmo}*(PTS-STARTPTS)`;
        filters.push(`${baseScale},trim=start=${s.start}:end=${s.end},setpts=${pts}[${prefix}v]`);
      } else {
        const splitOut = segments.map((_, i) => `[${prefix}${i}]`).join("");
        filters.push(`${baseScale},split=${segments.length}${splitOut}`);
        const concatIn = [];
        segments.forEach((s, i) => {
          const pts = s.slowmo === 1 ? "PTS-STARTPTS" : `${s.slowmo}*(PTS-STARTPTS)`;
          filters.push(
            `[${prefix}${i}]trim=start=${s.start}:end=${s.end},setpts=${pts}[${prefix}${i}s]`,
          );
          concatIn.push(`[${prefix}${i}s]`);
        });
        filters.push(`${concatIn.join("")}concat=n=${segments.length}:v=1:a=0[${prefix}v]`);
      }
    }

    filters.push(
      `[av]pad=${panelW}:${panelH + headerH}:0:${headerH}:0x2b2a27,${drawtextArgs(
        fontSpec,
        beforeLblFile,
        { color: "0xe7e6e2", size: 20, x: 24, y: 15 },
      )}[al]`,
    );
    filters.push(
      `[bv]pad=${panelW}:${panelH + headerH}:0:${headerH}:0x1f7a4c,${drawtextArgs(
        fontSpec,
        afterLblFile,
        { color: "white", size: 20, x: 24, y: 15 },
      )}[bl]`,
    );
    filters.push(`[al]pad=${panelW + dividerW}:${panelH + headerH}:0:0:0x121210[ald]`);
    filters.push(`[ald][bl]hstack=inputs=2[both]`);

    if (!hasCaption) {
      filters.push(`[both]null[out]`);
    } else {
      let outCursor = 0;
      const capDraws = [];
      segments.forEach((s, i) => {
        const segOutDur = (s.end - s.start) * s.slowmo;
        const t0 = outCursor;
        const t1 = outCursor + segOutDur;
        outCursor = t1;
        if (!s.caption) return;
        const capFile = tf(`cap-${i}`, s.caption);
        const enable =
          i === segments.length - 1
            ? `gte(t\\,${t0.toFixed(3)})`
            : `between(t\\,${t0.toFixed(3)}\\,${t1.toFixed(3)})`;
        capDraws.push(
          drawtextArgs(fontSpec, capFile, {
            color: "white",
            size: 16,
            x: 24,
            y: panelH + headerH + 16,
            enable,
          }),
        );
      });
      filters.push(`[both]pad=${totalW}:${totalH}:0:0:0x121210,${capDraws.join(",")}[out]`);
    }

    execFileSync(
      "ffmpeg",
      [
        "-y",
        "-v",
        "error",
        "-i",
        beforeAbs,
        "-i",
        afterAbs,
        "-filter_complex",
        filters.join(";"),
        "-map",
        "[out]",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-crf",
        crf,
        "-preset",
        "medium",
        "-movflags",
        "+faststart",
        outAbs,
      ],
      { stdio: "inherit" },
    );

    const finalInfo = probeMedia(outAbs);
    process.stdout.write(`${outAbs}\n`);
    process.stdout.write(
      `size: ${finalInfo.width}x${finalInfo.height}, duration: ${(finalInfo.duration || 0).toFixed(2)}s, segments: ${segments.length}\n`,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

const opts = parseArgs(process.argv.slice(2));
if (opts.cmd === "html") cmdHtml(opts);
else if (opts.cmd === "sheet") cmdSheet(opts);
else if (opts.cmd === "video") cmdVideo(opts);
else die(`unknown command '${opts.cmd}' (expected html, sheet, or video)`, 2);
