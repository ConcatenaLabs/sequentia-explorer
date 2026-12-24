# sequentia-explorer

The Sequentia block explorer frontend: a fork of
[Blockstream Esplora](https://github.com/Blockstream/esplora) adapted to the
Sequentia testnet, plus the small production server that serves the public
instance. It ships two explorers built from the same code: one for the
Sequentia chain and one for the Bitcoin testnet4 parent chain it anchors into,
cross-linked through a network switcher.

Live instance: https://sequentiatestnet.com/explorer/ (Sequentia) and
https://sequentiatestnet.com/testnet4/ (Bitcoin testnet4), behind the landing
page at https://sequentiatestnet.com/. The REST API is at
https://sequentiatestnet.com/api (Sequentia) and
https://sequentiatestnet.com/testnet4/api (Bitcoin testnet4).

Sequentia is a Bitcoin sidechain for asset tokenization and disintermediated
exchanges, built as a fork of Blockstream Elements. **Everything here is testnet
software; testnet assets carry no value.**

## Frontend vs indexer

This repo is frontend-only. The Rust indexer that actually serves the REST API
lives in a separate repo:

| Repo | One-liner |
|---|---|
| [`sequentia-explorer`](https://github.com/ConcatenaLabs/sequentia-explorer) | (this repo) Sequentia block explorer frontend (esplora fork); the indexer lives in sequentia-electrs. |
| [`sequentia-electrs`](https://github.com/ConcatenaLabs/sequentia-electrs) | The electrs fork: Rust indexer + Esplora REST API for Sequentia and its Bitcoin testnet4 parent chain. |
| [`Sequentia`](https://github.com/ConcatenaLabs/Sequentia) | The Sequentia node (`sequentiad`, a fork of Elements): consensus, anchoring, proof of stake, open fee market, plus the canonical protocol documentation in `doc/sequentia/`. |
| [`sequentia-registry`](https://github.com/ConcatenaLabs/sequentia-registry) | Sequentia Asset Registry service (asset metadata). |

The frontend talks to the indexer only over the Esplora REST API (same-origin
`/api`, proxied to electrs), so there is no build-time coupling between the two
repos. When the indexer's REST surface changes, update the frontend here to
match. Protocol-level documentation (anchoring, proof of stake, fees) lives in
[`Sequentia/doc/sequentia/`](https://github.com/ConcatenaLabs/Sequentia/tree/HEAD/doc/sequentia).

## What the explorer shows

Everything upstream Esplora shows (blocks, transactions, addresses, script
details, mempool), plus Sequentia-specific views:

- **Bitcoin anchor per block.** Every Sequentia block commits to a Bitcoin
  testnet4 block header; the block page shows the anchor's height, its full hash and how many
  Bitcoin blocks deep it is, and links it to the built-in testnet4 explorer,
  so you can follow a Sequentia block down to its Bitcoin anchor in one click
  (`esplora/client/src/views/block.js`).
- **Finality of a block and of a transaction.** The block page and every
  transaction page say in words whether the block was certified by a quorum
  of the staking committee, which makes it final against competing Sequentia
  blocks on a node that watches Bitcoin once it has stood on the active chain
  for its observation window with no unresolved competing certificate (the
  quorum is a strict majority, which honest members cannot give two blocks at
  one height;
  [section 12.4 of the committee design](https://github.com/ConcatenaLabs/Sequentia/blob/master/doc/sequentia/proposals/autonomous-committee.md)
  states what members who deliberately sign twice would need), and that it is
  still undone if Bitcoin drops the block it is anchored to
  (`esplora/client/src/views/finality.js`, from the indexer's `certification`
  and `bitcoin_anchor` status fields). A block below the committee's quorum
  reads "Not certified", with the signatures it had and needed.
- **Proof-of-stake committee certificate.** When a block's proof solution
  carries a decodable BLS committee certificate, the block page shows how
  many committee members signed it (`pos_certificate.signer_count`; the
  certificate also carries `leader_sig`, `agg_sig` and, on the current
  chain, the `signer_bitfield`).
- **Issued assets.** The Assets tab lists issued assets; asset pages show
  issuance, supply, and transactions. Asset names, tickers, and display
  precision come from the Sequentia Asset Registry (`ASSET_MAP_URL`, served
  same-origin at `/registry/index.minimal.json`).
- **Contracts.** A contract spend is labelled with its template's name and
  spending path (for example `drip · sequentia/faucet-drip v1`), linked to the
  template's record in the registry. The indexer decodes each contract input
  (`GET /api/tx/:txid/contracts`): its details show the program's cost against
  its budget (with any annex padding), the witness values by the names the
  template's descriptor gives them, and the contract's terms and state read
  from its data leaf by name and role (an asset by its id and ticker, a time as
  a date, a relative lock as its delay). An output that continues the contract
  carries the state it now holds, and links to the transaction that spends it
  next. A contract is named only by the registry's verified templates, and
  only when the template and the values the spend reveals recompute the very
  script it spends; a spend no template names shows its commitment root and
  its witness values unnamed. Where the indexer has no decoder, the label comes
  from the registry's contract index alone (`CONTRACT_MAP_URL`, served
  same-origin at `/registry/contracts/index.minimal.json`).
- **A page per contract.** `/explorer/contract/<root>/<parameters>` shows one
  contract instance, by its commitment root and its parameters: its terms, the
  coins that hold it now with their state, and every spend in order, each with
  its path, cost, witness, the state it found, the outputs `2k` and `2k+1` it
  owns where the template uses them, and the next state it made, so a contract
  re-created at a new address on each spend is followed across every
  re-creation. `/explorer/contract/<root>` lists the spends of a root, a page
  at a time, with a link to the later ones. An amount in a contract's terms or
  state is shown in its asset's units when the contract's values name exactly
  one asset, and in atoms when they name two (a loan's debt and collateral, a
  sale's token and payment), since nothing says which of the two it counts.
- **Per-asset amounts and any-asset fees.** Sequentia has an open fee market:
  a transaction fee can be paid in any accepted asset, so fee rates are shown
  in the fee asset's own base units per vByte (never "sat/vB", which is
  Bitcoin-only), and transaction lists show every explicit asset transfer
  rather than a single native-asset value.
- **Reference-currency valuation.** A Settings page (local-only preferences)
  lets users pick a reference currency; amounts get an approximate value from
  the market-data feed at `/prices`.
- **The Ark.** Coins held off the chain sit in batches, each batch one output
  of a round's transaction. The explorer server mirrors the rounds and batch
  trees the Ark operator publishes (`ark-index.js`) and reads what the chain
  shows of each, so a transaction's page carries a label when it is part of
  the Ark: a round, an unroll (coins taken onto the chain), an exit, an
  offboard, the operator's reclaim or sweep of a batch, or a board (coins
  brought in), each linked to the Ark section. `/explorer/ark` searches by a
  round's txid, a round's number or a coin's id: a round shows its batches,
  their coins and value in each asset's units, and how each batch stands on
  the chain; a coin shows its round, batch and place, and what the chain shows
  of it, followed down its path from the batch output. Searching a coin's id
  in the main search box finds it too. A board is recognised once its owner's
  conversion spends it; an unspent board shows nothing public to recognise it
  by. Payments made off the chain are never visible here.
- **Network switcher.** Toggles between the Sequentia explorer and the Bitcoin
  testnet4 explorer of the parent chain.

## Run it locally

Requires Node.js (the production server needs Express 4, already pinned in
`package.json`).

### Against the public API (no backend needed)

The public API sends `Access-Control-Allow-Origin: *`, so a local dev build
can use it directly:

```sh
cd esplora && npm install
source flavors/sequentia-testnet/config.env
export API_URL=https://sequentiatestnet.com/api
export ASSET_MAP_URL=https://sequentiatestnet.com/registry/index.minimal.json
npm run dev-server            # http://localhost:5000/
```

Reference-currency valuations stay empty in this mode (the `/prices` feed is
only reachable same-origin on the public server); everything else works.

### Against a local electrs

Run a Sequentia electrs (see
[`sequentia-electrs`](https://github.com/ConcatenaLabs/sequentia-electrs))
with its REST API on `:3003` (and optionally a Bitcoin testnet4 electrs on
`:3004`), then:

```sh
cd esplora && npm install && cd ..
./run-sequentia-explorer.sh   # Sequentia explorer on :5001, /api -> 127.0.0.1:3003
./run-testnet4-explorer.sh    # Bitcoin testnet4 explorer on :5002, /api -> 127.0.0.1:3004
```

The dev server proxies `/api` to `$ELECTRS_HTTP`, so the explorer works over
any origin without baking the API address into the client.

## Production build and server

```sh
cd esplora && npm install
cd .. && ./build-public.sh    # -> esplora/dist/ (explorer/ + testnet4/)
npm install                   # Express 4 for serve-public.js
node serve-public.js          # everything on one port, default :8080
```

`build-public.sh` builds both flavors as static assets under one origin:
`/explorer/` (Sequentia) and `/testnet4/` (Bitcoin testnet4). `serve-public.js`
serves the static build plus, on the same origin:

- the two menu pages, generated by `menus.js`: the front page at `/`, which
  starts visitors at Emissio, where testing begins in the web wallet, and
  links the web wallet, the faucet, the Compages bridge, the explorer, the
  staking pool board and the public download page for Sequentia Core and Ambra
  for Android (`/download/core/`), beneath the shared ecosystem top bar
  (`Wallet`, `Pools`, `Explorer`, `Faucet`); and the full menu at
  `/secretfullmenu`,
  linked from nowhere and not indexed, listing every public service on the
  domain by what a visitor wants to do: the web wallet, the faucet, Compages
  and the full downloads page; SeqDEX, Pignus lending and the inbound
  liquidity page; SeqPal, SeqPal ID and the Levo launchpad; the staking pool
  board, Emissio and the explorer. `featured` in `menus.js` names the one
  destination shown as "Start here"
- the inbound liquidity page at `/liquidity` (`liquidity.html`): what the
  web wallet's room-to-receive service holds, has locked in channels, has
  earned and has turned away, read in the browser from the LSP's public
  `/lsp/stats/inbound`; it holds no data of its own
- API proxies: `/api` -> Sequentia electrs (`SEQ_ELECTRS`, default
  `127.0.0.1:3003`), `/testnet4/api` -> testnet4 electrs (`T4_ELECTRS`,
  default `127.0.0.1:3004`)
- proxies for the other Sequentia services when they run on the same host:
  `/registry` (asset registry), `/prices` (market-data feed), `/dex` (SeqDEX
  daemon), `/seqob`, `/seqob-pln`, `/seqob-subas` and `/seqob-subasbuy` (one
  mount per SeqOB order-book relay, WebSocket included; see `SEQOB_RELAYS`),
  `/bridge` (Compages bridge)
- static mounts: `/download` (release artifacts and download pages,
  `DOWNLOAD_DIR`; the pages live in
  [`sequentia-testnet-ops`](https://github.com/ConcatenaLabs/sequentia-testnet-ops)
  under `downloads/`, so point `DOWNLOAD_DIR` at an ops checkout's `downloads/`
  for a local run) and `/wallet`
  (the built SWK web wallet, `WALLET_DIR`, served with `Cache-Control: no-cache`
  so browsers revalidate live deployments; there is no submodule or build-time
  coupling to [`sequentia-web-wallet`](https://github.com/ConcatenaLabs/sequentia-web-wallet))
- a proxy at `/faucet` to the testnet faucet, which is its own service
  ([`sequentia-faucet`](https://github.com/ConcatenaLabs/sequentia-faucet),
  `SEQ_FAUCET`, default `127.0.0.1:9960`)
- node-backed helpers that shell out to `sequentia-cli` on the host
  (fee-asset exchange rates at `GET /feerates`, how many
  of the broadcast nodes accept each fee asset, and how many list it at all (a node listing it at rate zero refuses it), at `GET /feeinfo`, how busy the
  next block is at `GET /congestion?asset=`, the producer's fee estimate at
  `GET /estimatefee?blocks=&asset=`, anchor
  reads at `GET /anchor/:hash` and `GET /anchorstatus`, chain health for the
  status page at `GET /chainstatus` (the tip's height and age, and whether its
  Bitcoin anchor is current, or `waiting` while testnet4 runs competing chains
  above the height it anchors to), the testnet4 chains
  competing near the tip at `GET /testnet4/forks` (from `bitcoin-cli getchaintips`,
  `T4_CLI`/`T4_DATADIR`: while one exists Sequentia anchors nothing past the
  fork), the signer a staking key's stake is lent to at
  `GET /delegation/<controller>` (from the node's `getdelegationinfo`, through
  `ANCHOR_CLI`/`ANCHOR_DATADIR`, cached 5 s; see "Staking delegations" below),
  and a `POST /api/tx`
  broadcast override that forwards raw transactions to a block producer). The
  server never speaks JSON-RPC itself: it shells out to `sequentia-cli -datadir=...`
  and inherits the node's cookie auth, so no RPC credentials are stored here.
  These default to the production box's node paths; override or ignore them for
  a local static+proxy setup.

See `deploy/README.md` for the systemd units and public exposure.

## API for integrators

The REST API is the Esplora HTTP API served by
[`sequentia-electrs`](https://github.com/ConcatenaLabs/sequentia-electrs).
`esplora/API.md` documents it, including the Sequentia-specific block fields
(`bitcoin_anchor`, `pos_certificate`; `finalized` is declared but never
populated), the anchor and certification on transaction and block statuses,
the fee's asset, the Elements asset endpoints, `GET /api/sequentia/checkpoints`
and `GET /api/sequentia/anchorstatus`. Quick check:

```sh
curl -s https://sequentiatestnet.com/api/blocks/tip/height
```

### Staking delegations

`GET /delegation/<controller>` says which signer a staking key's stake is lent
to. `<controller>` is the staking key, a compressed public key in 66 lowercase
hex characters (`02…` or `03…`); anything else is answered `400` with
`{"error": "..."}`. Every answer the route gives is JSON (a request line past
Node's 16 KiB header limit is refused by Node itself, `431`, before any route):

```json
{"controller": "02…", "signer": "03…", "tip": {"height": 123456, "hash": "…"}, "age_s": 2}
```

`signer` is the key producing blocks with that stake's weight, read from the
unspent delegation records in the node's UTXO set (`getdelegationinfo`).
`signer: null` means the node holds no unspent delegation record for the key:
it signs for itself, or it does not stake at all. `tip` is the block the node
named both just before and just after the map was read, and `age_s` how many
seconds ago that was: a wallet compares `tip` with its own view of the chain
to see that an answer is stale. One refresh serves every caller and is kept
5 seconds; while the node
cannot be read, the last good answer is served for up to 60 seconds (its
`age_s` says how old), and after that the route answers `502` with
`{"error": "..."}`. A `502` never means "no delegation".

The answer is this explorer's word about its own node. A delegation record's
script is built from the signer's key and the staker's key alone, so a wallet
that has been told the signer can build that script itself and confirm the
answer by finding an unspent output with it through the API's script-hash
routes (`GET /api/scripthash/<hash>/utxo`, where `<hash>` is the SHA-256 of the
script in hex, in its natural byte order, not reversed as Electrum servers take it).

## Repo layout

- `esplora/` - the Esplora frontend fork. Sequentia-specific changes are
  marked with `SEQUENTIA:` comments in `client/src/`; the flavor configs live
  in `esplora/flavors/sequentia-testnet/` and `esplora/flavors/bitcoin-testnet4/`.
- `build-public.sh` - builds both static flavors into `esplora/dist/`.
- `serve-public.js` - the production static+proxy server (Express 4).
- `menus.js` - the front page and the full menu, with their own suite in
  `menus.test.mjs`: every path each page links, the shared ecosystem top bar,
  the featured destination linked once, and no hidden product named on the
  front page.
- `ark-index.js` - the Ark mirror and transaction labels, with their own suite
  in `ark-index.test.mjs` against recorded testnet answers
  (`test/fixtures/ark-live.json`) and covenant board vectors
  (`test/fixtures/ark-board.json`, generated by
  `test/make-ark-board-fixture.mjs`).
- `chainstatus.js` - the chain-health verdict behind `GET /chainstatus`, with
  its own suite in `chainstatus.test.mjs`.
- `download-route.js` - the `/download` static mount (`DOWNLOAD_DIR`, falling
  back to the bundled branding images in `downloads/` and answering `404` on
  misses), with its own suite in `download-route.test.mjs`.
- `prices-route.js` - the cached `/prices` route (reads `SEQ_PRICES_PATH` on
  `SEQ_PRICES` and forwards no other path), with its own suite in
  `prices-route.test.mjs`.
- `feerates.js` - the fee-asset helpers behind `GET /feerates` and
  `GET /feeinfo`, with their own suite in `feerates.test.mjs`.
- `delegation.js` - `GET /delegation/<controller>`: one entry of the node's
  delegation map, read once for everyone and cached, with its own suite in
  `delegation.test.mjs`.
- `parent-forks.js` - the competing testnet4 chains behind `GET /testnet4/forks`,
  with their own suite in `parent-forks.test.mjs`.
- `liquidity.html` and `liquidity-page.test.mjs` - the `/liquidity` page, its
  route, its menu tile, and its text-only rendering of the LSP's figures.
- `contract-labels.test.mjs` - the contract labels
  (`esplora/client/src/lib/contracts.js`) on a drip and its funding
  transaction recorded from a regtest chain (`test/fixtures/`);
  `contract-labels.regtest.test.mjs` - the same end to end: a local chain, the
  drip tool, sequentia-electrs, the registry, and this explorer built, served by
  `serve-public.js` and rendered in headless Chromium;
  `contract-views.regtest.test.mjs` - the decoded contract views end to end: a
  vault taken, topped up, repaid and liquidated in part by the regtest harness
  of sequentia-contracts, indexed and decoded by sequentia-electrs, and its
  transaction and contract pages rendered;
  `tx-finality.regtest.test.mjs` - the finality rows of a transaction page
  and its block page, rendered against the electrs of sequentia-electrs'
  regtest proof (`electrs/tests/regtest/tx_finality_reorg.py`), which calls it.
- `run-sequentia-explorer.sh`, `run-testnet4-explorer.sh` - local dev servers.
- `downloads/` - shared branding images (`sequentia-logo.svg`,
  `sequentia-mark.png`, `concatena-labs.png`) used by the menus and as a
  fallback under `/download`. The download pages themselves (`/download/` and
  `/download/core/`) live in
  [`sequentia-testnet-ops`](https://github.com/ConcatenaLabs/sequentia-testnet-ops)
  under `downloads/`; point `DOWNLOAD_DIR` at that checkout for a local run.
- `deploy/` - production deployment: systemd user units + instructions.

## Sequentia changes vs upstream Esplora

The fork keeps upstream's structure; the Sequentia work is concentrated in:

- `esplora/flavors/sequentia-testnet/` - new flavor: chain config, asset
  registry wiring (`ASSET_MAP_URL`), contract index (`CONTRACT_MAP_URL`),
  branding CSS, network-switcher styling.
- `esplora/flavors/bitcoin-testnet4/` - parent-chain flavor used by the
  second explorer.
- `esplora/client/src/views/block.js` - Bitcoin anchor row, PoS committee
  signer count; `views/finality.js` - the finality and anchor rows the block
  and transaction pages share.
- `esplora/client/src/views/tx.js`, `transactions.js`, `mempool.js` -
  per-asset values, any-asset fees, fee rates in the fee asset's own units
  per vByte.
- `esplora/client/src/views/util.js` - asset-precision formatting, reference
  currency valuation, parent-chain block links
  (`PARENT_CHAIN_EXPLORER_BLOCK`).
- `esplora/client/src/views/settings.js` - local display preferences
  (reference currency, number/time format, theme).
- `esplora/client/src/views/lander.js`, `navbar.js`, `footer.js` - Sequentia
  and Concatena Labs branding.
- `esplora/client/src/lib/contracts.js`, `views/tx-vin.js`, `views/tx-vout.js` -
  contract labels and next-spend links from the registry's contract index.
- `esplora/client/src/views/contract-parts.js`, `views/contract.js` - the
  decoded contract inputs and outputs, and the contract pages.
- `esplora/client/src/views/ark.js` - the Ark search/rounds/coin view and
  transaction labels.
- `esplora/client/src/app.js` - market-data price fetch, contract index fetch,
  the decoded contracts of a transaction, the contract page routes
  (`contract/:root/:params`, `contract/:root`), Ark routes (`/ark`, `/ark/:q`)
  and `/ark-index` fetches, settings wiring.

Upstream documentation is kept for reference: `esplora/README.md` (build
system, configuration options, upstream Docker deployment) and
`esplora/API.md` (REST API).

## Contributing

Open PRs against `main`. Frontend changes need `./build-public.sh` to succeed.
`package.json` has no `scripts` block (there is no `npm start` or `npm test`).
Run the automated tests directly with `node --test`:

```sh
node --test feerates.test.mjs parent-forks.test.mjs chainstatus.test.mjs contract-labels.test.mjs liquidity-page.test.mjs ark-index.test.mjs menus.test.mjs prices-route.test.mjs delegation.test.mjs download-route.test.mjs
SEQUENTIA_BIN=... FAUCET_DRIP=... ELECTRS=... REGISTRY_DIR=... SEQC=... CHROME=... \
  node --test contract-labels.regtest.test.mjs
SEQUENTIA_REPO=... CONTRACTS_DIR=... SEQC=... ELECTRS=... REGISTRY_DIR=... CHROME=... \
  node --test contract-views.regtest.test.mjs
SEQUENTIA_REPO=... ELECTRS=... CHROME=... EXPLORER_CHECK="node --test $PWD/tx-finality.regtest.test.mjs" \
  python3 <sequentia-electrs>/electrs/tests/regtest/tx_finality_reorg.py \
  --configfile=<Sequentia>/test/config.ini --tmpdir=<dir>
```

Avoid a bare `node --test`, which also discovers `test/make-ark-board-fixture.mjs`;
use `node --test *.test.mjs` or list the test files explicitly. CI
(`.github/workflows/tests.yml`) runs the unit tests on Node 22 (needed to import
browser ES modules from `esplora/client/src`) and `./build-public.sh` on Node 18
on every pull request and on `main`; the three regtest suites skip themselves
there.

The regtest ones need a built node, a sequentia-electrs binary built with
`--features sequentia`, a registry checkout, `seqc` from sequentia-contracts
and a Chromium; the first of them also the faucet's drip tool, the second a
Sequentia checkout and a sequentia-contracts checkout for its regtest harness.
The finality one needs a built Sequentia checkout, the electrs binary and a
Chromium. Each header says which is which, and each is skipped without them. Other views have no
automated coverage, so check them by clicking through the affected pages
against a running API.

### Development invariants

- **Express 4 is pinned deliberately.** `serve-public.js` uses Express 4's `'*'`
  wildcard route syntax for SPA fallbacks, which Express 5 removed. Upgrading to
  Express 5 silently breaks routing.
- **Route order in `serve-public.js` is load-bearing.** Avoid redundant redirects
  on `/explorer/` or `/bridge` (under Express's non-strict routing, redirecting
  the trailing-slash path creates a 301 loop). Register longer mount prefixes
  before shorter siblings (`/seqob-subasbuy` before `/seqob-subas`), and keep
  static mounts (`/download`, `/wallet`) before the SPA fallbacks so
  `index.html` does not swallow them.
- **Every SeqOB relay needs a mount and a `SEQOB_RELAYS` entry.** Adding a relay
  requires both its HTTP mount and an entry in `SEQOB_RELAYS` for WebSocket
  upgrades. Offers appear in the merged book but are only liftable against the
  relay holding them, so a missing mount fails as "offer not found or not open"
  rather than as a 404.
- **`/wallet` keeps `Cache-Control: no-cache`.** The wallet is live-deployed
  directly into `WALLET_DIR`, so browsers must revalidate on every load instead
  of relying on heuristic caching.
- **No hardcoded product or template names.** Contract names come only from the
  registry's verified templates through the indexer, keeping
  `esplora/client/src/lib/contracts.js` as the fallback when the indexer has no
  decoder. Likewise, the Ark section and transaction labels always say "Ark"
  rather than naming the operator's product.
- **Public repository.** Never commit keys, seeds, wallet files, RPC
  credentials, `.env` files, tokens, or release artifacts under `downloads/`.

## License

MIT (see `esplora/LICENSE`).
