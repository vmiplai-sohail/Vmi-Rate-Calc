'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { seedPart } = require('./calc.cjs');

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt:${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  if (typeof stored !== 'string' || !stored.startsWith('scrypt:')) return false;
  const [, salt, expectedHex] = stored.split(':');
  if (!salt || !expectedHex) return false;
  const actual = crypto.scryptSync(String(password), salt, 64);
  const expected = Buffer.from(expectedHex, 'hex');
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

function openDb(dataDir) {
  const drawingsDir = path.join(dataDir, 'drawings');
  fs.mkdirSync(drawingsDir, { recursive: true });
  const dbPath = path.join(dataDir, 'ratecalc.db');
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      name TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('calculator', 'approver')),
      password_hash TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS drawings (
      id TEXT PRIMARY KEY,
      part_name TEXT NOT NULL,
      rev INTEGER NOT NULL,
      filename TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      pdf INTEGER NOT NULL DEFAULT 0,
      size_bytes INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      storage_key TEXT NOT NULL UNIQUE,
      uploaded_by TEXT NOT NULL,
      uploaded_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS parts (
      name TEXT PRIMARY KEY COLLATE NOCASE,
      batch INTEGER NOT NULL CHECK (batch >= 1),
      allow REAL NOT NULL CHECK (allow >= 0),
      ops_json TEXT NOT NULL,
      sample INTEGER NOT NULL DEFAULT 0,
      drawing_id TEXT REFERENCES drawings(id),
      drawing_rev INTEGER NOT NULL DEFAULT 0,
      updated_by TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS revisions (
      id TEXT PRIMARY KEY,
      part_name TEXT NOT NULL,
      rev INTEGER NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('Pending', 'Approved', 'Returned')),
      calc_version TEXT NOT NULL,
      batch INTEGER NOT NULL CHECK (batch >= 1),
      allow REAL NOT NULL CHECK (allow >= 0),
      ops_json TEXT NOT NULL,
      drawing_id TEXT REFERENCES drawings(id),
      drawing_rev INTEGER NOT NULL DEFAULT 0,
      filename TEXT,
      pdf INTEGER NOT NULL DEFAULT 0,
      sample INTEGER NOT NULL DEFAULT 0,
      total_min REAL NOT NULL,
      total_cost REAL NOT NULL,
      submitted_by TEXT NOT NULL,
      submitted_at TEXT NOT NULL,
      reviewed_by TEXT,
      reviewed_at TEXT,
      remarks TEXT NOT NULL DEFAULT ''
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_part_rev ON revisions(part_name, rev);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_one_pending_per_part ON revisions(part_name) WHERE status = 'Pending';

    CREATE TABLE IF NOT EXISTS audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      actor TEXT NOT NULL,
      role TEXT NOT NULL,
      action TEXT NOT NULL,
      target TEXT NOT NULL,
      detail_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);

  const count = db.prepare('SELECT COUNT(*) AS c FROM parts').get().c;
  if (count === 0) {
    const p = seedPart();
    db.prepare(`
      INSERT INTO parts (name, batch, allow, ops_json, sample, drawing_id, drawing_rev, updated_by, updated_at)
      VALUES (?, ?, ?, ?, ?, NULL, 0, 'system', ?)
    `).run(p.name, p.batch, p.allow, JSON.stringify(p.ops), p.sample ? 1 : 0, new Date().toISOString());
  }

  return { db, dbPath, drawingsDir };
}

function upsertUser(db, { username, name, role, password }) {
  const existing = db.prepare('SELECT id FROM users WHERE username = ?').get(username);
  const hash = hashPassword(password);
  const now = new Date().toISOString();
  if (existing) {
    db.prepare('UPDATE users SET name = ?, role = ?, password_hash = ? WHERE id = ?').run(name, role, hash, existing.id);
    return existing.id;
  }
  const id = 'usr_' + crypto.randomUUID();
  db.prepare(`
    INSERT INTO users (id, username, name, role, password_hash, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(id, username, name, role, hash, now);
  return id;
}

function logAudit(db, user, action, target, detail = {}) {
  db.prepare(`
    INSERT INTO audit_log (actor, role, action, target, detail_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(user.name, user.role, action, target, JSON.stringify(detail), new Date().toISOString());
}

module.exports = { openDb, upsertUser, hashPassword, verifyPassword, logAudit };
