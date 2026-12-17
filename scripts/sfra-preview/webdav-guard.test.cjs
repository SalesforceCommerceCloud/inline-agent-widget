const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const { test } = require('node:test');

const hostname = 'zyss-001.unified.demandware.net';
const version = 'nto-widget-pr158';
const approvedBase = `https://${hostname}/on/demandware.servlet/webdav/Sites/Cartridges/${version}`;

test('the uploader only accepts the approved preview slot with verified TLS', () => {
  process.env.SFRA_PREVIEW_WEBDAV_BASE_URL = approvedBase;
  require('./webdav-guard.cjs');
  const createDav = createRequire(require.resolve('dwupload'))('dwdav');
  const result = createDav({ hostname, version }).getOpts();
  assert.equal(result.baseUrl, approvedBase);
  assert.equal(result.strictSSL, true);
  assert.equal(result.followRedirect, false);
  assert.equal(result.followAllRedirects, false);
  assert.throws(() => createDav({ hostname, version: 'baseline' }).getOpts(), /Wrong WebDAV destination/);
  assert.throws(() => createDav({ hostname: 'wrong.invalid', version }).getOpts(), /Wrong WebDAV destination/);
});
