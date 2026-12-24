// Production server for the public explorer: serves the static build in
// esplora/dist (Sequentia at /, Bitcoin testnet4 at /testnet4/) and proxies the
// REST API to the local electrs instances. Run behind a Tailscale Funnel (or any
// TLS terminator) pointed at $PORT. No build tooling at runtime.
//
//   SEQ_ELECTRS=127.0.0.1:3003 T4_ELECTRS=127.0.0.1:3004 PORT=8080 \
//     DOWNLOAD_DIR=/path/to/release/artifacts node serve-public.js
//
// NOTE: requires Express 4 (the SPA '*' route below uses the v4 path syntax;
// Express 5 changed wildcard handling). See explorer/package.json.
const express = require('express')
const { intersectAtMinimum, combineFeeInfo } = require('./feerates')
const { competingBranches } = require('./parent-forks')
const { ROOT_HTML, FULL_MENU_HTML } = require('./menus')
const { faviconRoute } = require('./favicon-route')
const { downloadRoute, DEFAULT_DOWNLOAD_DIR } = require('./download-route')
const { pricesRoute } = require('./prices-route')
const http = require('http')
const path = require('path')

const DIST = path.join(__dirname, 'esplora', 'dist')
const SEQ_ELECTRS = process.env.SEQ_ELECTRS || '127.0.0.1:3003'
const T4_ELECTRS = process.env.T4_ELECTRS || '127.0.0.1:3004'
const SEQ_REGISTRY = process.env.SEQ_REGISTRY || '127.0.0.1:3005' // Sequentia Asset Registry
const SEQ_PRICES = process.env.SEQ_PRICES || '127.0.0.1:8088'      // price source (per-asset base prices)
const SEQ_PRICES_PATH = process.env.SEQ_PRICES_PATH || '/prices'     // its path (the price server's is /api/prices)
const SEQ_DEX = process.env.SEQ_DEX || '127.0.0.1:9945'           // SeqDEX daemon (Trade + cross-chain Xchain /v1/*)
const SEQ_SEQOB = process.env.SEQ_SEQOB || '127.0.0.1:9955'       // SeqOB order-book relay (/v1/offers, orderbook, /v1/lift) + WS /v1/ws
// THE OTHER RELAYS THE UNIFIED BOOK MERGES. The book shows offers from several
// relays, but a TAKE is an interactive courier session that must be opened against
// the relay actually HOLDING the offer — anywhere else answers "offer not found or
// not open". Proxying only :9955 meant every matched submarine / pure-LN offer was
// visible and unliftable. Same mount convention, one path per relay, WS included.
const SEQ_SEQOB_PLN = process.env.SEQ_SEQOB_PLN || '127.0.0.1:9965'     // submarine + pure-LN makers
const SEQ_SEQOB_SUBAS = process.env.SEQ_SEQOB_SUBAS || '127.0.0.1:9971' // sub-asset SELL makers
// The sub-asset BUY relay (:9966) had NO mount at all, so every offer resting on it was
// visible in the unified book and impossible to lift from a browser: the courier fell
// through to the default mount and dialled the wrong relay, which answers "offer not
// found or not open". That is the rail where the taker pays BTC on-chain and receives
// the asset over Lightning — unreachable from the web wallet for want of one line.
const SEQ_SEQOB_SUBASBUY = process.env.SEQ_SEQOB_SUBASBUY || '127.0.0.1:9966'
// Mount path -> upstream, for both the HTTP proxy and the WS upgrade handler.
const SEQOB_RELAYS = { '/seqob': SEQ_SEQOB, '/seqob-pln': SEQ_SEQOB_PLN, '/seqob-subas': SEQ_SEQOB_SUBAS, '/seqob-subasbuy': SEQ_SEQOB_SUBASBUY }
const PORT = process.env.PORT || 8080
// Optional release-artifact downloads and pages served at /download (the pages
// live in ConcatenaLabs/sequentia-testnet-ops under downloads/). Defaults to
// ./downloads next to this file; for a local run, point DOWNLOAD_DIR at a
// sequentia-testnet-ops/downloads checkout.
const DOWNLOAD_DIR = process.env.DOWNLOAD_DIR || DEFAULT_DOWNLOAD_DIR
// The SWK WebAssembly browser wallet served at /wallet (index.html + built
// pkg/). Defaults to ./wallet next to this file.
const WALLET_DIR = process.env.WALLET_DIR || path.join(__dirname, 'wallet')

// The Sequentia CLI, used for tx broadcast forwarding, fee-rate reads, anchor
// status and the mempool sweep below.
const { execFile } = require('child_process')
const SEQ_CLI = process.env.SEQ_CLI || '/root/Sequentia/src/sequentia-cli'

// Broadcast forwarding (see below): the PoS committee mesh doesn't relay externally-
// submitted txs to producers, so we push raw Sequentia txs straight to a producer.
// One or more producers to forward to (comma-separated datadirs). The first is
// the primary used by POST /api/tx; the backstop forwards to all of them.
const PRODUCER_DATADIR = process.env.PRODUCER_DATADIR || '/root/seq-testnet/node000'
const PRODUCER_DATADIRS = (process.env.PRODUCER_DATADIRS || PRODUCER_DATADIR)
  .split(',').map(s => s.trim()).filter(Boolean)
const BROADCAST_DATADIR = process.env.BROADCAST_DATADIR || '/root/sequentia/explorer-node'
const TXHEX_RE = /^[0-9a-fA-F]{2,400000}$/
const TXID_RE = /^[0-9a-f]{64}$/i
// Backstop: cap how many times a single tx is re-forwarded before we give up,
// so a permanently-unacceptable tx isn't retried forever (and the map evicted).
const BACKSTOP_MAX_ATTEMPTS = Number(process.env.BACKSTOP_MAX_ATTEMPTS || 30)
const backstopAttempts = new Map()                                // txid -> attempt count

const proxyTo = target => {
  const [host, port] = target.split(':')
  return (req, res) => {
    const headers = { ...req.headers, host: target }
    delete headers['accept-encoding']
    const up = http.request(
      { host, port: port || 80, method: req.method, path: req.url || '/', headers },
      r => { res.writeHead(r.statusCode, r.headers); r.pipe(res) }
    )
    up.on('error', e => { if (!res.headersSent) res.status(502); res.end('electrs proxy error: ' + e.message) })
    req.pipe(up)
  }
}

const app = express()
app.disable('x-powered-by')
// One trusted hop (the TLS terminator / Tailscale Funnel in front of us): trust
// exactly one proxy so req.ip is the real client, not a spoofable X-Forwarded-For.
app.set('trust proxy', 1)

// API proxies first (the /testnet4 prefix is stripped by the mount, so the
// upstream electrs sees /blocks/... etc). Order matters: /testnet4/api before /api.
app.use('/testnet4/api', proxyTo(T4_ELECTRS))

// Sequentia tx broadcast. The PoS committee mesh does not relay externally-submitted
// transactions to block producers, so a tx that only reaches the explorer node's mempool
// is never mined. Push the raw tx straight to a producer (which accepts, mines and relays
// it) plus the explorer node (so electrs indexes it immediately), and return the txid like
// esplora's POST /tx. GET /api/tx/:txid (queries) still falls through to electrs below.
// The hex is validated to [0-9a-f] so it can only ever be one argv element to sequentia-cli.
// BTC (/testnet4/api/tx) is untouched above — it relays on the real testnet4 network.
app.post('/api/tx', express.text({ type: () => true, limit: '500kb' }), (req, res) => {
  const rawhex = String(req.body || '').trim()
  if (!TXHEX_RE.test(rawhex)) return res.status(400).type('text').send('invalid transaction hex')
  const send = (dd, cb) => execFile(SEQ_CLI, ['-datadir=' + dd, 'sendrawtransaction', rawhex], { timeout: 25000 }, cb)
  // Recover the txid of the submitted hex without relying on stdout (the
  // "already in block chain" branch returns an empty stdout) and without parsing
  // the error string (it has none). The explorer node already has the tx, so
  // decoderawtransaction of the submitted hex yields the canonical txid.
  const recoverTxid = cb => execFile(SEQ_CLI, ['-datadir=' + BROADCAST_DATADIR, 'decoderawtransaction', rawhex],
    { timeout: 10000 }, (e, so) => {
      if (e) return cb(null)
      let d; try { d = JSON.parse(so) } catch { return cb(null) }
      cb(d && TXID_RE.test(String(d.txid || '')) ? String(d.txid) : null)
    })
  // Succeed if EITHER the producer or the explorer node accepts the tx. Both are
  // sent at once: one after the other, a slow producer held the wallet's answer for
  // both timeouts in turn. The first node to accept answers; when neither does,
  // both results are read to tell a benign re-broadcast from a refusal.
  let replied = false
  const reply = (status, body) => { if (replied) return; replied = true; res.status(status).type('text').send(body) }
  const results = {}
  let pending = 2
  const settle = () => {
    const p = results.p, b = results.b
    const emsg = String(p.stderr || (p.err && p.err.message) || b.stderr || (b.err && b.err.message) || '')
    if (/already in (block chain|mempool)|txn-already/i.test(emsg))  // benign re-broadcast: recover the txid
      return recoverTxid(txid => txid ? reply(200, txid) : reply(400, 'broadcast accepted but txid unavailable'))
    reply(400, emsg.trim().split('\n').pop() || 'broadcast failed')
  }
  const take = key => (err, stdout, stderr) => {
    results[key] = { err, stderr }
    pending -= 1
    const out = String(stdout || '').trim()
    if (TXID_RE.test(out)) return reply(200, out)                      // accepted -> txid, at once
    if (pending === 0) settle()
  }
  send(PRODUCER_DATADIR, take('p'))
  send(BROADCAST_DATADIR, take('b'))
})

app.use('/api', proxyTo(SEQ_ELECTRS))

// Sequentia Asset Registry (asset metadata). Mount strips /registry, so the
// upstream sees /index.minimal.json, /<assetid>, /health, POST /, etc.
app.use('/registry', proxyTo(SEQ_REGISTRY))

// Prices (per-asset base/USD prices, keyed by market symbol AND registry ticker), used by all UIs for the
// user-chosen reference-currency valuation. A direct route (not a mount) so the
// path is NOT stripped: GET /prices -> upstream /prices. Public, read-only.
app.get('/prices', pricesRoute(SEQ_PRICES, SEQ_PRICES_PATH))

// SeqDEX daemon: same-origin /dex -> :9945. Mount strips /dex, so the upstream
// sees /v1/markets, /v1/trade/*, /v1/xchain/* (and the reverse /v1/xchain/reverse/*).
app.use('/dex', proxyTo(SEQ_DEX))

// SeqOB order-book relay: same-origin /seqob -> :9955. Mount strips /seqob, so the
// upstream sees /v1/offers, /v1/market/{base}/{quote}/orderbook, /v1/lift. The WS
// courier /v1/ws is proxied via the server 'upgrade' handler below (proxyTo is HTTP-only).
app.use('/seqob', proxyTo(SEQ_SEQOB))
// The sibling relays, same convention (see SEQOB_RELAYS).
app.use('/seqob-pln', proxyTo(SEQ_SEQOB_PLN))
app.use('/seqob-subasbuy', proxyTo(SEQ_SEQOB_SUBASBUY))   // registered before the shorter sibling
app.use('/seqob-subas', proxyTo(SEQ_SEQOB_SUBAS))

// Compages bridge (Ethereum <-> Sequentia): same-origin /bridge -> :9950.
// The compages daemon serves both its web UI (at /) and its API (at /api/*);
// the mount strips /bridge, so the daemon sees / and /api/*. The bare /bridge
// is redirected to /bridge/ so the UI's relative asset/API URLs resolve under
// the prefix. The web app resolves its API from its own module URL, so it works
// behind this prefix unchanged.
const SEQ_BRIDGE = process.env.SEQ_BRIDGE || '127.0.0.1:9950'
// Express routing is non-strict, so '/bridge' also matches '/bridge/'; only the
// slash-less form needs the redirect (redirecting '/bridge/' would loop).
app.get('/bridge', (req, res, next) => {
  if (req.path === '/bridge') return res.redirect(301, '/bridge/')
  next()
})
app.use('/bridge', proxyTo(SEQ_BRIDGE))

// Release-artifact downloads + landing pages (before the SPA fallback so
// /download/* is served from DOWNLOAD_DIR, not the esplora index.html).
app.use('/download', downloadRoute(DOWNLOAD_DIR))

// SWK browser wallet (static page + WebAssembly pkg/; express serves .wasm with
// the application/wasm MIME). Before the SPA fallback so /wallet/* is its own.
// The wallet is a live-deployed app: `no-cache` makes every load REVALIDATE
// against the box (ETag/304 keeps repeat loads cheap) instead of the browser's
// heuristic freshness, which kept users on a stale swap.js for hours after a
// deploy — bugs stayed "fixed on the box, broken in the browser".
app.use('/wallet', express.static(WALLET_DIR, {
  setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache'),
}))

// Testnet faucet: same-origin /faucet -> :9960, served by the sequentia-faucet
// repo. The mount strips /faucet, so the service sees GET / for its page and
// POST / for a send, while callers keep the unchanged GET /faucet and
// POST /faucet. It used to live in this file; a faucet is not an explorer.
const SEQ_FAUCET = process.env.SEQ_FAUCET || '127.0.0.1:9960'
app.use('/faucet', proxyTo(SEQ_FAUCET))

// Fee-asset exchange rates (Sequentia any-asset-fees): GET /feerates returns the
// node's EFFECTIVE acceptance set {("bitcoin"|assetHex): rate} via getfeeexchangerates
// — i.e. static + non-stale dynamic rates, exactly what the node accepts for fees right
// now (stale dynamic entries are already dropped). The wallet uses these to let users
// pay a Sequentia tx fee in a non-policy asset. No user input → no injection surface;
// short-cached since rates move ~per block.
const FEERATES_CLI = process.env.FEERATES_CLI || SEQ_CLI
// THE NODES WE ACTUALLY BROADCAST TO. /feerates used to read ONE node (the
// explorer's), while POST /api/tx submits to the producer AND the explorer. Two
// daemons, two independent rate tables, coupled only by the price-server sidecar
// happening to feed both. Anything the wallet offered on the strength of the
// explorer's table could be refused by the producer, and the user got a generic
// "min relay fee not met" with nothing to act on.
//
// So this list must stay identical to the broadcast targets above. It is derived
// from the same constants for exactly that reason.
const FEERATES_DATADIRS = (process.env.FEERATES_DATADIRS
  ? process.env.FEERATES_DATADIRS.split(',').map(s => s.trim()).filter(Boolean)
  : [PRODUCER_DATADIR, BROADCAST_DATADIR])

const cliJson = (datadir, method, cb) =>
  execFile(FEERATES_CLI, ['-datadir=' + datadir, method], { timeout: 10000 }, (err, stdout) => {
    if (err) return cb(err)
    try { cb(null, JSON.parse(stdout)) } catch (e) { cb(e) }
  })

// Read one node's acceptance set, KEYED BY ASSET HEX.
//
// getfeeexchangerates keys by asset LABEL where the node has one and by hex
// otherwise, and labels are per-node configuration. Intersecting the raw maps
// would therefore compare a label on one node against a hex on another and
// silently produce an EMPTY intersection — which, now that an unlisted asset is
// simply not accepted, would take the whole fee market off the wallet. So every
// key is normalised through that node's own dumpassetlabels before comparison.
const nodeRatesByHex = (datadir, cb) => {
  cliJson(datadir, 'dumpassetlabels', (lerr, labels) => {
    if (lerr) return cb(lerr)
    const toHex = new Map(Object.entries(labels || {}))
    cliJson(datadir, 'getfeeexchangerates', (rerr, rates) => {
      if (rerr) return cb(rerr)
      const out = new Map()
      for (const [key, rate] of Object.entries(rates || {})) {
        const hex = toHex.get(key) || (/^[0-9a-f]{64}$/i.test(key) ? key.toLowerCase() : null)
        if (!hex) continue                       // a label this node cannot resolve is not comparable
        const n = Number(rate)
        if (Number.isFinite(n) && n > 0) out.set(hex, n)   // a 0 rate is listed but refused: not accepted
      }
      // Keep this node's preferred display key so the response shape does not change.
      const label = new Map()
      for (const [k, hex] of toHex) label.set(hex, k)
      cb(null, { rates: out, label })
    })
  })
}

let feeratesCache = { at: 0, body: null }
app.get('/feerates', (req, res) => {
  if (feeratesCache.body && Date.now() - feeratesCache.at < 15000) return res.type('json').send(feeratesCache.body)
  let pending = FEERATES_DATADIRS.length
  const results = []
  let failed = false
  FEERATES_DATADIRS.forEach((datadir, i) => {
    nodeRatesByHex(datadir, (err, r) => {
      if (!err) results[i] = r
      else failed = true
      if (--pending) return
      // Every node we broadcast to must answer. A node we cannot read is a node
      // that might refuse the fee, and publishing a set we cannot stand behind is
      // exactly the failure this endpoint exists to prevent.
      if (failed || results.filter(Boolean).length !== FEERATES_DATADIRS.length)
        return res.status(502).json({ error: 'fee rates unavailable' })

      const body = JSON.stringify(intersectAtMinimum(results), null, 2)
      feeratesCache = { at: Date.now(), body }
      res.type('json').send(body)
    })
  })
})

// Every fee asset as the nodes we broadcast to see it (getfeeassetinfo): GET /feeinfo answers
// { assets: { <hex>: { label, precision, registry_listed, market_price, accepted_by, nodes } } }.
// accepted_by out of nodes is the wallet's light: all of them accept a fee in the asset, some, or
// none. Same nodes as /feerates, so the two never disagree on who was asked. Short-cached.
let feeinfoCache = { at: 0, body: null }
app.get('/feeinfo', (req, res) => {
  if (feeinfoCache.body && Date.now() - feeinfoCache.at < 15000) return res.type('json').send(feeinfoCache.body)
  let pending = FEERATES_DATADIRS.length
  const results = []
  let failed = false
  FEERATES_DATADIRS.forEach((datadir, i) => {
    cliJson(datadir, 'getfeeassetinfo', (err, r) => {
      if (!err) results[i] = r
      else failed = true
      if (--pending) return
      if (failed || results.filter(Boolean).length !== FEERATES_DATADIRS.length)
        return res.status(502).json({ error: 'fee asset info unavailable' })
      const body = JSON.stringify({ assets: combineFeeInfo(results) }, null, 2)
      feeinfoCache = { at: Date.now(), body }
      res.type('json').send(body)
    })
  })
})

// How busy the next block is, from the node that builds blocks (getmempoolcongestion): the queue
// in blocks and the cheapest rate that still makes the next block, optionally converted into a
// fee asset (?asset=<label or hex>). Short-cached per asset.
const congestionCache = new Map()
app.get('/congestion', (req, res) => {
  const asset = String(req.query.asset || '')
  if (asset && !/^([0-9a-fA-F]{64}|[A-Za-z0-9._-]{1,32})$/.test(asset)) return res.status(400).json({ error: 'bad asset' })
  const hit = congestionCache.get(asset)
  if (hit && Date.now() - hit.at < 10000) return res.type('json').send(hit.body)
  execFile(FEERATES_CLI, ['-datadir=' + PRODUCER_DATADIR, 'getmempoolcongestion', ...(asset ? [asset] : [])],
    { timeout: 10000 }, (err, stdout) => {
      if (err) return res.status(502).json({ error: 'congestion unavailable' })
      try { JSON.parse(stdout) } catch { return res.status(502).json({ error: 'congestion unreadable' }) }
      congestionCache.set(asset, { at: Date.now(), body: stdout })
      res.type('json').send(stdout)
    })
})

// The fee rate the producer estimates for confirmation within ?blocks=N (1-1008, default 2),
// optionally in a fee asset (?asset=<label or hex>): estimatesmartfee, which answers the asset's
// own atoms per kvB beside the reference rate. Short-cached per target and asset.
const estimateCache = new Map()
app.get('/estimatefee', (req, res) => {
  const blocks = req.query.blocks === undefined ? 2 : Number(req.query.blocks)
  if (!Number.isInteger(blocks) || blocks < 1 || blocks > 1008) return res.status(400).json({ error: 'blocks must be a whole number from 1 to 1008' })
  const asset = String(req.query.asset || '')
  if (asset && !/^([0-9a-fA-F]{64}|[A-Za-z0-9._-]{1,32})$/.test(asset)) return res.status(400).json({ error: 'bad asset' })
  const key = blocks + ':' + asset
  const hit = estimateCache.get(key)
  if (hit && Date.now() - hit.at < 30000) return res.type('json').send(hit.body)
  execFile(FEERATES_CLI, ['-datadir=' + PRODUCER_DATADIR, 'estimatesmartfee', String(blocks), 'conservative', ...(asset ? [asset] : [])],
    { timeout: 10000 }, (err, stdout) => {
      if (err) return res.status(502).json({ error: 'estimate unavailable' })
      try { JSON.parse(stdout) } catch { return res.status(502).json({ error: 'estimate unreadable' }) }
      estimateCache.set(key, { at: Date.now(), body: stdout })
      res.type('json').send(stdout)
    })
})

// Anchor read (Sequentia's Bitcoin-anchor view) for the wallet's cross-chain
// MAKER anchor gate: a secret-holding reverse maker must SELF-DERIVE a Sequentia
// block's anchor height before revealing its secret (the esplora REST API does
// not surface the custom anchor_height header field). Read-only node RPC. The
// block hash is strictly validated so it can only ever be one argv element.
const ANCHOR_CLI = process.env.ANCHOR_CLI || SEQ_CLI
const ANCHOR_DATADIR = process.env.ANCHOR_DATADIR || BROADCAST_DATADIR
app.get('/anchor/:hash', (req, res) => {
  const h = String(req.params.hash || '')
  if (!/^[0-9a-f]{64}$/.test(h)) return res.status(400).json({ error: 'bad block hash' })
  execFile(ANCHOR_CLI, ['-datadir=' + ANCHOR_DATADIR, 'getblockheader', h, 'true'], { timeout: 10000 }, (err, stdout) => {
    if (err) return res.status(502).json({ error: 'anchor unavailable' })
    try {
      const hdr = JSON.parse(stdout)
      // Header anchorstatus (standing/replaced/undecided) describes this block.
      // /anchorstatus reports getanchorstatus's separate node health ("ok").
      res.json({ anchorheight: hdr.anchorheight, anchorhash: hdr.anchorhash, height: hdr.height, confirmations: hdr.confirmations,
                 poscertified: hdr.poscertified, poscountersigs: hdr.poscountersigs, posquorum: hdr.posquorum,
                 posfinal: hdr.posfinal, posstatus: hdr.posstatus, anchorstatus: hdr.anchorstatus,
                 anchordepth: hdr.anchordepth, proofheight: hdr.proofheight, unresolvedconflict: hdr.unresolvedconflict,
                 chain_operational: hdr.chain_operational, healthy_chain: hdr.healthy_chain })
    } catch { res.status(502).json({ error: 'anchor parse' }) }
  })
})
let anchorStatusCache = { at: 0, body: null }
app.get('/anchorstatus', (req, res) => {
  if (anchorStatusCache.body && Date.now() - anchorStatusCache.at < 5000) return res.type('json').send(anchorStatusCache.body)
  execFile(ANCHOR_CLI, ['-datadir=' + ANCHOR_DATADIR, 'getanchorstatus'], { timeout: 10000 }, (err, stdout) => {
    if (err) return res.status(502).json({ error: 'anchorstatus unavailable' })
    anchorStatusCache = { at: Date.now(), body: stdout }
    res.type('json').send(stdout)
  })
})

// Chain health for the status page and its checker (/status/): the tip's height
// and age, and whether its Bitcoin anchor is current. The verdict is in
// chainstatus.js. A slow chain is HTTP 200 with `ok` flags false, so it reads
// as a verdict rather than as an outage of this endpoint; only an unreadable
// node answers 502.
const { chainVerdict, DEFAULT_LIMITS } = require('./chainstatus')
const CHAIN_LIMITS = {
  blockLateSeconds: Number(process.env.CHAIN_BLOCK_LATE_SECONDS || DEFAULT_LIMITS.blockLateSeconds),
  blockStalledSeconds: Number(process.env.CHAIN_BLOCK_STALLED_SECONDS || DEFAULT_LIMITS.blockStalledSeconds),
  anchorMaxBehind: Number(process.env.CHAIN_ANCHOR_MAX_BEHIND || DEFAULT_LIMITS.anchorMaxBehind),
}
const anchorNodeJson = method => new Promise((resolve, reject) =>
  execFile(ANCHOR_CLI, ['-datadir=' + ANCHOR_DATADIR, method], { timeout: 10000 }, (err, stdout) => {
    if (err) return reject(err)
    try { resolve(JSON.parse(stdout)) } catch (e) { reject(e) }
  }))
const t4TipHeight = () => new Promise(resolve => {
  const [host, port] = T4_ELECTRS.split(':')
  const req = http.get({ host, port, path: '/blocks/tip/height', timeout: 5000 }, r => {
    let body = ''
    r.on('data', c => { body += c })
    r.on('end', () => { const n = Number(body); resolve(r.statusCode === 200 && Number.isInteger(n) ? n : null) })
  })
  req.on('timeout', () => req.destroy())
  req.on('error', () => resolve(null))
})
let chainStatusCache = { at: 0, body: null }
app.get('/chainstatus', async (req, res) => {
  res.set('Cache-Control', 'no-cache')
  if (chainStatusCache.body && Date.now() - chainStatusCache.at < 10000) return res.json(chainStatusCache.body)
  try {
    const [info, anchor, btcHeight, forks] = await Promise.all([anchorNodeJson('getblockchaininfo'), anchorNodeJson('getanchorstatus'), t4TipHeight(), t4Forks()])
    const body = chainVerdict({ info, anchor, btcHeight, forks, now: Math.floor(Date.now() / 1000), limits: CHAIN_LIMITS })
    chainStatusCache = { at: Date.now(), body }
    res.json(body)
  } catch { res.status(502).json({ error: 'chain status unavailable' }) }
})

// Which signer a staking key's stake is lent to (delegation.js): GET /delegation/<controller>
// answers one entry of the anchor node's getdelegationinfo map, with the block the node named
// before and after the map was read. The whole map is read (no argument, nothing from the
// request reaches the node) in at most one refresh every 5 s whatever the request rate: three
// calls, or six with two reads of the map when the tip moved during the first.
const { cliCaller, delegationSource, mountDelegation } = require('./delegation')
mountDelegation(app, delegationSource({ call: cliCaller(execFile, ANCHOR_CLI, ANCHOR_DATADIR) }))

// Competing testnet4 chains near the tip (parent-forks.js): while one exists Sequentia anchors no
// block past the fork, and a swap with an on-chain BTC leg waits for the anchor. The wallet reads
// this to say so. Before the /testnet4/api proxy's catch-all page route; cached 30 s.
const T4_CLI = process.env.T4_CLI || '/root/bitcoin-28.1/bin/bitcoin-cli'
const T4_DATADIR = process.env.T4_DATADIR || '/root/.bitcoin'
let t4ForksCache = { at: 0, body: null }
// testnet4's competing chains, cached 30 s; null when bitcoind does not answer.
const t4Forks = () => new Promise(resolve => {
  if (t4ForksCache.body && Date.now() - t4ForksCache.at < 30000) return resolve(t4ForksCache.body)
  execFile(T4_CLI, ['-datadir=' + T4_DATADIR, '-testnet4', 'getchaintips'], { timeout: 10000, maxBuffer: 1 << 22 }, (err, stdout) => {
    if (err) return resolve(null)
    try { t4ForksCache = { at: Date.now(), body: competingBranches(JSON.parse(stdout)) }; resolve(t4ForksCache.body) } catch { resolve(null) }
  })
})
app.get('/testnet4/forks', async (req, res) => {
  const body = await t4Forks()
  if (!body) return res.status(502).json({ error: 'testnet4 chain tips unavailable' })
  res.json(body)
})

// The Ark section's data (ark-index.js): a mirror of the rounds and batch trees the Ark
// operator publishes (its public `rounds` and `tree` calls), refreshed every
// ARK_SYNC_SECONDS, and what the chain shows of each, read from this server's own electrs.
// ARCA_OPERATOR is the operator's base URL, the path its `/v1/` calls sit under.
const ark = require('./ark-index')
const https = require('https')
const ARCA_OPERATOR = (process.env.ARCA_OPERATOR || 'http://127.0.0.1:3535').replace(/\/+$/, '')
const ARK_SYNC_SECONDS = Number(process.env.ARK_SYNC_SECONDS || 30)
const ARK_MAX_ROUNDS = Number(process.env.ARK_MAX_ROUNDS || 20000)
// Calls to the operator are paced to at most ARK_CALLS_PER_SECOND, the mirror's and the pages'
// together: its public reads are budgeted per source, and this server is one source.
const ARK_CALL_GAP_MS = 1000 / Number(process.env.ARK_CALLS_PER_SECOND || 8)
const jsonRequest = (url, { method = 'GET', body, timeout = 10000 } = {}) => new Promise((resolve, reject) => {
  const u = new URL(url)
  const data = body == null ? null : JSON.stringify(body)
  const req = (u.protocol == 'https:' ? https : http).request(u, {
    method, timeout,
    headers: data == null ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) },
  }, r => {
    let b = ''
    r.setEncoding('utf8')
    r.on('data', c => { b += c; if (b.length > 16 << 20) req.destroy(new Error('answer too large')) })
    r.on('end', () => {
      if (r.statusCode == 404) return resolve(null)
      if (r.statusCode != 200) return reject(new Error(`${u.pathname}: HTTP ${r.statusCode}`))
      try { resolve(JSON.parse(b)) } catch (e) { reject(e) }
    })
  })
  req.on('timeout', () => req.destroy(new Error('timed out')))
  req.on('error', reject)
  req.end(data)
})
let arkLastCall = 0
const arkPost = async (call, body) => {
  const wait = Math.max(0, arkLastCall + ARK_CALL_GAP_MS - Date.now())
  arkLastCall = Date.now() + wait
  if (wait) await new Promise(r => setTimeout(r, wait))
  return jsonRequest(`${ARCA_OPERATOR}/v1/${call}`, { method: 'POST', body })
}
const electrs = path => jsonRequest(`http://${SEQ_ELECTRS}${path}`)
const arkMirror = new ark.ArkMirror({ post: arkPost, index: new ark.ArkIndex({ maxRounds: ARK_MAX_ROUNDS }),
  onError: e => console.warn('ark mirror:', e.message) })
let arkSyncing = false
const arkSync = () => {
  if (arkSyncing) return
  arkSyncing = true
  arkMirror.sync().finally(() => { arkSyncing = false })
}
arkSync()
setInterval(arkSync, ARK_SYNC_SECONDS * 1000)

// Answers cached a short while: a chain read per page view is enough.
const arkCache = new Map()
const arkCached = (key, ms, make) => {
  const hit = arkCache.get(key)
  if (hit && Date.now() - hit.at < ms) return hit.value
  const value = make()
  if (arkCache.size > 5000) arkCache.clear()
  arkCache.set(key, { at: Date.now(), value })
  value.catch(() => arkCache.delete(key))
  return value
}
const arkTx = txid => arkCached('tx:' + txid, 60000, () => electrs(`/tx/${txid}`))
const arkOutspend = (txid, vout) => arkCached(`os:${txid}:${vout}`, 15000, () => electrs(`/tx/${txid}/outspend/${vout}`))
const arkBoard = leafId => arkCached('board:' + leafId, 15000, () => arkPost('board_status', { leaf_id: leafId }).catch(() => null))
// The transactions spending a transaction's taproot outputs, at most eight: what a
// board's funding is recognised by.
const arkSpenders = async tx => {
  const outs = await arkCached('oss:' + tx.txid, 15000, () => electrs(`/tx/${tx.txid}/outspends`)) || []
  const picks = outs.map((o, vout) => ({ o, vout })).filter(({ o, vout }) => o && o.spent && ark.programOf((tx.vout[vout] || {}).scriptpubkey)).slice(0, 8)
  return Promise.all(picks.map(async ({ o, vout }) => ({ vout, spender: await arkTx(o.txid).catch(() => null) })))
}

const TEMPLATE_WORDS = {
  'vtxo-1': 'coin', 'vtxo-2': 'coin', 'board-1': 'coin brought in by a board', 'htlc-1': 'coin held for a payment until it settles',
  'order-2': 'resting order', 'order-3': 'resting order', 'landing-1': 'coin of a supervised asset',
  'enclave-1': 'coin of a restricted asset', 'channel-1': 'channel coin',
}
const arkRoundJson = async round => {
  const outspends = await arkCached('oss:' + round.txid, 15000, () => electrs(`/tx/${round.txid}/outspends`)).catch(() => null)
  const batches = await Promise.all(round.batches.map(async b => {
    const o = outspends && outspends[b.vout]
    const spender = o && o.spent ? await arkTx(o.txid).catch(() => null) : null
    const chain = !outspends ? { state: 'unknown', words: 'not readable now' }
      : round.state == 'lost' ? { state: 'lost', words: 'never came to be' }
      : ark.batchStateWords(spender, arkMirror.index)
    return { vout: b.vout, kind: b.kind, asset: b.asset, coins: b.leaves, value: b.value, read: b.tree, templates: b.template, state: chain.state, words: chain.words, txid: chain.txid || null }
  }))
  const totals = {}
  for (const b of batches) if (b.asset) totals[b.asset] = (BigInt(totals[b.asset] || 0) + BigInt(b.value)).toString()
  return { kind: 'round', number: round.number, txid: round.txid, state: round.state, words: ark.roundStateWords(round.state),
    coins: batches.reduce((n, b) => n + b.coins, 0), totals, batches }
}
const arkCoinJson = async place => {
  const index = arkMirror.index
  const round = index.round(place.round)
  const state = await ark.coinState(place, round, { outspend: arkOutspend, getTx: arkTx })
  return { kind: 'coin', leaf_id: place.leaf_id, round: place.number, round_txid: place.round, round_state: round ? round.state : null,
    round_words: round ? ark.roundStateWords(round.state) : null, batch_vout: place.batch_vout, place: place.index + 1,
    coins_in_batch: (round && (round.batches.find(b => b.vout == place.batch_vout) || {}).leaves) || null,
    levels: place.depth, template: place.template, what: TEMPLATE_WORDS[place.template] || 'coin',
    value: place.value, asset: place.asset, state: state.state, words: state.words, note: state.note || null, txid: state.txid || null }
}
const BOARD_WORDS = { pending: 'registered, waiting for its transaction to be final', credited: 'credited: its coin is in the Ark', lost: 'lost: its transaction will not confirm' }
const arkBoardJson = (leafId, b) => ({ kind: 'board', leaf_id: leafId, txid: b.txid, vout: b.vout, state: b.state,
  words: BOARD_WORDS[b.state] || b.state, finality: b.finality, exit_deadline: b.exit_deadline || null, expiry: b.expiry || null })

const HEX64 = /^[0-9a-f]{64}$/
// A miss while the mirror is still on its first pass says so: the round may not be read yet.
const arkSend = (res, p) => p.then(body => body ? res.json(body) : res.status(404).json({ error: 'not found', syncing: !arkMirror.synced }),
  () => res.status(502).json({ error: 'not readable now' }))
app.get('/ark-index/status', (req, res) => {
  const ix = arkMirror.index
  res.json({ synced: arkMirror.synced, rounds: ix.rounds.size, coins: ix.leaves.size, last_round: ix.lastNumber() || null,
    last_sync_age_seconds: arkMirror.lastSync ? Math.round((Date.now() - arkMirror.lastSync) / 1000) : null, error: arkMirror.lastError })
})
// The latest rounds, newest first.
app.get('/ark-index/rounds', (req, res) => {
  const ix = arkMirror.index, n = Math.min(Math.max(Number(req.query.limit) || 10, 1), 50)
  const numbers = [...ix.byNumber.keys()].sort((a, b) => b - a).slice(0, n)
  res.json({ rounds: numbers.map(k => ix.rounds.get(ix.byNumber.get(k))).map(r => ({ number: r.number, txid: r.txid, state: r.state,
    words: ark.roundStateWords(r.state), coins: r.batches.reduce((n, b) => n + b.leaves, 0), batches: r.batches.length })) })
})
app.get('/ark-index/round/:id', (req, res) => {
  const id = String(req.params.id).toLowerCase()
  if (!/^\d{1,12}$/.test(id) && !HEX64.test(id)) return res.status(400).json({ error: 'a round is a txid or a number' })
  const round = arkMirror.index.round(id)
  if (!round) return res.status(404).json({ error: 'not found', syncing: !arkMirror.synced })
  arkSend(res, arkCached('round:' + round.txid, 10000, () => arkRoundJson(round)))
})
app.get('/ark-index/coin/:id', (req, res) => {
  const id = String(req.params.id).toLowerCase()
  if (!HEX64.test(id)) return res.status(400).json({ error: 'a coin id is 64 hex digits' })
  const place = arkMirror.index.leaves.get(id)
  if (place) return arkSend(res, arkCached('coin:' + id, 10000, () => arkCoinJson(place)))
  arkSend(res, arkBoard(id).then(b => b && b.txid ? arkBoardJson(id, b) : null))
})
// A round txid, a round number or a coin id, whichever it is.
app.get('/ark-index/find/:q', (req, res) => {
  const q = String(req.params.q).trim().toLowerCase()
  const ix = arkMirror.index
  if (/^\d{1,12}$/.test(q) || (HEX64.test(q) && ix.rounds.has(q))) {
    const round = ix.round(q)
    if (!round) return res.status(404).json({ error: 'not found', syncing: !arkMirror.synced })
    return arkSend(res, arkCached('round:' + round.txid, 10000, () => arkRoundJson(round)))
  }
  if (!HEX64.test(q)) return res.status(400).json({ error: 'search by a round txid, a round number or a coin id' })
  const place = ix.leaves.get(q)
  if (place) return arkSend(res, arkCached('coin:' + q, 10000, () => arkCoinJson(place)))
  arkSend(res, arkBoard(q).then(b => b && b.txid ? arkBoardJson(q, b) : null))
})
// What a transaction is to the Ark, for the label on its page: { role: null } when nothing.
app.get('/ark-index/tx/:txid', (req, res) => {
  const txid = String(req.params.txid).toLowerCase()
  if (!HEX64.test(txid)) return res.status(400).json({ error: 'bad txid' })
  arkSend(res, arkCached('role:' + txid, 15000, async () => {
    const tx = await arkTx(txid)
    if (!tx) return { txid, role: null }
    return { txid, ...((await ark.txRole(tx, arkMirror.index, { board: arkBoard, spenders: arkSpenders })) || { role: null }) }
  }))
})

// The two menu pages, the public front door at / and the unlinked full menu at /secretfullmenu,
// are generated once at start-up by menus.js.

app.get('/', (req, res) => res.type('html').send(ROOT_HTML))
app.get('/favicon.ico', faviconRoute())
app.get('/secretfullmenu', (req, res) => res.type('html').send(FULL_MENU_HTML))
// The room-to-receive service's public figures. The page is static and reads them from the LSP's
// /stats/inbound (behind /lsp/ on the box), so it holds no data of its own.
app.get('/liquidity', (req, res) => res.sendFile(path.join(__dirname, 'liquidity.html')))


// Static assets (serves dist/explorer/**, dist/testnet4/**). express.static itself redirects the
// bare /explorer -> /explorer/ and serves dist/explorer/index.html for /explorer/.
app.use(express.static(DIST))

// SPA fallbacks: client-side routes (e.g. /explorer/block/<hash>) -> the right index.html.
app.get('/explorer/*', (req, res) => res.sendFile(path.join(DIST, 'explorer', 'index.html')))
app.get('/testnet4/*', (req, res) => res.sendFile(path.join(DIST, 'testnet4', 'index.html')))
app.get('*', (req, res) => res.redirect('/')) // unknown path -> the front door

// Backstop: every 20s, forward any still-unbroadcast tx in the explorer node's mempool to
// a producer, so nothing sits unmined even if it arrived before this server started or via
// a path other than POST /api/tx. txids come from the node's own mempool, never from users.
setInterval(() => {
  execFile(SEQ_CLI, ['-datadir=' + BROADCAST_DATADIR, 'getrawmempool', 'true'], { timeout: 15000 }, (err, stdout) => {
    if (err) return
    let m; try { m = JSON.parse(stdout) } catch { return }
    const live = new Set(Object.keys(m))
    // Evict bookkeeping for txs that have left the mempool (mined or dropped).
    for (const txid of backstopAttempts.keys()) if (!live.has(txid)) backstopAttempts.delete(txid)
    for (const [txid, info] of Object.entries(m)) {
      if (!info || !info.unbroadcast) continue
      const attempts = backstopAttempts.get(txid) || 0
      if (attempts >= BACKSTOP_MAX_ATTEMPTS) {                          // give up: likely permanently unacceptable
        if (attempts === BACKSTOP_MAX_ATTEMPTS) {                       // log once, then stop touching it
          console.warn(`backstop: dropping ${txid} after ${attempts} forward attempts`)
          backstopAttempts.set(txid, attempts + 1)
        }
        continue
      }
      backstopAttempts.set(txid, attempts + 1)
      execFile(SEQ_CLI, ['-datadir=' + BROADCAST_DATADIR, 'getrawtransaction', txid], { timeout: 15000 }, (e, hex) => {
        if (e || !hex) return
        const raw = String(hex).trim()
        for (const dd of PRODUCER_DATADIRS)                             // forward to every configured producer
          execFile(SEQ_CLI, ['-datadir=' + dd, 'sendrawtransaction', raw], { timeout: 20000 }, () => {})
      })
    }
  })
}, 20000)

const server = http.createServer(app)

// Proxy WebSocket upgrades for the SeqOB lift courier: /seqob/v1/ws -> :9955/v1/ws.
// proxyTo() above is HTTP-only; the order-book lift is an interactive WS exchange,
// so we hand the raw upgraded socket through to seqobd and pipe both directions.
server.on('upgrade', (req, socket, head) => {
  // Route to the relay whose mount this is. Longest mount first, so /seqob-pln is
  // not swallowed by the /seqob prefix.
  const mount = Object.keys(SEQOB_RELAYS)
    .sort((a, b) => b.length - a.length)
    .find((m) => req.url && req.url.startsWith(m + '/'))
  if (!mount) { socket.destroy(); return }
  const upstream = SEQOB_RELAYS[mount]
  const upstreamPath = req.url.slice(mount.length) || '/'   // strip the mount, mirroring app.use
  const [host, port] = upstream.split(':')
  const up = http.request({
    host, port: port || 80, method: req.method, path: upstreamPath,
    headers: { ...req.headers, host: upstream },
  })
  up.on('upgrade', (upRes, upSocket, upHead) => {
    let resp = `HTTP/1.1 ${upRes.statusCode} ${upRes.statusMessage}\r\n`
    for (let i = 0; i < upRes.rawHeaders.length; i += 2) resp += `${upRes.rawHeaders[i]}: ${upRes.rawHeaders[i + 1]}\r\n`
    socket.write(resp + '\r\n')
    if (upHead && upHead.length) socket.write(upHead)
    upSocket.pipe(socket); socket.pipe(upSocket)
    upSocket.on('error', () => socket.destroy())
    socket.on('error', () => upSocket.destroy())
  })
  up.on('error', () => socket.destroy())
  if (head && head.length) up.write(head)
  up.end()
})

server.listen(PORT, () =>
  console.log(`explorer (static+proxy) on :${PORT}  /ark-index<-${ARCA_OPERATOR}  /api->${SEQ_ELECTRS}  /testnet4/api->${T4_ELECTRS}  /dex->${SEQ_DEX}  /seqob->${SEQ_SEQOB} (+ws)  /download->${DOWNLOAD_DIR}  /wallet->${WALLET_DIR}  /faucet->${SEQ_FAUCET}`))
