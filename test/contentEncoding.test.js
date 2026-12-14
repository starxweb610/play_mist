const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const zlib = require('zlib');
const express = require('express');
const compression = require('compression');
const { setBuildHeaders } = require('../utils/contentEncoding');

// Unity's brotli files open with a metadata block holding this text.
const mark = Buffer.from('UnityWeb Compressed Content (brotli)');
const text = 'let a = 1;\n'.repeat(500);
const files = {
  'a.js': text,
  'a.wasm.gz': zlib.gzipSync(text),
  'a.framework.js.br': zlib.brotliCompressSync(text),
  'gz.unityweb': zlib.gzipSync(text),
  'br.unityweb': Buffer.concat([Buffer.from([0x6b, 0x8d, 0x00]), mark]),
  'raw.unityweb': 'plain',
};

let server, dir;
test.before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'enc-'));
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
  const app = express();
  app.use(compression());
  app.use(express.static(dir, { setHeaders: setBuildHeaders }));
  app.get('/send/:name', (req, res) => {
    const file = path.join(dir, req.params.name);
    setBuildHeaders(res, file);
    res.sendFile(file);
  });
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
});
test.after(() => { server.close(); fs.rmSync(dir, { recursive: true }); });

// http.get, unlike fetch, leaves the body as it was sent.
const get = (url, accept = 'gzip, br') => new Promise((resolve, reject) => {
  http.get({ port: server.address().port, path: url, headers: { 'accept-encoding': accept } }, (res) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c)).on('end', () => resolve({
      encoding: res.headers['content-encoding'], type: res.headers['content-type'], body: Buffer.concat(chunks),
    }));
  }).on('error', reject);
});

test('text is compressed on the way out, with what the client accepts', async () => {
  const br = await get('/a.js');
  assert.equal(br.encoding, 'br');
  assert.equal(zlib.brotliDecompressSync(br.body).toString(), text);
  assert.equal((await get('/a.js', 'gzip')).encoding, 'gzip');
  assert.equal((await get('/a.js', 'identity')).encoding, undefined);
});

test('.gz and .br builds carry their encoding and real type, and are not compressed twice', async () => {
  for (const url of ['/a.wasm.gz', '/send/a.wasm.gz']) {
    const gz = await get(url);
    assert.equal(gz.encoding, 'gzip');
    assert.match(gz.type, /^application\/wasm/);
    assert.equal(zlib.gunzipSync(gz.body).toString(), text);
  }
  const br = await get('/a.framework.js.br');
  assert.equal(br.encoding, 'br');
  assert.match(br.type, /^application\/javascript/);
  assert.equal(zlib.brotliDecompressSync(br.body).toString(), text);
});

test('.unityweb is labelled by its content, only for clients that can unpack it', async () => {
  assert.equal((await get('/gz.unityweb')).encoding, 'gzip');
  assert.equal((await get('/br.unityweb')).encoding, 'br');
  assert.deepEqual((await get('/br.unityweb', 'gzip')).encoding, undefined);
  assert.equal((await get('/raw.unityweb')).encoding, undefined);
});
