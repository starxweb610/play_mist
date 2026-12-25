const express = require('express');
const router  = express.Router();
const publicController = require('../controllers/publicController');

// GET /
router.get('/', publicController.getHome);

// GET /games — game library / discovery page
router.get('/games', publicController.getGames);

// GET /games/:slug — game detail page
router.get('/games/:slug', publicController.getGameDetail);

// GET /play/:slug — in-browser WebGL player
router.get('/play/:slug', publicController.getPlayGame);

// Loading screen for games served from public/games/webgl (R2 games store theirs)
router.get('/games/webgl/:slug/playmist.html', publicController.getLocalWebLoader);

// GET /privacy-policy
router.get('/privacy-policy', publicController.getPrivacyPolicy);

// GET /terms
router.get('/terms', publicController.getTerms);

// GET /support — player help, contact and account deletion
router.get('/support', publicController.getSupport);

// GET /sitemap.xml
router.get('/sitemap.xml', publicController.getSitemap);

module.exports = router;
