import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8125;
const BASE = `http://127.0.0.1:${PORT}`;

async function boot() {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'shackle-ls-'));
  const p = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/server.js'], {
    cwd: dir, env: { ...process.env, PORT: String(PORT), DATA_DIR: data }, stdio: 'ignore',
  });
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`${BASE}/healthz`)).ok) return p; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  p.kill();
  throw new Error('server did not start');
}
const stop = (p) => new Promise((r) => { p.on('exit', r); p.kill(); });

/** A socket that queues messages so a test can wait for the next one of a given type. */
function client(role) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?role=${role}`, { headers: { origin: BASE } });
  const inbox = [];
  const waiters = [];
  ws.on('message', (d) => {
    const m = JSON.parse(String(d));
    const i = waiters.findIndex((w) => w.type === m.type);
    if (i >= 0) waiters.splice(i, 1)[0].resolve(m); else inbox.push(m);
  });
  return {
    ws,
    open: () => new Promise((r, j) => { ws.once('open', r); ws.once('error', j); }),
    send: (m) => ws.send(JSON.stringify(m)),
    next: (type, ms = 3000) => {
      const i = inbox.findIndex((m) => m.type === type);
      if (i >= 0) return Promise.resolve(inbox.splice(i, 1)[0]);
      return new Promise((resolve, reject) => {
        const w = { type, resolve };
        waiters.push(w);
        setTimeout(() => { const k = waiters.indexOf(w); if (k >= 0) { waiters.splice(k, 1); reject(new Error(`no ${type}`)); } }, ms);
      });
    },
    has: (type) => inbox.some((m) => m.type === type),
    close: () => new Promise((r) => { ws.once('close', r); ws.close(); }),
  };
}

async function startSession({ live }) {
  const host = client('host');
  await host.open();
  host.send({ type: 'hello', name: 'pc', platform: 'win32' });
  const { code } = await host.next('registered');
  const viewer = client('guest');
  await viewer.open();
  viewer.send({ type: 'connect', code });
  const req = await host.next('session-request');
  host.send({ type: 'session-response', sessionId: req.sessionId, accept: true });
  await viewer.next('accepted');
  const rejoin = 'r'.repeat(32);
  if (live) host.send({ type: 'session-live', sessionId: req.sessionId, rejoin });
  await new Promise((r) => setTimeout(r, 100));
  return { host, viewer, sessionId: req.sessionId, rejoin };
}

test('a live session survives the host losing its signaling socket and rejoins it', async () => {
  const p = await boot();
  try {
    const { host, viewer, sessionId, rejoin } = await startSession({ live: true });
    await host.close();
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(viewer.has('session-end'), false, 'viewer was told the session ended');

    // The host comes back and rejoins; ending from the host then reaches the viewer again.
    const back = client('host');
    await back.open();
    back.send({ type: 'hello', name: 'pc', platform: 'win32', session: sessionId, rejoin });
    await back.next('registered');
    back.send({ type: 'session-end', sessionId, reason: 'host_ended' });
    assert.equal((await viewer.next('session-end')).reason, 'host_ended');
    await back.close();
    await viewer.close();
  } finally {
    await stop(p);
  }
});

test('a session that is not live yet still ends when the host disconnects', async () => {
  const p = await boot();
  try {
    const { host, viewer } = await startSession({ live: false });
    await host.close();
    assert.equal((await viewer.next('session-end')).reason, 'host_disconnected');
    await viewer.close();
  } finally {
    await stop(p);
  }
});

test('another connection cannot take over a live session', async () => {
  const p = await boot();
  try {
    const { host, viewer, sessionId } = await startSession({ live: true });
    await host.close();
    // Someone from the same address who knows the session ID but not the host's secret.
    const other = client('host');
    await other.open();
    other.send({ type: 'hello', name: 'x', platform: 'win32', session: sessionId, rejoin: 'x'.repeat(32) });
    await other.next('registered');
    other.send({ type: 'session-end', sessionId, reason: 'host_ended' });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(viewer.has('session-end'), false, 'a stranger ended the session');
    await other.close();
    await viewer.close();
  } finally {
    await stop(p);
  }
});
