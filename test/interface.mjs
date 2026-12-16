// Smoke-test the real UI with inert example credentials. No desktop privileges or network required.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium, devices } from 'playwright';

const root = new URL('../', import.meta.url);
const version = JSON.parse(readFileSync(new URL('host/package.json', root))).version;
const browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : {});
const errors = [];

async function open(dir, viewport) {
  const page = await browser.newPage({ viewport, reducedMotion: 'reduce' });
  page.setDefaultTimeout(6000);
  page.on('pageerror', err => errors.push(err.message));
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== 'https://shackle.test') {
      errors.push('Unexpected request ' + url.origin);
      return route.abort();
    }
    const path = fileURLToPath(new URL(dir + (url.pathname === '/' ? '/index.html' : url.pathname), root));
    return route.fulfill({ path });
  });
  return page;
}

async function checkLayout(page, selector = 'html', checkHeight = false) {
  const result = await page.locator(selector).evaluate(async el => {
    await document.fonts.ready;
    return {
      font: [...document.fonts].some(face => face.family === 'Inter' && face.status === 'loaded'),
      overflowX: el.scrollWidth - el.clientWidth,
      overflowY: el.scrollHeight - el.clientHeight,
    };
  });
  const label = selector + ' at ' + JSON.stringify(page.viewportSize());
  assert.ok(result.font, 'Missing local Inter in ' + label);
  assert.equal(result.overflowX, 0, 'Horizontal overflow in ' + label);
  if (checkHeight) assert.equal(result.overflowY, 0, 'Vertical overflow in ' + label);
}

async function desktop() {
  const page = await open('host', { width: 940, height: 620 });
  await page.addInitScript(version => {
    window.sample = {
      version, connection: 'online', permissions: {}, inputAvailable: true,
      code: '482731695', supportPassword: '9vzwcast',
    };
    window.shackle = {
      getState: async () => window.sample,
      onState: render => { window.update = render; },
      action: async (name, payload) => {
        window.lastAction = { name, payload };
        return { ok: true };
      },
    };
  }, version);
  const renderer = 'https://shackle.test/src/renderer/';
  await page.goto(renderer + 'panel.html');
  await page.waitForSelector('.dot.on');
  await checkLayout(page, 'main', true);
  if (process.argv.includes('--screenshot')) {
    await page.screenshot({ path: fileURLToPath(new URL('site/app.png', root)) });
  }
  for (const [width, height] of [[924, 580], [804, 500]]) {
    await page.setViewportSize({ width, height });
    await checkLayout(page, 'main', true);
  }
  await page.click('#copy-id');
  assert.deepEqual(await page.evaluate(() => window.lastAction), { name: 'copy', payload: { text: '482 731 695' } });
  await page.click('#copy');
  assert.equal(await page.evaluate(() => window.lastAction.payload.text), 'Shackle ID: 482 731 695\nPassword: 9vzwcast');
  await page.evaluate(() => window.update({ ...window.sample, connection: 'offline' }));
  for (const id of ['#copy', '#copy-id', '#new-code']) assert.ok(await page.isDisabled(id));
  await page.evaluate(() => window.update({ ...window.sample, session: { viewer: 'A guest' } }));
  assert.ok(await page.isDisabled('#new-code'));
  await page.click('#end-session');
  assert.equal(await page.evaluate(() => window.lastAction.name), 'endSession');

  const viewer = '?viewer=' + 'W'.repeat(105) + '@example.test';
  await page.setViewportSize({ width: 464, height: 385 });
  await page.goto(renderer + 'consent.html' + viewer);
  assert.ok(await page.isDisabled('#allow'));
  await checkLayout(page, 'html', true);
  await page.click('#decline');
  assert.deepEqual(await page.evaluate(() => window.lastAction), { name: 'consentReply', payload: { allow: false } });
  await page.setViewportSize({ width: 400, height: 60 });
  await page.goto(renderer + 'indicator.html' + viewer);
  await checkLayout(page, '.indicator', true);
  await page.click('#end');
  assert.equal(await page.evaluate(() => window.lastAction.name), 'endSession');
  await page.close();
}

async function web() {
  const page = await open('server/public', { width: 320, height: 640 });
  await page.goto('https://shackle.test/connect.html');
  await page.waitForSelector('#guest');
  await checkLayout(page);
  await page.click('#guest-form button');
  assert.match(await page.innerText('#guest-error'), /9 digits/);
  let user = null;
  const device = { name: 'W'.repeat(64), id: '482731695', online: true, platform: 'win32' };
  await page.route('**/api/**', route => route.fulfill({ json: { user, devices: [device], events: [] } }));
  await page.goto('https://shackle.test/');
  await page.waitForSelector('#auth');
  await checkLayout(page);
  user = { email: 'somebody@example.test' };
  await page.reload();
  await page.waitForSelector('.device.online');
  await checkLayout(page);
  await page.click('.device .primary');
  await checkLayout(page, '#dlg-password');
  await page.keyboard.press('Escape');
  await page.setViewportSize(devices['Pixel 7 landscape'].viewport);
  await page.evaluate(() => {
    const viewer = document.querySelector('#viewer');
    viewer.hidden = false;
    viewer.classList.add('touch-ui', 'menu-open');
    document.querySelector('#v-name').textContent = 'Computer 482 731 695';
    document.querySelector('#v-stats').textContent = '1920×1080 · 30 fps · 5.4 Mbps · 12 ms';
    document.querySelector('#v-screen').hidden = false;
  });
  await checkLayout(page, '#bar', true);
  await page.close();
}

try {
  await Promise.all([desktop(), web()]);
  assert.deepEqual(errors, []);
  console.log('Passed desktop, consent, indicator, browser and phone layout checks.');
} finally {
  await browser.close();
}
