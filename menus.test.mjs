// The two menu pages (menus.js): every path each one has always linked is still there, the
// featured destination is linked once, and the public front page names no hidden product.
//
//   node --test menus.test.mjs
import { test } from 'node:test'
import assert from 'node:assert'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'

const require = createRequire(import.meta.url)
const { DEST, ROOT, FULL_MENU, menuPage, ROOT_HTML, FULL_MENU_HTML } = require('./menus.js')
const serve = readFileSync(new URL('./serve-public.js', import.meta.url), 'utf8')

const hrefs = (html) => [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1]).filter((h) => !h.endsWith('.svg'))
const mainHtml = (html) => (html.match(/<main>[\s\S]*?<\/main>/) || [''])[0]
const count = (html, href) => hrefs(html).filter((h) => h === href).length
const text = (html) => html.replace(/<style>[\s\S]*?<\/style>/, '').replace(/<[^>]+>/g, ' ')

// The canonical shared topbar links present on every surface.
const TOPBAR_NAV = [
  ['/wallet/', 'Wallet'],
  ['/pools/', 'Pools'],
  ['/explorer/', 'Explorer'],
  ['/faucet', 'Faucet'],
]
const TOPBAR_PATHS = ['/', ...TOPBAR_NAV.map(([href]) => href)]

// The paths the wallets, the extension, the nodes and returning visitors rely on.
const ROOT_PATHS = ['/wallet/', '/faucet', '/explorer/', '/emissio/', '/bridge/', '/pools/', '/download/core/']
const FULL_PATHS = ['/explorer/', '/wallet/', '/pools/', '/dex/', '/faucet', '/emissio/', '/bridge/', '/lending/',
  '/levo/', '/seqpal/', '/seqpal/id', '/liquidity', '/download/']
const FOOTER = ['https://concatenalabs.com', 'https://sequentia.io', 'https://docs.sequentia.io', 'https://github.com/ConcatenaLabs', '/docs/']

test('serve-public.js serves the two pages', () => {
  assert.match(serve, /app\.get\('\/', \(req, res\) => res\.type\('html'\)\.send\(ROOT_HTML\)\)/)
  assert.match(serve, /app\.get\('\/secretfullmenu', \(req, res\) => res\.type\('html'\)\.send\(FULL_MENU_HTML\)\)/)
})

test('shared top nav bar renders canonical brand and ecosystem links on both menu pages', () => {
  for (const html of [ROOT_HTML, FULL_MENU_HTML]) {
    const bar = (html.match(/<header class="seq-topbar">[\s\S]*?<\/header>/) || [''])[0]
    assert.ok(bar, 'seq-topbar header present')
    assert.match(bar, /<a class="seq-topbar-brand" href="\/"><img src="\/explorer\/img\/icons\/SequentiaTestnet-menu-logo\.svg" alt="Sequentia" width="32" height="32"><span>Sequentia<\/span><\/a>/)
    assert.match(bar, /<nav class="seq-topbar-nav" aria-label="Sequentia ecosystem">/)
    const navLinks = [...bar.matchAll(/<a class="seq-topbar-link" href="([^"]+)">([^<]+)<\/a>/g)].map((m) => [m[1], m[2]])
    assert.deepStrictEqual(navLinks, TOPBAR_NAV)
  }
})

test('every path stays, and the front page links nothing else', () => {
  assert.deepStrictEqual(new Set(hrefs(ROOT_HTML)), new Set([...TOPBAR_PATHS, ...ROOT_PATHS, ...FOOTER]))
  assert.deepStrictEqual(new Set(hrefs(FULL_MENU_HTML)), new Set([...TOPBAR_PATHS, ...FULL_PATHS, ...FOOTER]))
})

test('each destination tile is linked once, the featured one as the only button', () => {
  for (const [html, paths] of [[ROOT_HTML, ROOT_PATHS], [FULL_MENU_HTML, FULL_PATHS]]) {
    const main = mainHtml(html)
    for (const p of paths) assert.strictEqual(count(main, p), 1, p)
    assert.strictEqual((main.match(/class="tile featured"/g) || []).length, 1)
    assert.strictEqual((main.match(/class="btn"/g) || []).length, 1)
    assert.match(main, /<a class="tile featured" href="\/emissio\/">/)
  }
})

test('the featured destination is an argument: moving it keeps every destination, once', () => {
  const main = mainHtml(menuPage({ ...ROOT, featured: 'wallet' }))
  assert.match(main, /<a class="tile featured" href="\/wallet\/">/)
  for (const p of ROOT_PATHS) assert.strictEqual(count(main, p), 1, p)
  assert.match(main, /<span class="btn">Open the web wallet<\/span>/)
})

test('the front page names no hidden product; the full menu is noindex and the front page is not', () => {
  const t = text(ROOT_HTML)
  // Ambra for Android is public, on the download page the front page links; the browser extension is not.
  for (const name of ['Ambra browser', 'extension', 'SeqDEX', 'Fulmen', 'SeqLN', 'Pignus', 'Levo', 'SeqPal', 'Seqognito', 'Lightning', 'Arca'])
    assert.ok(!t.includes(name), name)
  assert.ok(!hrefs(ROOT_HTML).includes('/dex/'), '/dex/ must not be linked on the front page')
  assert.match(t, /Sequentia Core and Ambra/)
  assert.ok(!DEST.faucet.line.includes('BTC'), 'faucet tile must not promise BTC')
  assert.match(FULL_MENU_HTML, /<meta name="robots" content="noindex">/)
  assert.ok(!ROOT_HTML.includes('noindex'))
})

test('esplora index.pug includes canonical shared top nav bar outside #explorer', () => {
  const pug = readFileSync(new URL('./esplora/client/index.pug', import.meta.url), 'utf8')
  const topbarIdx = pug.indexOf('header.seq-topbar')
  const explorerIdx = pug.indexOf('#explorer')
  assert.ok(topbarIdx !== -1 && explorerIdx !== -1 && topbarIdx < explorerIdx, 'seq-topbar precedes #explorer')
  assert.match(pug, /isSequentiaExplorer = baseHref === '\/explorer\/' \|\| \(baseHref === '\/' && !!process\.env\.IS_ELEMENTS\)/)
  assert.match(pug, /a\.seq-topbar-brand\(href='\/'\)/)
  assert.match(pug, /img\(src=topbarLogoSrc,\s*alt='Sequentia',\s*width='32',\s*height='32'\)/)
  assert.match(pug, /span Sequentia/)
  assert.match(pug, /nav\.seq-topbar-nav\(aria-label='Sequentia ecosystem'\)/)
  assert.ok(!pug.includes('/dex/'), 'index.pug must not link to /dex/')
  const links = [...pug.matchAll(/a\.seq-topbar-link\(href='([^']+)'(?:,\s*aria-current=([^)]+))?\)\s+(.+)/g)]
    .map((m) => [m[1], m[3].trim(), m[2] ? m[2].trim() : null])
  assert.deepStrictEqual(links, [
    ['/wallet/', 'Wallet', null],
    ['/pools/', 'Pools', null],
    ['/explorer/', 'Explorer', "isSequentiaExplorer ? 'page' : false"],
    ['/faucet', 'Faucet', null],
  ])
})

test('the copy: one short plain line per tile, the network described with "a", no dashes or arrows', () => {
  for (const d of Object.values(DEST)) {
    assert.ok(d.line.split(/\s+/).length <= 10, d.name)
    assert.ok(!/[—–→]|\bSEQ chain\b|decentrali[sz]ed/.test(d.name + d.line), d.name)
  }
  for (const html of [ROOT_HTML, FULL_MENU_HTML]) {
    assert.match(text(html), /a Bitcoin sidechain for asset tokenization and disintermediated exchanges/)
    assert.ok(!/[—–→]/.test(text(html)))
  }
  for (const g of [...ROOT.groups, ...FULL_MENU.groups]) for (const k of g[1]) assert.ok(DEST[k], k)
})
