// Finality and Bitcoin-anchor copy for block and transaction pages
// (esplora/client/src/lib/finality.js and views/finality.js).
//   node --test finality.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { COMMITTEE_DESIGN_URL, anchorDepthText, finalitySummary } from './esplora/client/src/lib/finality.js'

const ANCHOR = {
  height: 143437,
  hash: '0000000000332055be8f1dabdf957cdb4b02afe60097f9535b6facc75b9c6c6c',
  depth: 3,
}

test('certified block and transaction copy state finality with its conditions and Bitcoin anchor', () => {
  const status = {
    confirmed: true,
    bitcoin_anchor: ANCHOR,
    certification: { certified: true, signers: 126, quorum: 126 },
  }

  const block = finalitySummary(status, 'this block')
  assert.equal(block.certified, true)
  assert.equal(block.badge, 'Certified')
  assert.equal(block.linkLabel, 'Quorum limits (committee design §12.4)')
  assert.equal(block.linkUrl, COMMITTEE_DESIGN_URL)
  assert.equal(
    block.text,
    'Final against competing Sequentia blocks on a node watching Bitcoin once this block has stood on the active chain for its observation window (3 s by default) with no unresolved competing certificate. Still undone if Bitcoin drops block #143437.',
  )
  assert.ok(!/no competing sequentia block can replace/i.test(block.text))
  assert.match(block.tooltip, /3 s/)
  assert.match(block.tooltip, /-posfinalitydelayms/)
  assert.match(block.tooltip, /-validateanchor/)
  assert.match(block.tooltip, /Honest committee members cannot certify two blocks at the same height/)
  assert.match(block.tooltip, /deliberately signed twice/)
  assert.match(block.tooltip, /-posreconcile/)

  const tx = finalitySummary(status, 'the block holding this transaction')
  assert.equal(tx.certified, true)
  assert.equal(tx.badge, 'Certified')
  assert.equal(
    tx.text,
    'Final against competing Sequentia blocks on a node watching Bitcoin once the block holding this transaction has stood on the active chain for its observation window (3 s by default) with no unresolved competing certificate. Still undone if Bitcoin drops block #143437.',
  )
})

test('certified status handles genesis anchor height 0 and missing bitcoin_anchor', () => {
  const heightZero = finalitySummary(
    {
      confirmed: true,
      bitcoin_anchor: { height: 0, hash: '00'.repeat(32), depth: 1 },
      certification: { certified: true, signers: 12, quorum: 11 },
    },
    'this block',
  )
  assert.match(heightZero.text, /Still undone if Bitcoin drops block #0\./)

  const noAnchor = finalitySummary(
    { confirmed: true, certification: { certified: true, signers: 12, quorum: 11 } },
    'this block',
  )
  assert.equal(noAnchor.certified, true)
  assert.ok(!noAnchor.text.includes('undefined'))
  assert.match(noAnchor.text, /observation window \(3 s by default\)/)
  assert.match(noAnchor.text, /no unresolved competing certificate/)
  assert.match(noAnchor.text, /node watching Bitcoin/)
  assert.match(noAnchor.text, /Still undone if Bitcoin drops its anchor block\./)

  const anchorWithoutHeight = finalitySummary(
    { confirmed: true, bitcoin_anchor: { hash: ANCHOR.hash }, certification: { certified: true } },
    'this block',
  )
  assert.ok(!anchorWithoutHeight.text.includes('undefined'))
  assert.match(anchorWithoutHeight.text, /Still undone if Bitcoin drops its anchor block\./)
})

test('anchored-only status omits finality summary and formats anchor depth', () => {
  const status = { confirmed: true, bitcoin_anchor: ANCHOR }
  assert.equal(finalitySummary(status, 'this block'), null)
  assert.equal(anchorDepthText(1), '1 Bitcoin block deep')
  assert.equal(anchorDepthText(3), '3 Bitcoin blocks deep')
  assert.equal(anchorDepthText(0), '0 Bitcoin blocks deep')
})

test('uncertified status reports signature count against quorum and notes finalized descendant rule', () => {
  const zero = finalitySummary(
    { bitcoin_anchor: ANCHOR, certification: { certified: false, signers: 0, quorum: 126 } },
    'this block',
  )
  assert.equal(zero.certified, false)
  assert.equal(zero.badge, 'Not certified')
  assert.equal(zero.tooltip, null)
  assert.equal(zero.linkUrl, null)
  assert.equal(
    zero.text,
    '0 committee signatures of the 126 needed; replaceable by a competing Sequentia block unless a finalized descendant locks this block in.',
  )

  const one = finalitySummary(
    { bitcoin_anchor: ANCHOR, certification: { certified: false, signers: 1, quorum: 126 } },
    'this block',
  )
  assert.equal(
    one.text,
    '1 committee signature of the 126 needed; replaceable by a competing Sequentia block unless a finalized descendant locks this block in.',
  )

  const many = finalitySummary(
    { bitcoin_anchor: ANCHOR, certification: { certified: false, signers: 5, quorum: 126 } },
    'the block holding this transaction',
  )
  assert.equal(
    many.text,
    '5 committee signatures of the 126 needed; replaceable by a competing Sequentia block unless a finalized descendant locks the block holding this transaction in.',
  )

  for (const cert of [
    { certified: false },
    { certified: false, quorum: 126 },
    { certified: false, signers: 5 },
  ]) {
    const fallback = finalitySummary({ certification: cert }, 'this block')
    assert.equal(fallback.certified, false)
    assert.equal(
      fallback.text,
      'Below quorum; replaceable by a competing Sequentia block unless a finalized descendant locks this block in.',
    )
  }
})

test('missing or unconfirmed status produces no finality summary', () => {
  assert.equal(finalitySummary(null, 'this block'), null)
  assert.equal(finalitySummary(undefined, 'this block'), null)
  assert.equal(finalitySummary({ confirmed: false }, 'this block'), null)
})

test('custom l10n tagged template function is used for every displayed string', () => {
  const calls = []
  const spyT = (strings, ...values) => {
    const rendered = strings.reduce((out, part, i) => out + part + (i < values.length ? values[i] : ''), '')
    calls.push(rendered)
    return rendered
  }
  finalitySummary({ bitcoin_anchor: ANCHOR, certification: { certified: true } }, 'this block', spyT)
  assert.equal(calls.length, 4)
  assert.equal(calls[0], 'Certified')
  assert.match(calls[1], /Final against competing Sequentia blocks/)
  assert.equal(calls[2], 'Quorum limits (committee design §12.4)')
  assert.match(calls[3], /-posfinalitydelayms/)
})

test('views/finality.js and API.md delegate cleanly and contain no unqualified finality claims', () => {
  const viewSrc = readFileSync(new URL('./esplora/client/src/views/finality.js', import.meta.url), 'utf8')
  assert.match(viewSrc, /from '\.\.\/lib\/finality'/)
  assert.match(viewSrc, /finalitySummary\(status, self, t\)/)
  assert.match(viewSrc, /title=\{f\.tooltip\}/)
  assert.match(viewSrc, /href=\{f\.linkUrl\}/)
  assert.match(viewSrc, /\{f\.text\}\{' '\}/)
  assert.ok(!/no competing sequentia block can replace/i.test(viewSrc))
  assert.ok(!/cannot be replaced by any competing/i.test(viewSrc))

  const apiSrc = readFileSync(new URL('./esplora/API.md', import.meta.url), 'utf8')
  assert.ok(!/cannot be replaced by any competing/i.test(apiSrc))
})
