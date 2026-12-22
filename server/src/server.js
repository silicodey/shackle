// Shackle server: accounts, device registry, WebRTC signaling and the web client.
// Media never passes through this process. It only introduces the two peers.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { openDb } from './db.js';
import {
  now, randomToken, sha256, safeEqual, hashPassword, verifyPassword, verifyTotp, newTotpSecret,
  turnCredentials, RateLimiter, randomDigits, isEmail, cleanName,
} from './util.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VERSION = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).version;

const cfg = {
  port: Number(process.env.PORT || 8080),
  host: process.env.HOST || '0.0.0.0',
  dataDir: process.env.DATA_DIR || path.join(__dirname, '..', 'data'),
  publicUrl: (process.env.PUBLIC_URL || '').replace(/\/$/, ''),
  // Number of reverse proxies in front of this server (0 = none). "1" keeps working as before.
  trustProxy: Math.max(0, Math.min(5, Number.parseInt(process.env.TRUST_PROXY || '0', 10) || 0)),
  stunUrls: (process.env.STUN_URLS ?? 'stun:stun.l.google.com:19302').split(',').map((s) => s.trim()).filter(Boolean),
  turnUrls: (process.env.TURN_URLS || '').split(',').map((s) => s.trim()).filter(Boolean),
  turnSecret: process.env.TURN_SECRET || '',
  sessionDays: 30,
  // Optional, for hosts without persistent storage (free tiers): see README "Free hosting".
  ownerEmail: (process.env.OWNER_EMAIL || '').trim(),
  ownerPassword: process.env.OWNER_PASSWORD || '',
  secretKey: process.env.SECRET_KEY || '',
  userAccounts: false,
};
// Accounts for other people need storage that survives restarts. Hosting that recreates the owner
// from the environment usually has none, so there they stay off unless switched on explicitly.
cfg.userAccounts = process.env.USER_ACCOUNTS ? process.env.USER_ACCOUNTS === '1' : !cfg.ownerPassword;

// A guessable TURN secret lets anyone mint relay credentials: refuse to start with one.
if (cfg.turnUrls.length && (cfg.turnSecret.length < 16 || cfg.turnSecret === 'change-me')) {
  console.error('TURN_SECRET is missing or too short (use at least 16 random characters, e.g. openssl rand -hex 32).');
  process.exit(1);
}

const { s } = openDb(cfg.dataDir);
const limiter = new RateLimiter();
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const COOKIE = 'shackle_sid';

/* ------------------------------------------------------------------ */
/* first-run setup code                                                */
/* ------------------------------------------------------------------ */
function needsSetup() {
  return s.userCount.get().n === 0;
}
// Storage-less hosting: recreate the owner account from the environment on every fresh start.
if (needsSetup() && cfg.ownerEmail && cfg.ownerPassword) {
  if (!isEmail(cfg.ownerEmail) || cfg.ownerPassword.length < 10) {
    console.error('OWNER_EMAIL must be an email address and OWNER_PASSWORD at least 10 characters. Ignoring both.');
  } else {
    s.userInsert.run(cfg.ownerEmail, await hashPassword(cfg.ownerPassword), now(), 1);
    console.log(`Owner account ${cfg.ownerEmail} created from OWNER_EMAIL / OWNER_PASSWORD.`);
  }
}

// With SECRET_KEY set, device tokens are signed and self-describing, so an enrolled computer can
// re-register itself after the database has been wiped.
function signDeviceToken(id, email, name, platform) {
  const body = Buffer.from(JSON.stringify({ u: email, n: name, p: platform })).toString('base64url');
  const mac = crypto.createHmac('sha256', cfg.secretKey).update(`v1.${id}.${body}`).digest('base64url');
  return `v1.${id}.${body}.${mac}`;
}
function readDeviceToken(token) {
  if (!cfg.secretKey) return null;
  const parts = String(token).split('.');
  if (parts.length !== 4 || parts[0] !== 'v1') return null;
  const mac = crypto.createHmac('sha256', cfg.secretKey).update(`v1.${parts[1]}.${parts[2]}`).digest('base64url');
  if (!safeEqual(mac, parts[3])) return null;
  try {
    const d = JSON.parse(Buffer.from(parts[2], 'base64url').toString('utf8'));
    return { id: parts[1], email: String(d.u), name: cleanName(d.n), platform: String(d.p) };
  } catch {
    return null;
  }
}

if (needsSetup()) {
  let code = s.metaGet.get('setup_code')?.value;
  if (!code) {
    code = randomToken(9);
    s.metaSet.run('setup_code', code);
  }
  console.log('\n==============================================================');
  console.log(' Shackle first-run setup');
  console.log(` Open the web client and enter this setup code:  ${code}`);
  console.log('==============================================================\n');
}

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */
function clientIp(req) {
  if (cfg.trustProxy) {
    // Each trusted proxy appends the address it saw, so count from the right: anything further
    // left was supplied by the client and cannot be trusted.
    const hops = String(req.headers['x-forwarded-for'] || '').split(',').map((x) => x.trim()).filter(Boolean);
    if (hops.length) return hops[Math.max(0, hops.length - cfg.trustProxy)];
  }
  return req.socket.remoteAddress || 'unknown';
}

function isSecure(req) {
  if (req.socket.encrypted) return true;
  if (!cfg.trustProxy) return false;
  const protos = String(req.headers['x-forwarded-proto'] || '').split(',').map((x) => x.trim()).filter(Boolean);
  return protos[Math.max(0, protos.length - cfg.trustProxy)] === 'https';
}

function expectedOrigins(req) {
  const list = [];
  if (cfg.publicUrl) list.push(cfg.publicUrl);
  const host = req.headers.host;
  if (host) list.push(`http://${host}`, `https://${host}`);
  return list;
}

function originAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return false;
  return expectedOrigins(req).includes(origin);
}

function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const raw = part.slice(i + 1).trim();
    let value;
    try { value = decodeURIComponent(raw); } catch { value = raw; } // malformed %-sequence: never throw
    out[part.slice(0, i).trim()] = value;
  }
  return out;
}

function sessionUser(req) {
  const token = parseCookies(req)[COOKIE];
  if (!token) return null;
  const row = s.sessGet.get(sha256(token));
  if (!row || row.expires_at < now()) return null;
  const user = s.userById.get(row.user_id);
  return user && !user.blocked ? { user, tokenHash: row.token_hash } : null;
}

function setSessionCookie(req, res, userId) {
  const token = randomToken(32);
  const maxAge = cfg.sessionDays * 86400;
  s.sessInsert.run(sha256(token), userId, now(), now() + maxAge * 1000);
  const flags = [`${COOKIE}=${token}`, 'Path=/', 'HttpOnly', 'SameSite=Strict', `Max-Age=${maxAge}`];
  if (isSecure(req)) flags.push('Secure');
  res.setHeader('Set-Cookie', flags.join('; '));
}

function signIn(req, res, user) {
  setSessionCookie(req, res, user.id);
  s.userSetLogin.run(now(), user.id);
  s.addressSeen.run(user.id, clientIp(req), now());
}

function clearSessionCookie(res) {
  res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
}

function audit(userId, event, detail = '') {
  try {
    s.auditInsert.run(now(), userId ?? null, event, String(detail).slice(0, 300));
  } catch (e) {
    console.error('audit failed', e.message);
  }
}

function iceServers(label) {
  const list = [];
  if (cfg.stunUrls.length) list.push({ urls: cfg.stunUrls });
  if (cfg.turnUrls.length && cfg.turnSecret) {
    list.push({ urls: cfg.turnUrls, ...turnCredentials(cfg.turnSecret, 6 * 3600, label) });
  }
  return list;
}

function send(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
    'Cache-Control': 'no-store',
  });
  res.end(data);
}

function readJson(req, limit = 16 * 1024) {
  return new Promise((resolve, reject) => {
    if (!String(req.headers['content-type'] || '').startsWith('application/json')) {
      return reject(Object.assign(new Error('json required'), { status: 415 }));
    }
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error('too large'), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('object expected');
        resolve(v);
      } catch {
        reject(Object.assign(new Error('bad json'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

const fail = (status, error) => Object.assign(new Error(error), { status, expose: true });

/** Checks email + password (+ TOTP when enabled). Throws an exposable error on failure. */
async function authenticate(req, body) {
  const ip = clientIp(req);
  const email = String(body.email || '').trim();
  const pair = `login:${email.toLowerCase()}|${ip}`;
  const failures = `fail:${email.toLowerCase()}`;
  if (!limiter.hit(`login:${ip}`, 30, 15 * 60_000) || !limiter.hit(pair, 10, 15 * 60_000)) {
    throw fail(429, 'too_many_attempts');
  }
  let user = isEmail(email) ? s.userByEmail.get(email) : null;
  // Guessing spread over many addresses is stopped too, but never from an address this account has
  // signed in from: otherwise anyone who knows an email could lock its owner out.
  if (limiter.count(failures) >= 100 && !(user && s.addressKnown.get(user.id, ip))) throw fail(429, 'too_many_attempts');
  // Always run a hash so response time does not reveal whether the account exists.
  const ok = await verifyPassword(String(body.password || ''), user?.pass_hash || DUMMY_HASH);
  if (!user || !ok) {
    limiter.hit(failures, 100, 15 * 60_000);
    if (user) audit(user.id, 'login_failed', ip);
    throw fail(401, 'invalid_credentials');
  }
  // The account may have changed while the password was being checked.
  const fresh = s.userById.get(user.id);
  if (!fresh || fresh.pass_hash !== user.pass_hash) throw fail(401, 'invalid_credentials');
  user = fresh;
  if (user.blocked) throw fail(403, 'account_blocked');
  if (user.totp_enabled) {
    if (!body.totp) throw fail(401, 'totp_required');
    // Only someone who already has the password gets here, so this limit is per account.
    if (limiter.count(`totp:${user.id}`) >= 10) throw fail(429, 'too_many_attempts');
    if (!verifyTotp(user.totp_secret, body.totp)) {
      limiter.hit(`totp:${user.id}`, 10, 15 * 60_000);
      audit(user.id, 'login_failed_2fa', ip);
      throw fail(401, 'invalid_totp');
    }
    limiter.clear(`totp:${user.id}`);
  }
  limiter.clear(pair);
  return user;
}

const DUMMY_HASH = await hashPassword(randomToken(12));

function validPassword(p) {
  return typeof p === 'string' && p.length >= 10 && p.length <= 200;
}

/* ------------------------------------------------------------------ */
/* accounts                                                            */
/* ------------------------------------------------------------------ */
const INVITE_MS = 7 * 86400_000;
const RESET_MS = 86400_000;

/** A computer is no longer linked: end its session and tell its app. */
function unlinkDevice(id) {
  // Remember the removal, so the computer cannot restore itself from its signed token.
  s.revokedAdd.run(id, now());
  const host = deviceHosts.get(id);
  if (!host) return;
  deviceHosts.delete(id);
  if (host.sessionId) endSession(host.sessionId, 'device_removed');
  host.deviceId = null;
  host.userId = null;
  wsSend(host.ws, { type: 'unenrolled' });
}

/** Signs an account out everywhere: browsers, open viewer connections and sessions it is part of. */
function signOutEverywhere(userId, reason) {
  s.sessDelUser.run(userId);
  for (const sess of [...sessions.values()]) {
    if (sess.viewer.userId === userId) endSession(sess.id, reason);
  }
  for (const ws of wss.clients) if (ws._conn?.role === 'viewer' && ws._conn.userId === userId) ws.close(4003, 'signed out');
}

function blockUser(user) {
  s.userSetBlocked.run(1, user.id);
  s.inviteDelUser.run(user.id);
  signOutEverywhere(user.id, 'account_blocked');
  // Its computers stay linked, but cannot be reached until the account is unblocked.
  for (const [id, host] of [...deviceHosts]) {
    if (host.userId !== user.id) continue;
    if (host.sessionId) endSession(host.sessionId, 'account_blocked');
    deviceHosts.delete(id);
    host.deviceId = null;
    host.userId = null;
    host.blockedUser = user.id;
  }
}

function unblockUser(user) {
  s.userSetBlocked.run(0, user.id);
  // Its computers reconnect by themselves and are reachable again.
  for (const ws of wss.clients) if (ws._conn?.blockedUser === user.id) ws.close(4002, 'reconnect');
}

function deleteUser(user) {
  signOutEverywhere(user.id, 'account_deleted');
  for (const d of s.devList.all(user.id)) unlinkDevice(d.id);
  s.auditDelUser.run(user.id);
  s.userDelete.run(user.id); // sessions, computers and links go with it
}

/** Makes a one-time link token. Only its hash is stored. */
function newLink({ userId = null, note = '', clearTotp = false, ttl }) {
  const token = randomToken(24);
  s.inviteInsert.run(sha256(token), userId, note, clearTotp ? 1 : 0, now(), now() + ttl);
  return { token, expiresAt: now() + ttl };
}

/** Looks up a one-time link sent by a visitor. */
function readLink(req, token) {
  if (!limiter.hit(`link:${clientIp(req)}`, 40, 15 * 60_000)) throw fail(429, 'too_many_attempts');
  const link = s.inviteGet.get(sha256(String(token || '')), now());
  if (!link || (!link.user_id && !cfg.userAccounts)) throw fail(404, 'invalid_link');
  return link;
}

/** The part of the API only the owner may use. */
async function handleOwnerApi(req, res, route, owner) {
  if (route === 'GET /api/users') {
    return send(res, 200, {
      enabled: cfg.userAccounts,
      users: s.userList.all().map((u) => ({
        id: u.id, email: u.email, isOwner: !!u.is_owner, blocked: !!u.blocked, devices: u.devices, lastLogin: u.last_login,
      })),
      invites: s.inviteList.all(now()).map((i) => ({ id: i.id, note: i.note, expiresAt: i.expires_at })),
    });
  }

  if (route === 'POST /api/invites') {
    if (!cfg.userAccounts) throw fail(403, 'accounts_off');
    const body = await readJson(req);
    if (s.inviteList.all(now()).length >= 50) throw fail(429, 'too_many_invites');
    const note = cleanName(body.note, 'Invitation');
    const link = newLink({ note, ttl: INVITE_MS });
    audit(owner.id, 'invite_created', note);
    return send(res, 200, link);
  }

  const invite = route.match(/^DELETE \/api\/invites\/(\d{1,15})$/);
  if (invite) {
    if (!s.inviteDelete.run(Number(invite[1])).changes) throw fail(404, 'not_found');
    return send(res, 200, { ok: true });
  }

  const m = route.match(/^(POST|DELETE) \/api\/users\/(\d{1,15})(?:\/(reset|block|unblock))?$/);
  if (!m || (m[1] === 'DELETE') === !!m[3]) throw fail(404, 'not_found');
  const target = s.userById.get(Number(m[2]));
  if (!target) throw fail(404, 'not_found');
  if (target.is_owner) throw fail(409, 'owner_account');

  if (m[3] === 'reset') {
    const body = await readJson(req);
    s.inviteDelUser.run(target.id); // a new link replaces an older one
    const link = newLink({ userId: target.id, clearTotp: body.clearTotp === true, ttl: RESET_MS });
    // Shown in that person's own activity list, so a reset can never happen quietly.
    audit(target.id, 'reset_link_created', 'by the server owner');
    audit(owner.id, 'reset_link_created', target.email);
    return send(res, 200, link);
  }
  if (m[3] === 'block') {
    blockUser(target);
    audit(owner.id, 'user_blocked', target.email);
  } else if (m[3] === 'unblock') {
    unblockUser(target);
    audit(owner.id, 'user_unblocked', target.email);
  } else {
    deleteUser(target);
    audit(owner.id, 'user_deleted', target.email);
  }
  return send(res, 200, { ok: true });
}

/* ------------------------------------------------------------------ */
/* HTTP API                                                            */
/* ------------------------------------------------------------------ */
async function handleApi(req, res, url) {
  const route = `${req.method} ${url.pathname}`;
  const mutating = req.method !== 'GET';

  if (route === 'GET /api/state') {
    const sess = sessionUser(req);
    return send(res, 200, {
      version: VERSION,
      needsSetup: needsSetup(),
      user: sess ? { email: sess.user.email, totpEnabled: !!sess.user.totp_enabled, isOwner: !!sess.user.is_owner } : null,
    });
  }

  // Device enrollment is called by the host app, not a browser: no cookie, no Origin.
  if (route === 'POST /api/enroll') {
    const body = await readJson(req);
    const user = await authenticate(req, body);
    let id;
    do id = randomDigits(9); while (s.devGet.get(id) || s.revokedHas.get(id));
    const name = cleanName(body.name);
    const platform = ['win32', 'darwin', 'linux'].includes(body.platform) ? body.platform : 'unknown';
    const token = cfg.secretKey ? signDeviceToken(id, user.email, name, platform) : randomToken(32);
    s.devInsert.run(id, user.id, name, platform, sha256(token), now());
    audit(user.id, 'device_enrolled', `${name} (${id})`);
    return send(res, 200, { deviceId: id, deviceToken: token, account: user.email });
  }

  // Everything below is browser-facing: cookie auth, so require a same-origin request.
  if (mutating && !originAllowed(req)) throw fail(403, 'bad_origin');

  if (route === 'POST /api/setup') {
    if (!needsSetup()) throw fail(409, 'already_set_up');
    if (!limiter.hit(`setup:${clientIp(req)}`, 10, 15 * 60_000)) throw fail(429, 'too_many_attempts');
    const body = await readJson(req);
    const code = s.metaGet.get('setup_code')?.value;
    if (!code || !safeEqual(String(body.code || '').trim(), code)) throw fail(403, 'invalid_setup_code');
    if (!isEmail(body.email)) throw fail(400, 'invalid_email');
    if (!validPassword(body.password)) throw fail(400, 'weak_password');
    const hash = await hashPassword(body.password);
    if (!needsSetup()) throw fail(409, 'already_set_up'); // someone else finished first
    const info = s.userInsert.run(body.email.trim(), hash, now(), 1);
    s.metaDel.run('setup_code');
    const owner = s.userById.get(Number(info.lastInsertRowid));
    audit(owner.id, 'account_created', clientIp(req));
    signIn(req, res, owner);
    return send(res, 200, { ok: true });
  }

  // One-time links: what is this link for, and use it.
  if (route === 'POST /api/link/check') {
    const link = readLink(req, (await readJson(req)).token);
    return send(res, 200, link.user_id
      ? { kind: 'reset', email: s.userById.get(link.user_id).email }
      : { kind: 'invite' });
  }
  if (route === 'POST /api/link/use') {
    const body = await readJson(req);
    let link = readLink(req, body.token);
    if (!validPassword(body.password)) throw fail(400, 'weak_password');
    const email = String(body.email || '').trim();
    if (!link.user_id && !isEmail(email)) throw fail(400, 'invalid_email');
    const hash = await hashPassword(body.password);
    // From here on nothing waits, so a link cannot be used twice at the same moment.
    link = s.inviteGet.get(link.token_hash, now());
    if (!link) throw fail(404, 'invalid_link');
    if (link.user_id) {
      s.inviteDelete.run(link.id);
      s.userSetPass.run(hash, link.user_id);
      if (link.clear_totp) s.userSetTotp.run(null, 0, link.user_id);
      signOutEverywhere(link.user_id, 'signed_out');
      audit(link.user_id, 'password_reset', clientIp(req));
      return send(res, 200, { ok: true, signedIn: false }); // sign in normally, with 2-step code if on
    }
    if (s.userByEmail.get(email)) throw fail(409, 'email_taken');
    s.inviteDelete.run(link.id);
    const info = s.userInsert.run(email, hash, now(), 0);
    const created = s.userById.get(Number(info.lastInsertRowid));
    audit(created.id, 'account_created', clientIp(req));
    audit(s.userOwner.get()?.id, 'user_joined', email);
    signIn(req, res, created);
    return send(res, 200, { ok: true, signedIn: true });
  }

  if (route === 'POST /api/login') {
    const body = await readJson(req);
    const user = await authenticate(req, body);
    signIn(req, res, user);
    audit(user.id, 'login', clientIp(req));
    return send(res, 200, { ok: true });
  }

  const sess = sessionUser(req);
  if (!sess) throw fail(401, 'not_signed_in');
  const { user } = sess;

  if (route === 'POST /api/logout') {
    s.sessDel.run(sess.tokenHash);
    clearSessionCookie(res);
    return send(res, 200, { ok: true });
  }

  if (route === 'POST /api/password') {
    const body = await readJson(req);
    if (!limiter.hit(`pw:${user.id}`, 10, 15 * 60_000)) throw fail(429, 'too_many_attempts');
    if (!(await verifyPassword(String(body.current || ''), user.pass_hash))) throw fail(401, 'invalid_credentials');
    if (!validPassword(body.next)) throw fail(400, 'weak_password');
    s.userSetPass.run(await hashPassword(body.next), user.id);
    s.sessDelUserExcept.run(user.id, sess.tokenHash);
    audit(user.id, 'password_changed');
    return send(res, 200, { ok: true });
  }

  if (route === 'POST /api/totp/begin') {
    if (user.totp_enabled) throw fail(409, 'already_enabled');
    const secret = newTotpSecret();
    s.userSetTotp.run(secret, 0, user.id);
    const label = encodeURIComponent(`Shackle:${user.email}`);
    return send(res, 200, { secret, uri: `otpauth://totp/${label}?secret=${secret}&issuer=Shackle` });
  }

  if (route === 'POST /api/totp/enable') {
    const body = await readJson(req);
    if (user.totp_enabled) throw fail(409, 'already_enabled');
    if (!user.totp_secret || !verifyTotp(user.totp_secret, body.code)) throw fail(400, 'invalid_totp');
    s.userSetTotp.run(user.totp_secret, 1, user.id);
    audit(user.id, '2fa_enabled');
    return send(res, 200, { ok: true });
  }

  if (route === 'POST /api/totp/disable') {
    const body = await readJson(req);
    if (!limiter.hit(`pw:${user.id}`, 10, 15 * 60_000)) throw fail(429, 'too_many_attempts');
    if (!(await verifyPassword(String(body.password || ''), user.pass_hash))) throw fail(401, 'invalid_credentials');
    s.userSetTotp.run(null, 0, user.id);
    audit(user.id, '2fa_disabled');
    return send(res, 200, { ok: true });
  }

  if (route === 'GET /api/devices') {
    const devices = s.devList.all(user.id).map((d) => ({
      id: d.id, name: d.name, platform: d.platform, lastSeen: d.last_seen,
      online: deviceHosts.has(d.id), busy: !!deviceHosts.get(d.id)?.sessionId,
    }));
    return send(res, 200, { devices });
  }

  const dev = url.pathname.match(/^\/api\/devices\/(\d{9})$/);
  if (dev && req.method === 'PATCH') {
    const body = await readJson(req);
    const r = s.devRename.run(cleanName(body.name), dev[1], user.id);
    if (!r.changes) throw fail(404, 'not_found');
    return send(res, 200, { ok: true });
  }
  if (dev && req.method === 'DELETE') {
    const r = s.devDelete.run(dev[1], user.id);
    if (!r.changes) throw fail(404, 'not_found');
    audit(user.id, 'device_removed', dev[1]);
    unlinkDevice(dev[1]);
    return send(res, 200, { ok: true });
  }

  if (route === 'GET /api/audit') {
    return send(res, 200, { events: s.auditList.all(user.id) });
  }

  if (route === 'POST /api/account/delete') {
    const body = await readJson(req);
    if (user.is_owner) throw fail(409, 'owner_account');
    if (!limiter.hit(`pw:${user.id}`, 10, 15 * 60_000)) throw fail(429, 'too_many_attempts');
    if (!(await verifyPassword(String(body.password || ''), user.pass_hash))) throw fail(401, 'invalid_credentials');
    deleteUser(user);
    audit(s.userOwner.get()?.id, 'user_left', user.email);
    clearSessionCookie(res);
    return send(res, 200, { ok: true });
  }

  // Everyone else gets the same answer as for an address that does not exist.
  if (user.is_owner && /^\/api\/(users|invites)(\/|$)/.test(url.pathname)) return handleOwnerApi(req, res, route, user);

  throw fail(404, 'not_found');
}

/* ------------------------------------------------------------------ */
/* static files                                                        */
/* ------------------------------------------------------------------ */
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json',
  '.woff2': 'font/woff2', '.webp': 'image/webp', '.webmanifest': 'application/manifest+json',
};
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self' blob:; " +
    "connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};

function serveStatic(req, res, url) {
  let rel;
  try { rel = decodeURIComponent(url.pathname); } catch { return send(res, 400, { error: 'bad_request' }); }
  if (rel === '/') rel = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return send(res, 403, { error: 'forbidden' });
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('Not found');
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': 'no-cache',
    });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  });
}

const server = http.createServer(async (req, res) => {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
  if (isSecure(req)) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    return send(res, 400, { error: 'bad_request' });
  }
  try {
    if (url.pathname === '/healthz') return send(res, 200, { ok: true, version: VERSION });
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'method_not_allowed' });
    return serveStatic(req, res, url);
  } catch (e) {
    if (!e.expose && !e.status) console.error('request failed:', e);
    if (!res.headersSent) send(res, e.status || 500, { error: e.expose || e.status ? e.message : 'server_error' });
  }
});

/* ------------------------------------------------------------------ */
/* signaling                                                           */
/* ------------------------------------------------------------------ */
/** @typedef {{ws: import('ws').WebSocket, id: string, ip: string, deviceId: string|null, userId: number|null,
 *   code: string|null, name: string, platform: string, sessionId: string|null, ready: boolean}} HostConn */

/** @type {Map<string, HostConn>} */ const deviceHosts = new Map();
/** @type {Map<string, HostConn>} */ const codeHosts = new Map();
// live: the host confirmed the peers are connected directly. From then on the session no longer
// needs this server, so it survives either side losing its signaling socket (hostGone/viewerGone).
/** @type {Map<string, {id: string, host: HostConn, viewer: any, kind: string, startedAt: number, accepted: boolean,
 *   live?: boolean, rejoin?: string, hostGone?: number, viewerGone?: number}>} */
const sessions = new Map();
const hostsPerIp = new Map();
const guestsPerIp = new Map();
// One-time tickets that let a Shackle app (no account) open a viewer connection for ID + password sessions.
/** @type {Map<string, {code: string, name: string, exp: number}>} */ const tickets = new Map();

function wsSend(ws, obj) {
  if (ws.readyState === 1) ws.send(JSON.stringify(obj));
}

function newSupportCode(host) {
  if (host.code) codeHosts.delete(host.code);
  let code;
  do code = randomDigits(9); while (codeHosts.has(code));
  host.code = code;
  codeHosts.set(code, host);
  return code;
}

function endSession(sessionId, reason, from) {
  const sess = sessions.get(sessionId);
  if (!sess) return;
  sessions.delete(sessionId);
  sess.host.sessionId = null;
  sess.viewer.sessionId = null;
  if (from !== 'host') wsSend(sess.host.ws, { type: 'session-end', sessionId, reason });
  if (from !== 'viewer') wsSend(sess.viewer.ws, { type: 'session-end', sessionId, reason });
  if (sess.accepted) {
    const secs = Math.round((now() - sess.startedAt) / 1000);
    audit(sess.viewer.userId, 'session_ended', `${sess.host.name} · ${secs}s · ${reason}`);
  }
}

/** A side's signaling socket closed. A live session carries on peer to peer; anything else ends. */
function hostLeft(host) {
  const sess = host.sessionId && sessions.get(host.sessionId);
  if (!sess || sess.host !== host) return;
  if (sess.live && !sess.viewerGone) {
    sess.hostGone = now();
    return;
  }
  endSession(sess.id, 'host_disconnected', 'host');
}
function viewerLeft(viewer) {
  const sess = viewer.sessionId && sessions.get(viewer.sessionId);
  if (!sess || sess.viewer !== viewer) return;
  if (sess.live && !sess.hostGone) {
    sess.viewerGone = now();
    return;
  }
  endSession(sess.id, 'viewer_disconnected', 'viewer');
}

/**
 * A host that reconnected during a live session takes its place in it again. It must present the
 * secret it chose when the session went live (and, if enrolled, be the same device).
 */
function reattachHost(host, sessionId, rejoin) {
  const sess = sessions.get(String(sessionId || ''));
  if (!sess || !sess.live || !sess.hostGone || !sess.rejoin) return;
  if (!safeEqual(sha256(String(rejoin || '')), sess.rejoin)) return;
  if (sess.host.deviceId && sess.host.deviceId !== host.deviceId) return;
  sess.host = host;
  sess.hostGone = undefined;
  host.sessionId = sess.id;
}

function handleHostMessage(host, msg) {
  switch (msg.type) {
    case 'hello': {
      if (host.ready) return;
      host.name = cleanName(msg.name);
      host.platform = ['win32', 'darwin', 'linux'].includes(msg.platform) ? msg.platform : 'unknown';
      let deviceOk = false;
      let deviceError = null;
      if (msg.deviceId && msg.token) {
        let row = s.devGet.get(String(msg.deviceId));
        if (!row) {
          // Database was reset: accept a validly signed token and restore the device record,
          // unless the owner removed this computer.
          const t = s.revokedHas.get(String(msg.deviceId)) ? null : readDeviceToken(msg.token);
          const owner = t && t.id === String(msg.deviceId) && /^\d{9}$/.test(t.id) ? s.userByEmail.get(t.email) : null;
          if (owner) {
            s.devInsert.run(t.id, owner.id, t.name, t.platform, sha256(String(msg.token)), now());
            row = s.devGet.get(t.id);
          }
        }
        const valid = row && safeEqual(row.token_hash, sha256(String(msg.token)));
        if (valid && s.userById.get(row.user_id).blocked) {
          // Still linked (the app keeps its token), but out of reach until the account is unblocked.
          deviceError = 'account_blocked';
          host.blockedUser = row.user_id;
        } else if (valid) {
          const prev = deviceHosts.get(row.id);
          if (prev && prev !== host) {
            if (prev.sessionId) endSession(prev.sessionId, 'host_replaced');
            prev.deviceId = null;
            prev.ws.close(4001, 'replaced');
          }
          host.deviceId = row.id;
          host.userId = row.user_id;
          host.name = row.name;
          deviceHosts.set(row.id, host);
          s.devSeen.run(now(), row.id);
          deviceOk = true;
        } else {
          deviceError = 'unknown_device';
        }
      }
      host.ready = true;
      if (msg.session) reattachHost(host, msg.session, msg.rejoin);
      wsSend(host.ws, {
        type: 'registered', code: newSupportCode(host), deviceOk, deviceError,
        name: host.name, ice: iceServers('host'), version: VERSION,
      });
      return;
    }
    case 'ping':
      return wsSend(host.ws, { type: 'pong' });
    case 'viewer-ticket': {
      if (!host.ready || !limiter.hit(`ticket:${host.ip}`, 30, 10 * 60_000)) {
        return wsSend(host.ws, { type: 'ticket', reqId: msg.reqId, ticket: null });
      }
      const ticket = randomToken(24);
      tickets.set(ticket, { code: host.code, name: host.name, exp: now() + 60_000 });
      return wsSend(host.ws, { type: 'ticket', reqId: msg.reqId, ticket });
    }
    case 'new-code':
      if (host.ready && !host.sessionId) wsSend(host.ws, { type: 'code', code: newSupportCode(host) });
      return;
    case 'session-response': {
      const sess = sessions.get(String(msg.sessionId));
      if (!sess || sess.host !== host || sess.accepted) return;
      if (msg.accept) {
        sess.accepted = true;
        sess.startedAt = now();
        audit(sess.viewer.userId, 'session_started', `${host.name} · ${sess.kind}`);
        wsSend(sess.viewer.ws, { type: 'accepted', sessionId: sess.id });
      } else {
        wsSend(sess.viewer.ws, { type: 'rejected', sessionId: sess.id, reason: String(msg.reason || 'declined').slice(0, 40) });
        endSession(sess.id, 'declined', 'viewer');
      }
      return;
    }
    case 'session-live': {
      const sess = sessions.get(String(msg.sessionId));
      if (sess && sess.host === host && sess.accepted && !sess.live && typeof msg.rejoin === 'string' && msg.rejoin.length >= 16) {
        sess.live = true;
        sess.rejoin = sha256(msg.rejoin);
      }
      return;
    }
    case 'signal': {
      const sess = sessions.get(String(msg.sessionId));
      if (sess && sess.host === host && sess.accepted) wsSend(sess.viewer.ws, { type: 'signal', sessionId: sess.id, data: msg.data });
      return;
    }
    case 'session-end': {
      const sess = sessions.get(String(msg.sessionId));
      if (sess && sess.host === host) endSession(sess.id, String(msg.reason || 'host_ended').slice(0, 40), 'host');
      return;
    }
    default:
  }
}

function handleViewerMessage(viewer, msg) {
  switch (msg.type) {
    case 'connect': {
      if (viewer.sessionId) return wsSend(viewer.ws, { type: 'error', code: 'already_in_session' });
      let host = null;
      let kind = 'unattended';
      if (msg.deviceId) {
        if (viewer.guest) return wsSend(viewer.ws, { type: 'error', code: 'not_found' });
        const row = viewer.userId ? s.devGet.get(String(msg.deviceId)) : null;
        if (!row || row.user_id !== viewer.userId) return wsSend(viewer.ws, { type: 'error', code: 'not_found' });
        host = deviceHosts.get(row.id);
        if (!host) return wsSend(viewer.ws, { type: 'error', code: 'offline' });
      } else {
        kind = 'support';
        const who = viewer.userId ? `u${viewer.userId}` : `ip${viewer.ip}`;
        if (!limiter.hit(`code:${who}`, 30, 10 * 60_000)) return wsSend(viewer.ws, { type: 'error', code: 'too_many_attempts' });
        host = codeHosts.get(String(msg.code || '').replace(/\D/g, ''));
        if (!host) return wsSend(viewer.ws, { type: 'error', code: 'not_found' });
        if (viewer.fromCode && host.code === viewer.fromCode) return wsSend(viewer.ws, { type: 'error', code: 'self' });
        // Cap attempts against any one computer, whoever they come from.
        if (!limiter.hit(`target:${host.code}`, 20, 10 * 60_000)) return wsSend(viewer.ws, { type: 'error', code: 'too_many_attempts' });
      }
      if (host.sessionId) return wsSend(viewer.ws, { type: 'error', code: 'busy' });
      const id = randomToken(12);
      sessions.set(id, { id, host, viewer, kind, startedAt: now(), accepted: false });
      host.sessionId = id;
      viewer.sessionId = id;
      wsSend(host.ws, { type: 'session-request', sessionId: id, kind, viewer: viewer.email, ice: iceServers('host') });
      wsSend(viewer.ws, {
        type: 'connecting', sessionId: id, kind, hostName: host.name, platform: host.platform, ice: iceServers('viewer'),
      });
      return;
    }
    case 'signal': {
      const sess = sessions.get(String(msg.sessionId));
      if (sess && sess.viewer === viewer && sess.accepted) wsSend(sess.host.ws, { type: 'signal', sessionId: sess.id, data: msg.data });
      return;
    }
    case 'session-end': {
      const sess = sessions.get(String(msg.sessionId));
      if (sess && sess.viewer === viewer) endSession(sess.id, 'viewer_ended', 'viewer');
      return;
    }
    default:
  }
}

const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });

function onUpgrade(req, socket, head) {
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    return socket.destroy();
  }
  if (url.pathname !== '/ws') return socket.destroy();
  const role = url.searchParams.get('role');
  const ip = clientIp(req);
  const deny = (status) => {
    socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
    socket.destroy();
  };

  const ticketParam = url.searchParams.get('ticket');
  if (role === 'viewer' && ticketParam) {
    // A Shackle app connecting to another by ID + password. No account; identified by its own ID.
    const t = tickets.get(ticketParam);
    tickets.delete(ticketParam);
    if (!t || t.exp < now()) return deny('401 Unauthorized');
    wss.handleUpgrade(req, socket, head, (ws) => {
      // Only the server-assigned ID is shown to the other side. A self-chosen computer name could
      // be set to something like "Microsoft Support" to trick the person being asked for access.
      const label = `Shackle ID ${t.code.replace(/(\d{3})(?=\d)/g, '$1 ')}`;
      const viewer = { ws, id: randomToken(6), ip, userId: null, email: label, fromCode: t.code, sessionId: null, alive: true };
      attach(ws, viewer, handleViewerMessage, () => {
        viewerLeft(viewer);
      });
    });
  } else if (role === 'guest') {
    // Browser without an account (e.g. a phone) joining by ID + password. It can only make support
    // connections: the host checks the password itself and the person there must click Allow.
    if (!originAllowed(req)) return deny('403 Forbidden');
    if ((guestsPerIp.get(ip) || 0) >= 5 || !limiter.hit(`guest:${ip}`, 30, 10 * 60_000)) return deny('429 Too Many Requests');
    wss.handleUpgrade(req, socket, head, (ws) => {
      guestsPerIp.set(ip, (guestsPerIp.get(ip) || 0) + 1);
      // A fixed label: nothing the guest chooses is shown to the person asked for access.
      const viewer = { ws, id: randomToken(6), ip, userId: null, email: 'A web browser (no Shackle account)', guest: true, sessionId: null, alive: true };
      attach(ws, viewer, handleViewerMessage, () => {
        const n = (guestsPerIp.get(ip) || 1) - 1;
        if (n <= 0) guestsPerIp.delete(ip); else guestsPerIp.set(ip, n);
        viewerLeft(viewer);
      });
    });
  } else if (role === 'viewer') {
    // Browser connection: cookie auth, so the Origin must be ours.
    if (!originAllowed(req)) return deny('403 Forbidden');
    const sess = sessionUser(req);
    if (!sess) return deny('401 Unauthorized');
    wss.handleUpgrade(req, socket, head, (ws) => {
      const viewer = { ws, role: 'viewer', userId: sess.user.id, email: sess.user.email, sessionId: null, alive: true };
      attach(ws, viewer, handleViewerMessage, () => {
        viewerLeft(viewer);
      });
    });
  } else if (role === 'host') {
    const count = hostsPerIp.get(ip) || 0;
    if (count >= 50) return deny('429 Too Many Requests');
    wss.handleUpgrade(req, socket, head, (ws) => {
      hostsPerIp.set(ip, (hostsPerIp.get(ip) || 0) + 1);
      /** @type {HostConn} */
      const host = { ws, id: randomToken(6), ip, deviceId: null, userId: null, code: null, name: 'Computer', platform: 'unknown', sessionId: null, ready: false, alive: true };
      const helloTimer = setTimeout(() => !host.ready && ws.close(4000, 'hello timeout'), 10_000);
      attach(ws, host, handleHostMessage, () => {
        clearTimeout(helloTimer);
        const n = (hostsPerIp.get(ip) || 1) - 1;
        if (n <= 0) hostsPerIp.delete(ip); else hostsPerIp.set(ip, n);
        hostLeft(host);
        if (host.code && codeHosts.get(host.code) === host) codeHosts.delete(host.code);
        if (host.deviceId && deviceHosts.get(host.deviceId) === host) {
          deviceHosts.delete(host.deviceId);
          s.devSeen.run(now(), host.deviceId);
        }
      });
    });
  } else {
    deny('400 Bad Request');
  }
}

server.on('upgrade', (req, socket, head) => {
  try {
    onUpgrade(req, socket, head);
  } catch (e) {
    console.error('upgrade failed:', e);
    socket.destroy();
  }
});

function attach(ws, conn, handler, onClose) {
  ws.on('pong', () => { conn.alive = true; });
  ws.on('message', (data, isBinary) => {
    if (isBinary) return;
    if (!limiter.hit(`ws:${conn.id || conn.userId}:${conn.ip || ''}`, 600, 10_000)) return ws.close(4008, 'rate limit');
    let msg;
    try {
      msg = JSON.parse(data.toString('utf8'));
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return;
    try {
      handler(conn, msg);
    } catch (e) {
      console.error('ws handler failed:', e);
    }
  });
  ws.on('close', onClose);
  ws.on('error', () => {});
  ws._conn = conn;
}

setInterval(() => {
  for (const ws of wss.clients) {
    const conn = ws._conn;
    if (!conn) continue;
    if (!conn.alive) { ws.terminate(); continue; }
    conn.alive = false;
    ws.ping();
  }
}, 30_000).unref();

setInterval(() => {
  s.sessPurge.run(now());
  s.auditTrim.run();
  s.invitePurge.run(now());
  s.addressPurge.run(now() - 90 * 86400_000);
  for (const [k, t] of tickets) if (t.exp < now()) tickets.delete(k);
  // Drop session requests that were never answered.
  for (const sess of sessions.values()) {
    if (!sess.accepted && now() - sess.startedAt > 90_000) endSession(sess.id, 'timeout');
    // A live session whose side never came back: forget it after a day.
    const gone = sess.hostGone || sess.viewerGone;
    if (gone && now() - gone > 24 * 3600_000) endSession(sess.id, 'host_disconnected');
  }
}, 30_000).unref();

server.listen(cfg.port, cfg.host, () => {
  console.log(`Shackle server ${VERSION} listening on http://${cfg.host}:${cfg.port}`);
  if (!cfg.turnUrls.length) console.log('Note: no TURN relay configured. Connections across strict NATs may fail (see README).');
});

// Last resort: a bug in one request must never take every session down with it.
process.on('uncaughtException', (e) => console.error('uncaught exception:', e));
process.on('unhandledRejection', (e) => console.error('unhandled rejection:', e));

function shutdown() {
  for (const ws of wss.clients) ws.close(1001, 'server shutting down');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
