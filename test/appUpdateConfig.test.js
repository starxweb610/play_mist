// Per-platform app update gate: utils/appUpdateConfig.js, the public
// /api/v1/app-config endpoint and the admin save. Database stubbed.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const rows = {};
require.cache[path.resolve(__dirname, '../config/database.js')] = {
  exports: {
    query: async (sql, params) => {
      if (/^SELECT content FROM site_content/.test(sql)) {
        return [rows[params[0]] ? [{ content: rows[params[0]] }] : []];
      }
      if (/INSERT INTO site_content/.test(sql)) { rows[params[0]] = params[1]; return [{ affectedRows: 1 }]; }
      throw new Error(`unexpected query: ${sql}`);
    },
  },
};

const cfg = require('../utils/appUpdateConfig');
const api = require('../controllers/api/appConfigApi');
const admin = require('../controllers/sitehandler/appUpdateController');

const callApi = async (query) => {
  let body;
  await api.getAppConfig({ query }, { json: (b) => { body = b; return b; } });
  return body;
};

test('platform: only "ios" is iOS, anything else is Android', () => {
  assert.equal(cfg.normalizePlatform('ios'), 'ios');
  assert.equal(cfg.normalizePlatform('IOS'), 'ios');
  assert.equal(cfg.normalizePlatform('android'), 'android');
  assert.equal(cfg.normalizePlatform(undefined), 'android');
  assert.equal(cfg.normalizePlatform('web'), 'android');
});

test('nothing saved: no update on either platform; iOS has no store link', async () => {
  const android = await callApi({});
  assert.equal(android.latestVersion, null);
  assert.equal(android.updateUrl, cfg.PLAY_STORE_URL);
  const ios = await callApi({ platform: 'ios' });
  assert.equal(ios.latestVersion, null);
  assert.equal(ios.updateUrl, '');
});

test('admin saves each platform separately; API serves the right one', async () => {
  const flashes = [];
  const res = { redirect: () => {} };
  const req = (body) => ({ body, flash: (k, m) => flashes.push([k, m]) });

  await admin.postSave(req({ platform: 'android', latestVersion: ' 2.0.29 ', forceUpdate: 'on', updateMessage: 'New games' }), res);
  await admin.postSave(req({ platform: 'ios', latestVersion: '2.0.28', updateUrl: 'https://apps.apple.com/app/id123' }), res);
  assert.deepEqual(flashes.map((f) => f[0]), ['success_msg', 'success_msg']);

  const android = await callApi({ platform: 'android' });
  assert.deepEqual(android, { latestVersion: '2.0.29', forceUpdate: true, updateMessage: 'New games', updateUrl: cfg.PLAY_STORE_URL });
  // Old Android builds send no platform and get the Android gate.
  assert.deepEqual(await callApi({}), android);

  const ios = await callApi({ platform: 'ios' });
  assert.deepEqual(ios, { latestVersion: '2.0.28', forceUpdate: false, updateMessage: '', updateUrl: 'https://apps.apple.com/app/id123' });
  // Android keeps its original row, so the live config carries over.
  assert.ok(rows.app_update_config);
  assert.ok(rows.app_update_config_ios);
});

test('admin page lists Android then iOS', async () => {
  let view;
  await admin.getEdit({}, { render: (name, locals) => { view = locals; } });
  assert.deepEqual(view.platforms.map((p) => p.id), ['android', 'ios']);
  assert.equal(view.platforms[1].config.latestVersion, '2.0.28');
});
