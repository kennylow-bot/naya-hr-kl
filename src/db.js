'use strict';
// Database layer. Uses libSQL, which speaks SQLite:
//  - On Vercel (or anywhere): set TURSO_DATABASE_URL + TURSO_AUTH_TOKEN to use a hosted Turso database.
//  - On Render / your own server / your laptop: leave them empty and a local SQLite file is used (DB_PATH).
const path = require('path');
const fs = require('fs');
const config = require('./config');

let client;
if (config.tursoUrl) {
  const { createClient } = require('@libsql/client/web');
  client = createClient({ url: config.tursoUrl, authToken: config.tursoToken });
} else if (config.isVercel) {
  client = null; // reported by config.setupProblems
} else {
  fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });
  const { createClient } = require('@libsql/client');
  client = createClient({ url: 'file:' + config.dbPath });
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner','super_admin','staff')),
  position TEXT DEFAULT '',
  department TEXT DEFAULT '',
  join_date TEXT,
  password_hash TEXT NOT NULL,
  must_change_password INTEGER NOT NULL DEFAULT 1,
  temp_password_expires_at TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until TEXT,
  last_login_at TEXT,
  password_changed_at TEXT NOT NULL DEFAULT (datetime('now')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  created_by INTEGER
);
CREATE TABLE IF NOT EXISTS leave_types (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  default_days REAL,
  rule TEXT,
  color TEXT NOT NULL DEFAULT '#0866D7',
  active INTEGER NOT NULL DEFAULT 1,
  sort INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS leave_entitlements (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  leave_type_id INTEGER NOT NULL REFERENCES leave_types(id) ON DELETE CASCADE,
  year INTEGER NOT NULL,
  days REAL NOT NULL,
  PRIMARY KEY (user_id, leave_type_id, year)
);
CREATE TABLE IF NOT EXISTS leaves (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  leave_type_id INTEGER NOT NULL REFERENCES leave_types(id),
  start_date TEXT NOT NULL,
  end_date TEXT NOT NULL,
  half_day TEXT CHECK (half_day IN ('AM','PM') OR half_day IS NULL),
  days REAL NOT NULL,
  reason TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','cancelled')),
  decided_by INTEGER REFERENCES users(id),
  decided_at TEXT,
  decision_note TEXT DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_leaves_dates ON leaves(start_date, end_date);
CREATE INDEX IF NOT EXISTS idx_leaves_user ON leaves(user_id);
CREATE TABLE IF NOT EXISTS claim_types (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  active INTEGER NOT NULL DEFAULT 1,
  sort INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS claims (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  claim_type_id INTEGER NOT NULL REFERENCES claim_types(id),
  expense_date TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  description TEXT NOT NULL,
  receipt_file TEXT,
  receipt_name TEXT,
  receipt_mime TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','paid','cancelled')),
  decided_by INTEGER REFERENCES users(id),
  decided_at TEXT,
  decision_note TEXT DEFAULT '',
  paid_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_claims_user ON claims(user_id);
CREATE TABLE IF NOT EXISTS receipts (
  claim_id INTEGER PRIMARY KEY REFERENCES claims(id) ON DELETE CASCADE,
  data BLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS claim_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  claim_id INTEGER NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
  name TEXT,
  mime TEXT NOT NULL,
  data BLOB NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_claim_files_claim ON claim_files(claim_id);
CREATE TABLE IF NOT EXISTS holidays (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  date TEXT NOT NULL,
  name TEXT NOT NULL,
  UNIQUE(date, name)
);
CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  body TEXT DEFAULT '',
  link TEXT DEFAULT '',
  is_read INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_notif_user ON notifications(user_id, is_read);
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER,
  user_email TEXT,
  action TEXT NOT NULL,
  details TEXT DEFAULT '',
  ip TEXT DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS announcements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  audience TEXT NOT NULL CHECK (audience IN ('all','user')),
  target_user_id INTEGER,
  image BLOB,
  image_mime TEXT,
  emailed INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS form_templates (
  kind TEXT PRIMARY KEY CHECK (kind IN ('pdf','docx')),
  filename TEXT NOT NULL,
  mime TEXT NOT NULL,
  data BLOB NOT NULL,
  updated_by INTEGER,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS staff_documents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  doc_type TEXT NOT NULL DEFAULT 'application_form',
  filename TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  data BLOB NOT NULL,
  note TEXT DEFAULT '',
  uploaded_by INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_staffdocs_user ON staff_documents(user_id);
CREATE TABLE IF NOT EXISTS leave_attachments (
  leave_id INTEGER PRIMARY KEY REFERENCES leaves(id) ON DELETE CASCADE,
  filename TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  data BLOB NOT NULL,
  uploaded_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT
);
CREATE TABLE IF NOT EXISTS sessions (
  sid TEXT PRIMARY KEY,
  sess TEXT NOT NULL,
  expires INTEGER NOT NULL
);
`;

// Turn libSQL rows into plain objects (and BLOBs into Buffers).
function plain(rs) {
  return rs.rows.map((row) => {
    const o = {};
    rs.columns.forEach((c, i) => {
      const v = row[i];
      o[c] = v instanceof ArrayBuffer ? Buffer.from(v) : typeof v === 'bigint' ? Number(v) : v;
    });
    return o;
  });
}

const q = {
  async all(sql, ...args) { return plain(await client.execute({ sql, args })); },
  async get(sql, ...args) { return (await q.all(sql, ...args))[0]; },
  async run(sql, ...args) {
    const r = await client.execute({ sql, args });
    return { changes: r.rowsAffected, lastInsertRowid: r.lastInsertRowid != null ? Number(r.lastInsertRowid) : null };
  },
  // Several writes that must all succeed or all fail. statements: [[sql, ...args], ...]
  async batch(statements) {
    if (!statements.length) return;
    await client.batch(statements.map(([sql, ...args]) => ({ sql, args })), 'write');
  },
};

let ready;
function init() {
  if (!ready) {
    ready = (async () => {
      if (!config.tursoUrl) {
        await client.execute('PRAGMA journal_mode = WAL');
        await client.execute('PRAGMA foreign_keys = ON');
      }
      await client.executeMultiple(SCHEMA);
      // Migrations for databases created by earlier versions.
      // Several server copies can start at the same moment, so "column already exists" is fine.
      const addColumn = async (table, col, type) => {
        const cols = (await q.all(`SELECT name FROM pragma_table_info('${table}')`)).map((r) => r.name);
        if (cols.includes(col)) return;
        try { await client.execute(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`); } catch (e) {
          if (!/duplicate column/i.test(String(e && e.message))) throw e;
        }
      };
      await addColumn('users', 'leave_approver_id', 'INTEGER');
      await addColumn('users', 'claim_approver_id', 'INTEGER');
      // Leave types that need a supporting document (e.g. medical certificate). Medical & hospitalisation on by default.
      const ltCols = (await q.all("SELECT name FROM pragma_table_info('leave_types')")).map((r) => r.name);
      if (!ltCols.includes('requires_doc')) {
        await addColumn('leave_types', 'requires_doc', 'INTEGER NOT NULL DEFAULT 0');
        await client.execute("UPDATE leave_types SET requires_doc = 1 WHERE name LIKE '%medical%' OR name LIKE '%hospital%' OR name LIKE '%sick%'");
      }
      // First-year Annual Leave taken before it was earned (advance leave).
      await addColumn('leaves', 'advance_days', 'REAL NOT NULL DEFAULT 0');
      // Draft editing: the applicant pulls a pending request back to fix it; approvers are locked out until it is resubmitted.
      // Calendar invites for approved leave: who is a guest, and who was invited (for cancellations).
      await addColumn('users', 'cal_guest', 'INTEGER NOT NULL DEFAULT 1');
      await addColumn('leaves', 'cal_guests', 'TEXT');
      await addColumn('leaves', 'cal_seq', 'INTEGER NOT NULL DEFAULT 0');
      for (const t of ['leaves', 'claims']) {
        await addColumn(t, 'editing', 'INTEGER NOT NULL DEFAULT 0');
        await addColumn(t, 'edit_count', 'INTEGER NOT NULL DEFAULT 0');
        await addColumn(t, 'editing_since', 'TEXT');
        await addColumn(t, 'resubmitted_at', 'TEXT');
      }
      // One-time switch of Annual Leave from the Employment Act minimum (8) to the NAYA contract (13).
      if (!(await q.get("SELECT 1 FROM app_settings WHERE key = 'al_contract_13'"))) {
        await client.execute("UPDATE leave_types SET default_days = 13 WHERE rule = 'annual' AND default_days = 8");
        await client.execute("INSERT OR IGNORE INTO app_settings (key, value) VALUES ('al_contract_13', '1')");
      }
      await require('./seed').seed();
      await require('./seed').applyOwnerReset();
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}

module.exports = { q, init, client };
