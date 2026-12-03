# Lockstep video and manifest schemas

Use this reference when recording a dual-build before/after video or writing JSON manifests for `scripts/compare.mjs`.

## Recording two builds in lockstep

Record both builds in the same script run so network throttling, CPU rate, viewport, and scene durations match to the frame. Use Playwright's `recordVideo` at `1280x720` rather than default lower-resolution screencasts so small text stays crisp after side-by-side scaling.

```js
// Run with: playwright-cli -s=ba-rec run-code --filename record-pair.js
async (page) => {
  const browser = page.context().browser();
  const outDir = process.env.OUT_DIR || "./before-after-out";

  async function recordOne(label, url) {
    const ctx = await browser.newContext({
      viewport: { width: 1280, height: 720 },
      recordVideo: { dir: outDir, size: { width: 1280, height: 720 } },
    });
    const p = await ctx.newPage();

    // Block third-party/analytics hosts; inject identical latency when testing cold load.
    await ctx.route("**/*", async (route) => {
      const u = route.request().url();
      if (!u.startsWith(url)) return route.abort();
      if (u.endsWith(".woff2")) await new Promise((r) => setTimeout(r, 140));
      else if (u.endsWith(".js")) await new Promise((r) => setTimeout(r, 280));
      return route.continue();
    });

    const cdp = await ctx.newCDPSession(p);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
    await cdp.send("Network.enable");
    await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });

    // Visible pointer ring so viewers can track hover and click targets.
    await p.addInitScript(() => {
      window.addEventListener("DOMContentLoaded", () => {
        const dot = document.createElement("div");
        dot.style.cssText =
          "position:fixed;top:-40px;left:-40px;width:20px;height:20px;border-radius:50%;" +
          "background:rgba(234,66,32,0.22);border:2.5px solid #ea4220;pointer-events:none;" +
          "z-index:99999;transform:translate(-50%,-50%);";
        document.body.appendChild(dot);
        window.addEventListener("mousemove", (e) => {
          dot.style.left = e.clientX + "px";
          dot.style.top = e.clientY + "px";
        });
      });
    });

    // Scene 1: Cold load (0.0s -> 2.6s)
    await p.goto(`${url}/`, { waitUntil: "commit" });
    await p.waitForTimeout(2600);

    // Restore 1x CPU after cold load so interactive motion runs smoothly.
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });

    // Scene 2: Scroll & observe animation (2.6s -> 6.4s)
    await p.evaluate(() => window.scrollTo({ top: 900, behavior: "instant" }));
    await p.waitForTimeout(3800);

    // Scene 3: Hover & click interaction (6.4s -> end)
    const box = await p.locator("[data-target]").boundingBox();
    if (box) {
      await p.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 18 });
      await p.waitForTimeout(800);
      await p.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    }
    await p.waitForTimeout(2400);

    const vidPath = await p.video().path();
    await ctx.close();
    return { label, vidPath };
  }

  const before = await recordOne("before", "http://127.0.0.1:44170");
  const after = await recordOne("after", "http://127.0.0.1:44171");
  return { before, after };
};
```

Notes:

- Keep scene waits fixed (`waitForTimeout`) rather than waiting on variable network conditions so both halves cross every chapter boundary together.
- Start from `waitUntil: "commit"` on cold-load scenes; `load` or `networkidle` hides the font swap and layout shift you are trying to show.
- Close the browser session (`playwright-cli -s=ba-rec close`) and stop both temporary servers as soon as the `.webm` files are written.

## Manifest schemas for `scripts/compare.mjs`

All relative file paths in a manifest resolve from the manifest file's directory (or CWD when passing `-` on stdin).

### `html` manifest

```json
{
  "title": "Dashboard Polish - Before & After",
  "beforeLabel": "Before · 56c1a53",
  "afterLabel": "After · 2b4c351",
  "metrics": [
    { "label": "Overflow shots (21)", "before": "9", "after": "0" },
    { "label": "WCAG AA fail shots", "before": "20", "after": "0" },
    { "label": "Cold-load CLS", "before": "0.10", "after": "0.00" }
  ],
  "screens": [
    {
      "id": "desktop",
      "label": "Desktop",
      "before": "captures/before/desktop.png",
      "after": "captures/after/desktop.png",
      "viewport": "1440x900 · 0px overflow",
      "lead": "Workspace",
      "summary": "High-contrast chips, single-row tabs, sticky notes.",
      "mobile": false
    },
    {
      "id": "mobile",
      "label": "Mobile (375px)",
      "before": "captures/before/mobile.png",
      "after": "captures/after/mobile.png",
      "viewport": "375x812 · 0px overflow",
      "summary": "Header scrolls inside itself; values stay on one line.",
      "mobile": true
    }
  ],
  "videos": [
    {
      "id": "lockstep",
      "label": "Video (Before vs After)",
      "src": "before-vs-after.mp4",
      "poster": "before-vs-after-sheet.png",
      "viewport": "1604x546 · 17.0s",
      "summary": "Lockstep comparison with 2x cold-load slow-mo."
    }
  ],
  "rounds": {
    "title": "Review council findings per frozen build",
    "subtitle": "3 independent reviewers per round",
    "footnote": "16 commits across 3 rounds",
    "items": [
      { "name": "Baseline", "high": 3, "med": 10, "note": "3H · 10M" },
      { "name": "Round 1", "high": 2, "med": 6, "note": "2H · 6M" },
      { "name": "Final", "high": 0, "med": 0, "note": "0H · 0M" }
    ]
  }
}
```

`metrics`, `videos`, and `rounds` are optional. Pass `--embed` to inline PNG/JPG/WebP captures as data URIs when the HTML must travel as a single file without sibling assets.

### `sheet` manifest

```json
{
  "beforeLabel": "BEFORE (main @ 0ac590e)",
  "afterLabel": "AFTER (polish @ d484318)",
  "panelWidth": 800,
  "rows": [
    {
      "title": "1. HELPDESK (2x ZOOM) - Left: ghosted labels | Right: clean swap",
      "before": "baseline/desktop-business.png",
      "after": "final/desktop-business.png",
      "crop": { "x": 1010, "y": 220, "w": 400, "h": 150 }
    },
    {
      "title": "2. PRIVACY PAGE - Left: floating footer | Right: sticky bottom footer",
      "before": "baseline/desktop-privacy.png",
      "after": "final/desktop-privacy.png"
    }
  ]
}
```

Use `crop` (shared by both sides) by default so framing stays honest. Use `beforeCrop` and `afterCrop` only when a deliberate height change shifted the target region.

### `video` manifest

```json
{
  "before": "before.webm",
  "after": "after.webm",
  "beforeLabel": "BEFORE (main @ 0ac590e)",
  "afterLabel": "AFTER (polish @ d484318)",
  "panelWidth": 800,
  "panelHeight": 450,
  "segments": [
    {
      "start": 0,
      "end": 2.6,
      "slowmo": 2,
      "caption": "1/3 COLD LOAD (2x slow-mo) | Left: CLS jump -> Right: smooth wipe"
    },
    {
      "start": 2.6,
      "end": 6.4,
      "caption": "2/3 WORKSPACE | Left: ghosted labels -> Right: clean sequenced swap"
    },
    {
      "start": 6.4,
      "caption": "3/3 CONTACT & PLANE | Left: borderless -> Right: 3.25:1 borders & lift"
    }
  ]
}
```

`start` and `end` are **source** timestamps in seconds. `scripts/compare.mjs video` applies `slowmo` identically to both streams and calculates the output chapter timings automatically. Omit `end` on the final segment to stop at the shorter recording's duration so neither side freezes early.
