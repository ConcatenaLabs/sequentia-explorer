// GET /delegation/<controller>: which signer a staking key's stake is lent to, as this server's
// node sees it.
//
// A delegation record's script commits to the signer as well as to the staker's key, so a
// wallet that knows only its own key cannot compute the record's address. The node already
// keeps the live map: getdelegationinfo answers { controller key: signer key } for every
// unspent delegation record. This route reads that whole map (the node is never given
// anything from the request) and answers one entry of it.
//
// One read of the node serves everyone. The map and the block it was read at are cached for
// TTL_MS; requests that arrive during a refresh share the one read in flight; a failed refresh
// keeps serving the last good answer while it is younger than STALE_MS (the answer's age_s
// says how old it is), and after that the route answers 502. A failed refresh is not tried
// again for TTL_MS either. Request volume therefore never becomes node load: at most one read
// every TTL_MS, whatever the rate of requests and whether or not the node answers.
//
// The map and the tip cannot be read in one call, so the tip is read before and after the map
// and the map is used only when the two agree (once more if not, then 502). A block that
// connects while the map is read moves the tip the second read sees, so equal tips mean no
// block was connected in between.

const TTL_MS = 5000
const STALE_MS = 60000
// A cli answer for 50,000 delegations is about 7 MB; execFile's default buffer is 1 MiB.
const MAX_BUFFER = 64 * 1024 * 1024

const CONTROLLER_RE = /^0[23][0-9a-f]{64}$/
const BLOCK_HASH_RE = /^[0-9a-f]{64}$/
// The node prints public keys as hex: 33 bytes compressed, 65 bytes otherwise.
const isKeyHex = (s) => typeof s === 'string' && (s.length === 66 || s.length === 130) && /^[0-9a-f]+$/.test(s)

const BAD_KEY = 'The controller must be a compressed public key: 66 lowercase hex characters beginning 02 or 03.'

// sequentia-cli as a JSON reader: `method` only, never an argument, and never anything
// from a request.
function cliCaller (execFile, cli, datadir, timeout = 10000) {
  return (method) => new Promise((resolve, reject) =>
    execFile(cli, ['-datadir=' + datadir, method], { timeout, maxBuffer: MAX_BUFFER }, (err, stdout) => {
      if (err) return reject(err)
      try { resolve(JSON.parse(stdout)) } catch (e) { reject(e) }
    }))
}

function tipOf (info) {
  if (!info || typeof info !== 'object') throw new Error('getblockchaininfo: not an object')
  const { blocks: height, bestblockhash: hash } = info
  if (!Number.isSafeInteger(height) || height < 0 || !BLOCK_HASH_RE.test(String(hash))) {
    throw new Error('getblockchaininfo: no height and best block hash')
  }
  return { height, hash }
}

function mapOf (answer) {
  if (!answer || typeof answer !== 'object' || Array.isArray(answer)) throw new Error('getdelegationinfo: not an object')
  const map = new Map()
  for (const [controller, signer] of Object.entries(answer)) {
    if (!isKeyHex(controller) || !isKeyHex(signer)) throw new Error('getdelegationinfo: an entry that is not two hex keys')
    map.set(controller, signer)
  }
  return map
}

// The cached map and the tip it was read at. call(method) resolves to the node's parsed answer.
function delegationSource ({ call, now = Date.now, ttlMs = TTL_MS, staleMs = STALE_MS }) {
  let good = null // { map, tip, at }
  let inflight = null
  let failed = null // { at, error }: the last failed refresh, so a failing node is asked once per ttlMs too

  const readOnce = async () => {
    const before = tipOf(await call('getblockchaininfo'))
    const map = mapOf(await call('getdelegationinfo'))
    const after = tipOf(await call('getblockchaininfo'))
    return before.hash === after.hash ? { map, tip: before } : null
  }
  const read = async () => {
    const r = (await readOnce()) || (await readOnce())
    if (!r) throw new Error('the tip moved during both reads of the delegation map')
    return { ...r, at: now() }
  }

  // Resolves to { map, tip, at }, or rejects when there is no answer young enough to give.
  return async function snapshot () {
    if (good && now() - good.at < ttlMs) return good
    const fallback = (e) => {
      if (good && now() - good.at < staleMs) return good
      throw e
    }
    if (!inflight && failed && now() - failed.at < ttlMs) return fallback(failed.error)
    inflight = inflight || read()
      .then(r => { good = r; failed = null; return r }, e => { failed = { at: now(), error: e }; throw e })
      .finally(() => { inflight = null })
    try {
      return await inflight
    } catch (e) {
      return fallback(e)
    }
  }
}

// The handler for every path under /delegation. The key is taken from the raw (undecoded)
// path, so an encoded slash or dot can never turn into something that passes the check.
function delegationRoute (snapshot, now = Date.now) {
  return async (req, res) => {
    res.set('Cache-Control', 'no-cache')
    const controller = String(req.path || '').replace(/^\/delegation\/?/, '')
    if (!CONTROLLER_RE.test(controller)) return res.status(400).json({ error: BAD_KEY })
    let s
    try {
      s = await snapshot()
    } catch {
      return res.status(502).json({ error: 'The delegation map could not be read from the node.' })
    }
    res.json({
      controller,
      signer: s.map.get(controller) || null,
      tip: { height: s.tip.height, hash: s.tip.hash },
      age_s: Math.max(0, Math.floor((now() - s.at) / 1000)),
    })
  }
}

// Registers the route on an Express app: /delegation, /delegation/ and everything under it,
// so a malformed key is a 400 from this route rather than the site's catch-all redirect.
function mountDelegation (app, snapshot, now = Date.now) {
  app.get(/^\/delegation(\/.*)?$/, delegationRoute(snapshot, now))
}

module.exports = { cliCaller, delegationSource, delegationRoute, mountDelegation, CONTROLLER_RE, TTL_MS, STALE_MS, MAX_BUFFER }
