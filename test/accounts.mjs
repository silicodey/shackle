// User accounts in a real browser: invite, join, block, reset and delete. Needs only the server and Chrome.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, devices } from 'playwright';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shackle-accounts-'));
const PORT = 8098;
const BASE = `http://127.0.0.1:${PORT}`;
const PW = 'a long password';
const server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/server.js'], {
  cwd: path.join(root, 'server'), stdio: ['ignore', 'ignore', 'inherit'],
  env: { ...process.env, PORT: String(PORT), DATA_DIR: path.join(tmp, 'data'), OWNER_EMAIL: 'owner@example.com', OWNER_PASSWORD: PW, USER_ACCOUNTS: '1' },
});
const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined, args: ['--no-sandbox'] });
const errors = [];
async function visitor(opts = {}) {
  const ctx = await browser.newContext(opts);
  ctx.setDefaultTimeout(8000);
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('dialog', (d) => d.accept());
  return page;
}
async function signIn(page, email, password) {
  await page.goto(BASE);
  await page.fill('#auth input[name=email]', email);
  await page.fill('#auth input[name=password]', password);
  await page.click('#auth-submit');
}
const noOverflow = async (page) => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'page scrolls sideways');

try {
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  const owner = await visitor({ viewport: { width: 1280, height: 800 } });
  await signIn(owner, 'owner@example.com', PW);
  await owner.click('#open-users');
  await owner.waitForSelector('#users .person');
  await owner.fill('#invite-form input', 'Ana');
  await owner.click('#invite-form button');
  const invite = await owner.textContent('#dlg-link[open] #link-url');
  await owner.screenshot({ path: path.join(tmp, 'invite.png') });
  await owner.click('#dlg-link [data-close]');
  assert.equal(await owner.textContent('#invites .person'), 'Ana');

  // Ana joins on a phone.
  const ana = await visitor({ ...devices['iPhone 13'] });
  await ana.goto(invite);
  await ana.waitForFunction(() => document.getElementById('auth-title').textContent === 'Create your account');
  await ana.screenshot({ path: path.join(tmp, 'join-phone.png') });
  await ana.fill('#auth input[name=email]', 'ana@example.com');
  await ana.fill('#auth input[name=password]', PW);
  await ana.click('#auth-submit');
  await ana.waitForSelector('#app:not([hidden])');
  assert.equal(new URL(ana.url()).hash, '');
  assert.ok(!(await ana.isVisible('#open-users')), 'a normal user sees the Users page');
  await noOverflow(ana);

  // The link is used up.
  const late = await visitor();
  await late.goto(invite);
  await late.waitForFunction(() => document.getElementById('auth-title').textContent === 'This link does not work');

  await owner.click('#close-users');
  await owner.click('#open-users');
  const row = owner.locator('#users li', { hasText: 'ana@example.com' });
  await row.waitFor();
  assert.ok(!(await owner.isVisible('#invites-section')));
  await row.getByRole('button', { name: 'Block' }).click();
  await row.getByText('Blocked').waitFor();
  await owner.screenshot({ path: path.join(tmp, 'users.png') });
  await signIn(ana, 'ana@example.com', PW);
  await ana.waitForFunction(() => document.getElementById('auth-error').textContent.includes('blocked'));
  await row.getByRole('button', { name: 'Unblock' }).click();
  await row.getByRole('button', { name: 'Block' }).waitFor();

  await row.getByRole('button', { name: 'Reset password' }).click();
  await owner.click('#dlg-reset[open] button[type=submit]');
  await owner.waitForSelector('#dlg-link[open]');
  const reset = await owner.textContent('#link-url');
  await owner.click('#dlg-link [data-close]');
  await ana.goto(reset);
  await ana.waitForFunction(() => document.getElementById('auth-title').textContent === 'Choose a new password');
  assert.ok(!(await ana.isVisible('#auth input[name=email]')));
  await ana.fill('#auth input[name=password]', 'a brand new password');
  await ana.click('#auth-submit');
  await ana.waitForFunction(() => document.getElementById('auth-title').textContent === 'Sign in');
  await signIn(ana, 'ana@example.com', 'a brand new password');
  await ana.waitForSelector('#app:not([hidden])');

  // Ana deletes her account; the owner has no such button.
  await ana.click('#open-settings');
  await ana.fill('#delete-form input', 'a brand new password');
  await ana.locator('#delete-form').scrollIntoViewIfNeeded();
  await ana.screenshot({ path: path.join(tmp, 'delete-phone.png') });
  await ana.click('#delete-form button');
  await ana.waitForSelector('#auth:not([hidden])');
  await owner.click('#close-users');
  await owner.waitForFunction(() => document.getElementById('activity').textContent.includes('Person left'));
  await owner.click('#open-settings');
  assert.ok(!(await owner.isVisible('#delete-form')));
  await owner.click('#dlg-settings [data-close]');
  await owner.setViewportSize({ width: 320, height: 640 });
  await owner.click('#open-users');
  await owner.waitForSelector('#users .person');
  await noOverflow(owner);
  await owner.screenshot({ path: path.join(tmp, 'users-narrow.png') });
  assert.deepEqual(errors, []);
  console.log(`Passed user account checks. Screenshots: ${tmp}`);
} finally {
  await browser.close();
  server.kill();
}
