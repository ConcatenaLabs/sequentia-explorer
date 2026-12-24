// SEQUENTIA: finality and Bitcoin-anchor copy shared by the block page and the
// transaction page (views/finality.js), derived from the indexer's status
// fields (`certification` and `bitcoin_anchor` on /tx/:txid, /tx/:txid/status
// and /block/:hash/status).
//
// The words follow the node's consensus documentation (doc/sequentia/
// 04-proof-of-stake.md §6, 07-security-and-audit.md §4, and
// proposals/autonomous-committee.md §12.4): a block certified by a strict-
// majority committee quorum is final against competing Sequentia blocks on a
// node watching Bitcoin (-validateanchor) once it has stood on the active
// chain for its observation window (3 s by default, -posfinalitydelayms) with
// no unresolved competing certificate at its height. Honest members cannot
// certify two blocks at the same height; inside the window, a competing
// certificate from members who deliberately signed twice is settled by fork
// choice. A stalled minority node can also release its finalized point via
// finality reconciliation (-posreconcile) for a strictly higher quorum-
// certified branch, and a certified block is still undone whenever Bitcoin
// drops the block it is anchored to, however deep. An uncertified block can be
// replaced by a competing Sequentia block unless a finalized descendant above
// it locks it in.

export const COMMITTEE_DESIGN_URL =
  'https://github.com/ConcatenaLabs/Sequentia/blob/master/doc/sequentia/proposals/autonomous-committee.md#12-the-layers-end-to-end'

const identityT = (strings, ...values) =>
  strings.reduce((out, part, i) => out + part + (i < values.length ? values[i] : ''), '')

export const anchorDepthText = (depth, t = identityT) =>
  depth == 1 ? t`1 Bitcoin block deep` : t`${depth} Bitcoin blocks deep`

// Structured finality copy for `status.certification`, or null when `status`
// carries no certification data (unconfirmed, a stale block, or an indexer
// whose node cannot answer). `self` names the block from the page's side:
// `this block` or `the block holding this transaction`.
export const finalitySummary = (status, self, t = identityT) => {
  if (!status || !status.certification) return null
  const a = status.bitcoin_anchor
  const c = status.certification

  if (c.certified) {
    const badge = t`Certified`
    const text = a && a.height != null
      ? t`Final against competing Sequentia blocks on a node watching Bitcoin once ${self} has stood on the active chain for its observation window (3 s by default) with no unresolved competing certificate. Still undone if Bitcoin drops block #${a.height}.`
      : t`Final against competing Sequentia blocks on a node watching Bitcoin once ${self} has stood on the active chain for its observation window (3 s by default) with no unresolved competing certificate. Still undone if Bitcoin drops its anchor block.`
    const linkLabel = t`Quorum limits (committee design §12.4)`
    const tooltip = t`Observation window defaults to 3 s (-posfinalitydelayms) on an anchor-validating node (-validateanchor). Honest committee members cannot certify two blocks at the same height; inside the window, a competing certificate from members who deliberately signed twice is settled by fork choice. A stalled minority node can also reconcile to a strictly higher quorum-certified branch (-posreconcile).`
    return {
      certified: true,
      badge,
      text,
      linkLabel,
      linkUrl: COMMITTEE_DESIGN_URL,
      tooltip,
    }
  }

  const badge = t`Not certified`
  const text = c.quorum != null && c.signers != null
    ? (c.signers == 1
        ? t`1 committee signature of the ${c.quorum} needed; replaceable by a competing Sequentia block unless a finalized descendant locks ${self} in.`
        : t`${c.signers} committee signatures of the ${c.quorum} needed; replaceable by a competing Sequentia block unless a finalized descendant locks ${self} in.`)
    : t`Below quorum; replaceable by a competing Sequentia block unless a finalized descendant locks ${self} in.`

  return {
    certified: false,
    badge,
    text,
    linkLabel: null,
    linkUrl: null,
    tooltip: null,
  }
}
