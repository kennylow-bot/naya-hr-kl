'use strict';
const crypto = require('crypto');
const bcrypt = require('bcryptjs');

const config = require('./config');

// Kuala Lumpur public holidays.
// 2026: officeholidays.com (KL list incl. in-lieu days).
// 2027: Cabinet, Constitution & Intergovernmental Relations Division schedule, via FMM circular GI/15/2026 (27 Aug 2026).
//       "(in lieu)" days are derived from that schedule's Note 1 & 2 (holiday on Sunday / on another holiday -> next day).
//       Dates marked * in the official list (Hari Raya Puasa, Hari Raya Qurban, Deepavali) are subject to change.
const HOLIDAYS = [
  ['2026-01-01', "New Year's Day"], ['2026-02-01', 'Thaipusam'], ['2026-02-02', 'Federal Territory Day'],
  ['2026-02-03', 'Thaipusam (in lieu)'], ['2026-02-17', 'Chinese New Year'], ['2026-02-18', 'Chinese New Year (2nd day)'],
  ['2026-03-07', 'Nuzul Al-Quran'], ['2026-03-20', 'Hari Raya Aidilfitri Holiday'], ['2026-03-21', 'Hari Raya Aidilfitri'],
  ['2026-03-22', 'Hari Raya Aidilfitri (2nd day)'], ['2026-03-23', 'Hari Raya Aidilfitri Holiday'], ['2026-05-01', 'Labour Day'],
  ['2026-05-27', 'Hari Raya Haji'], ['2026-05-31', 'Wesak Day'], ['2026-06-01', "Agong's Birthday"],
  ['2026-06-17', 'Awal Muharram'], ['2026-08-25', 'Maulidur Rasul'], ['2026-08-31', 'National Day'],
  ['2026-09-16', 'Malaysia Day'], ['2026-11-08', 'Deepavali'], ['2026-11-09', 'Deepavali (in lieu)'],
  ['2026-12-25', 'Christmas Day'],
  ['2027-01-01', "New Year's Day"], ['2027-01-22', 'Thaipusam'], ['2027-02-01', 'Federal Territory Day'],
  ['2027-02-06', 'Chinese New Year'], ['2027-02-07', 'Chinese New Year (2nd day)'], ['2027-02-08', 'Chinese New Year (in lieu)'],
  ['2027-02-24', 'Nuzul Al-Quran'], ['2027-03-10', 'Hari Raya Aidilfitri'], ['2027-03-11', 'Hari Raya Aidilfitri (2nd day)'],
  ['2027-05-01', 'Labour Day'], ['2027-05-17', 'Hari Raya Haji'], ['2027-05-20', 'Wesak Day'],
  ['2027-06-06', 'Awal Muharram'], ['2027-06-07', "Agong's Birthday"], ['2027-06-08', 'Awal Muharram (in lieu)'],
  ['2027-08-15', 'Maulidur Rasul'], ['2027-08-16', 'Maulidur Rasul (in lieu)'], ['2027-08-31', 'National Day'],
  ['2027-09-16', 'Malaysia Day'], ['2027-10-28', 'Deepavali'], ['2027-12-25', 'Christmas Day'],
];

// Defaults follow the Employment Act 1955 minimums (see README). The owner can change any of them.
const LEAVE_TYPES = [
  // name, default_days, rule, color
  ['Annual Leave', 13, 'annual', '#0866D7'],         // NAYA contract: 13 / 17 / 21 days by service (above EA s.60E minimum 8 / 12 / 16)
  ['Medical Leave', 14, 'sick', '#25B48F'],           // s.60F: 14 / 18 / 22 days by service
  ['Hospitalisation Leave', 60, null, '#0E9AA7'],     // s.60F: up to 60 days per year
  ['Maternity Leave', 98, null, '#C2569B'],           // s.37 (amended 2022): 98 days
  ['Paternity Leave', 7, null, '#7A5AF8'],            // s.60FA: 7 days
  ['Compassionate Leave', 3, null, '#F59E0B'],        // company policy (not statutory)
  ['Unpaid Leave', null, null, '#64748B'],            // no cap
];

const CLAIM_TYPES = ['Transport & Mileage', 'Parking & Toll', 'Meals & Entertainment', 'Travel & Accommodation',
  'Medical', 'Office Supplies', 'Phone & Internet', 'Others'];

function randomPassword(len = 12) {
  // No ambiguous characters (0/O, 1/l/I) so it is easy to read out or type.
  const sets = ['ABCDEFGHJKLMNPQRSTUVWXYZ', 'abcdefghijkmnpqrstuvwxyz', '23456789', '!@#$%*?'];
  const all = sets.join('');
  const chars = sets.map((s) => s[crypto.randomInt(s.length)]);
  while (chars.length < len) chars.push(all[crypto.randomInt(all.length)]);
  for (let i = chars.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [chars[i], chars[j]] = [chars[j], chars[i]]; }
  return chars.join('');
}

async function seed() {
  const { q } = require('./db');
  if (!(await q.get('SELECT 1 FROM leave_types LIMIT 1'))) {
    // Medical & hospitalisation leave need a medical certificate (MC) by default.
    await q.batch(LEAVE_TYPES.map(([n, d, r, c], i) =>
      ['INSERT OR IGNORE INTO leave_types (name, default_days, rule, color, sort, requires_doc) VALUES (?,?,?,?,?,?)', n, d, r, c, i, /medical|hospital/i.test(n) ? 1 : 0]));
  }
  if (!(await q.get('SELECT 1 FROM claim_types LIMIT 1'))) {
    await q.batch(CLAIM_TYPES.map((n, i) => ['INSERT OR IGNORE INTO claim_types (name, sort) VALUES (?,?)', n, i]));
  }
  if (!(await q.get('SELECT 1 FROM holidays LIMIT 1'))) {
    await q.batch(HOLIDAYS.map(([d, n]) => ['INSERT OR IGNORE INTO holidays (date, name) VALUES (?,?)', d, n]));
  }
  if (!(await q.get('SELECT 1 FROM form_templates LIMIT 1'))) {
    const forms = require('./forms.generated');
    const MIME = { pdf: 'application/pdf', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' };
    await q.batch(Object.entries(forms).map(([kind, f]) =>
      ['INSERT OR IGNORE INTO form_templates (kind, filename, mime, data) VALUES (?,?,?,?)', kind, f.filename, MIME[kind], Buffer.from(f.base64, 'base64')]));
  }
  if (!(await q.get("SELECT 1 FROM users WHERE role = 'owner'"))) {
    const pwd = process.env.OWNER_INITIAL_PASSWORD || randomPassword(14);
    await q.run(`INSERT OR IGNORE INTO users (email, name, role, position, password_hash, must_change_password, join_date)
           VALUES (?,?, 'owner', 'System Owner', ?, 1, date('now'))`,
      config.ownerEmail, config.ownerName, bcrypt.hashSync(pwd, config.bcryptRounds));
    const line = '='.repeat(64);
    console.log(`\n${line}\n  Naya HR owner account created\n  Email:    ${config.ownerEmail}\n  Password: ${process.env.OWNER_INITIAL_PASSWORD ? '(value of OWNER_INITIAL_PASSWORD)' : pwd}\n  You will be asked to set a new password at first login.\n${line}\n`);
  }
}

// Owner recovery: set OWNER_RESET_PASSWORD (10+ characters) in the hosting settings and redeploy.
// The owner's password becomes that value once (must be changed at next sign-in). Each new value applies once,
// so leaving the variable in place does not keep resetting it, but remove it afterwards anyway.
async function applyOwnerReset() {
  const v = process.env.OWNER_RESET_PASSWORD;
  if (!v) return;
  const { q } = require('./db');
  if (v.length < 10) { console.warn('[owner-reset] OWNER_RESET_PASSWORD must be at least 10 characters; ignored.'); return; }
  const marker = crypto.createHash('sha256').update(`${config.ownerEmail}:${v}`).digest('hex');
  const done = await q.get("SELECT value FROM app_settings WHERE key = 'owner_reset'");
  if (done && done.value === marker) return;
  const owner = await q.get("SELECT id FROM users WHERE role = 'owner' LIMIT 1");
  if (!owner) return;
  await q.batch([
    [`UPDATE users SET password_hash = ?, must_change_password = 1, temp_password_expires_at = datetime('now', ?), failed_attempts = 0,
      locked_until = NULL, is_active = 1, password_changed_at = datetime('now') WHERE id = ?`, bcrypt.hashSync(v, config.bcryptRounds), `+${config.tempPasswordDays} days`, owner.id],
    ["INSERT INTO app_settings (key, value) VALUES ('owner_reset', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", marker],
    ["INSERT INTO audit_log (user_id, user_email, action, details) VALUES (?, ?, 'owner.reset_via_env', 'Owner password reset with OWNER_RESET_PASSWORD')", owner.id, config.ownerEmail],
  ]);
  console.log(`[owner-reset] Password for ${config.ownerEmail} was reset from OWNER_RESET_PASSWORD. Remove that variable now.`);
}

module.exports = { seed, randomPassword, applyOwnerReset };
