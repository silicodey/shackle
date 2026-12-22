import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8126;
const BASE = `http://127.0.0.1:${PORT}`;
const PW = 'a long password';
const OWNER = 'owner@example.com';

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'shackle-ac-'));
async function boot(extra = {}, data = tmpDir()) {
  const p = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/server.js'], {
    cwd: dir, stdio: 'ignore',
    env: { ...process.env, PORT: String(PORT), DATA_DIR: data, OWNER_EMAIL: OWNER, OWNER_PASSWORD: PW, USER_ACCOUNTS: '1', TRUST_PROXY: '1', ...extra },
  });
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`${BASE}/healthz`)).ok) return p; } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  p.kill();
  throw new Error('server did not start');
}
const stop = (p) => new Promise((r) => { p.on('exit', r); p.kill(); });
const run = (name, fn, env) => test(name, async () => {
  const p = await boot(env);
  try { await fn(); } finally { await stop(p); }
});

async function call(method, url, { body, cookie, ip = '198.51.100.1' } = {}) {
  const res = await fetch(BASE + url, {
    method,
    headers: { origin: BASE, 'x-forwarded-for': ip, ...(cookie && { cookie }), ...(body && { 'content-type': 'application/json' }) },
    body: body && JSON.stringify(body),
  });
  return { status: res.status, cookie: res.headers.get('set-cookie')?.split(';')[0], data: await res.json() };
}
const login = (email, password = PW, ip) => call('POST', '/api/login', { body: { email, password }, ip });
async function join(owner, email) {
  const { data } = await call('POST', '/api/invites', { cookie: owner, body: { note: email } });
  const r = await call('POST', '/api/link/use', { body: { token: data.token, email, password: PW } });
  assert.equal(r.status, 200);
  return r.cookie;
}
async function enroll(email, name) {
  const r = await call('POST', '/api/enroll', { body: { email, password: PW, name, platform: 'win32' } });
  assert.equal(r.status, 200);
  return r.data;
}
/** A socket with a queue; next(type) waits for a message of that type. */
async function socket(role, headers = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?role=${role}`, { headers: { origin: BASE, ...headers } });
  const inbox = [];
  let wake = () => {};
  ws.on('message', (d) => { inbox.push(JSON.parse(String(d))); wake(); });
  const closed = new Promise((r) => ws.once('close', r));
  await new Promise((r, j) => { ws.once('open', r); ws.once('error', j); });
  return {
    closed, close: () => ws.close(), send: (m) => ws.send(JSON.stringify(m)),
    async next(type) {
      const end = Date.now() + 3000;
      for (;;) {
        const i = inbox.findIndex((m) => m.type === type);
        if (i >= 0) return inbox.splice(i, 1)[0];
        if (Date.now() > end) throw new Error(`no ${type}`);
        await new Promise((r) => { wake = r; setTimeout(r, 100); });
      }
    },
  };
}
async function hostFor(device) {
  const host = await socket('host');
  host.send({ type: 'hello', name: 'pc', platform: 'win32', deviceId: device.deviceId, token: device.deviceToken });
  host.registered = await host.next('registered');
  return host;
}
const usersOf = async (owner) => (await call('GET', '/api/users', { cookie: owner })).data.users;

run('an invite link creates one private account, once', async () => {
  const owner = (await login(OWNER)).cookie;
  const { data } = await call('POST', '/api/invites', { cookie: owner, body: { note: 'Ana' } });
  assert.equal((await call('POST', '/api/link/check', { body: { token: data.token } })).data.kind, 'invite');
  const use = (email) => call('POST', '/api/link/use', { body: { token: data.token, email, password: PW } });
  assert.equal((await use('OWNER@example.com')).data.error, 'email_taken');
  // Two people using the same link at the same moment: exactly one gets in.
  const both = await Promise.all([use('ana@example.com'), use('eve@example.com')]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 404]);
  assert.equal((await use('late@example.com')).data.error, 'invalid_link');
  const users = await usersOf(owner);
  assert.equal(users.length, 2);
  const state = await call('GET', '/api/state', { cookie: both.find((r) => r.status === 200).cookie });
  assert.equal(state.data.user.isOwner, false);
});

run('cancelled links, weak passwords and made-up links are refused', async () => {
  const owner = (await login(OWNER)).cookie;
  const { data } = await call('POST', '/api/invites', { cookie: owner, body: {} });
  assert.equal((await call('POST', '/api/link/use', { body: { token: data.token, email: 'a@example.com', password: 'short' } })).data.error, 'weak_password');
  const { invites } = (await call('GET', '/api/users', { cookie: owner })).data;
  assert.equal((await call('DELETE', `/api/invites/${invites[0].id}`, { cookie: owner })).status, 200);
  assert.equal((await call('POST', '/api/link/check', { body: { token: data.token } })).status, 404);
  assert.equal((await call('POST', '/api/link/check', { body: {} })).status, 404);
});

run('nobody can see, change or connect to another account\'s computers', async () => {
  const owner = (await login(OWNER)).cookie;
  const ana = await join(owner, 'ana@example.com');
  const ben = await join(owner, 'ben@example.com');
  const pc = await enroll('ana@example.com', 'Ana PC');
  const host = await hostFor(pc);
  assert.equal(host.registered.deviceOk, true);
  assert.equal((await call('GET', '/api/devices', { cookie: ana })).data.devices.length, 1);

  for (const cookie of [ben, owner]) {
    assert.equal((await call('GET', '/api/devices', { cookie })).data.devices.length, 0);
    assert.equal((await call('PATCH', `/api/devices/${pc.deviceId}`, { cookie, body: { name: 'mine' } })).status, 404);
    assert.equal((await call('DELETE', `/api/devices/${pc.deviceId}`, { cookie })).status, 404);
    const v = await socket('viewer', { cookie });
    v.send({ type: 'connect', deviceId: pc.deviceId });
    assert.equal((await v.next('error')).code, 'not_found');
    v.close();
  }
  // What the owner sees about Ana holds no computer names or IDs.
  assert.ok(!JSON.stringify(await usersOf(owner)).includes('Ana PC'));
  assert.ok(!JSON.stringify(await usersOf(owner)).includes(pc.deviceId));
  // Ana herself can connect.
  const v = await socket('viewer', { cookie: ana });
  v.send({ type: 'connect', deviceId: pc.deviceId });
  assert.equal((await v.next('connecting')).kind, 'unattended');
  v.close();
  host.close();
});

run('only the owner can manage users, and the owner cannot be removed', async () => {
  const owner = (await login(OWNER)).cookie;
  const ana = await join(owner, 'ana@example.com');
  const users = await usersOf(owner);
  const [o, a] = [users.find((u) => u.isOwner), users.find((u) => !u.isOwner)];
  const routes = [['GET', '/api/users'], ['POST', '/api/invites'], ['DELETE', '/api/invites/1'], ['DELETE', `/api/users/${a.id}`],
    ['POST', `/api/users/${a.id}/reset`], ['POST', `/api/users/${o.id}/block`], ['POST', `/api/users/${a.id}/unblock`]];
  for (const [m, url] of routes) {
    assert.equal((await call(m, url, { cookie: ana, body: m === 'POST' ? {} : undefined })).status, 404, `${m} ${url}`);
    assert.equal((await call(m, url, { body: m === 'POST' ? {} : undefined })).status, 401, `${m} ${url}`);
  }
  for (const [m, url] of [['DELETE', ''], ['POST', '/block'], ['POST', '/reset']]) {
    assert.equal((await call(m, `/api/users/${o.id}${url}`, { cookie: owner, body: m === 'POST' ? {} : undefined })).data.error, 'owner_account');
  }
  assert.equal((await call('POST', '/api/account/delete', { cookie: owner, body: { password: PW } })).data.error, 'owner_account');
  // Changes must come from the server's own pages.
  const cross = await fetch(`${BASE}/api/invites`, { method: 'POST', headers: { cookie: owner, origin: 'https://evil.example', 'content-type': 'application/json' }, body: '{}' });
  assert.equal(cross.status, 403);
});

run('blocking signs out and cuts off the computers; unblocking brings them back', async () => {
  const owner = (await login(OWNER)).cookie;
  const ana = await join(owner, 'ana@example.com');
  const pc = await enroll('ana@example.com', 'PC');
  const host = await hostFor(pc);
  const v = await socket('viewer', { cookie: ana });
  v.send({ type: 'connect', deviceId: pc.deviceId });
  const req = await host.next('session-request');
  host.send({ type: 'session-response', sessionId: req.sessionId, accept: true });
  await v.next('accepted');
  host.send({ type: 'session-live', sessionId: req.sessionId, rejoin: 'r'.repeat(32) });

  const id = (await usersOf(owner)).find((u) => !u.isOwner).id;
  assert.equal((await call('POST', `/api/users/${id}/block`, { cookie: owner, body: {} })).status, 200);
  assert.equal((await host.next('session-end')).reason, 'account_blocked');
  await v.closed;
  assert.equal((await call('GET', '/api/devices', { cookie: ana })).status, 401);
  assert.equal((await login('ana@example.com')).data.error, 'account_blocked');
  assert.equal((await login('ana@example.com', 'wrong password')).data.error, 'invalid_credentials');
  assert.equal((await call('POST', '/api/enroll', { body: { email: 'ana@example.com', password: PW } })).data.error, 'account_blocked');
  // Reconnecting does not get around it, and is not told "unknown_device", which would unlink the app.
  const again = await hostFor(pc);
  assert.equal(again.registered.deviceError, 'account_blocked');

  assert.equal((await call('POST', `/api/users/${id}/unblock`, { cookie: owner, body: {} })).status, 200);
  await Promise.all([host.closed, again.closed]); // both reconnect by themselves
  const back = await hostFor(pc);
  assert.equal(back.registered.deviceOk, true);
  assert.equal((await login('ana@example.com')).status, 200);
  back.close();
});

run('deleting an account unlinks its computers for good', async () => {
  const owner = (await login(OWNER)).cookie;
  const ana = await join(owner, 'ana@example.com');
  const ben = await join(owner, 'ben@example.com');
  const pcs = [await enroll('ana@example.com', 'A'), await enroll('ben@example.com', 'B')];
  const hosts = [await hostFor(pcs[0]), await hostFor(pcs[1])];
  // Ana leaves by herself (wrong password first); the owner deletes Ben.
  assert.equal((await call('POST', '/api/account/delete', { cookie: ana, body: { password: 'nope' } })).status, 401);
  assert.equal((await call('POST', '/api/account/delete', { cookie: ana, body: { password: PW } })).status, 200);
  const benId = (await usersOf(owner)).find((u) => u.email === 'ben@example.com').id;
  assert.equal((await call('DELETE', `/api/users/${benId}`, { cookie: owner })).status, 200);
  for (const [i, cookie] of [ana, ben].entries()) {
    await hosts[i].next('unenrolled');
    hosts[i].close();
    assert.equal((await call('GET', '/api/devices', { cookie })).status, 401);
  }
  assert.equal((await usersOf(owner)).length, 1);
  // Same email joins again: the old signed device token must not work in the new account.
  await join(owner, 'ana@example.com');
  const old = await hostFor(pcs[0]);
  assert.equal(old.registered.deviceOk, false);
  old.close();
}, { SECRET_KEY: 'k'.repeat(40) });

run('a reset link changes the password once and signs out everywhere', async () => {
  const owner = (await login(OWNER)).cookie;
  const ana = await join(owner, 'ana@example.com');
  const id = (await usersOf(owner)).find((u) => !u.isOwner).id;
  const make = async () => (await call('POST', `/api/users/${id}/reset`, { cookie: owner, body: {} })).data.token;
  const first = await make();
  const token = await make(); // replaces the first one
  assert.equal((await call('POST', '/api/link/check', { body: { token: first } })).status, 404);
  assert.deepEqual((await call('POST', '/api/link/check', { body: { token } })).data, { kind: 'reset', email: 'ana@example.com' });
  const events = (await call('GET', '/api/audit', { cookie: ana })).data.events;
  assert.ok(events.some((e) => e.event === 'reset_link_created'), 'reset not visible to the person');
  const use = () => call('POST', '/api/link/use', { body: { token, password: 'a brand new password' } });
  const r = await use();
  assert.equal(r.data.signedIn, false);
  assert.equal(r.cookie, undefined);
  assert.equal((await use()).status, 404);
  assert.equal((await call('GET', '/api/devices', { cookie: ana })).status, 401);
  assert.equal((await login('ana@example.com')).status, 401);
  assert.equal((await login('ana@example.com', 'a brand new password')).status, 200);
});

run('flooding an account with wrong passwords does not lock its owner out', async () => {
  assert.equal((await login(OWNER, PW, '203.0.113.5')).status, 200); // the owner's usual address
  let last;
  for (let i = 0; i < 11; i++) {
    const batch = await Promise.all(Array.from({ length: 10 }, () => login(OWNER, 'wrong', `198.51.100.${i + 10}`)));
    last = batch.at(-1);
  }
  assert.equal(last.status, 429, 'spread-out guessing is not stopped');
  assert.equal((await login(OWNER, PW, '192.0.2.77')).status, 429, 'new address let through during an attack');
  assert.equal((await login(OWNER, PW, '203.0.113.5')).status, 200, 'owner locked out');
});

run('without permanent storage, invitations are off', async () => {
  const owner = (await login(OWNER)).cookie;
  assert.equal((await call('GET', '/api/users', { cookie: owner })).data.enabled, false);
  assert.equal((await call('POST', '/api/invites', { cookie: owner, body: {} })).data.error, 'accounts_off');
}, { USER_ACCOUNTS: '' });

test('a database from an older version keeps its account, as the owner', async () => {
  const data = tmpDir();
  let p = await boot({}, data);
  await stop(p);
  const file = path.join(data, 'shackle.db');
  const db = new DatabaseSync(file);
  // Back to the shape the users table had before accounts for other people existed.
  for (const c of ['is_owner', 'blocked', 'last_login']) db.exec(`ALTER TABLE users DROP COLUMN ${c}`);
  db.close();
  p = await boot({}, data);
  try {
    const { cookie } = await login(OWNER);
    assert.equal((await call('GET', '/api/state', { cookie })).data.user.isOwner, true);
    assert.equal((await usersOf(cookie)).length, 1);
  } finally { await stop(p); }
});
