// From the repository root run node brand/render.mjs to rebuild the app and site icons.
import { chromium } from 'playwright';
import { readFileSync, writeFileSync } from 'node:fs';

const mark = readFileSync('brand/mark.svg', 'utf8');
const template = mark.replace('#fff', '#000');
const logo = mark.replace('<path', `<defs>
    <linearGradient id="tile" x2="0" y2="1">
      <stop stop-color="#327bff"/>
      <stop offset="1" stop-color="#1340ca"/>
    </linearGradient>
  </defs>
  <rect width="64" height="64" rx="15" fill="url(#tile)"/>
  <g transform="translate(10 10) scale(.6875)">
    <path`).replace('  <use', '    <use').replace('</svg>', '  </g>\n</svg>');
for (const file of ['site/mark.svg', 'host/assets/mark.svg', 'server/public/mark.svg']) writeFileSync(file, mark);
for (const file of ['brand/logo.svg', 'site/icon.svg', 'server/public/icon.svg']) writeFileSync(file, logo);
writeFileSync('brand/mark-template.svg', template);

const browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : {});
const page = await browser.newPage();
async function render(svg, size, path) {
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(`<style>body{margin:0}svg{display:block}</style>${svg}`);
  return page.screenshot({ type: 'png', omitBackground: true, path });
}
await render(logo, 1024, 'host/build/icon.png');
await render(logo, 512, 'host/assets/icon.png');
await render(logo, 180, 'site/apple-touch-icon.png');
await render(logo, 64, 'server/public/icon.png');
await render(logo, 32, 'host/assets/tray.png');
await render(logo, 64, 'host/assets/tray@2x.png');
await render(template, 16, 'host/assets/trayTemplate.png');
await render(template, 32, 'host/assets/trayTemplate@2x.png');

// Windows ICO with one PNG per display size.
const sizes = [16, 24, 32, 48, 64, 128, 256];
const directory = Buffer.alloc(6 + sizes.length * 16);
directory.writeUInt16LE(1, 2);
directory.writeUInt16LE(sizes.length, 4);
const images = [];
let offset = directory.length;
for (const [i, size] of sizes.entries()) {
  const image = await render(logo, size);
  const entry = 6 + i * 16;
  directory[entry] = directory[entry + 1] = size % 256;
  directory.writeUInt16LE(1, entry + 4);
  directory.writeUInt16LE(32, entry + 6);
  directory.writeUInt32LE(image.length, entry + 8);
  directory.writeUInt32LE(offset, entry + 12);
  images.push(image);
  offset += image.length;
}
writeFileSync('host/build/icon.ico', Buffer.concat([directory, ...images]));
await browser.close();
