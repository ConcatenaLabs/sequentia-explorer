# Public deployment

Serves the whole public site from one port (default `:8080`): a landing page
at `/`, the Sequentia explorer at `/explorer/`, the Bitcoin testnet4 explorer
at `/testnet4/`, the REST API proxies at `/api` and `/testnet4/api`, and the
static `/download` and `/wallet` mounts. A TLS terminator in front of that
port makes it public; the production instance is
https://sequentiatestnet.com behind a Caddy reverse proxy.

## Build + run

1. **Build** the static site (both flavors, relative links):
   `./build-public.sh` writes `esplora/dist/explorer/` (Sequentia) and
   `esplora/dist/testnet4/` (Bitcoin testnet4). Re-run after any frontend
   change. Requires a prior `npm install` in `esplora/`.
2. **Serve**: `node serve-public.js` serves `esplora/dist/`, renders the
   landing page at `/`, and proxies same-origin paths to local services.
   Requires **Express 4** (`npm install` at the repo root; Express 5 removed
   the `*` route syntax the SPA fallback uses). Configuration is entirely by
   environment variable:

   | Variable | Default | Proxied path |
   |---|---|---|
   | `SEQ_ELECTRS` | `127.0.0.1:3003` | `/api` (Sequentia Esplora REST) |
   | `T4_ELECTRS` | `127.0.0.1:3004` | `/testnet4/api` (Bitcoin testnet4 Esplora REST) |
   | `SEQ_REGISTRY` | `127.0.0.1:3005` | `/registry` (Asset Registry) |
   | `SEQ_PRICES` | `127.0.0.1:8088` | `/prices` (the price source, read at `SEQ_PRICES_PATH`, cached 10 s) |
   | `SEQ_PRICES_PATH` | `/prices` | the path on `SEQ_PRICES` that `/prices` serves; the price server's is `/api/prices` |
   | `SEQ_DEX` | `127.0.0.1:9945` | `/dex` (SeqDEX daemon) |
   | `SEQ_SEQOB` | `127.0.0.1:9955` | `/seqob` (SeqOB order-book relay, HTTP + WebSocket) |
   | `SEQ_SEQOB_PLN` | `127.0.0.1:9965` | `/seqob-pln` (submarine + pure-Lightning relay, HTTP + WebSocket) |
   | `SEQ_SEQOB_SUBAS` | `127.0.0.1:9971` | `/seqob-subas` (sub-asset SELL relay, HTTP + WebSocket) |
   | `SEQ_SEQOB_SUBASBUY` | `127.0.0.1:9966` | `/seqob-subasbuy` (sub-asset BUY relay, HTTP + WebSocket) |
   | `SEQ_BRIDGE` | `127.0.0.1:9950` | `/bridge` (Compages bridge UI + API) |
   | `PORT` | `8080` | listen port |
   | `DOWNLOAD_DIR` | `./downloads` | `/download` static mount (download pages live in `sequentia-testnet-ops/downloads/`) |
   | `WALLET_DIR` | `./wallet` | `/wallet` static mount (built SWK web wallet, served with `Cache-Control: no-cache`; no build-time coupling to `sequentia-web-wallet`) |

   The proxied services are optional: if one is not running, only its path
   returns errors.

   The Ark section reads `/ark-index/*`, which this server answers itself
   (`ark-index.js`): it mirrors the rounds and batch trees the Ark operator
   publishes and reads the chain through `SEQ_ELECTRS`.

   | Variable | Default | Meaning |
   |---|---|---|
   | `ARCA_OPERATOR` | `http://127.0.0.1:3535` | The operator's base URL, the path its `/v1/` calls sit under (the testnet's public one is `https://sequentiatestnet.com/arca`) |
   | `ARK_SYNC_SECONDS` | `30` | How often the mirror reads new rounds and those not final yet; every twentieth pass it reads every round's state again, since a Bitcoin reorganisation can take a final round out |
   | `ARK_CALLS_PER_SECOND` | `8` | The most calls a second the mirror makes to the operator, whose public reads are budgeted per source |
   | `ARK_MAX_ROUNDS` | `20000` | The most rounds kept in memory; the oldest go first |

   Its first pass reads every round and tree, about two and a half minutes
   per thousand rounds at the default rate; until it ends, a lookup it cannot
   answer yet says so. Its calls: `GET /ark-index/status` (the mirror),
   `/ark-index/rounds?limit=N` (the latest rounds), `/ark-index/round/:id`
   (a round by txid or number, its batches and how each stands on the chain),
   `/ark-index/coin/:leaf_id` (a coin, or a board through the operator's
   `board_status`), `/ark-index/find/:q` (whichever of those `q` is) and
   `/ark-index/tx/:txid` (what a transaction is to the Ark). Every SeqOB relay
   needs both its own Express mount and an entry in `SEQOB_RELAYS` for
   WebSocket upgrades: an offer is only liftable against the relay holding it,
   so a relay without a mount shows up in the merged book and fails to lift.
   `/faucet` is proxied too (`SEQ_FAUCET`, default `127.0.0.1:9960`), to the
   faucet service of
   [`sequentia-faucet`](https://github.com/ConcatenaLabs/sequentia-faucet).
3. **Node-backed helpers**: `serve-public.js` also shells out to a local
   `sequentia-cli` for fee-asset exchange
   rates (`GET /feerates`), per-node fee-asset acceptance (`GET /feeinfo`), next-block
   congestion (`GET /congestion`, from the producer), fee estimates (`GET /estimatefee`, from the
   producer), anchor reads (`GET /anchor/:hash`,
   `GET /anchorstatus`), chain health for the status page (`GET /chainstatus`:
   the tip's height and age, and whether its Bitcoin anchor is checked and
   within `CHAIN_ANCHOR_MAX_BEHIND` blocks of the testnet4 tip, default 6; the
   tip is late after `CHAIN_BLOCK_LATE_SECONDS`, default 300, and stalled after
   `CHAIN_BLOCK_STALLED_SECONDS`, default 900), the signer a staking key's stake is
   lent to (`GET /delegation/<controller>`: one entry of the node's
   `getdelegationinfo` map, read through `ANCHOR_CLI`/`ANCHOR_DATADIR` in at
   most one refresh every 5 s for all callers, which is three calls, or six with
   two reads of the map when the tip moved during the first; the last good
   answer is kept up to 60 s while the node cannot be read. The map is read
   whole into a 64 MiB buffer, which holds 472,597 delegations between
   compressed keys as `sequentia-cli` prints them; past that the read fails and the route answers
   `502`, never an answer from part of the map), and a `POST /api/tx` broadcast override that forwards
   raw transactions to the block producers (the committee mesh does not relay
   externally submitted transactions). These are configured by `PRODUCER_DATADIR(S)`,
   `BROADCAST_DATADIR`, `BACKSTOP_MAX_ATTEMPTS` (how often the backstop
   re-forwards one transaction before giving up, default 30),
   `FEERATES_CLI`/`FEERATES_DATADIRS` (comma-separated; default = the producer
   and broadcast datadirs, which must stay the broadcast targets), and
   `ANCHOR_CLI`/`ANCHOR_DATADIR`; the defaults are the production box's node
   paths. Because `serve-public.js` shells out to `sequentia-cli -datadir=...`
   and inherits cookie auth rather than speaking JSON-RPC directly, no RPC
   credentials are configured or stored here. Without a local node these
   endpoints fail cleanly and the static site + API proxies still work.
4. **Backends**: the two electrs indexers live in the separate
   [`sequentia-electrs`](https://github.com/ConcatenaLabs/sequentia-electrs)
   repo: `run-electrs-supervised.sh` (Sequentia, REST on `:3003`) and
   `run-electrs-testnet4.sh` (Bitcoin testnet4, REST on `:3004`). The frontend
   talks to them only over HTTP, so there is no build-time dependency between
   the repos. The Sequentia indexer decodes contract spends; it names them by
   the registry's verified templates when `CONTRACT_REGISTRY_URL` gives it the
   registry's base URL, as `concatena-electrs-seq.service` does.
5. **Pull-only deployment**: in production, the host pulls this repository from
   GitHub and runs `./build-public.sh` locally. Do not edit source on the server
   or copy source or built binaries onto it.

## Release downloads (`/download`)

`serve-public.js` serves `$DOWNLOAD_DIR` (default `./downloads`) at `/download`,
falling back to the bundled branding images in `downloads/`
(`sequentia-logo.svg`, `sequentia-mark.png`, `concatena-labs.png`) when
`$DOWNLOAD_DIR` does not contain them.

The download pages (`/download/` and `/download/core/`) are not tracked in this
repository; they live in
[`sequentia-testnet-ops`](https://github.com/ConcatenaLabs/sequentia-testnet-ops)
under `downloads/` and are installed onto the production host alongside the
release artifacts by `bin/apply-downloads.sh` (into `/root/sequentia/downloads`
by default). For a local run, point `DOWNLOAD_DIR` at an ops checkout:

```sh
DOWNLOAD_DIR=/path/to/sequentia-testnet-ops/downloads node serve-public.js
```

Release artifacts (node/wallet tarballs and installers, the Fulmen AppImage, the
Ambra APK) are never committed to either repository; in production, point
`DOWNLOAD_DIR` at the host's persistent downloads directory (such as
`/root/sequentia/downloads`).

## systemd user services (`deploy/systemd/*.service`)

Three reference units, written for a deployment where this repo is cloned at
`~/sequentia-explorer` and `sequentia-electrs` at `~/sequentia-electrs`. The
units spell that as `%h/...` (systemd expands `%h` to the unit user's home);
adjust the paths, including the `node` binary in `concatena-explorer.service`,
if your layout differs:

- `concatena-electrs-seq.service`: the Sequentia electrs under its
  restart-on-exit supervisor (`run-electrs-supervised.sh`), with a persistent
  database at `~/.local/share/concatena-explorer/seq-db`, reading contract
  templates from the registry at `http://127.0.0.1:3005`.
- `concatena-electrs-t4.service`: the Bitcoin testnet4 electrs
  (`run-electrs-testnet4.sh`).
- `concatena-explorer.service`: `serve-public.js` on `:8080`, wanting the two
  electrs units.

Install and start:

```sh
cp deploy/systemd/concatena-*.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now concatena-electrs-seq concatena-electrs-t4 concatena-explorer
```

User units start at **login**; to have them start at **boot**, enable
lingering once: `sudo loginctl enable-linger $USER`.

## Public exposure

Put any TLS terminator in front of `:8080`. The production site uses a Caddy
reverse proxy on the server that owns https://sequentiatestnet.com. For an
ad-hoc public deployment from a workstation, Tailscale Funnel also works:

```sh
sudo tailscale set --operator=$USER          # one-time, so funnel needs no sudo
tailscale funnel --bg --https=8443 8080      # -> https://<host>.<tailnet>.ts.net:8443
```

(Funnel must be enabled for the tailnet in its admin console.)

> The **nodes** (`bitcoind` for testnet4, the Sequentia node/producers) are
> not managed by these units - they must be running for their electrs and the
> node-backed helper endpoints to work.
