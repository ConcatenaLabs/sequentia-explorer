// GET /delegation/<controller>: which signer a staking key's stake is lent to, as this server's
// node sees it.
//
// A delegation record's script commits to the signer as well as to the staker's key, so a
// wallet that knows only its own key cannot compute the record's address. The node already
// keeps the live map: getdelegationinfo answers { controller key: signer key } for every
// unspent delegation record. This route reads that whole map (the node is never given
// anything from the request) and answers one entry of it.
//
// One refresh serves everyone. The map and the block it was read at are cached for TTL_MS;
// requests that arrive during a refresh share the one refresh in flight; a failed refresh keeps
// serving the last good answer while it is younger than STALE_MS (the answer's age_s says how
// old it is), and after that the route answers 502. A failed refresh is not tried again for
// TTL_MS either. Request volume therefore never becomes node load: at most one refresh every
// TTL_MS, whatever the rate of requests and whether or not the node answers. A refresh is
// three calls (the tip, the map, the tip), or six with two reads of the map when the tip moved
// during the first. Ages are measured on a monotonic clock, so a step of the wall clock can
// neither stretch nor shorten those windows.
//
// The map and the tip cannot be read in one call, so the tip is read before and after the map
// and the map is used only when the two name the same block; if they do not, the map is read
// once more, and if the tip moves again the refresh fails (the last good answer is served while
// it is young, as above, else 502). Equal tips rule out a lasting tip change during the read;
// they cannot rule out a reorganisation that leaves the tip and comes back to it, or a map
// taken while a block is being applied, either of which could pair this tip with another map.
// The answer is the explorer's word about its node: a wallet confirms it by finding the
// unspent delegation record at the script it builds from its key and the signer.

const TTL_MS = 5000
const STALE_MS = 60000
// sequentia-cli prints a compressed entry in 142 bytes: 50,000 delegations are about 7 MB,
// past execFile's default 1 MiB buffer. This buffer holds 472,597 such entries; a larger map
// fails the read (execFile stops at the limit and nothing is parsed), so the route answers 502
// rather than ever answering from part of the map.
const MAX_BUFFER = 64 * 1024 * 1024
// The cache's clock: monotonic, so a wall-clock step cannot change an age.
const monotonic = () => performance.now()

const CONTROLLER_RE = /^0[23][0-9a-f]{64}$/
const BLOCK_HASH_RE = /^[0-9a-f]{64}$/
// The node prints public keys as hex: 33 bytes compressed, 65 bytes otherwise.
const isKeyHex = (s) => typeof s === 'string' && (s.length === 66 || s.length === 130) && /^[0-9a-f]+$/.test(s)

const BAD_KEY = 'The controller must be a compressed public key: 66 lowercase hex characters beginning 02 or 03.'

// sequentia-cli as a JSON reader: `method` only, never an argument, and never anything
// from a request. A call that outlives the timeout is killed with SIGKILL, which a client
// cannot ignore, so a stuck call can never hold the refresh in flight open for everyone.
function cliCaller (execFile, cli, datadir, timeout = 10000) {
  return (method) => new Promise((resolve, reject) =>
    execFile(cli, ['-datadir=' + datadir, method], { timeout, killSignal: 'SIGKILL', maxBuffer: MAX_BUFFER }, (err, stdout) => {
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
  // Straight into the Map, without an intermediate array of pairs as large as the map.
  for (const controller in answer) {
    if (!Object.hasOwn(answer, controller)) continue
    const signer = answer[controller]
    if (!isKeyHex(controller) || !isKeyHex(signer)) throw new Error('getdelegationinfo: an entry that is not two hex keys')
    map.set(controller, signer)
  }
  return map
}

// The cached map and the tip it was read at. call(method) resolves to the node's parsed answer.
function delegationSource ({ call, now = monotonic, ttlMs = TTL_MS, staleMs = STALE_MS }) {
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
function delegationRoute (snapshot, now = monotonic) {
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
// so a malformed key is a 400 from this route rather than the site's catch-all redirect. The
// pattern has no capturing group: Express decodes every capture before the handler runs, and a
// malformed escape (`%zz`) would then be answered by Express's HTML error page, not by this
// route. `now` must be the clock the snapshot was made with.
function mountDelegation (app, snapshot, now = monotonic) {
  app.get(/^\/delegation(?:\/.*)?$/, delegationRoute(snapshot, now))
}

module.exports = { cliCaller, delegationSource, delegationRoute, mountDelegation, CONTROLLER_RE, TTL_MS, STALE_MS, MAX_BUFFER }
