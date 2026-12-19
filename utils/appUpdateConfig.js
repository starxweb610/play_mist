// App update gate, set per platform on the admin App Update page and served
// to the app by GET /api/v1/app-config?platform=android|ios.
//
// Each platform has its own row in site_content. Android keeps the original
// key, so Android builds that send no platform read exactly what they always
// did. iOS has no default store link: until one is saved, its updateUrl is ''
// and the app shows no update prompt on iOS.
const db = require('../config/database');

const PLAY_STORE_URL = 'https://play.google.com/store/apps/details?id=com.playmist.app&hl=en_IN';

const PLATFORMS = {
  android: { label: 'Android', key: 'app_update_config', defaultUrl: PLAY_STORE_URL },
  ios: { label: 'iOS', key: 'app_update_config_ios', defaultUrl: '' },
};

// Anything that isn't 'ios' is Android: old builds send nothing.
const normalizePlatform = (p) => (String(p || '').toLowerCase() === 'ios' ? 'ios' : 'android');

const defaultsFor = (platform) => ({
  latestVersion: null,
  forceUpdate: false,
  updateMessage: '',
  updateUrl: PLATFORMS[platform].defaultUrl,
});

async function readConfig(platform) {
  const p = normalizePlatform(platform);
  const config = defaultsFor(p);
  const [rows] = await db.query('SELECT content FROM site_content WHERE key_name = ?', [PLATFORMS[p].key]);
  if (rows.length && rows[0].content) {
    try { Object.assign(config, JSON.parse(rows[0].content)); } catch (_) { /* bad JSON: defaults */ }
  }
  if (!config.latestVersion) config.latestVersion = null;
  if (!config.updateUrl) config.updateUrl = PLATFORMS[p].defaultUrl;
  return config;
}

// The admin form's fields → the stored config.
function configFromForm(platform, body = {}) {
  const p = normalizePlatform(platform);
  return {
    latestVersion: String(body.latestVersion || '').trim(),
    forceUpdate: body.forceUpdate === 'on',
    updateMessage: String(body.updateMessage || '').trim(),
    updateUrl: String(body.updateUrl || '').trim() || PLATFORMS[p].defaultUrl,
  };
}

async function saveConfig(platform, config) {
  const p = normalizePlatform(platform);
  await db.query(
    `INSERT INTO site_content (key_name, content) VALUES (?, ?)
     ON DUPLICATE KEY UPDATE content = VALUES(content)`,
    [PLATFORMS[p].key, JSON.stringify(config)]
  );
}

module.exports = { PLATFORMS, PLAY_STORE_URL, normalizePlatform, readConfig, configFromForm, saveConfig };
