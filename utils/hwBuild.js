/**
 * utils/hwBuild.js — hardware-accelerated (Unity runtime) game builds.
 *
 * A game's `game_type` says how the app runs it:
 *   'webgl'                 — the existing flow: one zip, served into a WebView.
 *   'hardware_accelerated'  — Unity Addressables content, one zip per platform,
 *                             loaded by the Unity runtime embedded in the app.
 *
 * It is a separate axis from `type` ('webgl' | 'premium'), which is the price
 * tier: a premium or a free game can be either build type.
 *
 * The app tells the API which device it runs on (`?platform=` or the
 * X-Playmist-Platform header). For a hardware-accelerated game the API then
 * answers with that platform's zip in `zipurl`/`size`, so the app's download
 * code is the same for both build types. A client that names no platform —
 * every app release before this feature — never sees these games at all: it
 * would try to open the zip in a WebView and fail.
 */
const AdmZip = require('adm-zip');

const GAME_TYPES = ['webgl', 'hardware_accelerated'];
const PLATFORMS  = ['android', 'ios', 'pc'];

const PLATFORM_LABELS = { android: 'Android', ios: 'iOS', pc: 'PC' };

// Columns holding each platform's build, by platform.
const BUILD_COLUMNS = {
  android: { url: 'hw_android_zip_url', size: 'hw_android_size_bytes' },
  ios:     { url: 'hw_ios_zip_url',     size: 'hw_ios_size_bytes' },
  pc:      { url: 'hw_pc_zip_url',      size: 'hw_pc_size_bytes' },
};

// For SELECT lists: every column this feature adds, prefixed with the alias.
const HW_COLUMNS_SQL = (alias = 'g') => [
  'game_type', 'game_scene',
  ...PLATFORMS.flatMap(p => [BUILD_COLUMNS[p].url, BUILD_COLUMNS[p].size]),
].map(c => `${alias}.${c}`).join(', ');

const MAX_UNCOMPRESSED_BYTES = 3 * 1024 * 1024 * 1024; // zip-bomb guard

function normalizeGameType(value) {
  return value === 'hardware_accelerated' ? 'hardware_accelerated' : 'webgl';
}

/** The platform the client says it runs on, or null when it names none. */
function clientPlatform(req) {
  const raw = String(req.query?.platform || req.get?.('x-playmist-platform') || '')
    .trim().toLowerCase();
  return PLATFORMS.includes(raw) ? raw : null;
}

function isHardwareAccelerated(row) {
  return row?.game_type === 'hardware_accelerated';
}

/**
 * The build a client on `platform` downloads for this row: { zipUrl, sizeBytes }.
 * WebGL rows answer with their one zip whatever the platform. A
 * hardware-accelerated row answers null when the client named no platform or
 * that platform has no build yet, and the caller must then leave the game out.
 */
function buildForPlatform(row, platform) {
  if (!isHardwareAccelerated(row)) {
    return { zipUrl: row.zip_url || '', sizeBytes: row.size_bytes || null };
  }
  if (!platform) return null;
  const cols = BUILD_COLUMNS[platform];
  if (!row[cols.url]) return null;
  return { zipUrl: row[cols.url], sizeBytes: row[cols.size] || null };
}

/**
 * SQL condition (no placeholders) for rows a client on `platform` can play:
 * every WebGL game, plus hardware-accelerated games with a build for that
 * platform. Column names come from the fixed table above, never from input.
 */
function visibleToPlatformSql(platform, alias = 'g') {
  if (!platform || !BUILD_COLUMNS[platform]) return `${alias}.game_type = 'webgl'`;
  return `(${alias}.game_type = 'webgl' OR ${alias}.${BUILD_COLUMNS[platform].url} IS NOT NULL)`;
}

/**
 * Checks an uploaded zip is an Addressables build: a content catalog
 * (catalog*.json or catalog*.bin) plus the .bundle files it references, at the
 * root or one folder deep. Returns { root, catalog, bundleCount,
 * uncompressedBytes } or throws with a message fit for the admin.
 */
function inspectAddressablesZip(zipPath) {
  let zip;
  try {
    zip = new AdmZip(zipPath);
  } catch (err) {
    throw new Error(`Not a readable zip (${err.message}).`);
  }

  const entries = zip.getEntries()
    .filter(e => !e.isDirectory)
    .map(e => ({ name: e.entryName.replace(/\\/g, '/'), size: e.header.size }))
    .filter(e => !e.name.startsWith('__MACOSX/') && !e.name.split('/').pop().startsWith('._'));

  for (const { name } of entries) {
    if (name.startsWith('/') || name.split('/').includes('..') || /^[a-zA-Z]:/.test(name)) {
      throw new Error(`Unsafe path in zip: ${name}`);
    }
  }

  const uncompressedBytes = entries.reduce((sum, e) => sum + (e.size || 0), 0);
  if (uncompressedBytes > MAX_UNCOMPRESSED_BYTES) {
    throw new Error('Zip unpacks to more than 3 GB.');
  }

  const catalogEntry = entries.find(e => /^([^/]+\/)?catalog[^/]*\.(json|bin)$/i.test(e.name));
  if (!catalogEntry) {
    throw new Error('No Addressables catalog (catalog*.json or catalog*.bin) at the root of the zip or one folder deep. Build it with Playmist → Game → Build Upload Zips in Unity.');
  }
  const root = catalogEntry.name.slice(0, catalogEntry.name.lastIndexOf('/') + 1);
  const bundleCount = entries.filter(e => e.name.startsWith(root) && e.name.endsWith('.bundle')).length;
  if (bundleCount === 0) {
    throw new Error('The zip has a catalog but no .bundle files next to it.');
  }

  return { root, catalog: catalogEntry.name, bundleCount, uncompressedBytes };
}

module.exports = {
  GAME_TYPES,
  PLATFORMS,
  PLATFORM_LABELS,
  BUILD_COLUMNS,
  HW_COLUMNS_SQL,
  normalizeGameType,
  clientPlatform,
  isHardwareAccelerated,
  buildForPlatform,
  visibleToPlatformSql,
  inspectAddressablesZip,
};
