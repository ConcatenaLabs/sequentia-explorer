// GET /delegation/<controller> (delegation.js): one entry of the node's delegation map, read
// through a stub node that records every call, so each case also shows what reached the node.
//
//   node --test delegation.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { spawn, execFile } from 'node:child_process'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const express = require('express')
const { cliCaller, delegationSource, delegationRoute, mountDelegation, MAX_BUFFER } = require('./delegation.js')
const HERE = path.dirname(new URL(import.meta.url).pathname)

const key = (n, prefix = '02') => prefix + n.toString(16).padStart(64, '0')
const ALICE = '02' + 'ab'.repeat(32)
const BOB = '03' + 'cd'.repeat(32)
const POOL = key(0xabc, '03')
const HASH_A = 'aa'.repeat(32)
const HASH_B = 'bb'.repeat(32)
const info = (height, hash) => ({ chain: 'test', blocks: height, bestblockhash: hash })

// A node that answers from `state` and records every call it receives.
function stubNode (state) {
  const calls = []
  const call = async (method, ...args) => {
    calls.push([method, ...args])
    if (state.gate) await state.gate
    if (state.fail) throw new Error('node down')
    if (method === 'getblockchaininfo') return state.tips ? state.tips.shift() : info(state.height, state.hash)
    if (method === 'getdelegationinfo') return state.map
    throw new Error('unexpected method ' + method)
  }
  return { call, calls }
}

async function listen (app) {
  const server = http.createServer(app)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return server
}

// A raw GET: the path is sent exactly as written, so encoded and literal dots, slashes and
// shell characters reach the server unchanged.
function get (server, rawPath) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: server.address().port, path: rawPath, agent: false }, r => {
      let body = ''
      r.on('data', c => { body += c })
      r.on('end', () => {
        let json = null
        try { json = JSON.parse(body) } catch {}
        resolve({ status: r.statusCode, headers: r.headers, body, json })
      })
    })
    req.on('error', reject)
  })
}

async function routeWith (state, { now } = {}) {
  const node = stubNode(state)
  const app = express()
  app.use((req, res, next) => { state.seen = (state.seen || 0) + 1; next() })
  const snapshot = delegationSource({ call: node.call, ...(now ? { now } : {}) })
  mountDelegation(app, snapshot, now)
  app.get('*', (req, res) => res.redirect('/')) // the site's catch-all, as in serve-public.js
  return { node, server: await listen(app) }
}

test('a key in the map: its signer and the block the map was read at', async () => {
  const { node, server } = await routeWith({ height: 1234, hash: HASH_A, map: { [ALICE]: POOL, [BOB]: POOL } })
  try {
    const r = await get(server, '/delegation/' + ALICE)
    assert.equal(r.status, 200)
    assert.equal(r.headers['cache-control'], 'no-cache')
    assert.match(r.headers['content-type'], /^application\/json/)
    assert.deepEqual(r.json, { controller: ALICE, signer: POOL, tip: { height: 1234, hash: HASH_A }, age_s: 0 })
    assert.deepEqual(node.calls, [['getblockchaininfo'], ['getdelegationinfo'], ['getblockchaininfo']])
  } finally { server.close() }
})

test('a key not in the map: 200 with signer null, not a 404', async () => {
  const { server } = await routeWith({ height: 7, hash: HASH_A, map: { [BOB]: POOL } })
  try {
    const r = await get(server, '/delegation/' + ALICE)
    assert.equal(r.status, 200)
    assert.deepEqual(r.json, { controller: ALICE, signer: null, tip: { height: 7, hash: HASH_A }, age_s: 0 })
    // A query string is not part of the key.
    assert.equal((await get(server, '/delegation/' + BOB + '?x=1')).json.signer, POOL)
  } finally { server.close() }
})

test('a malformed key is a 400 in one sentence, and the node is never asked', async () => {
  const { node, server } = await routeWith({ height: 1, hash: HASH_A, map: { [ALICE]: POOL } })
  const bad = [
    ['wrong length, short', ALICE.slice(0, 64)],
    ['wrong length, long', ALICE + '00'],
    ['upper case', ALICE.toUpperCase()],
    ['upper case in one place', ALICE.slice(0, 65) + 'A'],
    ['04 prefix', '04' + ALICE.slice(2)],
    ['uncompressed key', '04' + 'ab'.repeat(64)],
    ['not hex', '02' + 'g'.repeat(64)],
    ['path traversal', '../../etc/passwd'],
    ['encoded path traversal', '..%2f..%2fetc%2fpasswd'],
    ['encoded dots before a key', '%2e%2e%2f' + ALICE],
    ['encoded key', encodeURIComponent(ALICE).replace(/0/g, '%30')],
    ['shell, semicolon', ALICE + ';id'],
    ['shell, substitution', '$(id)'],
    ['shell, backtick', '`id`'],
    ['shell, pipe', ALICE + '|cat'],
    ['shell, ampersand', ALICE + '&&id'],
    ['shell, space', ALICE + '%20-rpcpassword=x'],
    ['a dash, as an option', '-datadir=/'],
    ['trailing slash', ALICE + '/'],
    ['two segments', ALICE + '/' + BOB],
    ['empty', ''],
    ['a malformed escape', '%zz'],
    ['a lone percent sign', '%'],
    ['a NUL escape', '%00'],
    ['a malformed escape after a key', ALICE + '%zz'],
    ['a malformed escape before a key', '%zz' + ALICE],
    ['a path of 16,000 characters', 'a'.repeat(16_000)],
  ]
  // Express logs an error it answers itself (an escape it cannot decode, say) with a stack.
  const logged = []
  const consoleError = console.error
  console.error = (...a) => { logged.push(a) }
  try {
    for (const [name, p] of bad) {
      const r = await get(server, '/delegation/' + p)
      assert.equal(r.status, 400, name)
      assert.equal(r.headers['cache-control'], 'no-cache', name)
      assert.match(r.headers['content-type'], /^application\/json/, name + ': JSON, not an error page')
      assert.match(r.json.error, /^[A-Z][^.]*\.$/, name + ': one sentence')
      assert.equal(Object.keys(r.json).length, 1, name)
    }
    assert.equal((await get(server, '/delegation')).status, 400, 'the bare route')
    // A request line past Node's 16 KiB header limit never reaches Express or the route:
    // Node's parser refuses it (431) before any handler runs.
    const huge = await get(server, '/delegation/' + 'a'.repeat(16 * 1024))
    assert.equal(huge.status, 431)
    assert.deepEqual(node.calls, [], 'the node was never asked')
    assert.deepEqual(logged, [], 'nothing was logged')
  } finally { console.error = consoleError; server.close() }
})

test('through sequentia-cli: only "-datadir=<dir>" and a fixed method ever reach the node', async () => {
  const argvs = []
  let opts = null
  const execFile = (cli, argv, o, cb) => {
    argvs.push([cli, ...argv]); opts = o
    const m = argv[1]
    const out = m === 'getdelegationinfo' ? { [ALICE]: POOL } : info(9, HASH_A)
    setImmediate(() => cb(null, JSON.stringify(out, null, 2) + '\n'))
  }
  const app = express()
  mountDelegation(app, delegationSource({ call: cliCaller(execFile, '/opt/cli', '/data/node') }))
  const server = await listen(app)
  try {
    for (const p of [ALICE, ALICE + ';id', '$(id)', '../x']) await get(server, '/delegation/' + p)
    assert.deepEqual(argvs, [
      ['/opt/cli', '-datadir=/data/node', 'getblockchaininfo'],
      ['/opt/cli', '-datadir=/data/node', 'getdelegationinfo'],
      ['/opt/cli', '-datadir=/data/node', 'getblockchaininfo'],
    ])
    assert.equal(opts.maxBuffer, MAX_BUFFER)
    assert.equal(opts.timeout, 10000)
    assert.equal(opts.killSignal, 'SIGKILL')
  } finally { server.close() }
})

test('the node failing: 502 with nothing cached; the last good answer with its age while young, then 502', async () => {
  let t = 1_000_000
  const now = () => t
  const state = { height: 50, hash: HASH_A, map: { [ALICE]: POOL } }
  const { node, server } = await routeWith(state, { now })
  try {
    state.fail = true
    let r = await get(server, '/delegation/' + ALICE)
    assert.equal(r.status, 502)
    assert.equal(r.headers['cache-control'], 'no-cache')
    assert.equal(typeof r.json.error, 'string')
    assert.equal(r.json.signer, undefined, 'never an answer built from a failed read')

    t += 5000; state.fail = false
    r = await get(server, '/delegation/' + ALICE)
    assert.deepEqual([r.status, r.json.signer, r.json.age_s], [200, POOL, 0])

    state.fail = true
    t += 6000
    r = await get(server, '/delegation/' + ALICE)
    assert.deepEqual([r.status, r.json.signer, r.json.age_s, r.json.tip.height], [200, POOL, 6, 50])
    const asked = node.calls.length
    t += 2000 // a failed refresh is not repeated inside the cache window
    r = await get(server, '/delegation/' + ALICE)
    assert.deepEqual([r.status, r.json.age_s, node.calls.length], [200, 8, asked])
    t = 1_005_000 + 59_999
    r = await get(server, '/delegation/' + ALICE)
    assert.deepEqual([r.status, r.json.age_s], [200, 59])
    t = 1_005_000 + 60_000
    r = await get(server, '/delegation/' + ALICE)
    assert.equal(r.status, 502, 'older than 60 s: no answer')

    state.fail = false
    t += 5000
    r = await get(server, '/delegation/' + ALICE)
    assert.deepEqual([r.status, r.json.age_s], [200, 0], 'the node back: a fresh answer')
  } finally { server.close() }
})

test('an answer of the wrong shape is a 502, never an empty map taken for "nobody delegates"', async () => {
  const shapes = [
    ['map is null', { map: null }],
    ['map is an array', { map: [[ALICE, POOL]] }],
    ['map is a string', { map: 'error' }],
    ['a signer that is not hex', { map: { [ALICE]: 'pool-1' } }],
    ['a signer of the wrong length', { map: { [ALICE]: POOL.slice(2) } }],
    ['a controller in upper case', { map: { [ALICE.toUpperCase()]: POOL } }],
    ['a signer that is a number', { map: { [ALICE]: 7 } }],
    ['no best block hash', { tips: [{ blocks: 3 }, { blocks: 3 }, { blocks: 3 }, { blocks: 3 }], map: {} }],
    ['a height that is not a number', { tips: [info('3', HASH_A), info('3', HASH_A)], map: {} }],
  ]
  for (const [name, s] of shapes) {
    const { server } = await routeWith({ height: 3, hash: HASH_A, ...s })
    try {
      const r = await get(server, '/delegation/' + ALICE)
      assert.equal(r.status, 502, name)
    } finally { server.close() }
  }
  // Through the cli: output that is not JSON at all.
  const execFile = (cli, argv, o, cb) => setImmediate(() => cb(null, 'error: something\n'))
  const app = express()
  mountDelegation(app, delegationSource({ call: cliCaller(execFile, 'cli', 'dd') }))
  const server = await listen(app)
  try { assert.equal((await get(server, '/delegation/' + ALICE)).status, 502) } finally { server.close() }
  // A node that really has no delegations answers {}: that is an answer, and it says null.
  const { server: s2 } = await routeWith({ height: 3, hash: HASH_A, map: {} })
  try { assert.deepEqual((await get(s2, '/delegation/' + ALICE)).json.signer, null) } finally { s2.close() }
})

test('the tip moving between the two reads: read once more, then 502', async () => {
  // Moves once: the second read stands, at its own tip.
  let { node, server } = await routeWith({ map: { [ALICE]: POOL }, tips: [info(10, HASH_A), info(11, HASH_B), info(11, HASH_B), info(11, HASH_B)] })
  try {
    const r = await get(server, '/delegation/' + ALICE)
    assert.equal(r.status, 200)
    assert.deepEqual(r.json.tip, { height: 11, hash: HASH_B })
    assert.equal(node.calls.length, 6)
  } finally { server.close() }
  // Moves during both reads: 502.
  ;({ node, server } = await routeWith({ map: { [ALICE]: POOL }, tips: [info(10, HASH_A), info(11, HASH_B), info(11, HASH_B), info(12, HASH_A)] }))
  try {
    const r = await get(server, '/delegation/' + ALICE)
    assert.equal(r.status, 502)
    assert.equal(node.calls.length, 6, 'exactly one retry')
    assert.equal(node.calls.filter(c => c[0] === 'getdelegationinfo').length, 2)
  } finally { server.close() }
})

test('200 concurrent requests during one refresh: ONE read of the node', async (t) => {
  let open
  const state = { height: 77, hash: HASH_A, map: { [ALICE]: POOL }, gate: new Promise(r => { open = r }) }
  const { node, server } = await routeWith(state)
  t.after(() => { open(); server.closeAllConnections() })
  try {
    const pending = []
    for (let i = 0; i < 200; i++) pending.push(get(server, '/delegation/' + (i % 2 ? ALICE : BOB)))
    // Every request is in the server before the node answers.
    for (let i = 0; (state.seen || 0) < 200; i++) {
      assert.ok(i < 500, 'all 200 requests arrive')
      await new Promise(r => setTimeout(r, 10))
    }
    await new Promise(r => setTimeout(r, 50))
    assert.deepEqual(node.calls, [['getblockchaininfo']], 'one read started, the others wait on it')
    open(); state.gate = null
    const answers = await Promise.all(pending)
    assert.equal(answers.filter(a => a.status === 200).length, 200)
    assert.equal(answers.filter(a => a.json.signer === POOL).length, 100)
    assert.equal(answers.filter(a => a.json.signer === null).length, 100)
    assert.deepEqual(node.calls, [['getblockchaininfo'], ['getdelegationinfo'], ['getblockchaininfo']])
    // ...and inside the cache window nothing more reaches the node.
    await Promise.all(Array.from({ length: 50 }, () => get(server, '/delegation/' + ALICE)))
    assert.equal(node.calls.length, 3)
  } finally { server.close() }
})

test('a map of 50,000 entries: the lookup is one entry, fast, and the answer is one entry', async (t) => {
  const big = {}
  for (let i = 0; i < 50_000; i++) big[key(i + 1, i % 2 ? '03' : '02')] = key(1_000_000 + (i % 20), '03')
  const stdout = JSON.stringify(big, null, 2) + '\n' // as sequentia-cli prints it
  const execFile = (cli, argv, o, cb) => {
    if (argv[1] === 'getdelegationinfo' && stdout.length > o.maxBuffer) return cb(new Error('maxBuffer exceeded'))
    setImmediate(() => cb(null, argv[1] === 'getdelegationinfo' ? stdout : JSON.stringify(info(500, HASH_A))))
  }
  const snapshot = delegationSource({ call: cliCaller(execFile, 'cli', 'dd') })
  const handler = delegationRoute(snapshot)
  const ask = async (controller) => {
    const res = { headers: {} }
    res.set = (k, v) => { res.headers[k] = v; return res }
    res.status = c => { res.code = c; return res }
    res.json = b => { res.body = JSON.stringify(b); res.code = res.code || 200; return res }
    await handler({ path: '/delegation/' + controller }, res)
    return res
  }
  const target = key(31_337 + 1, '03') // index 31337 is odd: prefix 03
  let t0 = process.hrtime.bigint()
  const first = await ask(target)
  const firstMs = Number(process.hrtime.bigint() - t0) / 1e6
  assert.equal(first.code, 200)
  assert.equal(JSON.parse(first.body).signer, key(1_000_000 + (31_337 % 20), '03'))
  const N = 10_000
  t0 = process.hrtime.bigint()
  for (let i = 0; i < N; i++) await ask(key((i * 7919) % 50_000 + 1, ((i * 7919) % 50_000) % 2 ? '03' : '02'))
  const perLookupUs = Number(process.hrtime.bigint() - t0) / 1e3 / N
  const missing = await ask(key(99_999_999))
  assert.equal(JSON.parse(missing.body).signer, null)
  t.diagnostic(`cli output ${stdout.length} bytes; first answer (read + parse + index) ${firstMs.toFixed(1)} ms; cached lookup ${perLookupUs.toFixed(2)} us each over ${N}; answer ${first.body.length} bytes`)
  assert.ok(first.body.length < 300, 'one entry, not the map: ' + first.body.length + ' bytes')
  assert.deepEqual(Object.keys(JSON.parse(first.body)), ['controller', 'signer', 'tip', 'age_s'])
  assert.ok(perLookupUs < 1000, 'a cached lookup under 1 ms')
})

// The real server, with a stand-in sequentia-cli: the route is registered ahead of the site's
// catch-all and reaches the node only through ANCHOR_CLI/ANCHOR_DATADIR.
test('serve-public.js answers /delegation/<key> from ANCHOR_CLI', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'delegation-test-'))
  const log = path.join(dir, 'argv.log')
  const cli = path.join(dir, 'fake-cli.js')
  writeFileSync(cli, `#!${process.execPath}
const fs = require('fs')
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n')
const m = process.argv[3]
if (m === 'getblockchaininfo') console.log(JSON.stringify({ blocks: 4242, bestblockhash: ${JSON.stringify(HASH_B)} }, null, 2))
else if (m === 'getdelegationinfo') console.log(JSON.stringify({ ${JSON.stringify(ALICE)}: ${JSON.stringify(POOL)} }, null, 2))
else { console.error('error code: -32601'); process.exit(1) }
`, { mode: 0o755 })
  // Two ports the system hands out and nothing listens on: one for the server, and one for an
  // Ark operator that is not there.
  const freePort = () => new Promise(resolve => {
    const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) })
  })
  const port = await freePort()
  const nobody = await freePort()
  const child = spawn(process.execPath, [path.join(HERE, 'serve-public.js')], {
    env: {
      ...process.env, PORT: String(port), ANCHOR_CLI: cli, ANCHOR_DATADIR: path.join(dir, 'node'),
      SEQ_CLI: cli, FEERATES_CLI: cli, ARCA_OPERATOR: 'http://127.0.0.1:' + nobody, ARK_SYNC_SECONDS: '3600',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  t.after(() => { child.kill(); rmSync(dir, { recursive: true, force: true }) })
  await new Promise((resolve, reject) => {
    child.stdout.on('data', d => { if (String(d).includes('explorer (static+proxy) on')) resolve() })
    child.on('exit', code => reject(new Error('serve-public.js exited ' + code)))
  })
  const server = { address: () => ({ port }) }
  const hit = await get(server, '/delegation/' + ALICE)
  assert.equal(hit.status, 200)
  assert.deepEqual(hit.json, { controller: ALICE, signer: POOL, tip: { height: 4242, hash: HASH_B }, age_s: 0 })
  assert.equal(hit.headers['cache-control'], 'no-cache')
  assert.equal((await get(server, '/delegation/' + BOB)).json.signer, null)
  const bad = await get(server, '/delegation/..%2f..%2fetc%2fpasswd')
  assert.equal(bad.status, 400, 'a 400 from the route, not the catch-all redirect')
  assert.equal((await get(server, '/delegation/' + ALICE + ';id')).status, 400)
  const argv = readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  const dd = '-datadir=' + path.join(dir, 'node')
  assert.deepEqual(argv.filter(a => a[0] === dd), [[dd, 'getblockchaininfo'], [dd, 'getdelegationinfo'], [dd, 'getblockchaininfo']])
  assert.ok(existsSync(log))
})

test('the bracket compares block hashes: a new block at the same height is a moved tip', async () => {
  const { node, server } = await routeWith({ map: { [ALICE]: POOL }, tips: [info(10, HASH_A), info(10, HASH_B), info(10, HASH_B), info(10, HASH_B)] })
  try {
    const r = await get(server, '/delegation/' + ALICE)
    assert.equal(r.status, 200)
    assert.deepEqual(r.json.tip, { height: 10, hash: HASH_B }, 'the first read, bracketed by two blocks, was not used')
    assert.equal(node.calls.length, 6)
  } finally { server.close() }
})

test('the cache: the same answer inside 5 s, a new map and tip at 5 s', async () => {
  let t = 500
  const now = () => t
  const state = { height: 20, hash: HASH_A, map: { [ALICE]: POOL } }
  const { node, server } = await routeWith(state, { now })
  try {
    let r = await get(server, '/delegation/' + ALICE)
    assert.deepEqual([r.json.signer, r.json.tip.height], [POOL, 20])
    Object.assign(state, { height: 21, hash: HASH_B, map: { [ALICE]: BOB } })
    t += 4999
    r = await get(server, '/delegation/' + ALICE)
    assert.deepEqual([r.json.signer, r.json.tip.height, r.json.age_s, node.calls.length], [POOL, 20, 4, 3])
    t += 1
    r = await get(server, '/delegation/' + ALICE)
    assert.deepEqual([r.json.signer, r.json.tip, r.json.age_s, node.calls.length], [BOB, { height: 21, hash: HASH_B }, 0, 6])
  } finally { server.close() }
})

test('after a failure with nothing cached, the node is not asked again for 5 s', async () => {
  let t = 0
  const now = () => t
  const state = { height: 3, hash: HASH_A, map: { [ALICE]: POOL }, fail: true }
  const { node, server } = await routeWith(state, { now })
  try {
    assert.equal((await get(server, '/delegation/' + ALICE)).status, 502)
    const asked = node.calls.length
    state.fail = false
    for (const at of [2000, 4999]) {
      t = at
      assert.equal((await get(server, '/delegation/' + ALICE)).status, 502, 'at ' + at + ' ms')
      assert.equal(node.calls.length, asked, 'no call at ' + at + ' ms')
    }
    t = 5000
    const r = await get(server, '/delegation/' + ALICE)
    assert.deepEqual([r.status, r.json.signer], [200, POOL])
  } finally { server.close() }
})

test('the refresh window and the stale window are each the one configured', async () => {
  let t = 0
  const state = { height: 1, hash: HASH_A, map: { [ALICE]: POOL } }
  const node = stubNode(state)
  const snapshot = delegationSource({ call: node.call, now: () => t, ttlMs: 1000, staleMs: 3000 })
  await snapshot()
  t = 999; await snapshot(); assert.equal(node.calls.length, 3, 'cached inside ttlMs')
  t = 1000; await snapshot(); assert.equal(node.calls.length, 6, 'refreshed at ttlMs, not staleMs')
  state.fail = true
  t = 2500; assert.equal((await snapshot()).at, 1000, 'stale but younger than staleMs')
  t = 3999; assert.equal((await snapshot()).at, 1000)
  t = 4000; await assert.rejects(snapshot(), 'no answer at staleMs, not at ttlMs')
})

test('a client that ignores SIGTERM is killed at the timeout, and a new refresh follows the backoff', { timeout: 20000 }, async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'delegation-stuck-'))
  const log = path.join(dir, 'pids.log')
  const cli = path.join(dir, 'stuck-cli.js')
  writeFileSync(cli, `#!${process.execPath}
require('fs').appendFileSync(${JSON.stringify(log)}, process.pid + '\\n')
process.on('SIGTERM', () => {})
setInterval(() => {}, 1000)
`, { mode: 0o755 })
  const pids = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(Number) : []
  t.after(() => {
    for (const pid of pids()) try { process.kill(pid, 'SIGKILL') } catch {}
    rmSync(dir, { recursive: true, force: true })
  })
  let clock = 0
  const snapshot = delegationSource({ call: cliCaller(execFile, cli, path.join(dir, 'node'), 300), now: () => clock })
  const started = Date.now()
  await assert.rejects(snapshot())
  const took = Date.now() - started
  assert.ok(took < 5000, 'the refresh ended at the timeout, after ' + took + ' ms')
  assert.equal(pids().length, 1)
  const alive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }
  assert.equal(alive(pids()[0]), false, 'the stuck client is gone')
  clock = 2000
  await assert.rejects(snapshot())
  assert.equal(pids().length, 1, 'no new call inside the backoff')
  clock = 5000
  await assert.rejects(snapshot())
  assert.equal(pids().length, 2, 'the next refresh started')
  assert.equal(alive(pids()[1]), false)
})

test('a map past the buffer is a 502, never part of the map; 472,597 entries fit', { timeout: 120000 }, async (t) => {
  // sequentia-cli's format (UniValue write(2)): 2 spaces, "key": "value", a comma, a newline.
  const sample = JSON.stringify({ [key(1)]: key(2, '03'), [key(3)]: key(4, '03') }, null, 2)
  const perEntry = (sample.length - 3 + 1) / 2 // without "{\n" and "}", the last comma restored
  assert.equal(perEntry, 142)
  const size = (n) => n * 142 - 1 + 3 + 1 // the entries less the last comma, "{\n" and "}", a final newline
  assert.ok(size(472_597) <= MAX_BUFFER && size(472_598) > MAX_BUFFER)

  const dir = mkdtempSync(path.join(os.tmpdir(), 'delegation-big-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const cli = path.join(dir, 'big-cli.js')
  writeFileSync(cli, `#!${process.execPath}
const n = Number(process.env.ENTRIES)
if (process.argv[3] === 'getblockchaininfo') { console.log(JSON.stringify({ blocks: 9, bestblockhash: '${HASH_A}' }, null, 2)); return }
const parts = ['{\\n']
for (let i = 0; i < n; i++) parts.push('  "02' + i.toString(16).padStart(64, '0') + '": "03' + (i % 20).toString(16).padStart(64, '0') + '"' + (i < n - 1 ? ',' : '') + '\\n')
parts.push('}\\n')
process.stdout.write(parts.join(''))
`, { mode: 0o755 })
  const ask = async (entries) => {
    const wrapped = (file, args, opts, cb) => execFile(file, args, { ...opts, env: { ...process.env, ENTRIES: String(entries) } }, cb)
    const snapshot = delegationSource({ call: cliCaller(wrapped, cli, path.join(dir, 'node')) })
    const res = { headers: {} }
    res.set = (k, v) => { res.headers[k] = v; return res }
    res.status = c => { res.code = c; return res }
    res.json = b => { res.body = b; res.code = res.code || 200; return res }
    await delegationRoute(snapshot)({ path: '/delegation/02' + (7).toString(16).padStart(64, '0') }, res)
    return res
  }
  const over = await ask(472_598)
  assert.deepEqual([over.code, over.body.signer], [502, undefined])
  const fits = await ask(472_597)
  assert.deepEqual([fits.code, fits.body.signer], [200, '03' + (7).toString(16).padStart(64, '0')])
})

test('the default clock is monotonic: a wall-clock step backward changes no age', async () => {
  const realPerf = performance.now, realDate = Date.now
  let mono = 1000, wall = 1_900_000_000_000
  performance.now = () => mono
  Date.now = () => wall
  try {
    const state = { height: 5, hash: HASH_A, map: { [ALICE]: POOL } }
    const node = stubNode(state)
    const snapshot = delegationSource({ call: node.call })
    const handler = delegationRoute(snapshot)
    const ask = async () => {
      const res = { headers: {} }
      res.set = (k, v) => { res.headers[k] = v; return res }
      res.status = c => { res.code = c; return res }
      res.json = b => { res.body = b; res.code = res.code || 200; return res }
      await handler({ path: '/delegation/' + ALICE }, res)
      return res
    }
    await ask()
    wall -= 3_600_000 // the wall clock steps back an hour
    mono += 5000
    await ask()
    assert.equal(node.calls.length, 6, 'refreshed after 5 s of monotonic time')
    state.fail = true
    wall -= 3_600_000
    mono += 6000
    const r = await ask()
    assert.deepEqual([r.code, r.body.age_s], [200, 6])
    mono += 54_000
    assert.equal((await ask()).code, 502, 'past 60 s of monotonic time')
  } finally { performance.now = realPerf; Date.now = realDate }
})
