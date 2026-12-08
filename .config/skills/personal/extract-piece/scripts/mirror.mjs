#!/usr/bin/env node
// Zero-rewrite Chrome CDP live mirror recorder with manifest-backed route/MIME
// dispatch and optional symmetrical-freeze live-vs-offline differential --verify.

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, extname, join, normalize, resolve } from 'node:path'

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
  let verify = false
  let maxDiff = 0.03
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--out') outDir = argv[++i]
    else if (a === '--click') clickSelector = argv[++i]
    else if (a === '--wait') waitMs = Math.max(300, Number(argv[++i]) || 3000)
    else if (a === '--max-mb') maxMb = Math.max(0.5, Number(argv[++i]) || 5)
    else if (a === '--max-files') maxFiles = Math.max(5, Number(argv[++i]) || 200)
    else if (a === '--max-diff') maxDiff = Math.max(0, Number(argv[++i]) || 0.03)
    else if (a === '--include-media') includeMedia = true
    else if (a === '--scroll') scroll = true
    else if (a === '--verify') verify = true
    else if (!a.startsWith('-') && !url) url = a
  }
  if (!url || !outDir) {
    console.error(
      'Usage: mirror.mjs <url> --out <dir> [--click <sel>] [--wait 3000] [--scroll] [--max-mb 5] [--max-files 200] [--include-media] [--verify] [--max-diff 0.03]',
    )
    process.exit(2)
  }
  return { url, outDir, clickSelector, waitMs, maxMb, maxFiles, includeMedia, scroll, verify, maxDiff }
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
      '--disable-background-networking',
      '--disable-sync',
      '--use-mock-keychain',
      '--password-store=basic',
      '--window-size=1440,900',
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] },
  )

  const input = proc.stdio[3]
  const output = proc.stdio[4]
  let seq = 0
  let buf = ''
  const pending = new Map()
  const listeners = new Map()

  output.on('data', (chunk) => {
    buf += chunk.toString('utf8')
    let idx
    while ((idx = buf.indexOf('\0')) !== -1) {
      const raw = buf.slice(0, idx)
      buf = buf.slice(idx + 1)
      if (!raw) continue
      const msg = JSON.parse(raw)
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id)
        pending.delete(msg.id)
        if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)))
        else p.resolve(msg.result)
      } else if (msg.method) {
        const k = `${msg.sessionId || ''}:${msg.method}`
        for (const fn of listeners.get(k) || []) fn(msg.params)
      }
    }
  })

  const send = (method, params = {}, sid) =>
    new Promise((resolveFn, rejectFn) => {
      const id = ++seq
      pending.set(id, { resolve: resolveFn, reject: rejectFn })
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
const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|avif|gif|svg|ico)$/i

const MIME_BY_EXT = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
}

function mimeExt(mime) {
  const base = (mime || '').split(';')[0].trim().toLowerCase()
  for (const [ext, m] of Object.entries(MIME_BY_EXT)) {
    if (m.split(';')[0] === base) return ext
  }
  return '.bin'
}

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

function fallbackRouteRel(routeKey, mime) {
  const hash = createHash('sha256').update(routeKey).digest('hex').slice(0, 16)
  return `_routes/${hash}${mimeExt(mime)}`
}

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

async function collectMissingAssetPaths({ cdp, sid, baseUrl, origin, cssEntries, htmlTexts }) {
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
      for (const s of document.querySelectorAll('source')) addSrcset(s.getAttribute('srcset'))
      for (const v of document.querySelectorAll('video[poster]')) {
        if (v.getAttribute('poster')) urls.add(v.getAttribute('poster'))
      }
      return [...urls]
    })()`,
    returnByValue: true,
  }, sid)
  const paths = new Set()
  const addRaw = (raw, refBase) => {
    const p = unpackNextImage(raw, refBase, origin)
    if (p && IMAGE_EXT_RE.test(p)) paths.add(p)
  }
  for (const raw of res.result?.value || []) addRaw(raw, baseUrl)
  for (const entry of cssEntries) {
    for (const m of entry.text.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/gi)) addRaw(m[1].trim(), entry.url)
  }
  for (const doc of htmlTexts) {
    for (const m of doc.matchAll(/\b(?:src|poster)="([^"]+)"/gi)) addRaw(m[1].trim(), baseUrl)
    for (const m of doc.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/gi)) addRaw(m[1].trim(), baseUrl)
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

async function evalVal(cdp, sid, expression) {
  const r = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sid)
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || 'eval error')
  return r.result?.value
}

async function freezeAndSnap(cdp, sid) {
  await cdp.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
  }, sid)
  const metrics = await evalVal(cdp, sid, `(async () => {
    try { await document.fonts.ready } catch {}
    document.querySelectorAll('video').forEach((v) => {
      try { v.pause(); v.autoplay = false; v.currentTime = 0 } catch {}
    })
    const style = document.createElement('style')
    style.textContent = '*,*::before,*::after{animation:none !important;transition:none !important;}'
    document.head.appendChild(style)
    const labels = /^(decline|reject|accept|reject all|accept all|got it|dismiss|close)$/i
    for (const b of document.querySelectorAll('button, [role="button"]')) {
      const t = (b.innerText || '').trim()
      const box = b.closest('[class*="cookie" i], [id*="cookie" i], [class*="consent" i], [role="dialog"]')
      if (box && labels.test(t)) { b.click(); break }
    }
    window.scrollTo(0, 0)
    await new Promise((r) => setTimeout(r, 220))
    const imgs = [...document.images]
    for (let i = 0; i < imgs.length; i += 40) {
      await Promise.all(imgs.slice(i, i + 40).map((img) => {
        if (img.complete && img.naturalWidth > 0) return Promise.resolve()
        return new Promise((r) => {
          const t = setTimeout(r, 5000)
          const done = () => { clearTimeout(t); r() }
          img.addEventListener('load', done, { once: true })
          img.addEventListener('error', done, { once: true })
          img.loading = 'eager'
          img.removeAttribute('loading')
          if (img.complete && img.naturalWidth > 0) done()
        })
      }))
    }
    const brokenImgs = imgs
      .filter((i) => !i.complete || i.naturalWidth === 0)
      .map((i) => i.currentSrc || i.getAttribute('src') || '')
    const loadedFonts = [...document.fonts].filter((f) => f.status === 'loaded').map((f) => f.family)
    return {
      scrollH: document.documentElement.scrollHeight,
      textLen: (document.body?.innerText || '').trim().length,
      imgCount: imgs.length,
      brokenImgs,
      loadedFonts: [...new Set(loadedFonts)],
    }
  })()`)
  const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' }, sid)
  return { pngB64: data, metrics }
}

function startLocalReplayServer(outDir, manifest) {
  const root = resolve(outDir)
  const routes = manifest.routes || {}
  const server = createServer((req, res) => {
    if (req.method === 'POST') {
      req.resume()
      res.writeHead(204, { 'Content-Length': '0' })
      res.end()
      return
    }
    const parsed = new URL(req.url || '/', 'http://127.0.0.1')
    const pathname = decodeURIComponent(parsed.pathname)
    const keyWithQuery = parsed.search ? `${pathname}${parsed.search}` : pathname
    const route = routes[keyWithQuery] || routes[pathname]
    let target = null
    let mime = ''
    if (route && route.file) {
      target = resolve(root, route.file)
      mime = route.mime || ''
    } else {
      let lookup = pathname
      if (lookup === '/_next/image') {
        const inner = parsed.searchParams.get('url')
        if (inner && inner.startsWith('/') && !inner.startsWith('//')) lookup = decodeURIComponent(inner.split('?')[0])
      }
      const rel = lookup.replace(/^\/+/, '') || 'index.html'
      target = resolve(root, rel)
    }
    if (!target.startsWith(root + '/') && target !== root) {
      res.writeHead(403)
      res.end('Forbidden')
      return
    }
    try {
      if (statSync(target).isDirectory()) target = join(target, 'index.html')
      const data = readFileSync(target)
      const ct = mime || MIME_BY_EXT[extname(target).toLowerCase()] || 'application/octet-stream'
      res.writeHead(200, { 'Content-Type': ct, 'Content-Length': String(data.length), 'Cache-Control': 'no-store' })
      res.end(req.method === 'HEAD' ? undefined : data)
    } catch {
      if (pathname === '/favicon.ico') {
        res.writeHead(204)
        res.end()
        return
      }
      res.writeHead(404)
      res.end('Not found')
    }
  })
  return new Promise((resolveFn) => {
    server.listen(0, '127.0.0.1', () => resolveFn({ server, port: server.address().port }))
  })
}

async function computePixelDiff(cdp, sid, pngA, pngB) {
  return evalVal(cdp, sid, `(async () => {
    const loadImg = (b64) => new Promise((res, rej) => {
      const img = new Image()
      img.onload = () => res(img)
      img.onerror = rej
      img.src = 'data:image/png;base64,' + b64
    })
    const [a, b] = await Promise.all([loadImg(${JSON.stringify(pngA)}), loadImg(${JSON.stringify(pngB)})])
    const w = Math.min(a.width, b.width), h = Math.min(a.height, b.height)
    const c1 = document.createElement('canvas'); c1.width = w; c1.height = h
    const c2 = document.createElement('canvas'); c2.width = w; c2.height = h
    const x1 = c1.getContext('2d'); const x2 = c2.getContext('2d')
    x1.drawImage(a, 0, 0); x2.drawImage(b, 0, 0)
    const d1 = x1.getImageData(0, 0, w, h).data
    const d2 = x2.getImageData(0, 0, w, h).data
    let diffPx = 0, sumDelta = 0
    const total = w * h
    for (let i = 0; i < d1.length; i += 4) {
      const m = Math.max(Math.abs(d1[i] - d2[i]), Math.abs(d1[i + 1] - d2[i + 1]), Math.abs(d1[i + 2] - d2[i + 2]))
      sumDelta += m
      if (m > 14) diffPx++
    }
    return { diffRatio: +(diffPx / Math.max(1, total)).toFixed(4), meanDiff: +(sumDelta / Math.max(1, total)).toFixed(2) }
  })()`)
}

async function verifyMirror({ cdp, outDir, manifest, liveSnap, maxDiff }) {
  const { server, port } = await startLocalReplayServer(outDir, manifest)
  const baseUrl = `http://127.0.0.1:${port}`
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' })
  const { sessionId: vsid } = await cdp.send('Target.attachToTarget', { targetId, flatten: true })
  const badHttp = []
  const fatalErrors = []
  try {
    await cdp.send('Page.enable', {}, vsid)
    await cdp.send('Runtime.enable', {}, vsid)
    await cdp.send('Network.enable', {}, vsid)
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false }, vsid)
    cdp.on('Runtime.exceptionThrown', (p) => {
      const msg = p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || 'exception'
      if (!/Minified React error #(?:418|423|425)\b/.test(msg)) fatalErrors.push(msg)
    }, vsid)
    cdp.on('Network.responseReceived', (p) => {
      const u = p.response?.url || ''
      const st = p.response?.status || 0
      if (st < 400 || !u.startsWith(baseUrl)) return
      if (u.includes('/audio/') || u.includes('/cdn-cgi/') || u.includes('_rsc=') || /\.(?:mp4|webm|mp3|wav|ogg|m4a)(?:\?|$)/i.test(u)) return
      badHttp.push(`${st} ${u.slice(baseUrl.length)}`)
    }, vsid)
    let loaded = false
    const off = cdp.on('Page.loadEventFired', () => { loaded = true }, vsid)
    await cdp.send('Page.navigate', { url: `${baseUrl}${manifest.entryPath}` }, vsid)
    const end = Date.now() + 20000
    while (!loaded && Date.now() < end) await sleep(50)
    off()
    await sleep(600)
    const mirrorSnap = await freezeAndSnap(cdp, vsid)
    const pixel = await computePixelDiff(cdp, vsid, liveSnap.pngB64, mirrorSnap.pngB64)
    const heightRatio = liveSnap.metrics.scrollH > 0 ? +(mirrorSnap.metrics.scrollH / liveSnap.metrics.scrollH).toFixed(3) : 1
    const ok =
      mirrorSnap.metrics.brokenImgs.length === 0 &&
      badHttp.length === 0 &&
      fatalErrors.length === 0 &&
      heightRatio >= 0.75 &&
      heightRatio <= 1.25 &&
      pixel.diffRatio <= maxDiff
    return {
      ok,
      diffRatio: pixel.diffRatio,
      meanDiff: pixel.meanDiff,
      maxDiff,
      heightRatio,
      liveScrollH: liveSnap.metrics.scrollH,
      mirrorScrollH: mirrorSnap.metrics.scrollH,
      brokenImgs: mirrorSnap.metrics.brokenImgs,
      badHttp,
      fatalErrors,
    }
  } finally {
    await cdp.send('Target.closeTarget', { targetId }).catch(() => {})
    server.close()
  }
}

async function main() {
  const { url, outDir, clickSelector, waitMs, maxMb, maxFiles, includeMedia, scroll, verify, maxDiff } = parseArgs(process.argv.slice(2))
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
      await evalVal(cdp, sid, `document.querySelector(${JSON.stringify(clickSelector)})?.click()`)
      await sleep(waitMs)
    } else if (scroll) {
      await evalVal(cdp, sid, `(async () => {
        const h = document.documentElement.scrollHeight
        for (let y = 0; y < h; y += 900) { window.scrollTo(0, y); await new Promise((r) => setTimeout(r, 150)) }
        window.scrollTo(0, 0)
      })()`)
      await sleep(waitMs)
    } else {
      await sleep(waitMs)
    }

    const finalUrl = new URL(await evalVal(cdp, sid, 'location.href'))
    const origin = finalUrl.origin
    const entryPath = finalUrl.pathname || '/'

    mkdirSync(outDir, { recursive: true })
    const savedFiles = []
    const skipped = []
    const writtenRel = new Set()
    const routes = {}
    const cssEntries = []
    const htmlTexts = []
    let totalBytes = 0

    const writeAsset = ({ pathname, search = '', body, mime }) => {
      const routeKey = search ? `${pathname}${search}` : pathname
      if (routes[routeKey]) return false
      if (savedFiles.length >= maxFiles) {
        skipped.push({ path: routeKey, reason: 'max-files' })
        return false
      }
      if (totalBytes + body.length > maxBytes) {
        skipped.push({ path: routeKey, reason: 'max-mb' })
        return false
      }
      let rel = safeRelPath(pathname, mime)
      if (!rel || writtenRel.has(rel)) rel = fallbackRouteRel(routeKey, mime)
      let dest = join(outDir, rel)
      try {
        mkdirSync(dirname(dest), { recursive: true })
        writeFileSync(dest, body)
      } catch {
        rel = fallbackRouteRel(routeKey, mime)
        dest = join(outDir, rel)
        mkdirSync(dirname(dest), { recursive: true })
        writeFileSync(dest, body)
      }
      writtenRel.add(rel)
      totalBytes += body.length
      savedFiles.push({ path: '/' + rel, bytes: body.length, mime })
      routes[routeKey] = { file: rel, mime }
      if (!routes[pathname]) routes[pathname] = { file: rel, mime }
      if (mime.includes('css') || rel.endsWith('.css')) cssEntries.push({ url: origin + pathname, text: body.toString('utf8') })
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
      const routeKey = parsed.search ? `${parsed.pathname}${parsed.search}` : parsed.pathname
      if (routes[routeKey]) continue
      const body = await fetchBody(cdp, sid, reqId, rec.url)
      if (!body) {
        skipped.push({ path: routeKey, reason: 'body-unavailable' })
        continue
      }
      writeAsset({ pathname: parsed.pathname, search: parsed.search, body, mime: rec.mime })
    }

    const extraPaths = await collectMissingAssetPaths({ cdp, sid, baseUrl: finalUrl.href, origin, cssEntries, htmlTexts })
    for (const pathname of extraPaths) {
      if (routes[pathname]) continue
      const direct = await fetchDirect(origin + pathname)
      if (!direct) continue
      writeAsset({ pathname, body: direct.body, mime: direct.mime })
    }

    const manifest = {
      sourceUrl: finalUrl.href,
      origin,
      entryPath,
      capturedAt: new Date().toISOString().slice(0, 10),
      totalBytes,
      fileCount: savedFiles.length,
      skippedMediaCount: skipped.filter((s) => /^(audio|video)\//.test(s.reason)).length,
      routes,
      files: savedFiles,
    }
    writeFileSync(join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')

    let verification = null
    if (verify) {
      const liveSnap = await freezeAndSnap(cdp, sid)
      verification = await verifyMirror({ cdp, outDir, manifest, liveSnap, maxDiff })
    }

    const summary = {
      outDir,
      entryPath,
      fileCount: savedFiles.length,
      totalKb: +(totalBytes / 1024).toFixed(1),
      skippedCount: skipped.length,
      ...(verification ? { verification } : {}),
    }
    console.log(JSON.stringify(summary, null, 2))
    if (verification && !verification.ok) process.exitCode = 1
  } finally {
    await cdp.close()
  }
}

main().catch((err) => {
  console.error(err.message || err)
  process.exit(1)
})
