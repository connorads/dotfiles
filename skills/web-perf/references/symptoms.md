# Symptoms -> cause -> fix (the spine)

Diagnose from what the user *sees*. Each leaf: the symptom in plain words, the
cause, the fix, the Web Vital it moves, and how to confirm it was that cause.

## Contents

- Root question + decision tree (below)
- A. Layout moves (CLS): A1 font-swap reflow · A2 unreserved image/iframe box ·
  A3 late-injected content · A4 hydration shift · A5 skeleton-swap shift
- B. Appearance only: B1 FOIT · B2 weight shimmer · B3 FOUC · B4 icon tofu ·
  B5 image pop · B6 theme flip (FART) · B7 JS-gated entrance reveal ·
  B8 FOUCE (undefined custom elements)
- C. Nothing yet: C1 render-blocked blank · C2 late LCP image ·
  C3 LCP is webfont text · C4 consent banner blocks paint / takes LCP
- D. Scroll jank: D1 long-page paint cost

## Root question

**Does layout MOVE, does only APPEARANCE change, or does NOTHING appear yet?**

```text
Root: Does layout MOVE, only APPEARANCE change, or does NOTHING appear yet?

A. LAYOUT MOVES  (measurable shift -> CLS)
   A1  moves when a webfont loads         = metric-mismatch fallback
   A2  moves when an image/iframe loads   = unreserved box
   A3  moves when late content appears    = injected banner/consent/ad/async
   A4  shifts once at hydration           = initial-HTML vs client size mismatch
   A5  shifts when a skeleton is replaced = fallback box != content box

B. ONLY APPEARANCE CHANGES  (no measurable shift)
   B1  text INVISIBLE then appears        = FOIT (font-display:block/auto)
   B2  fallback text restyles to webfont  = FOUT shimmer, un-preloaded weight
   B3  section flashes unstyled then snaps = FOUC, late/async/code-split CSS
   B4  icons render as boxes/tofu, swap   = icon-font load
   B5  image pops to opacity 1            = lazy decode
   B6  theme/active state flips at hydrate = initial-HTML/client state mismatch (FART)
   B7  content waits, then fades/slides in = JS-gated entrance reveal (opacity:0 until JS)
   B8  web components flash, then snap in = FOUCE, custom element not yet upgraded

C. NOTHING APPEARS YET  (blank-then-paint; timing, not shift/restyle)
   C1  long blank then full paint         = render-blocking CSS/JS or huge hydration bundle
   C2  hero/LCP image arrives very late   = late resource discovery
   C3  LCP is display-font TEXT           = the webfont is the LCP dependency
   C4  banner blocks paint / becomes LCP  = consent/CMP script gating or taking LCP

D. JANK DURING SCROLL/INTERACTION  (not first paint)
   D1  stutter scrolling a long page      = heavy paint/large layers
```

The root split maps onto vitals: **A = CLS**, **C = FCP/LCP**, **B/D =
perceived-quality / INP-adjacent** (no vital unless they also shift). B7 is
the exception in B: a reveal gate delays FCP/LCP like C - it lives in B
because the user describes a fade-in, not a blank.

---

## A. Layout moves (CLS)

### A1. Text reflows / jumps when the webfont loads

- **Cause**: no metric-matched `@font-face` fallback, so the fallback face has
  different metrics (x-height, advance width) and the swap resizes the text box.
- **Fix**: add a local fallback `@font-face` with `size-adjust` +
  `ascent-override` + `descent-override` tuned to the real face; reference it
  first in the stack. Generate the values (Fontaine / Capsize) rather than guess -
  see fonts.md.
- **Vital**: CLS.
- **Confirm**: layout-shift probe drops to ~0 across the swap (verify.md #4);
  before/after screenshots at 0ms and post-swap show no text-box resize.

### A2. Layout jumps as an image (or iframe) loads

- **Cause**: unreserved intrinsic box - the element has no width/height/aspect
  until bytes arrive.
- **Fix**: reserve the box. Width/height *attributes* alone now make browsers
  infer `aspect-ratio: auto W/H` and reserve space, even under CSS
  `width:100%; height:auto` - no explicit CSS `aspect-ratio` needed (images.md).
  **That attribute mapping covers `<img>`, `<video>` and `<input type=image>`
  only** - an `<iframe>`/`<embed>`/`<object>` gets no inferred aspect-ratio
  from its attributes, so reserve its box with explicit CSS
  (`aspect-ratio: 16 / 9` or a sized wrapper).
  Note: CSS rotation is a *transform*, so the reserved layout box is the
  *un-rotated* box - reserve for the upright dimensions. `position:absolute`
  decorative images cause no CLS by construction (out of flow).
- **Vital**: CLS.
- **Confirm**: layout-shift probe ~0; the space is occupied before load in the
  Elements panel.

### A3. Layout jumps when late content appears

- **Cause**: content inserted above/within existing flow *after* first paint - a
  cookie/consent banner (shift only; C4 owns one that also gates paint or takes
  LCP), a late-sized ad slot, a notification bar - pushes rendered content down
  (a skeleton that itself swaps to different-sized content is A5).
- **Fix**: reserve space (min-height / aspect-ratio placeholder or a skeleton of
  the final size), OR render out of flow (`position:fixed/absolute` overlay).
  Never insert content above existing content except in response to a user
  interaction. **The 500ms rule**: shifts within 500ms of a user input carry
  `hadRecentInput` and are excluded from CLS - so a *click*-triggered banner is
  "free", a *load/timer*-triggered one is penalised. For ads/embeds reserve the
  most-likely size.
- **Vital**: CLS.
- **Confirm**: DevTools Layout Shift regions / the probe - the shift fires exactly
  when the banner mounts.
- **Related (scrollbar reflow)**: content crossing viewport height mid-load makes
  a vertical scrollbar appear, reflowing layout horizontally - but only with
  classic (always-present) scrollbars (Windows/Linux), not the overlay scrollbars
  default on macOS/mobile, so don't chase it on a macOS-only repro. Reserve the
  gutter with `scrollbar-gutter: stable` on `:root`/the scroll container.
- **Related (which leaf owns the case)**: a consent banner that *also* blocks
  first paint or takes the LCP element is C4 - the shift is only half of it. An
  async skeleton replaced by different-sized content is A5.
- Ref: <https://web.dev/articles/optimize-cls>

### A4. Layout shifts once at hydration

- The CLS instance of the state mismatch below (B6) - when the initial markup's
  default and the client's real state differ *in size*. Same cause and fixes as B6;
  it just also moves layout. See B6.
- **Needs client JS reconciling state against the initial HTML - not SSR.** A4
  and B6 occur whenever client JS reconciles client-only state against initial
  markup, whether that markup was server-rendered or fixed at build: a fully
  static page whose theme `<script>` reads localStorage flashes identically.
  The static-vs-SSR axis picks the verify tier (static-vs-ssr.md), not whether
  this class can occur - what rules it out is the *absence* of reconciling JS.

### A5. Layout jumps when a skeleton is replaced by real content

- **Cause**: the Suspense / `loading` fallback and the resolved content have
  different boxes, and the fallback's box is the layout reservation -
  static-vs-ssr.md's "Fallback dimensions are the CLS control" owns the
  mechanism and the swap timing.
- **Fix**: static-vs-ssr.md - size the skeleton to the content it stands in
  for, or reserve the slot around the boundary. Stack-specific holds change
  *when* the swap lands: TanStack's `pendingMs`/`pendingMinMs` keep a pending
  component up for a minimum once it has rendered (tanstack.md); on Next,
  `dynamic`'s `loading` option decides whether a skeleton is in the HTML at
  all (next.md), and `loading.tsx` is the route-level fallback
  (static-vs-ssr.md's boundary-placement section).
- **Vital**: CLS; also LCP when the LCP element sits inside the boundary - it
  cannot paint until the swap runs (static-vs-ssr.md).
- **Confirm**: DevTools Performance, Layout shifts track - the shift is a
  purple diamond in a cluster timed at the swap; hover to highlight the moved
  element, click for its timings and score. Two panel readings to expect, so
  you do not mis-attribute it. The swapped-in subtree is not itself the shift
  (inserting an element or changing its size only counts once other visible
  elements move), so attribution names a **neighbour below the boundary** with
  `previousRect` above `currentRect` - and any source whose node is detached
  by the time you read the entry reports `node === null`. And no culprit is
  suggested: the "Layout shift culprits" insight covers unsized images,
  injected iframes, unoptimised animations and web fonts, not placeholder
  swaps. web-vitals' `largestShiftTarget` is document-order-first, not
  largest-area-first, so it will not name the boundary either.
- **Time the swap rather than guess it**: watch the boundary comment go
  `<!--$?-->` -> `<!--$~-->` -> `<!--$-->` with a MutationObserver, or
  timestamp the swap calls by installing a setter *before* the stream arrives
  (`Object.defineProperty(window, '$RC', { set(fn) {...} })` - React assigns
  the global, so a plain pre-assignment is clobbered), and match against the
  layout-shift entry's `startTime` (static-vs-ssr.md names the markers and the
  reveal's timing fingerprint; verify.md #4 owns the probe). A3's 500ms rule
  decides whether the shift counts at all - on a *same-document* route change:
  a swap landing within 500ms of the click is excluded from CLS, the same swap
  at 600ms counts in full. A cross-document navigation starts a new document
  with no recent input, so its swaps always count.
- Ref: <https://web.dev/articles/cls>,
  <https://developer.mozilla.org/en-US/docs/Web/API/LayoutShiftAttribution>,
  <https://developer.chrome.com/docs/performance/insights/cls-culprit>

---

## B. Only appearance changes (no shift)

**Gate before the font branches (B1/B2/B4): confirm a webfont is actually
loaded.** Check for an `@font-face` (own CSS or @fontsource import) or a CDN
stylesheet `<link>`. Three cheap outcomes short-circuit the whole branch:

- **No webfont at all** (pure system-font stack): there is no font jank to
  chase - and no reason to add a webfont to "fix" anything (fonts.md).
- **Family named but never delivered**: a `font-family` in CSS or a Tailwind
  v4 `@theme` `--font-*` token whose face is never loaded renders the fallback
  permanently and silently - **no swap event ever fires**, so it presents as
  "the font looks wrong", not a flash. It is a dead token or missing delivery:
  deliver the face (self-host per fonts.md) or remove the token. Registering
  the token is not loading the font (framework-automation.md).
- **Delivered but refused**: the face is declared and requested, and the
  browser rejects the load - a cross-origin response missing
  `Access-Control-Allow-Origin` (fonts.md, the server-side twin of the
  crossorigin rule) or a CSP `font-src`/`style-src` block (hosted-fonts.md).
  Same permanent-fallback presentation, but the console names it; note
  `document.fonts.ready` still resolves, so a JS gate reads as success.

### B1. Text is invisible, then appears (FOIT)

- **Cause**: `font-display: block` (or default/`auto`, which behaves block-like)
  holds text invisible for the block period (~3s) waiting for a slow or
  un-preloaded font.
- **Fix**: `font-display: swap` (or `optional` for body text) so the fallback
  paints immediately, AND preload the woff2 so the block period never elapses.
  (B2 assumes `swap` is already in effect - if text is *invisible* rather than
  *restyling*, you are here, not B2.) With hosted Google Fonts, `font-display`
  comes from the css2 URL's `display=` param and defaults to `auto`
  (block-like) - `&display=swap` must be requested; see hosted-fonts.md.
- **Vital**: FCP/LCP (invisible text delays contentful paint); + CLS if the
  fallback is metric-mismatched (A1).
- **Confirm**: cold-cache Slow-3G - text is blank then appears; switching to
  `swap` paints immediately in the fallback face.
- Ref: <https://developer.mozilla.org/en-US/docs/Web/CSS/@font-face/font-display>,
  <https://web.dev/articles/font-best-practices>

### B2. Faint weight "shimmer" on some text but not the text next to it

- **Cause**: font-swap (FOUT) on an un-preloaded *weight*. With Tailwind,
  `font-medium` = 500 and `font-semibold` = 600 (stable v3->v4); if only 400 is
  preloaded, 500/600 first paint in the fallback face and swap when their woff2
  arrives. The 400 text beside them does not shimmer - that asymmetry is the tell.
  With metric-matched fallbacks in place the swap moves no layout, so it reads
  purely as a shimmer rather than a shift (same fix either way).
- **Fix**: preload the *exact* weights rendered above the fold, per weight (see
  fonts.md). Not "preload the font" - fonts are per-weight files. If the fonts
  come from a hosted CDN (Google Fonts), the woff2 URLs are not reliably
  preloadable - preconnect + `display=` are the levers, or self-host; see
  hosted-fonts.md.
- **Vital**: none directly (no layout move); a perceived-quality defect.
- **Confirm**: DevTools Network, throttle + disable cache; the shimmering run of
  text corresponds to a woff2 that is *not* in the preload list / arrives late.
  Toggling the preload changes the shimmer but never the layout.

### B3. A section flashes unstyled then snaps into place (FOUC)

- **Cause**: content renders before its stylesheet applies - CSS loaded
  non-render-blocking (preload+onload swap, media hack, JS-injected `<style>`), or a
  route/component CSS chunk arriving after its markup. A render-blocking
  `<link rel=stylesheet>` in `<head>` does NOT flash - it blocks first paint (that
  is C1, not B3). A related discovery bug: `@import url(...)` *inside* a
  stylesheet is invisible to the preload scanner and serialises an extra hop
  (fetch + parse the CSS before the import is even requested) - common with
  hosted Google Fonts (hosted-fonts.md).
- **Fix**: keep critical/above-the-fold CSS render-blocking or inlined in `<head>`;
  defer only genuinely non-critical CSS - inlining the critical set and
  async-loading the rest is one change, and deferring without inlining is this
  symptom (critical-css.md owns the ladder and the async patterns); ensure code-split route CSS is *linked*,
  not lazily injected after mount; replace `@import` chains with parallel
  `<link>` tags (or self-host the fonts).
- **Vital**: none directly (unless a metric-mismatched restyle adds CLS).
- **Confirm**: cold-cache + throttle - the unstyled frame appears before the CSS
  request completes.
- Ref: <https://web.dev/articles/defer-non-critical-css>

### B4. Icons render as boxes/tofu, then swap to real glyphs

- **Cause**: icon fonts map glyphs onto codepoints; during the block/swap period
  (or on a 404) the browser shows the fallback glyph - boxes/tofu or random
  letters - then swaps. Same FOIT/FOUT mechanism, more visible because the fallback
  is meaningless.
- **Fix**: prefer an inline SVG `<symbol>` sprite
  (`<svg><use href="#id"></use></svg>`) - ships as markup, no font resource to fail
  or swap, present at first paint, carries native `<title>`/`<desc>` a11y. If a font
  must stay, preload the woff2 + `font-display: block` (accept brief invisibility
  over a wrong-glyph swap).
- **Vital**: perceived-quality; can nudge LCP if an icon is the LCP element.
- **Confirm**: cold-cache + block the icon-font request in DevTools - font icons
  become tofu; an SVG sprite renders unchanged.
- Ref: <https://css-tricks.com/svg-sprites-use-better-icon-fonts/>

### B5. Image "pops" to full opacity, but nothing shifts

- **Cause**: a `loading="lazy"` `<img>` (often `position:absolute`, so no CLS)
  snaps straight to opacity 1 the instant its bytes decode - a one-by-one pop.
  The lazy attribute is often not hand-written: framework image components
  default lazy (astro:assets `<Image>` emits `loading="lazy"` unless told
  otherwise), so above-the-fold framework images are lazy unless you opted out.
- **Fix (above the fold)**: `loading="eager"` starts the fetch immediately instead
  of the deferred lazy decode - **this** is the anti-pop lever, not `decoding`.
  `decoding="async"` is still right for decorative art, but only because it does
  NOT hold up text paint - it does not sync decode to first paint (images.md). If
  you animate an entrance: a CSS mount animation fires at element *load* regardless
  of decode, so a lazy image would finish fading before it exists - eager is what
  makes the entrance line up with a real image (images.md).
- **Vital**: none (no shift); perceived-quality; can hurt LCP if it *is* the LCP
  element.
- **Confirm**: throttle to Slow-3G; images arrive together instead of popping in
  sequence; layout-shift probe stays ~0.

### B6. A theme / highlighted / active state flips once at hydration (FART)

- **Cause**: the initial HTML and the client's real state disagree. The initial
  markup - server-rendered *or* fixed at build - can't know client-only state
  (localStorage, `prefers-color-scheme`, `navigator.languages`), so it ships a
  default; client JS reads the real value and flips theme/colour/highlight
  once. Reading it in a post-mount effect (React `useEffect` or any
  framework's equivalent) makes it WORSE (guaranteed post-paint flash).
  **Not SSR-only**: a fully static page with a localStorage theme `<script>`
  flashes identically - what the class needs is client JS reconciling state
  against the initial HTML, not a server. Only the *absence* of that
  reconciling JS rules it out (static-vs-ssr.md).
- **Fix**, in order: (1) make the value server-knowable - store the preference in a
  **cookie** so the server renders the correct state (any cookie-based preference -
  theme, locale - has no mismatch); (2) if it must live in localStorage, inject a
  tiny **synchronous** blocking `<script>` in `<head>` that sets the class/attribute
  on `<html>` before paint, add `suppressHydrationWarning` on `<html>` (escape
  hatch, one level deep), and disable CSS transitions during the initial apply to
  avoid a secondary animated flash; (3) gate the reading UI behind a mounted flag /
  render client-only. Not a font/image fix.
- **Vital**: perceived / INP-adjacent; CLS only if the two states differ in size
  (that is A4).
- **Confirm**: cold-cache with a non-default stored theme/locale - correct state in
  the first painted frame (blocking script) or first server frame (cookie); force
  server != client to reproduce the single flip.
- Ref: <https://react.dev/reference/react-dom/components/common> (suppressHydrationWarning),
  <https://github.com/pacocoursey/next-themes#readme> (canonical anti-flash pattern)

### B7. Above-the-fold content sits invisible, then fades/slides in (JS-gated reveal)

- **Cause**: entrance-animation CSS ships the content hidden *unconditionally*
  (`.reveal { opacity: 0 }`, `[data-reveal] { opacity: 0 }`) and client JS -
  an IntersectionObserver or mount effect - adds the revealed class. The
  markup is in the initial HTML, but nothing paints until JS runs: on a slow
  load the page is blank exactly where the content should be, with no-JS it
  never appears, and when the gated element is the LCP element the LCP
  timestamp moves to the reveal - opacity-0 content is excluded from LCP as
  non-contentful, so the fade-in *is* the metric regression.
- **The load-event amplifier (B7 x lazy images x `load`)**: when the hidden
  wrapper covers the whole page, `loading="lazy"` is defeated - Chromium
  cannot intersection-test images inside a hidden layout, so it fetches ALL
  of them immediately - and those fetches hold window `load` open. A reveal
  that runs at `load` (directly, or via a framework event that fires there -
  see framework-automation.md on Astro's `astro:page-load`) is therefore
  gated on every image byte on the page: a page with 15MB of lazy gallery
  images measured ~45s to first paint at Fast-3G and never painted at
  Slow-3G. The three parts look independent in source review; the compound
  only shows up under a throttled probe (verify.md).
- **Fix**: invert the default - content starts visible, the animation is an
  enhancement layered on top. Options: gate the hidden state behind a `.js`
  class set by an inline head script (no-JS never hides anything); use
  `@starting-style` for pure-CSS entrances that cannot strand content hidden;
  animate transform only (opacity stays 1). Never let the entrance be the
  mechanism that makes the LCP element appear - exclude it from reveal
  animations entirely. And if `prefers-reduced-motion` is the only path that
  shows content un-hidden, the default is inverted - fix that first.
- **Sequence font fixes WITH the un-gating**: a reveal gate *masks* font
  jank - fonts load while everything is hidden, so FOIT/shimmer/swap-CLS
  (B1/B2/A1) read as clean and CLS probes report 0. Un-gating exposes them
  all at once on visible text. Audit the font pipeline (fonts.md /
  hosted-fonts.md) as part of the same change, not as a later follow-up -
  and if the reveal's init measures text (line-splitting, marquee widths),
  see fonts.md's `document.fonts.ready` gotcha before wiring the new gate.
- **Vital**: FCP/LCP (the reveal delays the paint the metric records); no
  shift if only opacity/transform animate.
- **Confirm**: disable JavaScript (DevTools command menu) - gated content must
  still appear; cold-cache Slow-3G - text paints in the first frames rather
  than fading in after the bundle; the LCP timestamp sits at first paint, not
  at the reveal (verify.md).
- Distinct from B5 (image decode pop: the *bytes* are late) and C1 (nothing
  on the page paints: the critical path is blocked) - here bytes and layout
  are ready and CSS is deliberately hiding them.
- Ref: <https://web.dev/articles/lcp> (opacity-0 excluded as non-contentful),
  <https://developer.mozilla.org/en-US/docs/Web/CSS/@starting-style>

### B8. Custom elements render bare, then snap into shape (FOUCE)

- **Cause**: FOUCE - flash of undefined custom elements (rhymes with
  "spouse"). The markup is in the document but `customElements.define()` has
  not run, so the element is never upgraded and nothing styles or sizes it. A
  hyphenated (valid) custom-element name gets the `HTMLElement` interface, not
  `HTMLUnknownElement` - the spec picks that so a later upgrade is a linear
  prototype transition - and no UA stylesheet rule matches the name, so
  `display` keeps its initial value `inline`. The un-upgraded element is an
  inline box sized only by its unstyled light-DOM content, collapsed when it
  has none. Not B3: the stylesheet applied, the *definition* is missing. Under
  Turbo/Hotwire the flash recurs on every soft navigation, because new page
  content renders before registration.
- **Fix**: gate on `:defined` - `:not(:defined) { visibility: hidden }`
  (Baseline widely available since Jan 2020). `visibility`, not
  `display: none`: a hidden box still affects layout as normal, whereas
  `display: none` removes the box and its reappearance at upgrade
  re-introduces the shift the hiding exists to avoid. This *reduces* the shift
  rather than eliminating it - an un-upgraded inline element has no intrinsic
  size - so reserve the box as well (A2's rule, applied to the element).
  Elements can then appear one by one; the escape hatch when they must arrive
  together is a JS gate -
  `Promise.allSettled([customElements.whenDefined(...), ...])` raced against a
  timeout, then reveal (`allSettled`, so one element failing to load does not
  strand the rest).
- **The gate must time out, or the failure is silent and permanent**: if the
  definition script never arrives - 404, CSP block, bundle error - a gate with
  no timeout hides the content for good and no event fires to say so. Both
  first-party implementations hand-roll a 2s timeout for exactly that reason
  (a `Promise.race` in the published pattern, the `wa-cloak` autoloader in Web
  Awesome). It is the dead `--font-*` token from this branch's gate in another
  guise - declared, never delivered, no swap event ever fires. There is no
  `font-display` equivalent to lean on, and `blocking="render"` on the
  definition script is not one either: its block ends at an
  implementation-defined timeout, and a failed script unblocks rendering
  before `error` fires - so a missing definition returns the FOUCE rather
  than holding a blank page (critical-css.md owns that lever).
- **Vital**: none directly (appearance only) - but hidden content does not
  paint, so a gate covering the LCP element moves the LCP to the upgrade,
  which is B7's mechanism in another guise.
- **Confirm**: `customElements.get('my-el')` returns `undefined` before the
  definition bundle runs, and `customElements.whenDefined('my-el')` resolves
  at the moment the snap happens; grep the CSS for `:defined` - its absence is
  the tell that nothing gates. Block the definition script in DevTools: the
  elements stay bare permanently, and a JS gate without a timeout leaves a
  blank page.
- Ref: <https://www.abeautifulsite.net/posts/flash-of-undefined-custom-elements/>,
  <https://www.abeautifulsite.net/posts/revisiting-fouce/>,
  <https://webawesome.com/docs/utilities/fouce/>,
  <https://developer.mozilla.org/en-US/docs/Web/CSS/:defined>,
  <https://developer.mozilla.org/en-US/docs/Web/CSS/visibility>

---

## C. Nothing appears yet (blank-then-paint)

**First cut for a "slow LCP" complaint: which of LCP's four phases dominates?**
Read the DevTools Performance LCP-phase breakdown. LCP = TTFB + resource load
delay + resource load duration + element render delay; a healthy split is
roughly 40% / <10% / 40% / <10%. Route by the outlier: an outsized *load delay*
= late discovery (C2); *load duration* = the image/font bytes themselves
(images.md / fonts.md); *render delay* = font or reveal gating (C3 / B7); TTFB
is server-side and out of this skill's scope. Ref:
<https://web.dev/articles/optimize-lcp>.

### C1. Long blank screen, then a full paint (slow FCP)

- **Cause**: nothing paints until the critical path clears - a render-blocking
  CSS/JS in `<head>` without defer/async, or a large client JS/hydration bundle that
  must download+parse+execute. An `@import url(...)` inside a render-blocking
  stylesheet stretches the blank period further: the imported CSS (e.g. a hosted
  Google Fonts URL) is preload-scanner-opaque and only requested after the outer
  CSS is fetched and parsed (hosted-fonts.md).
- **Fix**: ship SSR HTML so first paint does not wait for JS; make scripts
  defer/async (module scripts are deferred by default); inline critical CSS + defer
  the rest (critical-css.md); code-split so the initial bundle is small; keep the head lean. This is
  the counterpart to B3: render-blocking = blank screen (C1); deferred = unstyled
  flash (B3). **Client-only SPA (no SSR available)**: inline a critical
  app-shell/skeleton into `index.html` itself - static markup + a few lines of
  CSS sized like the real UI - so the blank period is bridged while the bundle
  downloads; the app replaces it on mount. **Astro knob for the
  no-render-blocking-stylesheet posture**: `build.inlineStylesheets` defaults
  to `'auto'` (inline only under ~4KB), so a small site whose CSS tops that
  quietly ships a blocking `<link>` - set `'always'` to inline it.
- **Vital**: FCP (target <=1.8s) + INP (hydration cost). (FCP is a Web Vital but not
  a *Core* Web Vital.)
- **Confirm**: Lighthouse's `render-blocking-insight` audit (13+; formerly
  "Eliminate render-blocking resources"); Coverage tab shows unused CSS/JS; the
  cold-cache trace's blank period ends only after the blocking resource finishes.
- **Related (blank only on a stale tab or right after a deploy)**: a cached
  document whose hashed chunks a redeploy removed is version skew, not
  render-blocking - static-vs-ssr.md's version-skew section.
- Ref: <https://web.dev/first-contentful-paint/>,
  <https://developer.chrome.com/docs/lighthouse/performance/render-blocking-resources>

### C2. The hero / LCP image arrives very late (slow LCP)

- **Cause**: the preload scanner can only request an image it sees early in raw
  HTML; if the hero is a CSS `background-image`, is JS/client-injected, hides its
  src behind a lazy-load lib, or carries `loading="lazy"`, the bytes are requested
  late. Framework image components are a common silent source of that lazy
  attribute: astro:assets `<Image>` defaults to `loading="lazy"`, so a
  full-viewport hero built with it is lazy unless you opted out.
- **Fix** (web.dev order): NEVER lazy-load the LCP image; put `fetchpriority="high"`
  on a normal discoverable `<img src>` with width/height (not JS-injected); on
  Astro's `<Image>`, the `priority` prop (5.10+) sets `loading="eager"` +
  `decoding="sync"` + `fetchpriority="high"` in one flag - use it on the one
  LCP image; for a CSS-background LCP, preload it
  (`<link rel=preload as=image fetchpriority=high type=image/webp>`); remove
  render-blocking CSS/JS.
- **Vital**: LCP.
- **Confirm**: Network cold-cache - the LCP request starts near the waterfall start;
  Lighthouse's `lcp-discovery-insight` audit clears (13+ folds the old "LCP
  image was lazily loaded" / "Preload LCP image" audits into it).
- Ref: <https://web.dev/articles/optimize-lcp>

### C3. The LCP element is webfont TEXT that paints late (or in the wrong face)

- **Cause**: on text-first pages (minimal sites, landing pages with a
  display-font wordmark or hero heading, no hero image) the LCP element is a
  text node, so the webfont IS the LCP dependency. With block-ish
  `font-display` the text - and the LCP paint - waits on the font; with
  `swap`, LCP paints in the fallback but the branding moment is the swap.
  Image levers (fetchpriority, srcset, preload-as-image) are N/A here - do
  not hunt for a hero image.
- **Fix**: fonts.md end to end, for the *exact face the LCP text renders*:
  preload that weight/style file (crossorigin, exact-file match),
  metric-matched fallback, `font-display: swap` (the default verdict). Narrow
  exception for a short brand wordmark where the fallback face is an
  unacceptable brand flash: `block`/`optional` trades a brief invisible run
  for never painting the wrong face - bounded to that one element's face;
  body text stays `swap` (fonts.md). A giant emoji/system-glyph hero is also
  text-LCP: it renders from the system colour font, so there is nothing to
  preload - cross-platform rendering variance is the only lever.
- **Vital**: LCP/FCP (+ CLS if the fallback is metric-mismatched - that is A1).
- **Confirm**: the DevTools Performance LCP marker names the text node (not an
  image); cold-cache Slow-3G with the face preloaded paints the fallback (or
  a brief blank under `block`) then swaps with no shift; the LCP timestamp
  sits at first paint, not at `fonts.ready`.
- Ref: <https://web.dev/articles/optimize-lcp>,
  <https://web.dev/articles/font-best-practices>

### C4. A consent banner blocks first paint, or becomes the LCP element

- **Cause**: one script, two independent mechanisms. (1) A CMP script in
  `<head>` without `async` is render-blocking, so no page content becomes
  visible until the banner code has loaded - C1's mechanism in third-party
  code. (2) The banner is large and arrives late, so it *becomes* the LCP
  element and LCP tracks the banner's appearance time rather than the
  content's. Two bounds on how often (2) bites. Google's guidance takes the
  weak form: most notices are small and typically do not contain the LCP
  element, but it happens, particularly on mobile. The peer-reviewed emulation
  takes the strong form: with banners sized from 20% of the viewport (header)
  to the full viewport (interstitial), the banner is always the largest
  element, so LCP equals banner appearance time. The measured real-world case
  sits at the strong end - DebugBear found a OneTrust policy-text block
  slightly larger than the main content image, taking LCP from 1.43s to 3.61s.
- **Inline insertion vs true overlay**: inserted into the flow, the banner
  pushes rendered content down - that is A3, and A3's reservation rule
  applies; the emulation measured a header banner at CLS 0.05 appearing at
  half the page-load time and 0.21 at page-load time, later insertion
  displacing more already-visible content. A modal or interstitial overlay
  measures CLS 0, but it still takes LCP attribution, so fixing the shift does
  not fix the metric.
- **Fix**: load the CMP script `async`, and directly in the document's HTML
  rather than injected by a tag manager; preconnect/preload its origin
  (resource-hints.md); prefer an overlay to in-flow insertion; pre-set the
  consent cookie in synthetic runs so a lab measurement reports the page
  rather than the banner. **Deferring the notice is not the agent's call**:
  consent UX is set by legislation that varies by geography, so treat the
  banner's existence, timing and copy as a constraint and optimise delivery
  inside it. Do not chase the banner's own vitals as the goal either - with
  banners present, the study found page load time the metric that moved
  subjective quality while neither LCP nor CLS did, and the banners added
  ~2.9s mean / 3.1s median to the first content interaction.
- **Vital**: LCP (attribution and timing); FCP where the script is
  render-blocking; CLS only for in-flow insertion (A3).
- **Confirm**: the DevTools Performance LCP marker names a node inside the
  banner; re-run with the consent cookie pre-set and the LCP element reverts
  to real content; on the cold-cache waterfall the page's paint sits after the
  CMP request completes. Distinct from A3 (which owns the shift alone) and C1
  (first-party render-blocking).
- Ref: <https://web.dev/articles/cookie-notice-best-practices>,
  <https://www.debugbear.com/blog/cookie-consent-banner-performance>,
  <https://doi.org/10.1007/s41233-023-00058-3> (Wehner et al., "Do you agree?",
  Quality and User Experience 8:5, 2023)

---

## D. Jank during scroll / interaction

### D1. Stutter when scrolling a long page

- **Cause**: long pages lay out+paint large off-screen content on load and during
  scroll; big/expensive layers jank.
- **Fix**: `content-visibility: auto` on repeated below-the-fold sections skips
  their layout+paint until near the viewport; MUST pair with `contain-intrinsic-size`
  (e.g. `auto 500px`) or the scrollbar jumps and content shifts (adds CLS). Keeps
  content in the DOM/a11y tree and find-in-page working (unlike `display:none`).
  Prefer transform/opacity (composited) animations over layout-triggering ones
  (cross-ref `improve-animations`, `performance` mode).
- **Vital**: not a direct first-paint vital - improves render/main-thread cost
  (helps INP); a wrong intrinsic size ADDS CLS.
- **Confirm**: DevTools Performance - record a scroll; long paint/layout tasks
  shrink; no new layout-shift entries when sections materialise.
- Ref: <https://developer.mozilla.org/en-US/docs/Web/CSS/content-visibility>,
  <https://web.dev/articles/content-visibility>
