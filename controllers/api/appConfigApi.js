const { normalizePlatform, readConfig, PLATFORMS } = require('../../utils/appUpdateConfig');

/**
 * GET /api/v1/app-config?platform=android|ios
 *
 * Public (no auth) — must work before login/onboarding too, since a force
 * update has to be able to block a fresh install before it ever registers.
 * Each platform has its own version gate (utils/appUpdateConfig.js); no
 * platform means Android, which is what builds before the split send.
 * `latestVersion: null` means nothing has been configured yet; the app
 * treats that as "no update available" (fails open).
 */
exports.getAppConfig = async (req, res) => {
  const platform = normalizePlatform(req.query.platform);
  try {
    return res.json(await readConfig(platform));
  } catch (err) {
    console.error('getAppConfig error:', err);
    return res.json({
      latestVersion: null, forceUpdate: false, updateMessage: '', updateUrl: PLATFORMS[platform].defaultUrl,
    });
  }
};
