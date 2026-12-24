// /favicon.ico returns HTTP 200 image/x-icon with cache headers instead of redirecting to /.
//   node --test favicon-route.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import http from 'node:http'

const require = createRequire(import.meta.url)
const express = require('express')
const { faviconRoute, FAVICON_ICO } = require('./favicon-route.js')
const serve = readFileSync(new URL('./serve-public.js', import.meta.url), 'utf8')

test('favicon.ico is a valid multi-icon ICO binary', () => {
  assert.ok(Buffer.isBuffer(FAVICON_ICO) && FAVICON_ICO.length > 100)
  assert.equal(FAVICON_ICO.readUInt16LE(0), 0, 'ICO reserved bytes must be 0')
  assert.equal(FAVICON_ICO.readUInt16LE(2), 1, 'ICO resource type must be 1')
  const count = FAVICON_ICO.readUInt16LE(4)
  assert.ok(count >= 1, 'ICO must include at least one icon image')
  const firstOffset = FAVICON_ICO.readUInt32LE(6 + 12)
  assert.deepEqual(
    [...FAVICON_ICO.subarray(firstOffset, firstOffset + 8)],
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    'embedded icon image must start with a valid PNG header'
  )
})

test('GET and HEAD /favicon.ico answer 200 image/x-icon instead of 302', async () => {
  const app = express()
  app.get('/favicon.ico', faviconRoute())
  app.get('*', (req, res) => res.redirect('/'))

  const server = await new Promise(resolve => {
    const s = http.createServer(app).listen(0, '127.0.0.1', () => resolve(s))
  })
  try {
    const base = `http://127.0.0.1:${server.address().port}`
    const getRes = await fetch(`${base}/favicon.ico`, { redirect: 'manual' })
    assert.equal(getRes.status, 200)
    assert.match(getRes.headers.get('content-type') || '', /^image\/x-icon\b/)
    assert.match(getRes.headers.get('cache-control') || '', /max-age=\d+/)
    const body = Buffer.from(await getRes.arrayBuffer())
    assert.deepEqual(body, FAVICON_ICO)

    const headRes = await fetch(`${base}/favicon.ico`, { method: 'HEAD', redirect: 'manual' })
    assert.equal(headRes.status, 200)
    assert.match(headRes.headers.get('content-type') || '', /^image\/x-icon\b/)
    assert.equal(Number(headRes.headers.get('content-length')), FAVICON_ICO.length)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})

test('serve-public.js mounts /favicon.ico before static assets and the catch-all redirect', () => {
  const favIdx = serve.indexOf("app.get('/favicon.ico'")
  const staticIdx = serve.indexOf('app.use(express.static(DIST))')
  const catchAllIdx = serve.indexOf("app.get('*',")
  assert.ok(favIdx !== -1, '/favicon.ico route must be registered in serve-public.js')
  assert.ok(favIdx < staticIdx && staticIdx < catchAllIdx, '/favicon.ico must come before static and catch-all')
})
