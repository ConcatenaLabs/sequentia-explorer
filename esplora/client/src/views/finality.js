import { linkToParentBlock } from './util'
import { anchorDepthText, finalitySummary } from '../lib/finality'

// SEQUENTIA: how final a block is, and so every transaction in it, from the
// indexer's status (`bitcoin_anchor` and `certification`, on /tx/:txid,
// /tx/:txid/status and /block/:hash/status). The transaction page and the
// block page show the same two rows in the same words.
//
// The words follow the chain's rule (Sequentia doc 04 §6, doc 07 §4, and
// proposals/autonomous-committee.md §12.4): a block certified by a strict-
// majority committee quorum is final against competing Sequentia blocks on a
// node watching Bitcoin (-validateanchor) once it has stood on the active
// chain for its observation window (3 s by default, -posfinalitydelayms) with
// no unresolved competing certificate at its height; honest members cannot
// certify two blocks at the same height, and inside the window a competing
// certificate from members who deliberately signed twice is settled by fork
// choice. A stalled minority node can also reconcile to a strictly higher
// quorum-certified branch (-posreconcile), and a certified block is still
// undone whenever Bitcoin drops the block it is anchored to, however deep.
// An uncertified block can be replaced by a competing Sequentia block unless
// a finalized descendant above it locks it in.

// The rows, or [] when the status carries neither (unconfirmed, a stale block,
// or an indexer that does not report them). `self` names the block from the
// page's side: t`this block` or t`the block holding this transaction`.
export const finalityRows = (status, self, t) => {
  if (!status) return []
  const a = status.bitcoin_anchor
  const f = finalitySummary(status, self, t)
  return [
    f && <div className="seq-finality">
      <div>{t`Finality`}</div>
      <div>{f.certified
        ? [<span className="seq-finalized">{f.badge}</span>, ' ',
           <span className="text-gray" title={f.tooltip}>
             {f.text}{' '}
             <a href={f.linkUrl} target="_blank" rel="noopener noreferrer">{f.linkLabel}</a>
           </span>]
        : [<span className="seq-unfinalized">{f.badge}</span>, ' ',
           <span className="text-gray">{f.text}</span>]
      }</div>
    </div>
  , a && <div className="seq-anchor">
      <div>{t`Bitcoin anchor`}</div>
      <div className="mono">
        {linkToParentBlock(a.hash, `#${a.height}`)}{' '}
        <span className="text-gray">{anchorDepthText(a.depth, t)}</span>
        {/* The hash itself, in full: it is what a tester copies to name the
            anchor, and a height alone does not identify a block while
            testnet4 runs competing branches. */}
        <div className="seq-anchor-hash text-gray">{a.hash}</div>
      </div>
    </div>
  ].filter(Boolean)
}
