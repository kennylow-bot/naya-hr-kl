'use strict';
const express = require('express');
const bcrypt = require('bcryptjs');
const config = require('../config');
const { q } = require('../db');
const { requirePerm, audit } = require('../security');
const { randomPassword } = require('../seed');
const { sendEmail, inApp, smtpOn } = require('../notify');
const { calendarSettings, setSetting, fromAddress } = require('../calendar-invite');
const { todayKL, isISODate, balances, entitlement, serviceYears, usageInYear } = require('../utils');

const router = express.Router();
const flash = (req, type, msg) => { req.session.flash = { type, msg }; };
const view = requirePerm('viewAll');
const manage = requirePerm('manage');
const clean = (s, n = 120) => String(s || '').trim().slice(0, n);

/* ------------------------------ Staff ------------------------------ */
router.get('/staff', view, async (req, res) => {
  const staff = await q.all(`SELECT u.*, (SELECT COUNT(*) FROM leaves l WHERE l.user_id=u.id AND l.status='approved' AND ? BETWEEN l.start_date AND l.end_date) on_leave
    FROM users u ORDER BY CASE role WHEN 'owner' THEN 0 WHEN 'super_admin' THEN 1 ELSE 2 END, u.is_active DESC, u.name`, todayKL());
  const created = req.session.createdCreds || null;
  delete req.session.createdCreds;
  res.render('admin/staff', { title: 'Staff', staff, created, smtpOn });
});

router.get('/staff/new', manage, async (req, res) => res.render('admin/staff-form', { title: 'Add staff', s: { role: 'staff', join_date: todayKL() }, errors: [], isNew: true, smtpOn }));

async function readStaffForm(req, isNew) {
  const s = {
    name: clean(req.body.name), email: clean(req.body.email, 254).toLowerCase(), position: clean(req.body.position),
    department: clean(req.body.department), join_date: clean(req.body.join_date, 10),
    role: ['staff', 'super_admin'].includes(req.body.role) ? req.body.role : 'staff',
  };
  const errors = [];
  if (!s.name) errors.push('Name is required.');
  if (isNew) {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s.email)) errors.push('Enter a valid email address.');
    else if (await q.get('SELECT 1 FROM users WHERE email=?', s.email)) errors.push('A user with this email already exists.');
  }
  if (s.join_date && !isISODate(s.join_date)) errors.push('Join date is invalid.');
  return { s, errors };
}

router.post('/staff', manage, async (req, res) => {
  const { s, errors } = await readStaffForm(req, true);
  if (errors.length) return res.status(400).render('admin/staff-form', { title: 'Add staff', s, errors, isNew: true, smtpOn });
  const temp = randomPassword(12);
  const r = await q.run(`INSERT INTO users (email, name, role, position, department, join_date, password_hash, must_change_password, temp_password_expires_at, created_by)
    VALUES (?,?,?,?,?,?,?,1, datetime('now', ?), ?)`, s.email, s.name, s.role, s.position, s.department, s.join_date || null,
  bcrypt.hashSync(temp, config.bcryptRounds), `+${config.tempPasswordDays} days`, req.user.id);
  await audit(req, 'user.create', `${s.email} as ${s.role}`);
  if (req.body.send_email === '1') await sendWelcome(s, temp);
  await inApp(Number(r.lastInsertRowid), 'Welcome to Naya HR', 'Your account is ready. Explore the calendar, apply for leave and submit claims here.', '/');
  req.session.createdCreds = { name: s.name, email: s.email, password: temp, emailed: req.body.send_email === '1', days: config.tempPasswordDays };
  res.redirect('/admin/staff');
});

async function sendWelcome(s, temp, reset) {
  await sendEmail(s.email, reset ? '[Naya HR] Your password has been reset' : '[Naya HR] Your account is ready', {
    heading: reset ? 'Your password was reset' : `Welcome to Naya HR, ${s.name}!`,
    intro: `Sign in with the temporary password below. You'll be asked to set your own password straight away. The temporary password expires in ${config.tempPasswordDays} days.`,
    rows: [['Login email', s.email], ['Temporary password', temp]], cta: 'Sign in to Naya HR', ctaUrl: config.appUrl + '/login',
    footnote: 'Never share your password. Naya HR staff will never ask you for it.',
  });
}

async function loadStaff(req, res, next) {
  const s = /^\d+$/.test(req.params.id) && await q.get('SELECT * FROM users WHERE id=?', Number(req.params.id));
  if (!s) { const e = new Error('User not found.'); e.status = 404; return next(e); }
  req.staff = s; next();
}
const notOwner = async (req, res, next) => {
  if (req.staff.role === 'owner' && req.staff.id !== req.user.id) { flash(req, 'error', 'The system owner account cannot be changed here.'); return res.redirect('/admin/staff'); }
  if (req.staff.role === 'owner' && req.path.match(/(delete|toggle|reset)$/)) { flash(req, 'error', 'You cannot do that to the owner account.'); return res.redirect(`/admin/staff/${req.staff.id}`); }
  next();
};

router.get('/staff/:id', view, loadStaff, async (req, res) => {
  const apr = await q.get('SELECT la.name leave_name, ca.name claim_name FROM users u LEFT JOIN users la ON la.id = u.leave_approver_id LEFT JOIN users ca ON ca.id = u.claim_approver_id WHERE u.id = ?', req.staff.id);
  const year = /^\d{4}$/.test(req.query.year || '') ? Number(req.query.year) : Number(todayKL().slice(0, 4));
  const types = await q.all('SELECT * FROM leave_types WHERE active=1 ORDER BY sort, id');
  const ent = [];
  for (const t of types) {
    ent.push({ t, days: await entitlement(req.staff, t, year), override: await q.get('SELECT days FROM leave_entitlements WHERE user_id=? AND leave_type_id=? AND year=?', req.staff.id, t.id, year) });
  }
  res.render('admin/staff-show', {
    title: req.staff.name, s: req.staff, year, ent, balances: await balances(req.staff, year), service: serviceYears(req.staff.join_date, year),
    leaves: await q.all(`SELECT l.*, t.name type_name, t.color FROM leaves l JOIN leave_types t ON t.id=l.leave_type_id WHERE l.user_id=? ORDER BY l.start_date DESC LIMIT 20`, req.staff.id),
    claims: await q.all(`SELECT c.*, t.name type_name FROM claims c JOIN claim_types t ON t.id=c.claim_type_id WHERE c.user_id=? ORDER BY c.created_at DESC LIMIT 20`, req.staff.id),
    apr,
    docs: await q.all("SELECT d.id, d.filename, d.mime, d.size, d.note, d.created_at, u.name uploader FROM staff_documents d LEFT JOIN users u ON u.id = d.uploaded_by WHERE d.user_id = ? AND d.doc_type = 'application_form' ORDER BY d.created_at DESC, d.id DESC", req.staff.id),
    resetCreds: (() => { const c = req.session.resetCreds; delete req.session.resetCreds; return c; })(),
  });
});

router.get('/staff/:id/edit', manage, loadStaff, notOwner, async (req, res) => res.render('admin/staff-form', { title: 'Edit staff', s: req.staff, errors: [], isNew: false, smtpOn }));

router.post('/staff/:id', manage, loadStaff, notOwner, async (req, res) => {
  const { s, errors } = await readStaffForm(req, false);
  if (errors.length) return res.status(400).render('admin/staff-form', { title: 'Edit staff', s: { ...req.staff, ...s }, errors, isNew: false, smtpOn });
  const role = req.staff.role === 'owner' ? 'owner' : s.role;
  await q.run('UPDATE users SET name=?, position=?, department=?, join_date=?, role=? WHERE id=?', s.name, s.position, s.department, s.join_date || null, role, req.staff.id);
  await audit(req, 'user.update', `${req.staff.email}${role !== req.staff.role ? ` role ${req.staff.role}->${role}` : ''}`);
  flash(req, 'success', 'Staff details saved.');
  res.redirect(`/admin/staff/${req.staff.id}`);
});

router.post('/staff/:id/reset', manage, loadStaff, notOwner, async (req, res) => {
  const temp = randomPassword(12);
  await q.run(`UPDATE users SET password_hash=?, must_change_password=1, temp_password_expires_at=datetime('now', ?), failed_attempts=0, locked_until=NULL, password_changed_at=datetime('now') WHERE id=?`,
    bcrypt.hashSync(temp, config.bcryptRounds), `+${config.tempPasswordDays} days`, req.staff.id);
  await audit(req, 'user.reset_password', req.staff.email);
  if (req.body.send_email === '1') await sendWelcome(req.staff, temp, true);
  req.session.resetCreds = { password: temp, emailed: req.body.send_email === '1' };
  res.redirect(`/admin/staff/${req.staff.id}`);
});

router.post('/staff/:id/unlock', manage, loadStaff, async (req, res) => {
  await q.run('UPDATE users SET failed_attempts=0, locked_until=NULL WHERE id=?', req.staff.id);
  await audit(req, 'user.unlock', req.staff.email);
  flash(req, 'success', 'Account unlocked.');
  res.redirect(`/admin/staff/${req.staff.id}`);
});

router.post('/staff/:id/toggle', manage, loadStaff, notOwner, async (req, res) => {
  const active = req.staff.is_active ? 0 : 1;
  await q.run('UPDATE users SET is_active=? WHERE id=?', active, req.staff.id);
  await audit(req, active ? 'user.activate' : 'user.deactivate', req.staff.email);
  flash(req, 'success', active ? 'Account re-activated.' : 'Account deactivated. They can no longer sign in.');
  res.redirect(`/admin/staff/${req.staff.id}`);
});

router.post('/staff/:id/delete', manage, loadStaff, notOwner, async (req, res) => {
  if (clean(req.body.confirm_email, 254).toLowerCase() !== req.staff.email.toLowerCase()) {
    flash(req, 'error', 'Type the staff email exactly to confirm deletion.'); return res.redirect(`/admin/staff/${req.staff.id}`);
  }
  await q.batch([
    ['UPDATE leaves SET decided_by=NULL WHERE decided_by=?', req.staff.id],
    ['UPDATE claims SET decided_by=NULL WHERE decided_by=?', req.staff.id],
    // Explicit deletes: hosted databases don't keep foreign-key cascades switched on between requests.
    ['DELETE FROM receipts WHERE claim_id IN (SELECT id FROM claims WHERE user_id=?)', req.staff.id],
    ['DELETE FROM claim_files WHERE claim_id IN (SELECT id FROM claims WHERE user_id=?)', req.staff.id],
    ['DELETE FROM claims WHERE user_id=?', req.staff.id],
    ['DELETE FROM leave_attachments WHERE leave_id IN (SELECT id FROM leaves WHERE user_id=?)', req.staff.id],
    ['DELETE FROM leaves WHERE user_id=?', req.staff.id],
    ['DELETE FROM leave_entitlements WHERE user_id=?', req.staff.id],
    ['DELETE FROM staff_documents WHERE user_id=?', req.staff.id],
    ['UPDATE users SET leave_approver_id=NULL WHERE leave_approver_id=?', req.staff.id],
    ['UPDATE users SET claim_approver_id=NULL WHERE claim_approver_id=?', req.staff.id],
    ['DELETE FROM notifications WHERE user_id=?', req.staff.id],
    ['DELETE FROM sessions WHERE sess LIKE ?', `%"userId":${req.staff.id},%`],
    ['DELETE FROM users WHERE id=?', req.staff.id],
  ]);
  await audit(req, 'user.delete', req.staff.email);
  flash(req, 'success', `${req.staff.name} and all their records were deleted.`);
  res.redirect('/admin/staff');
});

router.post('/staff/:id/entitlements', manage, loadStaff, async (req, res) => {
  const year = Number(req.body.year);
  if (!(year >= 2000 && year <= 2100)) { flash(req, 'error', 'Invalid year.'); return res.redirect(`/admin/staff/${req.staff.id}`); }
  const types = await q.all('SELECT * FROM leave_types WHERE active=1');
  const stmts = [];
  types.forEach((t) => {
    const v = String(req.body[`t_${t.id}`] ?? '').trim();
    if (v === '') stmts.push(['DELETE FROM leave_entitlements WHERE user_id=? AND leave_type_id=? AND year=?', req.staff.id, t.id, year]);
    else if (/^\d{1,3}(\.5)?$/.test(v)) stmts.push(['INSERT INTO leave_entitlements (user_id, leave_type_id, year, days) VALUES (?,?,?,?) ON CONFLICT DO UPDATE SET days=excluded.days', req.staff.id, t.id, year, Number(v)]);
  });
  await q.batch(stmts);
  await audit(req, 'user.entitlements', `${req.staff.email} ${year}`);
  flash(req, 'success', `Leave entitlements for ${year} saved.`);
  res.redirect(`/admin/staff/${req.staff.id}?year=${year}`);
});

/* ------------------------------ Leave entitlements (all staff) ------------------------------ */
// Annual & Medical leave per person per year. Blank = automatic (Employment Act scale by service / type default).
async function entTypes() {
  const all = await q.all('SELECT * FROM leave_types WHERE active=1 ORDER BY sort, id');
  const al = all.find((t) => t.rule === 'annual') || all.find((t) => /annual/i.test(t.name));
  const mc = all.find((t) => t.rule === 'sick') || all.find((t) => /medical|sick/i.test(t.name));
  return [al, mc].filter(Boolean);
}
router.get('/entitlements', view, async (req, res) => {
  const year = /^\d{4}$/.test(req.query.year || '') ? Number(req.query.year) : Number(todayKL().slice(0, 4));
  const types = await entTypes();
  const staff = await q.all("SELECT * FROM users WHERE is_active=1 ORDER BY CASE role WHEN 'owner' THEN 0 WHEN 'super_admin' THEN 1 ELSE 2 END, name");
  const overrides = await q.all('SELECT * FROM leave_entitlements WHERE year=?', year);
  const usage = await usageInYear(year);
  const rows = [];
  for (const u of staff) {
    const cells = [];
    for (const t of types) {
      const ov = overrides.find((o) => o.user_id === u.id && o.leave_type_id === t.id);
      // automatic value = what applies with no override
      const auto = await entitlement({ ...u, id: -1 }, t, year);
      const uu = usage[`${u.id}:${t.id}`] || { approved: 0, pending: 0 };
      const taken = uu.approved + uu.pending;
      cells.push({ t, auto, override: ov ? ov.days : null, effective: ov ? ov.days : auto, taken });
    }
    rows.push({ u, service: serviceYears(u.join_date, year), cells });
  }
  res.render('admin/entitlements', { title: 'Leave entitlements', year, types, rows });
});
router.post('/entitlements', manage, async (req, res) => {
  const year = Number(req.body.year);
  if (!(year >= 2000 && year <= 2100)) { flash(req, 'error', 'Invalid year.'); return res.redirect('/admin/entitlements'); }
  const types = await entTypes();
  const staff = await q.all('SELECT id FROM users WHERE is_active=1');
  const stmts = []; const bad = [];
  for (const u of staff) {
    for (const t of types) {
      const key = `e_${u.id}_${t.id}`;
      if (!(key in req.body)) continue;
      const v = String(req.body[key]).trim();
      if (v === '') stmts.push(['DELETE FROM leave_entitlements WHERE user_id=? AND leave_type_id=? AND year=?', u.id, t.id, year]);
      else if (/^\d{1,3}(\.5)?$/.test(v)) stmts.push(['INSERT INTO leave_entitlements (user_id, leave_type_id, year, days) VALUES (?,?,?,?) ON CONFLICT DO UPDATE SET days=excluded.days', u.id, t.id, year, Number(v)]);
      else bad.push(v);
    }
  }
  await q.batch(stmts);
  await audit(req, 'entitlements.bulk', `${year}: ${stmts.length} values`);
  flash(req, bad.length ? 'error' : 'success', bad.length ? `Saved, but ignored invalid values: ${bad.slice(0, 5).join(', ')}. Use whole or half days (e.g. 14 or 14.5).` : `Annual & Medical leave entitlements for ${year} saved.`);
  res.redirect(`/admin/entitlements?year=${year}`);
});

/* ------------------------------ Approvers ------------------------------ */
// The owner picks, per person, who may approve their leave and their claims (besides the owner).
router.get('/approvers', view, async (req, res) => {
  const people = await q.all(`SELECT u.id, u.name, u.email, u.role, u.position, u.leave_approver_id, u.claim_approver_id
    FROM users u WHERE u.is_active = 1 AND u.role != 'owner'
    ORDER BY CASE u.role WHEN 'super_admin' THEN 0 ELSE 1 END, u.name`);
  const candidates = await q.all("SELECT id, name, role FROM users WHERE is_active = 1 AND role != 'owner' ORDER BY name");
  res.render('admin/approvers', { title: 'Approvers', people, candidates });
});
router.post('/approvers', manage, async (req, res) => {
  const people = await q.all("SELECT id FROM users WHERE is_active = 1 AND role != 'owner'");
  const valid = new Set((await q.all("SELECT id FROM users WHERE is_active = 1 AND role != 'owner'")).map((r) => r.id));
  const pick = (v, self) => { const n = Number(v); return n && valid.has(n) && n !== self ? n : null; };
  const stmts = people.map((p) => ['UPDATE users SET leave_approver_id = ?, claim_approver_id = ? WHERE id = ?',
    pick(req.body[`leave_${p.id}`], p.id), pick(req.body[`claim_${p.id}`], p.id), p.id]);
  await q.batch(stmts);
  await audit(req, 'approvers.update', `${stmts.length} people`);
  flash(req, 'success', 'Approvers saved. New requests will go to the assigned approver and to you.');
  res.redirect('/admin/approvers');
});

/* ------------------------------ Holidays ------------------------------ */
router.get('/holidays', view, async (req, res) => {
  const year = /^\d{4}$/.test(req.query.year || '') ? req.query.year : todayKL().slice(0, 4);
  const years = (await q.all("SELECT DISTINCT substr(date,1,4) y FROM holidays ORDER BY y")).map((r) => r.y);
  if (!years.includes(year)) years.push(year);
  res.render('admin/holidays', { title: 'Public holidays', year, years: years.sort(), list: await q.all('SELECT * FROM holidays WHERE substr(date,1,4)=? ORDER BY date', year) });
});
router.post('/holidays', manage, async (req, res) => {
  const date = clean(req.body.date, 10); const name = clean(req.body.name);
  if (!isISODate(date) || !name) { flash(req, 'error', 'Enter a valid date and name.'); return res.redirect('/admin/holidays'); }
  await q.run('INSERT OR IGNORE INTO holidays (date, name) VALUES (?,?)', date, name);
  await audit(req, 'holiday.add', `${date} ${name}`);
  flash(req, 'success', 'Holiday added.');
  res.redirect(`/admin/holidays?year=${date.slice(0, 4)}`);
});
router.post('/holidays/:id/delete', manage, async (req, res) => {
  const h = /^\d+$/.test(req.params.id) && await q.get('SELECT * FROM holidays WHERE id=?', Number(req.params.id));
  if (h) { await q.run('DELETE FROM holidays WHERE id=?', h.id); await audit(req, 'holiday.delete', `${h.date} ${h.name}`); flash(req, 'success', 'Holiday removed.'); }
  res.redirect(`/admin/holidays${h ? '?year=' + h.date.slice(0, 4) : ''}`);
});

/* ------------------------------ Settings ------------------------------ */
router.get('/settings', view, async (req, res) => {
  const cal = await calendarSettings();
  const calUsers = await q.all("SELECT id, name, email, role, cal_guest FROM users WHERE is_active=1 ORDER BY CASE role WHEN 'owner' THEN 0 WHEN 'super_admin' THEN 1 ELSE 2 END, name");
  res.render('admin/settings', { title: 'Settings', leaveTypes: await q.all('SELECT * FROM leave_types ORDER BY sort, id'), claimTypes: await q.all('SELECT * FROM claim_types ORDER BY sort, id'), smtpOn, config, cal, calUsers, calFrom: fromAddress() });
});
// Calendar invites for approved leave: on/off and the guest list.
router.post('/settings/calendar', manage, async (req, res) => {
  const ids = new Set([].concat(req.body.guest || []).map(Number));
  const users = await q.all('SELECT id FROM users');
  await q.batch(users.map((u) => ['UPDATE users SET cal_guest=? WHERE id=?', ids.has(u.id) ? 1 : 0, u.id]));
  await setSetting('cal_invites', req.body.enabled ? '1' : '0');
  await setSetting('cal_include_applicant', req.body.include_applicant ? '1' : '0');
  await audit(req, 'settings.calendar', `${req.body.enabled ? 'on' : 'off'} · ${ids.size} guest(s)`);
  flash(req, 'success', req.body.enabled ? `Calendar invites are on for ${ids.size} guest(s).` : 'Calendar invites are off.');
  res.redirect('/admin/settings#calendar');
});
router.post('/settings/leave-types', manage, async (req, res) => {
  const ids = (await q.all('SELECT id FROM leave_types')).map((r) => r.id);
  const stmts = ids.map((id) => {
    const days = String(req.body[`days_${id}`] ?? '').trim();
    const color = /^#[0-9a-fA-F]{6}$/.test(req.body[`color_${id}`] || '') ? req.body[`color_${id}`] : null;
    return ['UPDATE leave_types SET default_days=?, active=?, requires_doc=?, color=COALESCE(?, color) WHERE id=?', days === '' ? null : Math.max(0, Number(days) || 0), req.body[`active_${id}`] ? 1 : 0, req.body[`doc_${id}`] ? 1 : 0, color, id];
  });
  const nn = clean(req.body.new_name, 60);
  if (nn) stmts.push(['INSERT OR IGNORE INTO leave_types (name, default_days, color, sort) VALUES (?,?,?,99)', nn, req.body.new_days === '' ? null : Number(req.body.new_days) || 0, /^#[0-9a-fA-F]{6}$/.test(req.body.new_color || '') ? req.body.new_color : '#0866D7']);
  await q.batch(stmts);
  await audit(req, 'settings.leave_types');
  flash(req, 'success', 'Leave types saved.');
  res.redirect('/admin/settings');
});
router.post('/settings/claim-types', manage, async (req, res) => {
  const ids = (await q.all('SELECT id FROM claim_types')).map((r) => r.id);
  // New order comes from the list as rearranged on screen (hidden "order" inputs, top to bottom).
  const order = [].concat(req.body.order || []).map(Number).filter((id) => ids.includes(id));
  ids.forEach((id) => { if (!order.includes(id)) order.push(id); });
  const stmts = order.map((id, i) => ['UPDATE claim_types SET active=?, sort=? WHERE id=?', req.body[`active_${id}`] ? 1 : 0, i, id]);
  const nn = clean(req.body.new_name, 60);
  if (nn) stmts.push(['INSERT OR IGNORE INTO claim_types (name, sort) VALUES (?,?)', nn, order.length]);
  await q.batch(stmts);
  await audit(req, 'settings.claim_types');
  flash(req, 'success', 'Claim types saved.');
  res.redirect('/admin/settings');
});

/* ------------------------------ Audit log ------------------------------ */
router.get('/audit', view, async (req, res) => {
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const rows = await q.all('SELECT * FROM audit_log ORDER BY id DESC LIMIT 101 OFFSET ?', (page - 1) * 100);
  res.render('admin/audit', { title: 'Audit log', rows: rows.slice(0, 100), page, more: rows.length > 100 });
});

module.exports = router;
