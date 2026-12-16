// From the repository root run node brand/render-og.mjs to rebuild site/og.png.
import { chromium } from 'playwright';
import { fileURLToPath } from 'node:url';

const file = path => fileURLToPath(new URL('../' + path, import.meta.url));
const browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : {});
const page = await browser.newPage({ viewport: { width: 1200, height: 630 } });
await page.route('http://localhost/**', route => {
  const path = new URL(route.request().url()).pathname.slice(1);
  return route.fulfill({ path: file(path) });
});
await page.goto('http://localhost/brand/og.html');
await page.evaluate(() => document.fonts.ready);
await page.screenshot({ path: file('site/og.png') });
await browser.close();
