import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { accessLifetime, digest, refreshLifetime } from './auth.js';

export function openOAuthStore(filename, generation) {
  const db = new DatabaseSync(filename);
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA secure_delete = ON;
    PRAGMA busy_timeout = 3000;
    CREATE TABLE IF NOT EXISTS oauth_config (id INTEGER PRIMARY KEY CHECK (id = 1), generation TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS oauth_grant (
      id TEXT PRIMARY KEY,
      expires INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS oauth_token (
      hash TEXT PRIMARY KEY,
      grant_id TEXT NOT NULL REFERENCES oauth_grant(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      expires INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS token_grant ON oauth_token(grant_id);
  `);
  if (!db.prepare('PRAGMA table_info(oauth_grant)').all().some(column => column.name === 'scope')) {
    db.exec("ALTER TABLE oauth_grant ADD COLUMN scope TEXT NOT NULL DEFAULT 'files:read'");
  }
  if (!db.prepare('PRAGMA table_info(oauth_grant)').all().some(column => column.name === 'subject')) {
    db.exec("ALTER TABLE oauth_grant ADD COLUMN subject TEXT NOT NULL DEFAULT 'owner'");
  }
  if (!db.prepare('PRAGMA table_info(oauth_grant)').all().some(column => column.name === 'client')) {
    db.exec("ALTER TABLE oauth_grant ADD COLUMN client TEXT NOT NULL DEFAULT ''");
  }
  const config = db.prepare('SELECT generation FROM oauth_config WHERE id = 1').get();
  if (config?.generation !== generation) {
    db.exec('BEGIN IMMEDIATE; DELETE FROM oauth_grant;');
    db.prepare('INSERT OR REPLACE INTO oauth_config VALUES (1, ?)').run(generation);
    db.exec('COMMIT');
  }
  const insertGrant = db.prepare('INSERT INTO oauth_grant (id, expires, scope, subject, client) VALUES (?, ?, ?, ?, ?)');
  const insertToken = db.prepare('INSERT INTO oauth_token VALUES (?, ?, ?, ?)');
  const lookup = db.prepare(`
    SELECT grant_id, kind, oauth_token.expires, oauth_grant.expires AS grant_expiry, oauth_grant.scope, oauth_grant.subject, oauth_grant.client
    FROM oauth_token JOIN oauth_grant ON oauth_grant.id = oauth_token.grant_id
    WHERE hash = ?
  `);
  const setScope = db.prepare('UPDATE oauth_grant SET scope = ? WHERE id = ?');
  const deleteGrant = db.prepare('DELETE FROM oauth_grant WHERE id = ?');
  const expireGrants = db.prepare('DELETE FROM oauth_grant WHERE expires <= ?');
  const expireAccess = db.prepare("DELETE FROM oauth_token WHERE kind = 'access' AND expires <= ?");
  const consume = db.prepare("UPDATE oauth_token SET kind = 'used' WHERE hash = ?");
  const countGrants = db.prepare('SELECT COUNT(*) AS count FROM oauth_grant');
  const countUsed = db.prepare("SELECT COUNT(*) AS count FROM oauth_token WHERE grant_id = ? AND kind = 'used'");
  const randomToken = () => randomBytes(32).toString('hex');

  function transaction(operation) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function issue(id, expires, now, scope) {
    const access = `mcp2a_${randomToken()}`;
    const refresh = `mcp2r_${randomToken()}`;
    const accessExpiry = Math.min(now + accessLifetime, expires);
    insertToken.run(digest(access), id, 'access', accessExpiry);
    insertToken.run(digest(refresh), id, 'refresh', expires);
    return {
      token_type: 'Bearer', access_token: access, refresh_token: refresh,
      expires_in: accessExpiry - now, refresh_expires_in: expires - now,
      scope,
    };
  }

  return {
    create(now, scope = 'files:read', subject = 'owner', client = '') {
      return transaction(() => {
        expireGrants.run(now);
        expireAccess.run(now);
        if (countGrants.get().count >= 32) return undefined;
        const id = randomToken();
        const expires = now + refreshLifetime;
        insertGrant.run(id, expires, scope, subject, client);
        return issue(id, expires, now, scope);
      });
    },
    refresh(token, now, requestedScope, activeSubject = () => true, client = '') {
      return transaction(() => {
        expireGrants.run(now);
        expireAccess.run(now);
        const hash = digest(token);
        const row = lookup.get(hash);
        if (!row || row.client !== client || !activeSubject(row.subject)) return undefined;
        if (row.kind === 'used' || countUsed.get(row.grant_id).count >= 12000) {
          deleteGrant.run(row.grant_id);
          return undefined;
        }
        if (row.kind !== 'refresh') return undefined;
        const scope = requestedScope ?? row.scope;
        if (!scope.split(' ').every(value => row.scope.split(' ').includes(value))) return { error: 'invalid_scope' };
        if (scope !== row.scope) setScope.run(scope, row.grant_id);
        consume.run(hash);
        return issue(row.grant_id, row.grant_expiry, now, scope);
      });
    },
    authenticate(token, now) {
      const row = lookup.get(digest(token));
      if (row?.kind === 'access' && row.expires > now && row.grant_expiry > now) {
        return {subject:row.subject, client:row.client, scopes:row.scope.split(' ')};
      }
    },
    revoke(token, client = '') {
      return transaction(() => {
        const row = lookup.get(digest(token));
        if (row?.client === client) deleteGrant.run(row.grant_id);
      });
    },
    close() { db.close(); },
  };
}
