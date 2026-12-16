// Local landing-page smoke test. No public server, telemetry or downloads.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium, devices } from 'playwright';

const site = new URL('../site/', import.meta.url);
const policy = readFileSync(new URL('_headers', site), 'utf8').match(/Content-Security-Policy: (.+)/)[1];
const browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : {});
const errors = [];
async function open(options = {}) {
  const page = await browser.newPage({ reducedMotion: 'reduce', ...options });
  page.setDefaultTimeout(6000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== 'https://shackle.test') {
      errors.push('Unexpected request ' + url.origin);
      return route.abort();
    }
    const path = fileURLToPath(new URL(url.pathname.slice(1) || 'index.html', site));
    return route.fulfill({ path, headers: { 'content-security-policy': policy } });
  });
  await page.goto('https://shackle.test/');
  await page.evaluate(() => document.fonts.ready);
  return page;
}

async function atSection(page, name) {
  await page.waitForFunction(id =>
    Math.abs(document.getElementById(id).getBoundingClientRect().top -
      document.querySelector('.header').getBoundingClientRect().bottom) < 2, name);
}

try {
  const desktop = await open({ reducedMotion: 'no-preference' });
  await desktop.waitForSelector('html.lenis');
  await desktop.click('.get-app');
  assert.equal(await desktop.isVisible('dialog .notice'), true);
  assert.match(await desktop.getAttribute('#dl-main', 'href'), /Shackle-Setup-Windows\.exe$/);
  await desktop.waitForTimeout(400);
  assert.equal(await desktop.evaluate(() => window.scrollY), 0, 'dialog should leave the background in place');
  await desktop.keyboard.press('Escape');
  await desktop.click('.demo-link');
  await atSection(desktop, 'how');
  await desktop.click('#play');
  await desktop.click('.steps li:last-child button');
  assert.match(await desktop.innerText('.scene:visible'), /Allow connection/);
  for (const id of ['features', 'security', 'self-host']) {
    await desktop.click('#nav a[href="#' + id + '"]');
    await atSection(desktop, id);
  }
  await desktop.click('.consent-btn:not(.yes)');
  assert.equal(await desktop.evaluate(() => localStorage.getItem('shackle-analytics')), 'no');
  await desktop.click('#analytics-settings');
  assert.equal(await desktop.isVisible('.consent'), true);
  await desktop.close();

  const mac = await open({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' });
  assert.equal(await mac.isVisible('html.lenis'), false);
  await mac.click('.get-app');
  assert.match(await mac.getAttribute('#dl-main', 'href'), /Shackle-Mac-arm64\.dmg$/);
  await mac.click('dialog .close');
  await mac.click('.platforms summary');
  await mac.click('[data-platform="mac-intel"]');
  assert.match(await mac.getAttribute('#dl-main', 'href'), /Shackle-Mac-x64\.dmg$/);
  await mac.click('dialog a[href="#security"]');
  await atSection(mac, 'security');
  assert.equal(await mac.isVisible('dialog'), false);
  await mac.close();

  const mobile = await open(devices['iPhone 13']);
  assert.equal(await mobile.getAttribute('.get-app', 'href'), 'https://shackle.onrender.com/connect.html');
  await mobile.click('#toggle-nav');
  await mobile.click('#nav a[href="#features"]');
  await atSection(mobile, 'features');
  assert.equal(await mobile.isVisible('#nav'), false);
  for (const width of [320, 375, 430, 620, 768, 840, 900, 1024, 1440, 1920]) {
    await mobile.setViewportSize({ width, height: 850 });
    assert.equal(await mobile.evaluate(() => document.body.scrollWidth <= innerWidth), true, 'overflow at ' + width);
  }
  await mobile.close();

  const fallback = await open({ javaScriptEnabled: false, viewport: { width: 375, height: 812 } });
  assert.equal(await fallback.isVisible('#nav'), true);
  await fallback.click('.get-app');
  assert.equal(new URL(fallback.url()).hash, '#download');
  assert.equal(await fallback.locator('.downloads a:visible').count(), 3);
  await fallback.close();

  assert.deepEqual(errors, []);
  console.log('Passed desktop, Mac, mobile, reduced motion and no-script landing page checks.');
} finally {
  await browser.close();
}
