import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(new URL('../../e2e/package.json', import.meta.url));
const { chromium } = require('playwright');
const [archive, profilePath, reportPath] = process.argv.slice(2);
const metadata = JSON.parse(await readFile(join(archive, 'manifest.json')));
const profile = JSON.parse(await readFile(profilePath));
const origin = 'https://zyss-001.unified.demandware.net';
const cdn = 'https://cdn.search.cimulate.ai';
assert.equal(profile.id, 'zyss-001');
assert.equal(profile.origin, origin);
assert.equal(profile.pdps.length, 2);
for (const { path, id, name } of profile.pdps) {
    assert.ok(typeof name === 'string' && name && typeof id === 'string' && /^\d+$/.test(id));
    assert.match(path, /^\/s\/nto\/default\//);
    assert.ok(!path.includes('\\') && new URL(path, origin).origin === origin);
}
for (const version of [metadata.commerceClientVersion, metadata.widgetCdnVersion]) {
    assert.match(version, /^\d+\.\d+\.\d+$/);
}
const mainUrl = `${cdn}/copilot-widget/${metadata.commerceClientVersion}/messaging.umd.js`;
const widgetUrl = `${cdn}/inline-agent-widget/${metadata.widgetCdnVersion}/inline-agent-widget.umd.js`;
const paths = [
    ...profile.pdps.map(({ path, id, name }) => ({ type: 'pdp', path, id, name })),
    { type: 'plp', path: '/s/nto/default/search?cgid=shoes', attribute: 'category-id' },
    { type: 'srp', path: '/s/nto/default/search?q=shoes', attribute: 'search-query' }
];
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
assert.ok(['sfra-latest', 'sfra-only', 'combined', 'widget-only'].includes(metadata.mode));
if (['combined', 'widget-only'].includes(metadata.mode)) assert.match(metadata.widgetSha256, /^[a-f0-9]{64}$/);
if (metadata.cdnSha256) {
    assert.match(metadata.cdnSha256.commerceClient, /^[a-f0-9]{64}$/);
    assert.match(metadata.cdnSha256.widget, /^[a-f0-9]{64}$/);
}

async function getStaticSource(page) {
    const filename = 'shopper-agent-handoff.js';
    const handoff = page.locator(`script[src$="/js/inlineAgent/${filename}"]`);
    const handoffSrc = new URL(await handoff.getAttribute('src', { timeout: 5000 }), origin);
    assert.equal(handoffSrc.origin, origin);
    const loaderSrc = new URL('widget-static-loader.js', handoffSrc).href;
    const bundleSrc = new URL('inline-agent-widget.umd.js', handoffSrc).href;
    const loader = page.locator('script[data-widget-static-src]');
    assert.equal(new URL(await loader.getAttribute('src', { timeout: 5000 }), origin).href, loaderSrc);
    assert.equal(new URL(await loader.getAttribute('data-widget-static-src'), origin).href, bundleSrc);
    return bundleSrc;
}

const report = { mode: metadata.mode, candidate: metadata.candidate, pages: [], passed: false };
const widget = metadata.mode === 'widget-only' ? await readFile(join(archive, 'inline-agent-widget.umd.js')) : null;
if (widget) assert.equal(sha256(widget), metadata.widgetSha256);
const browser = await chromium.launch();
try {
    for (const { type, path, id, name, attribute } of paths) {
        const result = { type, stage: 'PAGE_HTTP', passed: false };
        report.pages.push(result);
        const context = await browser.newContext({ serviceWorkers: 'block' });
        try {
            await context.routeWebSocket('**/*', (socket) => socket.close());
            await context.route('**/*', async (route) => {
                const request = route.request();
                const url = new URL(request.url());
                if (request.method() !== 'GET' || ![origin, cdn].includes(url.origin)) return route.abort();
                if (widget && request.resourceType() === 'script' && url.href === widgetUrl) {
                    return route.fulfill({ contentType: 'text/javascript; charset=utf-8', body: widget });
                }
                return route.continue();
            });
            const page = await context.newPage();
            const scripts = new Map();
            const widgetRequests = [];
            page.on('request', (request) => {
                if (new URL(request.url()).pathname.endsWith('/inline-agent-widget.umd.js')) {
                    widgetRequests.push(request.url());
                }
            });
            page.on('response', (response) => {
                if (response.ok() && response.request().resourceType() === 'script')
                    scripts.set(response.url(), response);
            });
            assert.ok((await page.goto(origin + path, { waitUntil: 'domcontentloaded' }))?.ok());
            assert.equal(new URL(page.url()).origin, origin);
            const usesStaticWidget = metadata.mode === 'combined' && type === 'pdp';
            result.stage = usesStaticWidget ? 'STATIC_WIDGET_SOURCE' : 'WIDGET_RENDER';
            const expectedWidgetUrl = usesStaticWidget ? await getStaticSource(page) : widgetUrl;
            if (usesStaticWidget) {
                const script = page.locator('script[data-iaw-static-bundle]');
                const scriptSrc = await script.getAttribute('src', { timeout: 5000 });
                assert.equal(new URL(scriptSrc, origin).href, expectedWidgetUrl);
            }
            result.stage = 'WIDGET_RENDER';
            const element = page.locator(`inline-agent-widget[data-iaw-${type}]`);
            await element
                .getByRole('textbox', { name: 'Ask a question' })
                .waitFor({ state: 'visible', timeout: 20000 });
            assert.equal(await element.count(), 1);
            assert.ok(
                await element.evaluate((el) => {
                    const widgetConstructor = customElements.get('inline-agent-widget');
                    return widgetConstructor && el instanceof widgetConstructor;
                })
            );
            result.stage = 'PAGE_CONTEXT';
            if (type === 'pdp') {
                assert.equal(await element.getAttribute('product-name'), name);
                assert.equal(await element.evaluate((el) => el.closest('.product-detail[data-pid]')?.dataset.pid), id);
                assert.ok(await element.evaluate((el) => Boolean(el.closest('.cc-embedded-pdp-gallery'))));
            } else {
                assert.equal(await element.getAttribute('page-type'), type);
                assert.equal((await element.getAttribute(attribute))?.toLowerCase(), 'shoes');
                assert.ok(await element.evaluate((el) => Boolean(el.closest('.cc-inline-widget-bar'))));
            }
            result.stage = 'DRAWER_CDN_PIN';
            await page.waitForFunction(
                (url) => Array.from(document.scripts).some((script) => script.src === url),
                mainUrl
            );
            const clientVersion = await page
                .locator('#cimulate-messaging-widget')
                .evaluate((el) => JSON.parse(el.dataset.routingAttributes).clientVersion);
            assert.equal(clientVersion, metadata.commerceClientVersion);
            const mainResponse = scripts.get(mainUrl);
            assert.ok(mainResponse);
            if (metadata.cdnSha256) {
                assert.equal(mainResponse.request().redirectedFrom(), null);
                assert.equal(sha256(await mainResponse.body()), metadata.cdnSha256.commerceClient);
            }
            result.stage = 'WIDGET_REQUESTS';
            assert.deepEqual(widgetRequests, [expectedWidgetUrl]);
            const response = scripts.get(expectedWidgetUrl);
            assert.ok(response);
            assert.equal(response.request().redirectedFrom(), null);
            if (usesStaticWidget || widget) {
                result.stage = 'WIDGET_CHECKSUM';
                const digest = sha256(await response.body());
                assert.equal(digest, metadata.widgetSha256);
                result.widgetSha256 = digest;
            } else if (metadata.cdnSha256) {
                result.stage = 'WIDGET_CHECKSUM';
                result.widgetSha256 = sha256(await response.body());
                assert.equal(result.widgetSha256, metadata.cdnSha256.widget);
            }
            result.widgetSource = usesStaticWidget ? 'sfcc-static' : widget ? 'browser-override' : 'cdn';
            result.stage = 'PASS';
            result.passed = true;
        } catch {
            process.exitCode = 1;
        } finally {
            await context.close();
        }
    }
    report.passed = report.pages.length === paths.length && report.pages.every((page) => page.passed);
} finally {
    await browser.close();
    await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
}
