// SEQUENTIA: market-data price feed parsing and reference-currency helpers.
// The /prices feed carries each priced asset under its market key (e.g. BTC/TBTC,
// SEQ, USDC, EURC) and may also publish registry-ticker aliases (e.g. TSEQ,
// USDC.E, EURC.E) carrying `"alias_of": "<market key>"`. Every priced ticker stays
// in the returned map so on-chain assets are valued by their own registry ticker,
// while the Settings reference-currency selector deduplicates aliases and keeps
// canonical user-facing tickers (BTC, USD, SEQ, USDC, EURC, ...).

const ALIASES = Symbol('priceAliases')
const CANONICAL_INDEX = Symbol('canonicalPriceIndex')
const HEAD_REFS = new Set(['BTC', 'USD', 'SEQ'])
const HIDDEN_REF_TICKERS = new Set(['SBTC'])
const CANONICAL_REF_MAP = {
  TBTC: 'BTC',
  SBTC: 'BTC',
  TSEQ: 'SEQ',
}

const priceValue = entry => (entry && typeof entry === 'object') ? entry.price : entry

const aliasesOf = prices => {
  const out = Object.create(null)
  if (!prices || typeof prices !== 'object') return out
  const meta = prices[ALIASES]
  if (meta) {
    for (const k of Object.keys(meta)) out[k.toUpperCase()] = String(meta[k]).toUpperCase()
  }
  for (const k of Object.keys(prices)) {
    const entry = prices[k]
    if (entry && typeof entry === 'object' && entry.alias_of) {
      out[k.toUpperCase()] = String(entry.alias_of).toUpperCase()
    }
  }
  return out
}

const lookupPrice = (prices, key) => {
  if (!prices || typeof prices !== 'object' || !key) return null
  const direct = priceValue(prices[key])
  if (direct > 0) return direct
  for (const pk of Object.keys(prices)) {
    if (pk.toUpperCase() === key) {
      const p = priceValue(prices[pk])
      if (p > 0) return p
    }
  }
  return null
}

const resolveCanonical = (ref, prices, aliases) => {
  if (!ref) return 'USD'
  let cur = String(ref).toUpperCase()
  const seen = new Set()
  while (!seen.has(cur)) {
    seen.add(cur)
    if (HEAD_REFS.has(cur)) break
    if (CANONICAL_REF_MAP[cur]) {
      cur = CANONICAL_REF_MAP[cur]
      continue
    }
    if (aliases[cur]) {
      cur = aliases[cur]
      continue
    }
    if (cur.endsWith('.E')) {
      const base = cur.slice(0, -2)
      if (base && lookupPrice(prices, base) != null) {
        cur = base
        continue
      }
    }
    break
  }
  return HIDDEN_REF_TICKERS.has(cur) ? 'BTC' : cur
}

// Parse a /prices payload into a flat { UPPER_TICKER: positiveUsdPrice } map for
// valuations, while keeping alias_of metadata and an O(1) canonical-price index
// non-enumerably for refOptions() and refUnitPrice().
export const parsePrices = raw => {
  const prices = {}
  const aliases = {}
  if (raw && typeof raw === 'object') {
    for (const k of Object.keys(raw)) {
      const entry = raw[k]
      const p = priceValue(entry)
      if (!(p > 0)) continue
      const key = k.toUpperCase()
      prices[key] = p
      if (entry && typeof entry === 'object' && entry.alias_of) {
        aliases[key] = String(entry.alias_of).toUpperCase()
      }
    }
  }
  const canonicalIndex = Object.create(null)
  for (const k of Object.keys(prices)) {
    const canon = resolveCanonical(k, prices, aliases)
    if (canonicalIndex[canon] == null || k === canon) {
      canonicalIndex[canon] = prices[k]
    }
  }
  Object.defineProperty(prices, ALIASES, { value: aliases, enumerable: false })
  Object.defineProperty(prices, CANONICAL_INDEX, { value: canonicalIndex, enumerable: false })
  return prices
}

// Resolve a stored or feed ticker to its canonical user-facing reference ticker.
export const canonicalRef = (ref, prices) => resolveCanonical(ref, prices, aliasesOf(prices))

// USD price of one unit of a reference denomination. Accepts both mainnet and
// testnet market keys (BTC/TBTC, SEQ/TSEQ) and falls back to any priced alias
// that canonicalises to the same reference currency.
export const refUnitPrice = (prices, ref) => {
  if (!ref) return 1
  const aliases = (prices && prices[ALIASES]) ? prices[ALIASES] : aliasesOf(prices)
  const key = resolveCanonical(ref, prices, aliases)
  if (key === 'USD') return 1
  if (!prices || typeof prices !== 'object') return null
  const direct = lookupPrice(prices, key)
  if (direct != null) return direct
  const indexed = prices[CANONICAL_INDEX]
  if (indexed) return indexed[key] || null
  if (key === 'BTC') {
    const tbtc = lookupPrice(prices, 'TBTC')
    if (tbtc != null) return tbtc
  }
  if (key === 'SEQ') {
    const tseq = lookupPrice(prices, 'TSEQ')
    if (tseq != null) return tseq
  }
  for (const k of Object.keys(prices)) {
    const p = priceValue(prices[k])
    if (p > 0 && resolveCanonical(k, prices, aliases) === key) return p
  }
  return null
}

// USD price of one unit of an on-chain asset given its ticker. Checks direct
// feed entry first (preserving registry-ticker matches), then resolves through
// canonical aliases (e.g. native SEQ on a TSEQ-only feed).
export const assetUnitPrice = (prices, ticker) => {
  if (!ticker || !prices || typeof prices !== 'object') return null
  const key = String(ticker).toUpperCase()
  const direct = lookupPrice(prices, key)
  if (direct != null) return direct
  const aliases = (prices && prices[ALIASES]) ? prices[ALIASES] : aliasesOf(prices)
  const canon = resolveCanonical(key, prices, aliases)
  return canon === 'USD' ? null : refUnitPrice(prices, canon)
}

// Reference currency options for the Settings picker. Canonical order: BTC, USD,
// SEQ first (always shown), then every other priced asset collapsed to its
// canonical ticker, sorted alphabetically. Aliased duplicates and internal
// wrappers are omitted; the user's current selection is preserved in canonical
// form even if currently unpriced.
export const refOptions = (prices, currentRef = '') => {
  const head = ['BTC', 'USD', 'SEQ']
  const rest = new Set()
  const aliases = (prices && prices[ALIASES]) ? prices[ALIASES] : aliasesOf(prices)
  if (prices && typeof prices === 'object') {
    for (const k of Object.keys(prices)) {
      if (!(priceValue(prices[k]) > 0)) continue
      const canon = resolveCanonical(k, prices, aliases)
      if (!canon || HIDDEN_REF_TICKERS.has(canon) || head.includes(canon)) continue
      rest.add(canon)
    }
  }
  if (currentRef) {
    const cur = resolveCanonical(currentRef, prices, aliases)
    if (cur && !HIDDEN_REF_TICKERS.has(cur) && !head.includes(cur)) rest.add(cur)
  }
  return [...head, ...[...rest].sort()]
}
