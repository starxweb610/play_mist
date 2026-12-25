const db = require('../config/database');
const { formatImagePath } = require('../utils/images');
const { GAME_FIELDS, toCardView } = require('../utils/gameCards');
const { listGameComments, COMMENT_MAX_CHARS } = require('../utils/gameComments');
const { formatCount } = require('../utils/format');
const { playerUrl, localWrapperHtml } = require('../utils/webLoader');

const APP_URL = () => process.env.APP_URL || 'https://playmist.app';
const ANDROID_PACKAGE = 'com.playmist.app';

// Play Install Referrer lets a fresh install recover which game was shared —
// Google Play stores this string verbatim and the app reads it back on first
// launch (see playmist_app's InstallReferrerPlugin).
function androidUrlForGame(slug) {
  const base = process.env.ANDROID_STORE_URL || '#';
  if (base === '#') return base;
  const sep = base.includes('?') ? '&' : '?';
  return `${base}${sep}referrer=${encodeURIComponent(`game_slug=${slug}`)}`;
}

// intent:// explicitly targets the app package, so it opens the app when
// installed regardless of Android App Links domain-verification status, and
// falls back to the (referrer-tagged) Play Store link when it isn't.
function appIntentUrlForGame(host, slug) {
  const fallback = androidUrlForGame(slug);
  return `intent://${host}/games/${slug}#Intent;scheme=https;package=${ANDROID_PACKAGE};S.browser_fallback_url=${encodeURIComponent(fallback)};end`;
}

// The homepage leads with the instant-play grid. 20 fills it exactly at the
// desktop width (5 columns x 4 rows) and still divides evenly at the narrower
// breakpoints (4 and 2 columns).
const HOME_WEBGL_LIMIT = 20;

/**
 * Genres that actually have live games, with their counts. Shared by the
 * homepage genre picker and the library filter so the two never disagree.
 */
async function fetchGenres() {
  const [rows] = await db.query(
    `SELECT g.name, COUNT(gm.id) AS gameCount
     FROM genres g
     LEFT JOIN games gm ON g.name = gm.genre AND gm.is_active = 1
     GROUP BY g.name
     HAVING gameCount > 0
     ORDER BY g.name ASC`
  );
  return rows;
}

/**
 * GET /
 * Public landing page (moved from inline server.js)
 */
exports.getHome = async (req, res) => {
  // Counted live. This used to default to { totalGames: 50, totalUsers: '10K+',
  // rating: '4.8' } and only override from a `site_stats` row — which is empty,
  // so the homepage was quoting those three invented figures to every visitor
  // (the real numbers at the time were 25 games and 806 users). There is no
  // fallback now: if the count fails, the strip is left out rather than filled
  // with something made up.
  let stats = null;
  let webglGames = [];
  let premiumGames = [];
  let genres = [];

  try {
    const [[counts]] = await db.query(
      `SELECT
         (SELECT COUNT(*) FROM games WHERE is_active = 1) AS total_games,
         (SELECT COUNT(*) FROM users)                     AS total_users,
         (SELECT COUNT(*) FROM analytics_games)           AS total_plays`
    );
    stats = {
      totalGames: Number(counts.total_games) || 0,
      totalUsers: formatCount(counts.total_users),
      totalPlays: formatCount(counts.total_plays),
    };

    const [games] = await db.query(
      `SELECT ${GAME_FIELDS} FROM games
       WHERE is_active = 1
       ORDER BY is_featured DESC, created_at DESC`
    );

    const cards = games.map(toCardView);
    webglGames   = cards.filter(g => g.type === 'webgl').slice(0, HOME_WEBGL_LIMIT);
    premiumGames = cards.filter(g => g.type === 'premium').slice(0, 6);

    genres = await fetchGenres();
  } catch (_) {
    // DB not ready — defaults used
  }

  res.render('index', {
    title:      `${res.locals.appName} – All-in-One Mobile Gaming Platform`,
    appUrl:     APP_URL(),
    androidUrl: process.env.ANDROID_STORE_URL || '#',
    iosUrl:     process.env.IOS_STORE_URL    || '#',
    stats,
    webglGames,
    premiumGames,
    genres,
    // Set YOUTUBE_PROMO_ID to the 11-char video id to light up the promo embed;
    // unset renders a "coming soon" placeholder rather than a broken iframe.
    promoVideoId: (process.env.YOUTUBE_PROMO_ID || '').trim() || null,
  });
};

/**
 * GET /games
 * Game library / discovery page — browse all published games.
 */
exports.getGames = async (req, res) => {
  const { type, genre, q } = req.query;
  const validType = type === 'webgl' || type === 'premium' ? type : null;

  let games = [];
  let genres = [];

  try {
    const where = ['is_active = 1'];
    const params = [];

    if (validType) { where.push('type = ?'); params.push(validType); }
    if (genre)     { where.push('genre = ?'); params.push(genre); }
    if (q)         { where.push('title LIKE ?'); params.push(`%${q}%`); }

    const [rows] = await db.query(
      `SELECT ${GAME_FIELDS} FROM games
       WHERE ${where.join(' AND ')}
       ORDER BY is_featured DESC, created_at DESC`,
      params
    );
    games = rows.map(toCardView);

    genres = await fetchGenres();
  } catch (_) {
    // DB not ready — empty library shown
  }

  res.render('games', {
    title:       `Game Library – ${res.locals.appName}`,
    appUrl:      APP_URL(),
    games,
    genres,
    filters: { type: validType, genre: genre || '', q: q || '' },
  });
};

/**
 * GET /games/:slug
 * Game detail page — description, screenshots, trailer, play / download CTA.
 */
exports.getGameDetail = async (req, res) => {
  const { slug } = req.params;

  try {
    const [rows] = await db.query(
      `SELECT ${GAME_FIELDS} FROM games WHERE slug = ? AND is_active = 1`,
      [slug]
    );

    if (rows.length === 0) {
      return res.redirect('/games');
    }

    const g = rows[0];

    const [tagRows] = await db.query(
      `SELECT t.name FROM game_tags gt JOIN tags t ON gt.tag_id = t.id WHERE gt.game_id = ?`,
      [g.id]
    );
    const [screenshotRows] = await db.query(
      `SELECT image_url FROM game_screenshots WHERE game_id = ?`,
      [g.id]
    );

    const [relatedRows] = await db.query(
      `SELECT ${GAME_FIELDS} FROM games
       WHERE is_active = 1 AND genre = ? AND id != ?
       ORDER BY is_featured DESC, created_at DESC
       LIMIT 4`,
      [g.genre, g.id]
    );

    const game = {
      ...toCardView(g),
      longDesc:    g.long_description || g.short_description || '',
      controls:    g.controls || '',
      // No stand-in studio name: an unattributed game shows no studio rather
      // than being credited to "Tiny Bear".
      studio:      g.studio || null,
      version:     g.version || '1.0.0',
      // `size` already comes from toCardView, measured from size_bytes.
      creditsCost: g.credits_cost || 0,
      trailerUrl:  g.trailer_url || null,
      tags:        tagRows.map(t => t.name),
      screenshots: screenshotRows.map(s => formatImagePath(s.image_url)),
    };

    // Developer credit + comments are extras: a failure here must never take
    // the game page itself down, so they degrade to "none".
    const viewer = req.session?.developer || null;
    let developer = null;
    let comments = { total: 0, comments: [] };
    try {
      if (g.developer_id) {
        const [devRows] = await db.query(
          'SELECT id, name, handle, avatar_url, headline, studio_name FROM developers WHERE id = ? AND is_active = 1',
          [g.developer_id]
        );
        developer = devRows[0] || null;
      }
      comments = await listGameComments(g.id, { viewerId: viewer?.id || null, gameDeveloperId: g.developer_id });
    } catch (err) {
      console.error('game detail social data failed:', err.message);
    }

    res.render('game-detail', {
      developer,
      comments:     comments.comments,
      commentTotal: comments.total,
      commentMax:   COMMENT_MAX_CHARS,
      commenter:    viewer ? { name: viewer.name, handle: viewer.handle, avatarUrl: viewer.avatar_url } : null,
      title:       `${game.title} – ${res.locals.appName}`,
      appUrl:      APP_URL(),
      androidUrl:  androidUrlForGame(game.slug),
      iosUrl:      process.env.IOS_STORE_URL    || '#',
      appIntentUrl: appIntentUrlForGame(req.get('host'), game.slug),
      game,
      relatedGames: relatedRows.map(toCardView),
    });
  } catch (_) {
    res.redirect('/games');
  }
};

/**
 * GET /play/:slug
 * In-browser player for WebGL games. Premium (offline-only) games fall back
 * to the detail page where players are pointed to the app.
 */
exports.getPlayGame = async (req, res) => {
  const { slug } = req.params;

  try {
    const [rows] = await db.query(
      `SELECT ${GAME_FIELDS} FROM games WHERE slug = ? AND is_active = 1`,
      [slug]
    );

    if (rows.length === 0) {
      return res.redirect('/games');
    }

    const g = rows[0];
    if (g.type !== 'webgl' || !g.play_url) {
      return res.redirect(`/games/${slug}`);
    }

    res.render('play', {
      title:  `Play ${g.title} – ${res.locals.appName}`,
      appUrl: APP_URL(),
      game:   toCardView(g),
      playUrl: playerUrl(g),
    });
  } catch (_) {
    res.redirect('/games');
  }
};

/**
 * GET /games/webgl/:slug/playmist.html
 * The loading-screen page for a game kept in this site's own folder; builds on
 * R2 have theirs stored beside them (utils/webLoader.js).
 */
exports.getLocalWebLoader = async (req, res, next) => {
  try {
    const html = await localWrapperHtml(req.params.slug);
    if (!html) return res.status(404).send('Game not found.');
    res.set('Cache-Control', 'no-cache').type('html').send(html);
  } catch (err) {
    next(err);
  }
};

/**
 * GET /sitemap.xml
 * Dynamic XML sitemap for all public, indexable pages.
 */
exports.getSitemap = async (req, res) => {
  const appUrl = APP_URL();

  const staticUrls = [
    { loc: appUrl,                      changefreq: 'weekly',  priority: '1.0' },
    { loc: `${appUrl}/games`,           changefreq: 'daily',   priority: '0.9' },
    { loc: `${appUrl}/privacy-policy`,  changefreq: 'monthly', priority: '0.3' },
    { loc: `${appUrl}/terms`,           changefreq: 'monthly', priority: '0.3' },
    { loc: `${appUrl}/support`,         changefreq: 'monthly', priority: '0.3' },
  ];

  let gameUrls = [];
  try {
    const [rows] = await db.query(
      `SELECT slug, created_at FROM games WHERE is_active = 1 ORDER BY created_at DESC`
    );
    gameUrls = rows.map(g => ({
      loc:        `${appUrl}/games/${g.slug}`,
      changefreq: 'weekly',
      priority:   '0.8',
      lastmod:    g.created_at ? new Date(g.created_at).toISOString().split('T')[0] : null,
    }));
  } catch (_) {
    // DB unavailable — serve static URLs only
  }

  // Developer profiles with something to show (a live game, a public project
  // or an external portfolio item), plus each portfolio item's own page.
  let profileUrls = [];
  try {
    const [rows] = await db.query(
      `SELECT d.handle FROM developers d
       WHERE d.is_active = 1 AND d.handle IS NOT NULL
         AND (EXISTS (SELECT 1 FROM games g WHERE g.developer_id = d.id AND g.is_active = 1)
           OR EXISTS (SELECT 1 FROM developer_projects p WHERE p.developer_id = d.id AND p.is_public = 1)
           OR EXISTS (SELECT 1 FROM developer_portfolio_items f WHERE f.developer_id = d.id))`
    );
    profileUrls = rows.map(d => ({ loc: `${appUrl}/@${d.handle}`, changefreq: 'weekly', priority: '0.6' }));

    const [items] = await db.query(
      `SELECT f.slug, f.updated_at, d.handle FROM developer_portfolio_items f
       JOIN developers d ON d.id = f.developer_id AND d.is_active = 1 AND d.handle IS NOT NULL
       WHERE f.slug IS NOT NULL AND f.slug <> ''`
    );
    profileUrls.push(...items.map(f => ({
      loc:        `${appUrl}/@${f.handle}/portfolio/${f.slug}`,
      changefreq: 'monthly',
      priority:   '0.5',
      lastmod:    f.updated_at ? new Date(f.updated_at).toISOString().split('T')[0] : null,
    })));
  } catch (_) {}

  const allUrls = [...staticUrls, ...gameUrls, ...profileUrls];

  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...allUrls.map(u => [
      '  <url>',
      `    <loc>${u.loc}</loc>`,
      u.lastmod ? `    <lastmod>${u.lastmod}</lastmod>` : '',
      `    <changefreq>${u.changefreq}</changefreq>`,
      `    <priority>${u.priority}</priority>`,
      '  </url>',
    ].filter(Boolean).join('\n')),
    '</urlset>',
  ].join('\n');

  res.set('Content-Type', 'application/xml');
  res.send(xml);
};

/**
 * GET /privacy-policy
 * Privacy Policy page
 */
// Player support: contact, FAQ and account deletion. Linked as the app's
// Support URL in App Store Connect, so it must always show a way to reach us.
exports.getTerms = (req, res) => {
  res.render('terms', {
    title: `Terms of Use – ${res.locals.appName}`,
    appUrl: APP_URL(),
    updated: 'December 22, 2026',
  });
};

exports.getSupport = (req, res) => {
  res.render('support', {
    title: `Support – ${res.locals.appName}`,
    appUrl: APP_URL(),
  });
};

exports.getPrivacyPolicy = (req, res) => {
  const appUrl = APP_URL();
  const updated = new Date('2025-04-18').toLocaleDateString('en-US', {
    year: 'numeric', month: 'long', day: 'numeric',
  });

  res.render('privacy-policy', {
    title:       `Privacy Policy – ${res.locals.appName}`,
    appUrl,
    lastUpdated: updated,
  });
};
