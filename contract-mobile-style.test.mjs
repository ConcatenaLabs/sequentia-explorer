// Contract parameters table visibility and casing on phone viewports
// (esplora/flavors/sequentia-testnet/extras.css vs esplora/www/style.css).
//   node --test contract-mobile-style.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const baseCss = readFileSync(new URL('./esplora/www/style.css', import.meta.url), 'utf8')
const extrasCss = readFileSync(new URL('./esplora/flavors/sequentia-testnet/extras.css', import.meta.url), 'utf8')

test('extras.css preserves exact contract parameter casing against base stylesheet transforms', () => {
  // Confirm the base stylesheet still has the <=850px lowercase transform we must override.
  assert.match(baseCss, /@media only screen and \(max-width: 850px\)[\s\S]*?text-transform:\s*lowercase/)
  // Our override selector must include the full chain plus .vin-body-row.contract-value so its
  // specificity strictly beats the base selector at all widths (desktop and phone).
  assert.match(
    extrasCss,
    /\.transaction-box\s*>\s*\.ins-and-outs\s*>\s*\.vins\s*>\s*div:not\(\.vin-loading\)\s*>\s*\.vin-body\s*>\s*\.vin-body-row\.contract-value\s*>\s*div:first-child\s*\{[\s\S]*?text-transform:\s*none/
  )
  assert.match(
    extrasCss,
    /\.transaction-box\s*>\s*\.ins-and-outs\s*>\s*\.vins\s*>\s*div:not\(\.vin-loading\)\s*>\s*\.vin-body\s*>\s*\.vin-body-row\.contract-section\s*>\s*div:first-child[\s\S]*?text-transform:\s*none/
  )
})

test('extras.css wraps and stacks contract parameter rows cleanly without overflow on phone viewports', () => {
  assert.match(extrasCss, /\.vin-body-row\.contract-value\s*>\s*div,[\s\S]*?overflow-wrap:\s*anywhere/)
  assert.match(extrasCss, /\.vin-body-row\.contract-value\s*>\s*div,[\s\S]*?min-width:\s*0/)
  const mobileBlock = extrasCss.match(/@media\s*\(max-width:\s*550px\)\s*\{[\s\S]*?\n\}/)
  assert.ok(mobileBlock, 'extras.css must include a max-width: 550px media query for contract rows')
  assert.match(mobileBlock[0], /\.vin-body-row\.contract-value\b/)
  assert.match(mobileBlock[0], /\.transaction-box\s*\{\s*padding:\s*0\s+12px/)
  assert.match(
    mobileBlock[0],
    /\.transaction-box\s*>\s*\.ins-and-outs\s*>\s*\.vins\s*>\s*div:not\(\.vin-loading\)\s*>\s*\.vin-body\s*>\s*\.vin-body-row\.contract-value\s*>\s*div:first-child\s*\{[\s\S]*?font-weight:\s*600/
  )
  assert.match(
    extrasCss,
    /html\[data-seq-theme="light"\]\s*\.transaction-box\s*>\s*\.ins-and-outs\s*>\s*\.vins\s*>\s*div:not\(\.vin-loading\)\s*>\s*\.vin-body\s*>\s*div\s*>\s*div:nth-child\(1\)[\s\S]*?color:\s*#5a636b/
  )
})
