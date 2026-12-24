// Reference-currency feed parsing and option deduplication
// (esplora/client/src/lib/prices.js).
//   node --test ref-currency.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parsePrices, refOptions, refUnitPrice, assetUnitPrice, canonicalRef } from './esplora/client/src/lib/prices.js'

const LIVE_FEED = {
  USDX: { price: 1.0, as_of: 1798102754 },
  USDC: { price: 1.0, as_of: 1798102754 },
  SEQ: { price: 0.175, as_of: 1798102754 },
  EURX: { price: 1.0678, as_of: 1798102751 },
  EURC: { price: 1.0678, as_of: 1798102751 },
  GOLD: { price: 3669.5, as_of: 1798102752 },
  SILVR: { price: 42.855, as_of: 1798102753 },
  OILX: { price: 81.01, as_of: 1798102753 },
  TBTC: { price: 48044.67, as_of: 1798102754 },
  TSEQ: { price: 0.175, as_of: 1798102754, alias_of: 'SEQ' },
  SBTC: { price: 48044.67, as_of: 1798102754, alias_of: 'TBTC' },
  'USDC.E': { price: 1.0, as_of: 1798102754, alias_of: 'USDC' },
  'EURC.E': { price: 1.0678, as_of: 1798102751, alias_of: 'EURC' },
  _meta: { quote_currency: 'USD', updated: 1798102804, publisher: 'price-api' },
}

test('parsePrices retains aliased tickers for asset valuation and ignores metadata', () => {
  const prices = parsePrices(LIVE_FEED)
  assert.equal(prices.SEQ, 0.175)
  assert.equal(prices.TSEQ, 0.175)
  assert.equal(prices.USDC, 1.0)
  assert.equal(prices['USDC.E'], 1.0)
  assert.equal(prices['EURC.E'], 1.0678)
  assert.equal(prices.TBTC, 48044.67)
  assert.equal(prices._META, undefined)
})

test('refOptions omits alias_of duplicates, testnet duplicates, and SBTC', () => {
  const prices = parsePrices(LIVE_FEED)
  const opts = refOptions(prices, 'USD')
  assert.deepEqual(opts, ['BTC', 'USD', 'SEQ', 'EURC', 'EURX', 'GOLD', 'OILX', 'SILVR', 'USDC', 'USDX'])
  for (const forbidden of ['TSEQ', 'TBTC', 'SBTC', 'USDC.E', 'EURC.E']) {
    assert.ok(!opts.includes(forbidden), `unexpected duplicate or hidden option: ${forbidden}`)
  }
})

test('refOptions never surfaces SBTC even without alias_of or when stored as current selection', () => {
  const flatFeed = {
    BTC: 50000,
    TBTC: 50000,
    SBTC: 50000,
    SEQ: 0.2,
    TSEQ: 0.2,
    USDC: 1,
    'USDC.E': 1,
    EURC: 1.1,
    'EURC.E': 1.1,
  }
  const opts = refOptions(flatFeed, 'SBTC')
  assert.deepEqual(opts, ['BTC', 'USD', 'SEQ', 'EURC', 'USDC'])
  assert.ok(!opts.includes('SBTC'))
  assert.equal(canonicalRef('SBTC', flatFeed), 'BTC')
  assert.equal(canonicalRef('SBTC', null), 'BTC')
})

test('refOptions keeps non-aliased bridged asset when base asset is absent and preserves custom unpriced selection', () => {
  const prices = parsePrices({
    SEQ: { price: 0.2 },
    'ETH.E': { price: 2500 },
  })
  assert.deepEqual(refOptions(prices, 'JPY'), ['BTC', 'USD', 'SEQ', 'ETH.E', 'JPY'])
})

test('refUnitPrice resolves canonical BTC and SEQ against testnet and mainnet market keys', () => {
  const testnetPrices = parsePrices(LIVE_FEED)
  assert.equal(refUnitPrice(testnetPrices, 'USD'), 1)
  assert.equal(refUnitPrice(testnetPrices, 'BTC'), 48044.67)
  assert.equal(refUnitPrice(testnetPrices, 'TBTC'), 48044.67)
  assert.equal(refUnitPrice(testnetPrices, 'SEQ'), 0.175)
  assert.equal(refUnitPrice(testnetPrices, 'USDC'), 1.0)
  assert.equal(refUnitPrice(testnetPrices, 'USDC.E'), 1.0)
  assert.equal(refUnitPrice(testnetPrices, 'EURC.E'), 1.0678)
  assert.equal(refUnitPrice(testnetPrices, 'MISSING'), null)

  const mainnetPrices = parsePrices({ BTC: { price: 95000 }, SEQ: { price: 1.25 } })
  assert.equal(refUnitPrice(mainnetPrices, 'BTC'), 95000)
  assert.equal(refUnitPrice(mainnetPrices, 'SEQ'), 1.25)
})

test('canonicalRef resolves aliases cleanly and terminates on cycles', () => {
  const prices = parsePrices({
    A: { price: 1, alias_of: 'B' },
    B: { price: 1, alias_of: 'A' },
    USDC: { price: 1 },
    'USDC.E': { price: 1, alias_of: 'USDC' },
  })
  assert.equal(canonicalRef('USDC.E', prices), 'USDC')
  assert.equal(canonicalRef('tseq', prices), 'SEQ')
  assert.equal(canonicalRef('tbtc', prices), 'BTC')
  assert.equal(canonicalRef('A', prices), 'A')
})

test('alias-only feeds keep canonical options selectable and preserve reference and asset prices', () => {
  const usdcAliasOnly = parsePrices({
    'USDC.E': { price: 1.0, alias_of: 'USDC' },
    TSEQ: { price: 0.175, alias_of: 'SEQ' },
    SBTC: { price: 48000, alias_of: 'TBTC' },
  })
  assert.deepEqual(refOptions(usdcAliasOnly, 'USDC.E'), ['BTC', 'USD', 'SEQ', 'USDC'])
  assert.equal(refUnitPrice(usdcAliasOnly, 'USDC'), 1.0)
  assert.equal(refUnitPrice(usdcAliasOnly, 'USDC.E'), 1.0)
  assert.equal(refUnitPrice(usdcAliasOnly, 'BTC'), 48000)
  assert.equal(refUnitPrice(usdcAliasOnly, 'SBTC'), 48000)
  assert.equal(refUnitPrice(usdcAliasOnly, 'SEQ'), 0.175)
  assert.equal(assetUnitPrice(usdcAliasOnly, 'SEQ'), 0.175)
  assert.equal(assetUnitPrice(usdcAliasOnly, 'USDC'), 1.0)
  assert.equal(assetUnitPrice(usdcAliasOnly, ''), null)
  assert.equal(assetUnitPrice(usdcAliasOnly, 'UNKNOWN'), null)
})

test('reverse alias on canonical head key does not duplicate options or break canonicalRef', () => {
  const rev = parsePrices({ BTC: { price: 90000, alias_of: 'TBTC' }, TBTC: { price: 90000 } })
  assert.deepEqual(refOptions(rev, 'TBTC'), ['BTC', 'USD', 'SEQ'])
  assert.equal(canonicalRef('TBTC', rev), 'BTC')
  assert.equal(canonicalRef('BTC', rev), 'BTC')
  assert.equal(refUnitPrice(rev, 'BTC'), 90000)
})
