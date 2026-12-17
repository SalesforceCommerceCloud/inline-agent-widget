const { createRequire } = require('node:module');

const { DWDAV } = createRequire(require.resolve('dwupload'))('dwdav');
const approvedBase = process.env.SFRA_PREVIEW_WEBDAV_BASE_URL;
const previewUrl =
  /^https:\/\/zyss-001\.unified\.demandware\.net\/on\/demandware\.servlet\/webdav\/Sites\/Cartridges\/nto-widget-(?:pr[1-9]\d{0,8}|develop-[a-f0-9]{12})$/;
if (!previewUrl.test(approvedBase)) throw new Error('Expected an approved zyss-001 preview slot');

const getOpts = DWDAV.prototype.getOpts;
DWDAV.prototype.getOpts = function () {
  const options = getOpts.call(this);
  if (options.baseUrl !== approvedBase) throw new Error('Wrong WebDAV destination');
  return { ...options, strictSSL: true, followRedirect: false, followAllRedirects: false };
};
