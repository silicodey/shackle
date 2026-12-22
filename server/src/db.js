import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export function openDb(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, 'shackle.db'));
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL UNIQUE COLLATE NOCASE,
      pass_hash TEXT NOT NULL,
      totp_secret TEXT,
      totp_enabled INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS devices (
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      platform TEXT NOT NULL,
      token_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_seen INTEGER
    );
    CREATE TABLE IF NOT EXISTS audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      user_id INTEGER,
      event TEXT NOT NULL,
      detail TEXT
    );
    CREATE INDEX IF NOT EXISTS audit_user ON audit(user_id, id DESC);
    -- Removed computers: a signed device token for one of these is never accepted again.
    CREATE TABLE IF NOT EXISTS revoked_devices (id TEXT PRIMARY KEY, revoked_at INTEGER NOT NULL);
    -- One-time links made by the owner: user_id is null for an invitation, set for a password reset.
    CREATE TABLE IF NOT EXISTS invites (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      token_hash TEXT NOT NULL UNIQUE,
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      note TEXT NOT NULL DEFAULT '',
      clear_totp INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    -- Addresses each account has signed in from: these are let through when someone else floods it.
    CREATE TABLE IF NOT EXISTS known_addresses (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      ip TEXT NOT NULL,
      seen_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, ip)
    );
  `);

  // Databases from before user accounts existed have exactly one user, and that is the owner.
  const columns = new Set(db.prepare('PRAGMA table_info(users)').all().map((c) => c.name));
  if (!columns.has('is_owner')) {
    db.exec(`
      BEGIN;
      ALTER TABLE users ADD COLUMN is_owner INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE users ADD COLUMN blocked INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE users ADD COLUMN last_login INTEGER;
      UPDATE users SET is_owner = 1 WHERE id = (SELECT MIN(id) FROM users);
      COMMIT;
    `);
  }

  const q = (sql) => db.prepare(sql);
  const s = {
    metaGet: q('SELECT value FROM meta WHERE key = ?'),
    metaSet: q('INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'),
    metaDel: q('DELETE FROM meta WHERE key = ?'),
    userCount: q('SELECT COUNT(*) AS n FROM users'),
    userByEmail: q('SELECT * FROM users WHERE email = ?'),
    userById: q('SELECT * FROM users WHERE id = ?'),
    userInsert: q('INSERT INTO users(email, pass_hash, created_at, is_owner) VALUES(?, ?, ?, ?)'),
    userOwner: q('SELECT * FROM users WHERE is_owner = 1 ORDER BY id LIMIT 1'),
    userList: q(`SELECT u.id, u.email, u.is_owner, u.blocked, u.last_login, u.created_at,
      (SELECT COUNT(*) FROM devices d WHERE d.user_id = u.id) AS devices
      FROM users u ORDER BY u.is_owner DESC, u.email COLLATE NOCASE`),
    userSetBlocked: q('UPDATE users SET blocked = ? WHERE id = ?'),
    userSetLogin: q('UPDATE users SET last_login = ? WHERE id = ?'),
    userDelete: q('DELETE FROM users WHERE id = ? AND is_owner = 0'),
    inviteInsert: q('INSERT INTO invites(token_hash, user_id, note, clear_totp, created_at, expires_at) VALUES(?, ?, ?, ?, ?, ?)'),
    inviteGet: q('SELECT * FROM invites WHERE token_hash = ? AND expires_at > ?'),
    inviteList: q('SELECT id, note, created_at, expires_at FROM invites WHERE user_id IS NULL AND expires_at > ? ORDER BY id DESC'),
    inviteDelete: q('DELETE FROM invites WHERE id = ?'),
    inviteDelUser: q('DELETE FROM invites WHERE user_id = ?'),
    invitePurge: q('DELETE FROM invites WHERE expires_at <= ?'),
    addressSeen: q('INSERT INTO known_addresses(user_id, ip, seen_at) VALUES(?, ?, ?) ON CONFLICT(user_id, ip) DO UPDATE SET seen_at = excluded.seen_at'),
    addressKnown: q('SELECT 1 AS x FROM known_addresses WHERE user_id = ? AND ip = ?'),
    addressPurge: q('DELETE FROM known_addresses WHERE seen_at < ?'),
    userSetPass: q('UPDATE users SET pass_hash = ? WHERE id = ?'),
    userSetTotp: q('UPDATE users SET totp_secret = ?, totp_enabled = ? WHERE id = ?'),
    sessInsert: q('INSERT INTO sessions(token_hash, user_id, created_at, expires_at) VALUES(?, ?, ?, ?)'),
    sessGet: q('SELECT * FROM sessions WHERE token_hash = ?'),
    sessDel: q('DELETE FROM sessions WHERE token_hash = ?'),
    sessDelUserExcept: q('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?'),
    sessDelUser: q('DELETE FROM sessions WHERE user_id = ?'),
    sessPurge: q('DELETE FROM sessions WHERE expires_at < ?'),
    devInsert: q('INSERT INTO devices(id, user_id, name, platform, token_hash, created_at) VALUES(?, ?, ?, ?, ?, ?)'),
    devGet: q('SELECT * FROM devices WHERE id = ?'),
    devList: q('SELECT id, name, platform, created_at, last_seen FROM devices WHERE user_id = ? ORDER BY name COLLATE NOCASE'),
    devRename: q('UPDATE devices SET name = ? WHERE id = ? AND user_id = ?'),
    devDelete: q('DELETE FROM devices WHERE id = ? AND user_id = ?'),
    devSeen: q('UPDATE devices SET last_seen = ? WHERE id = ?'),
    revokedAdd: q('INSERT INTO revoked_devices(id, revoked_at) VALUES(?, ?) ON CONFLICT(id) DO NOTHING'),
    revokedHas: q('SELECT 1 AS x FROM revoked_devices WHERE id = ?'),
    auditInsert: q('INSERT INTO audit(ts, user_id, event, detail) VALUES(?, ?, ?, ?)'),
    auditList: q('SELECT ts, event, detail FROM audit WHERE user_id = ? ORDER BY id DESC LIMIT 100'),
    auditDelUser: q('DELETE FROM audit WHERE user_id = ?'),
    // Per account, so one busy (or attacked) account cannot push out another's history.
    auditTrim: q(`DELETE FROM audit WHERE id IN (
      SELECT id FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY user_id ORDER BY id DESC) AS n FROM audit) WHERE n > 1000)`),
  };
  return { db, s };
}
