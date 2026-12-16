const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const AdmZip = require('adm-zip');
const hw = require('../utils/hwBuild');

const req = (query = {}, headers = {}) => ({
  query,
  get: (name) => headers[name.toLowerCase()],
});

test('clientPlatform reads ?platform= or the header, and ignores anything else', () => {
  assert.equal(hw.clientPlatform(req({ platform: 'android' })), 'android');
  assert.equal(hw.clientPlatform(req({ platform: 'IOS' })), 'ios');
  assert.equal(hw.clientPlatform(req({}, { 'x-playmist-platform': 'pc' })), 'pc');
  assert.equal(hw.clientPlatform(req({ platform: 'web' })), null);
  assert.equal(hw.clientPlatform(req({})), null);
});

const hwRow = {
  game_type: 'hardware_accelerated',
  zip_url: 'https://cdn/webgl.zip', size_bytes: 10,
  hw_android_zip_url: 'https://cdn/android.zip', hw_android_size_bytes: 200,
  hw_ios_zip_url: null, hw_ios_size_bytes: null,
  hw_pc_zip_url: 'https://cdn/pc.zip', hw_pc_size_bytes: 300,
};

test('buildForPlatform picks the platform zip for hardware-accelerated games', () => {
  assert.deepEqual(hw.buildForPlatform(hwRow, 'android'), { zipUrl: 'https://cdn/android.zip', sizeBytes: 200 });
  assert.deepEqual(hw.buildForPlatform(hwRow, 'pc'), { zipUrl: 'https://cdn/pc.zip', sizeBytes: 300 });
  assert.equal(hw.buildForPlatform(hwRow, 'ios'), null, 'no iOS build');
  assert.equal(hw.buildForPlatform(hwRow, null), null, 'old clients name no platform');
});

test('buildForPlatform leaves WebGL games as they were', () => {
  const row = { game_type: 'webgl', zip_url: 'https://cdn/game.zip', size_bytes: 5 };
  assert.deepEqual(hw.buildForPlatform(row, 'ios'), { zipUrl: 'https://cdn/game.zip', sizeBytes: 5 });
  assert.deepEqual(hw.buildForPlatform(row, null), { zipUrl: 'https://cdn/game.zip', sizeBytes: 5 });
});

test('visibleToPlatformSql hides hardware-accelerated games from clients without a platform', () => {
  assert.equal(hw.visibleToPlatformSql(null), "g.game_type = 'webgl'");
  assert.equal(hw.visibleToPlatformSql('ios', 'games'),
    "(games.game_type = 'webgl' OR games.hw_ios_zip_url IS NOT NULL)");
});

test('normalizeGameType defaults to webgl', () => {
  assert.equal(hw.normalizeGameType('hardware_accelerated'), 'hardware_accelerated');
  assert.equal(hw.normalizeGameType('premium'), 'webgl');
  assert.equal(hw.normalizeGameType(undefined), 'webgl');
});

let dir;
test.before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hwzip-')); });
test.after(() => fs.rmSync(dir, { recursive: true }));

function makeZip(name, files) {
  const zip = new AdmZip();
  for (const [entry, body] of Object.entries(files)) zip.addFile(entry, Buffer.from(body));
  const p = path.join(dir, name);
  zip.writeZip(p);
  return p;
}

test('inspectAddressablesZip accepts a catalog with bundles, at the root or one folder deep', () => {
  const root = hw.inspectAddressablesZip(makeZip('root.zip', {
    'catalog.bin': 'x', 'catalog.hash': 'h', 'my_game_scenes_all.bundle': 'b',
  }));
  assert.equal(root.root, '');
  assert.equal(root.bundleCount, 1);

  const nested = hw.inspectAddressablesZip(makeZip('nested.zip', {
    'Android/catalog_1.0.json': '{}', 'Android/a.bundle': 'a', 'Android/b.bundle': 'b',
  }));
  assert.equal(nested.root, 'Android/');
  assert.equal(nested.bundleCount, 2);
});

test('inspectAddressablesZip rejects a WebGL build, a catalog without bundles and unsafe paths', () => {
  assert.throws(() => hw.inspectAddressablesZip(makeZip('webgl.zip', { 'index.html': '<html>' })), /No Addressables catalog/);
  assert.throws(() => hw.inspectAddressablesZip(makeZip('nobundle.zip', { 'catalog.json': '{}' })), /no \.bundle/);
  assert.throws(() => hw.inspectAddressablesZip(makeZip('deep.zip', { 'a/b/catalog.json': '{}', 'a/b/x.bundle': 'x' })), /No Addressables catalog/);
  const evil = path.join(dir, 'evil.zip');
  const z = new AdmZip();
  z.addFile('catalog.json', Buffer.from('{}'));
  z.addFile('x.bundle', Buffer.from('x'));
  z.getEntries()[1].entryName = '../x.bundle';
  z.writeZip(evil);
  assert.throws(() => hw.inspectAddressablesZip(evil), /Unsafe path/);
  fs.writeFileSync(path.join(dir, 'junk.zip'), 'not a zip');
  assert.throws(() => hw.inspectAddressablesZip(path.join(dir, 'junk.zip')), /Not a readable zip/);
});
