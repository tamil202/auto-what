import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { digest } from './auth.js';

const permitted = new Set(['files:read','files:write','whatsapp:read','whatsapp:draft']);

export function openBearerStore(filename, now = () => Math.floor(Date.now() / 1000)) {
  const db = new DatabaseSync(filename);
  db.exec(`
    PRAGMA busy_timeout = 1500;
    PRAGMA secure_delete = ON;
    CREATE TABLE IF NOT EXISTS bearer_token (
      id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, scopes TEXT NOT NULL, expires INTEGER NOT NULL
    ) STRICT;
  `);
  const lookup = db.prepare('SELECT id, scopes FROM bearer_token WHERE hash = ? AND expires > ?');
  const insert = db.prepare('INSERT INTO bearer_token VALUES (?, ?, ?, ?)');
  const remove = db.prepare('DELETE FROM bearer_token WHERE id = ?');
  function mint(scopes, ttl) {
    if (!Array.isArray(scopes) || !scopes.length || scopes.some(scope => !permitted.has(scope)) ||
        !Number.isSafeInteger(ttl) || ttl < 60 || ttl > 2592000) throw new Error('Provide supported scopes and a TTL between 60 and 2592000 seconds');
    const id = randomBytes(12).toString('hex');
    const token = 'awbt_' + randomBytes(32).toString('hex');
    const expiresAt = now() + ttl;
    insert.run(id, digest(token), [...new Set(scopes)].join(' '), expiresAt);
    return {id, token, expiresAt};
  }
  function change(operation) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('DELETE FROM bearer_token WHERE expires <= ?').run(now());
      const result = operation();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  function requireId(id) {
    if (!/^[a-f0-9]{24}$/.test(id ?? '')) throw new Error('Invalid token ID');
  }
  return {
    identity(header) {
      const token = /^Bearer (awbt_[a-f0-9]{64})$/i.exec(header ?? '')?.[1];
      if (!token) return;
      const row = lookup.get(digest(token), now());
      if (row) return {id:row.id, scopes:row.scopes.split(' ')};
    },
    create(scopes, ttl) {
      return change(() => {
        if (db.prepare('SELECT count(*) AS count FROM bearer_token').get().count >= 128) throw new Error('Token limit reached');
        return mint(scopes, ttl);
      });
    },
    revoke(id) {
      requireId(id);
      return remove.run(id).changes === 1;
    },
    rotate(id, ttl) {
      requireId(id);
      return change(() => {
        const row = db.prepare('SELECT scopes FROM bearer_token WHERE id = ?').get(id);
        if (!row) throw new Error('Active token ID required');
        const next = mint(row.scopes.split(' '), ttl);
        remove.run(id);
        return next;
      });
    },
    list() { return db.prepare('SELECT id, scopes, expires FROM bearer_token WHERE expires > ? ORDER BY expires').all(now()); },
    close() { db.close(); },
  };
}
