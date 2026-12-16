import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validKdf, b64 } from '../public/proto.js';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8124;

async function boot(extra = {}) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'shackle-hd-'));
  const p = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/server.js'], {
    cwd: dir, env: { ...process.env, PORT: String(PORT), DATA_DIR: data, ...extra }, stdio: 'ignore',
  });
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`http://127.0.0.1:${PORT}/healthz`)).ok) return p; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  p.kill();
  throw new Error('server did not start');
}
const stop = (p) => new Promise((r) => { p.on('exit', r); p.kill(); });

function rawUpgrade(headers) {
  return new Promise((resolve) => {
    const s = net.connect(PORT, '127.0.0.1', () => {
      s.write(`GET /ws?role=viewer HTTP/1.1\r\nHost: 127.0.0.1:${PORT}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
        `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n${headers}\r\n`);
    });
    s.on('data', () => {});
    s.on('close', resolve);
    s.on('error', resolve);
    setTimeout(() => { s.destroy(); resolve(); }, 1500);
  });
}

test('malformed cookies and paths never take the server down', async () => {
  const p = await boot();
  try {
    await rawUpgrade(`Origin: http://127.0.0.1:${PORT}\r\nCookie: shackle_sid=%\r\n`);
    assert.equal((await fetch(`http://127.0.0.1:${PORT}/healthz`)).status, 200);
    const bad = await fetch(`http://127.0.0.1:${PORT}/%E0%A4%A`);
    assert.equal(bad.status, 400);
    const me = await fetch(`http://127.0.0.1:${PORT}/api/state`, { headers: { cookie: 'shackle_sid=%' } });
    assert.equal(me.status, 200);
    assert.equal((await fetch(`http://127.0.0.1:${PORT}/healthz`)).status, 200);
  } finally { await stop(p); }
});

test('reported version comes from package.json', async () => {
  const p = await boot();
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    assert.equal((await (await fetch(`http://127.0.0.1:${PORT}/healthz`)).json()).version, pkg.version);
  } finally { await stop(p); }
});

test('spoofed X-Forwarded-For entries do not change the limiter identity', async () => {
  const p = await boot({ TRUST_PROXY: '1', OWNER_EMAIL: 'o@example.com', OWNER_PASSWORD: 'a long password' });
  try {
    let last;
    for (let i = 0; i < 40; i++) {
      // The client invents a new left-most address every time; the proxy-appended one stays the same.
      last = await fetch(`http://127.0.0.1:${PORT}/api/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: `http://127.0.0.1:${PORT}`, 'x-forwarded-for': `10.0.0.${i}, 203.0.113.9` },
        body: JSON.stringify({ email: `x${i}@example.com`, password: 'nope' }),
      });
    }
    assert.equal(last.status, 429);
  } finally { await stop(p); }
});

test('key derivation parameters below the minimum are rejected', () => {
  const salt = b64(new Uint8Array(16).fill(7));
  assert.equal(validKdf(salt, 200_000), true);
  assert.equal(validKdf(salt, 1), false);
  assert.equal(validKdf(salt, 200_000.5), false);
  assert.equal(validKdf(salt, 50_000_000), false);
  assert.equal(validKdf(b64(new Uint8Array(4)), 200_000), false);
  assert.equal(validKdf('!!!', 200_000), false);
});

test('a remembered (non-extractable) key answers the challenge exactly like the password', async () => {
  const { deriveKey, deriveProofKey, makeProof } = await import('../public/proto.js');
  const salt = b64(crypto.getRandomValues(new Uint8Array(16)));
  const fromPassword = await deriveKey('unattended-secret-1', salt, 200_000);
  const remembered = await deriveProofKey('unattended-secret-1', salt, 200_000);
  assert.equal(remembered.extractable, false);
  await assert.rejects(crypto.subtle.exportKey('raw', remembered));
  for (const role of ['viewer', 'host']) {
    assert.equal(await makeProof(remembered, role, 'n', 'a', 'b'), await makeProof(fromPassword, role, 'n', 'a', 'b'));
  }
  const other = await deriveProofKey('a different password', salt, 200_000);
  assert.notEqual(await makeProof(other, 'viewer', 'n', 'a', 'b'), await makeProof(fromPassword, 'viewer', 'n', 'a', 'b'));
});
