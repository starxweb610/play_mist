/**
 * Writes playmist.html (the website's shared loading screen) beside every WebGL
 * build already on R2. New uploads get theirs automatically; run this once, or
 * again after changing wrapperHtml() in utils/webLoader.js.
 *
 *   node scripts/publish-web-loaders.js
 */
require('dotenv').config();
const db = require('../config/database');
const r2 = require('../config/r2');
const { publishWebLoader } = require('../utils/webLoader');

async function main() {
  const [games] = await db.query(
    "SELECT id, slug, file_path, play_url FROM games WHERE type = 'webgl' AND play_url LIKE '%/index.html' ORDER BY id"
  );
  let failed = 0;
  for (const game of games) {
    try {
      const prefix = r2.keyFromUrl(game.play_url)?.replace(/\/index\.html$/, '');
      if (!prefix || !prefix.startsWith('games/')) { console.log(`skip ${game.slug}: not an R2 build`); continue; }
      const files = (await r2.listPrefix(`${prefix}/`)).map((key) => key.slice(prefix.length + 1));
      if (!files.includes('index.html')) throw new Error('no index.html on R2');
      // Over HTTP rather than the S3 API, so a compressed page arrives unpacked.
      const res = await fetch(game.play_url);
      if (!res.ok) throw new Error(`index.html answered ${res.status}`);
      const url = await publishWebLoader(prefix, files, await res.text());
      await db.query('UPDATE games SET loader_url = ? WHERE id = ?', [url, game.id]);
      console.log(`ok   ${game.slug}`);
    } catch (err) {
      failed += 1;
      console.error(`FAIL ${game.slug}: ${err.message}`);
    }
  }
  console.log(`${games.length} game(s), ${failed} failed`);
  await db.end();
  process.exit(failed ? 1 : 0);
}

main().catch((err) => { console.error(err.message); process.exit(1); });
