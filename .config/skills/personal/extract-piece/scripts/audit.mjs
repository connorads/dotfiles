#!/usr/bin/env node
// Full-scroll site & component inventory scanner (zero dependencies, Chrome CDP).
// Scrolls top-to-bottom, dismisses common cookie banners, captures bounded section
// screenshots to --out (and optional full-page WebP to --full), and prints a
// structured JSON audit to stdout.

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

function findChrome() {
  if (process.env.CHROME_PATH && existsSync(process.env.CHROME_PATH)) return process.env.CHROME_PATH
  const candidates = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ]
  for (const c of candidates) {
    if (existsSync(c)) return c
  }
  throw new Error('No Chrome/Chromium binary found. Install Chrome or set CHROME_PATH.')
}

function parseArgs(argv) {
  let url = ''
  let outDir = ''
  let fullPath = ''
  let maxShots = 8
  let clickSelector = ''
  let waitMs = 1200
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--out') outDir = argv[++i]
    else if (a === '--full') fullPath = argv[++i]
    else if (a === '--max-shots') maxShots = Math.max(1, Math.min(20, Number(argv[++i]) || 8))
    else if (a === '--click') clickSelector = argv[++i]
    else if (a === '--wait') waitMs = Math.max(200, Number(argv[++i]) || 1200)
    else if (!a.startsWith('-') && !url) url = a
  }
  if (!url) {
    console.error(
      'Usage: audit.mjs <url> [--out <dir>] [--full <path>] [--max-shots 8] [--click <selector>] [--wait 1200]',
    )
    process.exit(2)
  }
  return { url, outDir, fullPath, maxShots, clickSelector, waitMs }
}

function launchCdp() {
  const chrome = findChrome()
  const profile = mkdtempSync(join(tmpdir(), 'piece-audit-'))
  const proc = spawn(
    chrome,
    [
      '--headless=new',
      `--user-data-dir=${profile}`,
      '--remote-debugging-pipe',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-sync',
      '--mute-audio',
      '--use-mock-keychain',
      '--password-store=basic',
      '--enable-unsafe-webgpu',
      '--window-size=1440,900',
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] },
  )
  const input = proc.stdio[3]
  const output = proc.stdio[4]
  let seq = 0
  let buf = Buffer.alloc(0)
  const pending = new Map()
  const listeners = new Map()

  output.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk])
    let n
    while ((n = buf.indexOf(0)) !== -1) {
      const m = JSON.parse(buf.subarray(0, n).toString('utf8'))
      buf = buf.subarray(n + 1)
      if (m.id) {
        const p = pending.get(m.id)
        if (p) {
          pending.delete(m.id)
          if (m.error) p.reject(new Error(m.error.message))
          else p.resolve(m.result)
        }
      } else if (m.method) {
        for (const fn of listeners.get(`${m.sessionId || ''}:${m.method}`) || []) fn(m.params)
      }
    }
  })

  const send = (method, params = {}, sid) =>
    new Promise((resolve, reject) => {
      const id = ++seq
      pending.set(id, { resolve, reject })
      input.write(JSON.stringify(sid ? { id, method, params, sessionId: sid } : { id, method, params }) + '\0')
    })

  const on = (method, fn, sid = '') => {
    const k = `${sid}:${method}`
    const arr = listeners.get(k) || []
    arr.push(fn)
    listeners.set(k, arr)
    return () => {
      const i = arr.indexOf(fn)
      if (i >= 0) arr.splice(i, 1)
    }
  }

  const close = async () => {
    try { await send('Browser.close') } catch {}
    try { proc.kill('SIGKILL') } catch {}
    try { rmSync(profile, { recursive: true, force: true }) } catch {}
  }

  return { send, on, close }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function evalJs(cdp, sid, expression) {
  const res = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sid)
  if (res.exceptionDetails) throw new Error(res.exceptionDetails.text || 'evaluate failed')
  return res.result?.value
}

async function captureFullScreenshot(cdp, sid, fullPath, height) {
  if (!fullPath) return null
  mkdirSync(dirname(fullPath), { recursive: true })
  await sleep(250)
  const clipH = Math.min(height, 14000)
  const { data } = await cdp.send(
    'Page.captureScreenshot',
    {
      format: 'webp',
      quality: 80,
      captureBeyondViewport: true,
      clip: { x: 0, y: 0, width: 1440, height: clipH, scale: 1 },
    },
    sid,
  )
  const buf = Buffer.from(data, 'base64')
  writeFileSync(fullPath, buf)
  return { path: fullPath, width: 1440, height: clipH, kb: +(buf.length / 1024).toFixed(1) }
}

async function main() {
  const { url, outDir, fullPath, maxShots, clickSelector, waitMs } = parseArgs(process.argv.slice(2))
  const cdp = launchCdp()
  try {
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' })
    const { sessionId: sid } = await cdp.send('Target.attachToTarget', { targetId, flatten: true })
    await cdp.send('Page.enable', {}, sid)
    await cdp.send('Runtime.enable', {}, sid)
    await cdp.send('Network.enable', {}, sid)
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    }, sid)

    const reqs = new Map()
    cdp.on('Network.responseReceived', (p) => {
      reqs.set(p.requestId, {
        url: p.response.url,
        status: p.response.status,
        mime: p.response.mimeType || '',
        len: 0,
      })
    }, sid)
    cdp.on('Network.loadingFinished', (p) => {
      const r = reqs.get(p.requestId)
      if (r) r.len = p.encodedDataLength || 0
    }, sid)

    let loaded = false
    const offLoad = cdp.on('Page.loadEventFired', () => { loaded = true }, sid)
    await cdp.send('Page.navigate', { url }, sid)
    const deadline = Date.now() + 25000
    while (!loaded && Date.now() < deadline) await sleep(50)
    offLoad()
    await sleep(waitMs)

    // Dismiss common cookie/consent banners before capturing
    await evalJs(cdp, sid, `(() => {
      const labels = /^(decline|reject|accept|got it|dismiss|close)$/i
      for (const b of document.querySelectorAll('button, [role="button"]')) {
        const t = (b.innerText || '').trim()
        const box = b.closest('[class*="cookie" i], [id*="cookie" i], [class*="consent" i], [role="dialog"]')
        if (box && labels.test(t)) { b.click(); break }
      }
    })()`)

    if (clickSelector) {
      await evalJs(cdp, sid, `document.querySelector(${JSON.stringify(clickSelector)})?.click()`)
      await sleep(waitMs)
    }

    const finalUrl = await evalJs(cdp, sid, 'location.href')
    const origin = new URL(finalUrl).origin

    // Scroll top-to-bottom to trigger lazy sections and measure real height
    const metrics = await evalJs(cdp, sid, `(async () => {
      const h = document.documentElement.scrollHeight
      for (let y = 0; y < h; y += 900) {
        window.scrollTo(0, y)
        await new Promise((r) => setTimeout(r, 140))
      }
      window.scrollTo(0, 0)
      await new Promise((r) => setTimeout(r, 150))
      const finalH = document.documentElement.scrollHeight
      const headings = [...document.querySelectorAll('h1, h2, h3')]
        .map((el) => ({
          tag: el.tagName,
          y: Math.round(el.getBoundingClientRect().top + window.scrollY),
          text: (el.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 90),
        }))
        .filter((x) => x.text)
      const largeSvgs = [...document.querySelectorAll('svg')].filter((s) => {
        const r = s.getBoundingClientRect()
        return r.width >= 80 || r.height >= 80
      }).length
      const sticky = [...document.querySelectorAll('*')].filter((e) => getComputedStyle(e).position === 'sticky').length
      const framework = document.querySelector('#__next')
        ? 'Next.js'
        : document.querySelector('#root')
          ? 'React/Vite'
          : document.querySelector('[data-astro-cid]')
            ? 'Astro'
            : document.querySelector('meta[name="generator"]')?.content || 'custom/static'
      return {
        title: document.title,
        height: finalH,
        screens: +(finalH / 900).toFixed(1),
        framework,
        fx: {
          canvases: document.querySelectorAll('canvas').length,
          videos: document.querySelectorAll('video').length,
          largeSvgs,
          sticky,
          buttons: document.querySelectorAll('button').length,
          tabs: document.querySelectorAll('[role="tab"]').length,
          details: document.querySelectorAll('details').length,
          inputs: document.querySelectorAll('input, textarea, select').length,
        },
        headings: headings.slice(0, 28),
      }
    })()`)

    const fullScreenshot = await captureFullScreenshot(cdp, sid, fullPath, metrics.height)

    const screenshots = []
    if (outDir) {
      mkdirSync(outDir, { recursive: true })
      const maxY = Math.max(0, metrics.height - 900)
      const count = maxY === 0 ? 1 : Math.min(maxShots, Math.max(2, Math.ceil(metrics.height / 1400)))
      for (let i = 0; i < count; i++) {
        const y = count === 1 ? 0 : Math.round((maxY * i) / (count - 1))
        await evalJs(cdp, sid, `window.scrollTo(0, ${y})`)
        await sleep(320)
        const file = `scroll-${String(i).padStart(2, '0')}-y${y}.png`
        const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' }, sid)
        writeFileSync(join(outDir, file), Buffer.from(data, 'base64'))
        screenshots.push({ y, file: join(outDir, file) })
      }
    }

    const okReqs = [...reqs.values()].filter((r) => r.status >= 200 && r.status < 400)
    const sameOriginNonMedia = okReqs.filter((r) => r.url.startsWith(origin) && !/^(audio|video)\//.test(r.mime))
    const totalKb = +(okReqs.reduce((s, r) => s + r.len, 0) / 1024).toFixed(1)
    const sameOriginNonMediaKb = +(sameOriginNonMedia.reduce((s, r) => s + r.len, 0) / 1024).toFixed(1)
    const jsKb = +(okReqs.filter((r) => r.mime.includes('javascript')).reduce((s, r) => s + r.len, 0) / 1024).toFixed(1)
    const mediaKb = +(okReqs.filter((r) => /^(audio|video)\//.test(r.mime)).reduce((s, r) => s + r.len, 0) / 1024).toFixed(1)
    const mirrorVerdict =
      sameOriginNonMediaKb <= 1024 && sameOriginNonMedia.length <= 35 ? 'inline-candidate' : 'local-cache'

    const report = {
      url: finalUrl,
      title: metrics.title,
      height: metrics.height,
      screens: metrics.screens,
      framework: metrics.framework,
      network: {
        totalKb,
        sameOriginNonMediaKb,
        sameOriginNonMediaFiles: sameOriginNonMedia.length,
        jsKb,
        mediaKb,
        reqCount: okReqs.length,
      },
      mirrorVerdict,
      fx: metrics.fx,
      headings: metrics.headings,
      screenshots,
      ...(fullScreenshot ? { fullScreenshot } : {}),
    }
    console.log(JSON.stringify(report, null, 2))
  } finally {
    await cdp.close()
  }
}

main().catch((err) => {
  console.error(err.message || err)
  process.exit(1)
})
