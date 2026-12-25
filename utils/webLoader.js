/**
 * utils/webLoader.js
 * Writes playmist.html beside a WebGL build on R2: the page the website plays a
 * game in, so every game shows the same loading screen whatever its own
 * index.html does. The screen itself is public/game-loader, served by this site.
 */
const fs = require('fs');
const path = require('path');
const r2 = require('../config/r2');

const WRAPPER_NAME = 'playmist.html';

const appUrl = () => (process.env.APP_URL || process.env.BASE_URL || 'https://playmist.app').replace(/\/+$/, '');

function engineOf(files) {
  if (files.some((f) => /^Build\/[^/]+\.loader\.js$/.test(f))) return 'unity';
  if (files.some((f) => /^[^/]+\.pck$/.test(f))) return 'godot';
  return 'other';
}

/** files: every path in the build, relative to its folder. page: its index.html. */
function wrapperHtml(files, page) {
  const listed = files.filter((f) => f !== 'game.zip' && f !== WRAPPER_NAME);
  const build = { engine: engineOf(listed), files: listed, page };
  // It goes inside a <script>: "</script>" in the build's page must not end it.
  const json = JSON.stringify(build).replace(/</g, '\\u003c');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, height=device-height, initial-scale=1.0, user-scalable=no, shrink-to-fit=yes">
<title>Playmist</title>
</head>
<body>
<script>window.PLAYMIST_BUILD = ${json};</script>
<script src="${appUrl()}/game-loader/loader.js" onerror="location.replace('index.html')"></script>
</body>
</html>
`;
}

// Older games still served from this site's own folder rather than R2.
const LOCAL_URL = /^\/games\/webgl\/([a-z0-9_-]+)\/index\.html$/i;
const LOCAL_ROOT = path.join(__dirname, '..', 'public', 'games', 'webgl');

/** Where the website plays a game: its wrapper when it has one. */
function playerUrl(game) {
  if (game.loader_url) return game.loader_url;
  return LOCAL_URL.test(game.play_url) ? game.play_url.replace(/index\.html$/, WRAPPER_NAME) : game.play_url;
}

/** The wrapper for a game in the site's own folder, or null when there is none. */
async function localWrapperHtml(slug) {
  if (!/^[a-z0-9_-]+$/i.test(slug)) return null;
  const root = path.join(LOCAL_ROOT, slug);
  try {
    const page = await fs.promises.readFile(path.join(root, 'index.html'), 'utf8');
    const entries = await fs.promises.readdir(root, { recursive: true });
    return wrapperHtml(entries.map((f) => f.split(path.sep).join('/')), page);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

/** Uploads the wrapper for the build stored under `r2Prefix` and returns its URL. */
async function publishWebLoader(r2Prefix, files, page) {
  return r2.uploadBuffer(
    `${r2Prefix}/${WRAPPER_NAME}`,
    Buffer.from(wrapperHtml(files, page), 'utf8'),
    'text/html; charset=utf-8',
    'no-cache'
  );
}

module.exports = { publishWebLoader, playerUrl, localWrapperHtml, wrapperHtml, engineOf, WRAPPER_NAME };
