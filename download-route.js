// Serves release downloads and download pages from DOWNLOAD_DIR at /download.
//
// The download pages (/download/ and /download/core/) live in
// ConcatenaLabs/sequentia-testnet-ops under downloads/ and are installed onto
// the production host by bin/apply-downloads.sh. This repository tracks only
// the shared branding images referenced by those pages, exposed as a narrow
// fallback when DOWNLOAD_DIR does not contain its own copy (for example, a
// local run with DOWNLOAD_DIR pointed at a sequentia-testnet-ops/downloads
// checkout).
const express = require('express')
const path = require('path')

const DEFAULT_DOWNLOAD_DIR = path.join(__dirname, 'downloads')
const BUNDLED_ASSETS = new Map([
  ['/sequentia-logo.svg', path.join(DEFAULT_DOWNLOAD_DIR, 'sequentia-logo.svg')],
  ['/sequentia-mark.png', path.join(DEFAULT_DOWNLOAD_DIR, 'sequentia-mark.png')],
  ['/concatena-labs.png', path.join(DEFAULT_DOWNLOAD_DIR, 'concatena-labs.png')],
])

function downloadRoute (downloadDir = DEFAULT_DOWNLOAD_DIR, bundledAssets = BUNDLED_ASSETS) {
  const router = express.Router({ caseSensitive: true, strict: true })
  router.use(express.static(downloadDir))
  router.get([...bundledAssets.keys()], (req, res, next) => {
    const file = bundledAssets.get(req.path)
    if (!file) return next()
    res.sendFile(file, err => {
      if (err && !res.headersSent) next()
    })
  })
  // Terminate unmatched /download/* requests with 404 rather than falling
  // through to the catch-all redirect to '/', so missing artifacts or an
  // unconfigured local DOWNLOAD_DIR do not masquerade as 200 HTML after a 302.
  router.use((req, res) => {
    res.status(404).type('text/plain').send('Not found')
  })
  return router
}

module.exports = { downloadRoute, DEFAULT_DOWNLOAD_DIR, BUNDLED_ASSETS }
