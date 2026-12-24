// Serves the site's /favicon.ico directly with image/x-icon and cache headers,
// before the static mount and SPA catch-all redirect.
const fs = require('fs')
const path = require('path')

const FAVICON_PATH = path.join(__dirname, 'favicon.ico')
const FAVICON_ICO = fs.readFileSync(FAVICON_PATH)

function faviconRoute (buf = FAVICON_ICO) {
  return (req, res) => {
    res.status(200)
      .set('Content-Type', 'image/x-icon')
      .set('Cache-Control', 'public, max-age=86400')
      .send(buf)
  }
}

module.exports = { faviconRoute, FAVICON_ICO, FAVICON_PATH }
