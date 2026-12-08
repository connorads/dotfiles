#!/usr/bin/env node
// Zero-rewrite Chrome CDP live mirror recorder.
// Captures same-origin runtime HTTP responses verbatim under their original URL paths
// so bundled JS/CSS/React hydration replays offline via a virtual host (e.g. <slug>.localhost)
// without regex-rewriting minified bundles.

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, normalize } from 'node:path'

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
  let clickSelector = ''
  let waitMs = 3000
  let maxMb = 5
  let maxFiles = 200
  let includeMedia = false
  let scroll = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--out') outDir = argv[++i]
    else if (a === '--click') clickSelector = argv[++i]
    else if (a === '--wait') waitMs = Math.max(300, Number(argv[++i]) || 3000)
    else if (a === '--max-mb') maxMb = Math.max(0.5, Number(argv[++i]) || 5)
    else if (a === '--max-files') maxFiles = Math.max(5, Number(argv[++i]) || 200)
    else if (a === '--include-media') includeMedia = true
    else if (a === '--scroll') scroll = true
    else if (!a.startsWith('-') && !url) url = a
  }
  if (!url || !outDir) {
    console.error('Usage: mirror.mjs <url> --out <dir> [--click <selector>] [--wait 3000] [--scroll] [--max-mb 5] [--max-files 200] [--include-media]')
    process.exit(2)
  }
  return { url, outDir, clickSelector, waitMs, maxMb, maxFiles, includeMedia, scroll }
}

function launchCdp() {
  const chrome = findChrome()
  const profile = mkdtempSync(join(tmpdir(), 'piece-mirror-'))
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

function safeRelPath(pathname, mime = '') {
  let clean = decodeURIComponent(pathname || '/').replace(/^\/+/, '')
  if (!clean || clean.endsWith('/')) {
    clean += 'index.html'
  } else if (mime.includes('text/html') && !/\.[a-z0-9]{1,8}$/i.test(clean.split('/').pop())) {
    clean += '/index.html'
  }
  const norm = normalize(clean).replace(/^(\.\.(\/|\\|$))+/, '')
  if (!norm || norm.startsWith('..') || norm.startsWith('/')) return null
  return norm
}

const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|avif|gif|svg|ico)$/i

function unpackNextImage(urlStr, baseUrl, origin) {
  let u
  try { u = new URL(urlStr, baseUrl) } catch { return null }
  if (u.origin !== origin) return null
  if (u.pathname === '/_next/image') {
    const inner = u.searchParams.get('url')
    if (inner && inner.startsWith('/') && !inner.startsWith('//')) return inner.split('?')[0]
    return null
  }
  return u.pathname
}

async function collectMissingAssetPaths({ cdp, sid, baseUrl, origin, cssTexts, htmlTexts }) {
  const res = await cdp.send('Runtime.evaluate', {
    expression: `(() => {
      const urls = new Set()
      const addSrcset = (val) => {
        if (!val) return
        for (const part of val.split(',')) {
          const u = part.trim().split(/\\s+/)[0]
          if (u) urls.add(u)
        }
      }
      for (const img of document.querySelectorAll('img')) {
        if (img.getAttribute('src')) urls.add(img.getAttribute('src'))
        addSrcset(img.getAttribute('srcset'))
      }
      for (const s of document.querySelectorAll('source')) {
        addSrcset(s.getAttribute('srcset'))
      }
      for (const v of document.querySelectorAll('video[poster]')) {
        if (v.getAttribute('poster')) urls.add(v.getAttribute('poster'))
      }
      return [...urls]
    })()`,
    returnByValue: true,
  }, sid)
  const paths = new Set()
  const addRaw = (raw) => {
    const p = unpackNextImage(raw, baseUrl, origin)
    if (p && IMAGE_EXT_RE.test(p)) paths.add(p)
  }
  for (const raw of res.result?.value || []) addRaw(raw)
  for (const css of cssTexts) {
    for (const m of css.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/gi)) addRaw(m[1].trim())
  }
  for (const doc of htmlTexts) {
    for (const m of doc.matchAll(/\b(?:src|poster)="([^"]+)"/gi)) addRaw(m[1].trim())
  }
  return [...paths]
}

async function fetchDirect(url) {
  try {
    const resp = await fetch(url)
    if (!resp.ok) return null
    const mime = resp.headers.get('content-type') || ''
    return { body: Buffer.from(await resp.arrayBuffer()), mime }
  } catch {
    return null
  }
}

async function fetchBody(cdp, sid, reqId, url) {
  try {
    const res = await cdp.send('Network.getResponseBody', { requestId: reqId }, sid)
    return Buffer.from(res.body, res.base64Encoded ? 'base64' : 'utf8')
  } catch {
    const direct = await fetchDirect(url)
    return direct ? direct.body : null
  }
}

async function main() {
  const { url, outDir, clickSelector, waitMs, maxMb, maxFiles, includeMedia, scroll } = parseArgs(process.argv.slice(2))
  const cdp = launchCdp()
  const maxBytes = Math.round(maxMb * 1024 * 1024)

  try {
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' })
    const { sessionId: sid } = await cdp.send('Target.attachToTarget', { targetId, flatten: true })
    await cdp.send('Page.enable', {}, sid)
    await cdp.send('Runtime.enable', {}, sid)
    await cdp.send('Network.enable', {}, sid)
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 900,
      deviceScaleFactor: 2,
      mobile: false,
    }, sid)

    const seen = new Map()
    cdp.on('Network.responseReceived', (p) => {
      seen.set(p.requestId, {
        url: p.response.url,
        status: p.response.status,
        mime: p.response.mimeType || '',
        finished: false,
      })
    }, sid)
    cdp.on('Network.loadingFinished', (p) => {
      const rec = seen.get(p.requestId)
      if (rec) rec.finished = true
    }, sid)

    let loaded = false
    const offLoad = cdp.on('Page.loadEventFired', () => { loaded = true }, sid)
    await cdp.send('Page.navigate', { url }, sid)
    const deadline = Date.now() + 25000
    while (!loaded && Date.now() < deadline) await sleep(50)
    offLoad()
    await sleep(1200)

    if (clickSelector) {
      await cdp.send('Runtime.evaluate', {
        expression: `document.querySelector(${JSON.stringify(clickSelector)})?.click()`,
        awaitPromise: true,
      }, sid)
      await sleep(waitMs)
    } else if (scroll) {
      await cdp.send('Runtime.evaluate', {
        expression: `(async () => {
          const h = document.documentElement.scrollHeight
          for (let y = 0; y < h; y += 900) { window.scrollTo(0, y); await new Promise((r) => setTimeout(r, 150)) }
          window.scrollTo(0, 0)
        })()`,
        awaitPromise: true,
      }, sid)
      await sleep(waitMs)
    } else {
      await sleep(waitMs)
    }

    const finalUrlRes = await cdp.send('Runtime.evaluate', { expression: 'location.href', returnByValue: true }, sid)
    const finalUrl = new URL(finalUrlRes.result.value)
    const origin = finalUrl.origin
    const entryPath = finalUrl.pathname || '/'

    mkdirSync(outDir, { recursive: true })
    const savedFiles = []
    const skipped = []
    const writtenRel = new Set()
    const cssTexts = []
    const htmlTexts = []
    let totalBytes = 0

    const writeAsset = (pathname, body, mime) => {
      const rel = safeRelPath(pathname, mime)
      if (!rel || writtenRel.has(rel)) return false
      if (savedFiles.length >= maxFiles) {
        skipped.push({ path: pathname, reason: 'max-files' })
        return false
      }
      if (totalBytes + body.length > maxBytes) {
        skipped.push({ path: pathname, reason: 'max-mb' })
        return false
      }
      const dest = join(outDir, rel)
      try {
        mkdirSync(dirname(dest), { recursive: true })
        writeFileSync(dest, body)
      } catch {
        skipped.push({ path: pathname, reason: 'path-conflict' })
        return false
      }
      writtenRel.add(rel)
      totalBytes += body.length
      savedFiles.push({ path: '/' + rel, bytes: body.length, mime })
      if (mime.includes('css') || rel.endsWith('.css')) cssTexts.push(body.toString('utf8'))
      if (mime.includes('html') || rel.endsWith('.html')) htmlTexts.push(body.toString('utf8'))
      return true
    }

    for (const [reqId, rec] of seen.entries()) {
      if (!rec.finished || rec.status < 200 || rec.status >= 300) continue
      let parsed
      try { parsed = new URL(rec.url) } catch { continue }
      if (parsed.origin !== origin) continue
      if (parsed.pathname === '/_next/image') continue
      if (!includeMedia && /^(audio|video)\//.test(rec.mime)) {
        skipped.push({ path: parsed.pathname, reason: rec.mime })
        continue
      }
      const rel = safeRelPath(parsed.pathname, rec.mime)
      if (!rel || writtenRel.has(rel)) continue
      const body = await fetchBody(cdp, sid, reqId, rec.url)
      if (!body) {
        skipped.push({ path: parsed.pathname, reason: 'body-unavailable' })
        continue
      }
      writeAsset(parsed.pathname, body, rec.mime)
    }

    const extraPaths = await collectMissingAssetPaths({ cdp, sid, baseUrl: finalUrl.href, origin, cssTexts, htmlTexts })
    for (const pathname of extraPaths) {
      const rel = safeRelPath(pathname)
      if (!rel || writtenRel.has(rel)) continue
      const direct = await fetchDirect(origin + pathname)
      if (!direct) continue
      writeAsset(pathname, direct.body, direct.mime)
    }

    const manifest = {
      sourceUrl: finalUrl.href,
      origin,
      entryPath,
      capturedAt: new Date().toISOString().slice(0, 10),
      totalBytes,
      fileCount: savedFiles.length,
      skippedMediaCount: skipped.filter((s) => /^(audio|video)\//.test(s.reason)).length,
      files: savedFiles,
    }
    writeFileSync(join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')

    console.log(
      JSON.stringify(
        {
          outDir,
          entryPath,
          fileCount: savedFiles.length,
          totalKb: +(totalBytes / 1024).toFixed(1),
          skippedCount: skipped.length,
        },
        null,
        2,
      ),
    )
  } finally {
    await cdp.close()
  }
}

main().catch((err) => {
  console.error(err.message || err)
  process.exit(1)
})
