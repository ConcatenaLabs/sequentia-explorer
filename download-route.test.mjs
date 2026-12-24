// /download serves pages and release artifacts from DOWNLOAD_DIR (with the
// download pages living in sequentia-testnet-ops, not in this repo), falls back
// only to the bundled branding images, and answers 404 for misses.
//   node --test download-route.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const express = require('express')
const { downloadRoute, DEFAULT_DOWNLOAD_DIR, BUNDLED_ASSETS } = require('./download-route.js')
const REPO_ROOT = path.dirname(fileURLToPath(import.meta.url))
const serve = readFileSync(new URL('./serve-public.js', import.meta.url), 'utf8')

async function withServer (downloadDir, fn) {
  const app = express()
  app.use('/download', downloadRoute(downloadDir))
  app.get('*', (req, res) => res.redirect('/'))

  const server = await new Promise(resolve => {
    const s = http.createServer(app).listen(0, '127.0.0.1', () => resolve(s))
  })
  try {
    const port = server.address().port
    await fn(`http://127.0.0.1:${port}`, port)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
}

function rawGet (port, reqPath) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: reqPath }, res => {
      res.resume()
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers }))
    })
    req.on('error', reject)
  })
}

test('this repository tracks only the branding images under downloads/, not download HTML pages', () => {
  assert.deepEqual(
    [...BUNDLED_ASSETS.keys()].sort(),
    ['/concatena-labs.png', '/sequentia-logo.svg', '/sequentia-mark.png']
  )
  for (const file of BUNDLED_ASSETS.values()) {
    assert.equal(existsSync(file), true, `bundled branding asset must exist: ${file}`)
  }
  if (existsSync(path.join(REPO_ROOT, '.git'))) {
    const tracked = execFileSync('git', ['ls-files', '--', 'downloads/'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    }).trim().split('\n').filter(Boolean)
    assert.ok(!tracked.includes('downloads/index.html'), 'downloads/index.html must not be tracked')
    assert.ok(!tracked.includes('downloads/core/index.html'), 'downloads/core/index.html must not be tracked')
    assert.ok(!tracked.some(f => f.endsWith('.html')), `no HTML page should be tracked under downloads/: ${tracked}`)
  } else {
    assert.equal(existsSync(path.join(DEFAULT_DOWNLOAD_DIR, 'index.html')), false)
    assert.equal(existsSync(path.join(DEFAULT_DOWNLOAD_DIR, 'core', 'index.html')), false)
  }
})

test('serves pages and artifacts from DOWNLOAD_DIR and falls back to bundled branding images', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'seq-downloads-test-'))
  try {
    mkdirSync(path.join(tmp, 'core'))
    writeFileSync(path.join(tmp, 'index.html'), '<h1>Full downloads</h1>')
    writeFileSync(path.join(tmp, 'core', 'index.html'), '<h1>Core downloads</h1>')
    writeFileSync(path.join(tmp, 'sequentia-core-25.3.0-linux-x86_64.tar.gz'), 'tarball-bytes')

    await withServer(tmp, async base => {
      const bare = await fetch(`${base}/download`, { redirect: 'manual' })
      assert.equal(bare.status, 301)
      assert.equal(bare.headers.get('location'), '/download/')

      const index = await fetch(`${base}/download/`, { redirect: 'manual' })
      assert.equal(index.status, 200)
      assert.match(index.headers.get('content-type') || '', /^text\/html\b/)
      assert.equal(await index.text(), '<h1>Full downloads</h1>')

      const coreBare = await fetch(`${base}/download/core`, { redirect: 'manual' })
      assert.equal(coreBare.status, 301)
      assert.equal(coreBare.headers.get('location'), '/download/core/')

      const core = await fetch(`${base}/download/core/`, { redirect: 'manual' })
      assert.equal(core.status, 200)
      assert.equal(await core.text(), '<h1>Core downloads</h1>')

      const artifact = await fetch(`${base}/download/sequentia-core-25.3.0-linux-x86_64.tar.gz`, { redirect: 'manual' })
      assert.equal(artifact.status, 200)
      assert.equal(await artifact.text(), 'tarball-bytes')

      const artifactHead = await fetch(`${base}/download/sequentia-core-25.3.0-linux-x86_64.tar.gz`, {
        method: 'HEAD',
        redirect: 'manual',
      })
      assert.equal(artifactHead.status, 200)
      assert.equal(Number(artifactHead.headers.get('content-length')), Buffer.byteLength('tarball-bytes'))

      // Branding images absent from an ops checkout fall back to the bundled copies.
      for (const [routePath, filePath] of BUNDLED_ASSETS) {
        const expected = readFileSync(filePath)
        const res = await fetch(`${base}/download${routePath}`, { redirect: 'manual' })
        assert.equal(res.status, 200, routePath)
        assert.deepEqual(Buffer.from(await res.arrayBuffer()), expected, routePath)

        const head = await fetch(`${base}/download${routePath}`, { method: 'HEAD', redirect: 'manual' })
        assert.equal(head.status, 200, `HEAD ${routePath}`)
        assert.equal(Number(head.headers.get('content-length')), expected.length, `HEAD ${routePath}`)
      }

      // Missing files answer 404 rather than redirecting to '/' (so HEAD size checks stay clean).
      const missingGet = await fetch(`${base}/download/nonexistent.tar.gz`, { redirect: 'manual' })
      assert.equal(missingGet.status, 404)
      const missingHead = await fetch(`${base}/download/nonexistent.tar.gz`, { method: 'HEAD', redirect: 'manual' })
      assert.equal(missingHead.status, 404)
    })
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('DOWNLOAD_DIR takes precedence over bundled images and blocks traversal, dotfiles, and non-allowlisted paths', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'seq-downloads-override-'))
  try {
    writeFileSync(path.join(tmp, 'sequentia-logo.svg'), '<svg>custom-logo</svg>')

    await withServer(tmp, async (base, port) => {
      const logo = await fetch(`${base}/download/sequentia-logo.svg`, { redirect: 'manual' })
      assert.equal(logo.status, 200)
      assert.equal(await logo.text(), '<svg>custom-logo</svg>')

      // Dotfiles, raw path traversal, wrong case, trailing slash, and repo files never serve 200 or redirect to '/'.
      for (const p of [
        '/download/.gitignore',
        '/download/serve-public.js',
        '/download/%2e%2e/serve-public.js',
        '/download/..%2fserve-public.js',
        '/download/%2e%2e%2fpackage.json',
        '/download/a/../../serve-public.js',
        '/download/SEQUENTIA-LOGO.SVG',
        '/download/sequentia-logo.svg/',
      ]) {
        const res = await rawGet(port, p)
        assert.equal(res.status, 404, `expected 404 for ${p}, got ${res.status}`)
      }
    })
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('empty or absent DOWNLOAD_DIR answers 404 for pages while keeping catch-all outside /download intact', async () => {
  const emptyDir = mkdtempSync(path.join(os.tmpdir(), 'seq-downloads-empty-'))
  const missingDir = path.join(emptyDir, 'does-not-exist')
  try {
    for (const dir of [emptyDir, missingDir]) {
      await withServer(dir, async base => {
        const root = await fetch(`${base}/download/`, { redirect: 'manual' })
        assert.equal(root.status, 404)

        const core = await fetch(`${base}/download/core/`, { redirect: 'manual' })
        assert.equal(core.status, 404)

        // Bundled branding assets remain reachable even without files in DOWNLOAD_DIR.
        const logo = await fetch(`${base}/download/sequentia-logo.svg`, { redirect: 'manual' })
        assert.equal(logo.status, 200)

        // Other unknown paths outside /download still hit the catch-all redirect.
        const other = await fetch(`${base}/unknown-path`, { redirect: 'manual' })
        assert.equal(other.status, 302)
        assert.equal(other.headers.get('location'), '/')
      })
    }
  } finally {
    rmSync(emptyDir, { recursive: true, force: true })
  }
})

test('serve-public.js mounts /download via downloadRoute(DOWNLOAD_DIR) before static DIST and SPA fallbacks', () => {
  assert.match(serve, /const DOWNLOAD_DIR = process\.env\.DOWNLOAD_DIR \|\| DEFAULT_DOWNLOAD_DIR/)
  const dlIdx = serve.indexOf("app.use('/download', downloadRoute(DOWNLOAD_DIR))")
  const distIdx = serve.indexOf('app.use(express.static(DIST))')
  const catchAllIdx = serve.indexOf("app.get('*',")
  assert.ok(dlIdx !== -1, '/download route must use downloadRoute(DOWNLOAD_DIR)')
  assert.ok(dlIdx < distIdx && distIdx < catchAllIdx, '/download must come before DIST static and catch-all')
})
