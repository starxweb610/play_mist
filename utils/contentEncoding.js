/**
 * utils/contentEncoding.js — how a compressed build file must be served.
 *
 * Unity writes its build files already compressed. A browser only unpacks them
 * itself (fast, while they stream in) when the response says how they are
 * compressed; without that header `.gz`/`.br` builds don't start at all, and
 * `.unityweb` ones fall back to unpacking in JavaScript.
 */
const fs   = require('fs');
const path = require('path');

const UNITY_BROTLI_MARK = 'UnityWeb Compressed Content (brotli)';

const TYPES = {
  '.js':   'application/javascript',
  '.wasm': 'application/wasm',
  '.json': 'application/json',
};

/** 'gzip', 'br' or undefined. A .unityweb name doesn't say; its first bytes do. */
function encodingOf(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.gz') return 'gzip';
  if (ext === '.br') return 'br';
  if (ext !== '.unityweb') return undefined;

  const start = Buffer.alloc(64);
  const fd = fs.openSync(filePath, 'r');
  try { fs.readSync(fd, start, 0, start.length, 0); } finally { fs.closeSync(fd); }
  if (start[0] === 0x1f && start[1] === 0x8b) return 'gzip';
  return start.includes(UNITY_BROTLI_MARK) ? 'br' : undefined;
}

/** `setHeaders` option for express.static and res.sendFile. */
function setBuildHeaders(res, filePath) {
  const encoding = encodingOf(filePath);
  if (!encoding) return;
  const isUnityweb = filePath.toLowerCase().endsWith('.unityweb');

  if (isUnityweb) {
    // Unity's loader can unpack these itself, so a client that can't is still
    // fine with the raw bytes. A .gz/.br has no such fallback: always labelled.
    res.vary('Accept-Encoding');
    if (!res.req.acceptsEncodings(encoding)) return;
  }
  const inner = filePath.slice(0, -path.extname(filePath).length);
  res.setHeader('Content-Type', (!isUnityweb && TYPES[path.extname(inner).toLowerCase()]) || 'application/octet-stream');
  res.setHeader('Content-Encoding', encoding);
}

module.exports = { encodingOf, setBuildHeaders };
