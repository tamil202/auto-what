import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { digest } from './auth.js';

export function projectStorage(filename, now = () => Date.now()) {
  const db = new DatabaseSync(filename);
  db.exec(`
    PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY,name TEXT NOT NULL,status TEXT NOT NULL);
    INSERT OR IGNORE INTO projects VALUES ('default','Default workspace','active');
    CREATE TABLE IF NOT EXISTS acl (project TEXT NOT NULL REFERENCES projects(id), subject TEXT NOT NULL,
      role TEXT NOT NULL, PRIMARY KEY(project,subject));
    CREATE TABLE IF NOT EXISTS snapshots (id INTEGER PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(id),
      label TEXT NOT NULL, created INTEGER NOT NULL, payload TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS approvals (id TEXT PRIMARY KEY, binding TEXT NOT NULL, actor TEXT NOT NULL,
      project TEXT NOT NULL, action TEXT NOT NULL, target TEXT NOT NULL, expires INTEGER NOT NULL, status TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY, actor TEXT NOT NULL, project TEXT,
      action TEXT NOT NULL, created INTEGER NOT NULL, status TEXT NOT NULL, files TEXT NOT NULL, approval TEXT NOT NULL, error TEXT);
  `);
  const auditStart = db.prepare("INSERT INTO audit(actor,project,action,created,status,files,approval) VALUES (?,?,?,?,'started','[]','none')");
  const auditFinish = db.prepare('UPDATE audit SET status=?, files=?, approval=?, error=?, project=coalesce(?,project) WHERE id=?');
  const auditPrune = db.prepare('DELETE FROM audit WHERE id < ?');
  return {
    projects: () => db.prepare('SELECT * FROM projects ORDER BY id LIMIT 65').all(),
    project: id => db.prepare('SELECT * FROM projects WHERE id=?').get(id),
    add: (id, name) => db.prepare("INSERT INTO projects VALUES (?,?,'active')").run(id, name),
    update: (id, name, status) => db.prepare('UPDATE projects SET name=?,status=? WHERE id=?').run(name, status, id),
    role: (id, actor) => db.prepare('SELECT role FROM acl WHERE project=? AND subject=?').get(id, actor)?.role,
    member(id, actor, role) {
      if (role === 'none') db.prepare('DELETE FROM acl WHERE project=? AND subject=?').run(id, actor);
      else db.prepare('INSERT OR REPLACE INTO acl VALUES (?,?,?)').run(id, actor, role);
    },
    snapshot(id, label, payload) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const inserted = db.prepare('INSERT INTO snapshots(project,label,created,payload) VALUES (?,?,?,?)')
          .run(id, label, now(), JSON.stringify(payload));
        db.prepare('DELETE FROM snapshots WHERE project=? AND id NOT IN (SELECT id FROM snapshots WHERE project=? ORDER BY id DESC LIMIT 5)').run(id, id);
        db.exec('COMMIT');
        return Number(inserted.lastInsertRowid);
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    snapshots: id => db.prepare('SELECT id,label,created FROM snapshots WHERE project=? ORDER BY id DESC').all(id),
    load: (id, snapshot) => db.prepare('SELECT * FROM snapshots WHERE project=? AND id=?').get(id, snapshot),
    approval(actor, project, action, args, token, target) {
      const binding = digest(JSON.stringify([actor, project, action, Object.entries(args).sort(([a], [b]) => a.localeCompare(b))]));
      if (token) {
        const changed = db.prepare("UPDATE approvals SET status='used' WHERE id=? AND binding=? AND status='granted' AND expires>?")
          .run(token, binding, now()).changes;
        return changed ? 'used' : undefined;
      }
      db.prepare('DELETE FROM approvals WHERE expires<=?').run(now());
      const existing = db.prepare("SELECT id FROM approvals WHERE binding=? AND status IN ('pending','granted')").get(binding);
      if (existing) return existing.id;
      if (db.prepare('SELECT count(*) AS count FROM approvals WHERE actor=?').get(actor).count >= 24) return undefined;
      const id = randomUUID();
      db.prepare("INSERT INTO approvals VALUES (?,?,?,?,?,?,?,'pending')").run(id, binding, actor, project, action, target, now() + 300000);
      return id;
    },
    pending: id => db.prepare("SELECT id,actor,project,action,target FROM approvals WHERE id=? AND expires>? AND status='pending'").get(id, now()),
    approve: (id, actor) => db.prepare("UPDATE approvals SET status='granted' WHERE id=? AND actor=? AND status='pending' AND expires>?")
      .run(id, actor, now()).changes === 1,
    note(actor, project, action) {
      const id = Number(auditStart.run(actor, project, action, now()).lastInsertRowid);
      if (id % 100 === 0) auditPrune.run(id - 10000);
      return id;
    },
    finish: (id, status, files, approval, error = null, project = null) => auditFinish.run(status, JSON.stringify(files), approval, error, project, id),
    audit(id, executions = false) {
      const rows = db.prepare(`SELECT * FROM audit WHERE (? IS NULL OR project=?)
        AND (?=0 OR (action IN ('run_command','start_app','stop_app','restart_app','kill_port') OR action LIKE 'npm_%_job'))
        ORDER BY id DESC LIMIT 50`).all(id, id, executions ? 1 : 0);
      return rows.map(row => ({ ...row, files: JSON.parse(row.files) }));
    },
    close: () => db.close(),
  };
}
