'use strict';
const express = require('express');
const { q } = require('../db');
const { can, canApprove, requirePerm, audit } = require('../security');
const { notifyApprovers, notifyUser, inApp } = require('../notify');
const { todayKL, isISODate, workingDays, balances, fmtDate, csvCell } = require('../utils');

const router = express.Router();
const flash = (req, type, msg) => { req.session.flash = { type, msg }; };

const BASE = `SELECT l.*, u.name user_name, u.email user_email, t.name type_name, t.color, d.name decider_name, ap.name approver_name
  FROM leaves l JOIN users u ON u.id=l.user_id JOIN leave_types t ON t.id=l.leave_type_id LEFT JOIN users d ON d.id=l.decided_by
  LEFT JOIN users ap ON ap.id = u.leave_approver_id AND ap.is_active = 1 AND ap.id != u.id`;

function listQuery(req) {
  // scope: 'all' (owner & super admin, default), 'team' (people I'm assigned to approve), 'mine'
  const scope = req.query.scope === 'team' ? 'team' : (can(req.user, 'viewAll') && req.query.scope !== 'mine') ? 'all' : 'mine';
  const all = scope === 'all';
  const where = []; const params = [];
  if (scope === 'mine') { where.push('l.user_id = ?'); params.push(req.user.id); }
  else if (scope === 'team') { where.push('l.user_id IN (SELECT id FROM users WHERE leave_approver_id = ?) AND l.user_id != ?'); params.push(req.user.id, req.user.id); }
  if (scope !== 'mine' && req.query.user && /^\d+$/.test(req.query.user)) { where.push('l.user_id = ?'); params.push(Number(req.query.user)); }
  if (['pending', 'approved', 'rejected', 'cancelled'].includes(req.query.status)) { where.push('l.status = ?'); params.push(req.query.status); }
  if (/^\d{4}$/.test(req.query.year || '')) { where.push('substr(l.start_date,1,4) = ?'); params.push(req.query.year); }
  return { all, scope, sql: `${BASE} ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY (l.status='pending') DESC, l.start_date DESC LIMIT 500`, params };
}

router.get('/', async (req, res) => {
  const { all, scope, sql, params } = listQuery(req);
  res.render('leaves/index', {
    title: 'Leave', leaves: await q.all(sql, ...params), all, scope, filters: req.query,
    users: can(req.user, 'viewAll') ? await q.all('SELECT id, name FROM users ORDER BY name') : [],
    balances: await balances(req.user, Number(todayKL().slice(0, 4))),
  });
});

router.get('/export.csv', requirePerm('viewAll'), async (req, res) => {
  req.query.scope = 'all';
  const { sql, params } = listQuery(req);
  const rows = await q.all(sql, ...params);
  const head = ['ID', 'Staff', 'Email', 'Type', 'Start', 'End', 'Half day', 'Days', 'Status', 'Reason', 'Decided by', 'Decision note', 'Applied at'];
  const body = rows.map((r) => [r.id, r.user_name, r.user_email, r.type_name, r.start_date, r.end_date, r.half_day || '', r.days, r.status, r.reason, r.decider_name || '', r.decision_note, r.created_at].map(csvCell).join(','));
  await audit(req, 'leave.export', `${rows.length} rows`);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="naya-leaves-${todayKL()}.csv"`);
  res.send('﻿' + [head.map(csvCell).join(','), ...body].join('\r\n'));
});

router.get('/days', async (req, res) => {
  const { start, end, half } = req.query;
  if (!isISODate(start) || !isISODate(end) || end < start) return res.json({ days: 0 });
  res.json({ days: await workingDays(start, end, half === 'AM' || half === 'PM') });
});

router.get('/new', async (req, res) => {
  res.render('leaves/new', { title: 'Apply for leave', types: await q.all('SELECT * FROM leave_types WHERE active=1 ORDER BY sort, id'), errors: [], form: {}, balances: await balances(req.user, Number(todayKL().slice(0, 4))) });
});

router.post('/', async (req, res) => {
  const u = req.user;
  const form = {
    leave_type_id: Number(req.body.leave_type_id), start_date: String(req.body.start_date || ''), end_date: String(req.body.end_date || req.body.start_date || ''),
    half_day: ['AM', 'PM'].includes(req.body.half_day) ? req.body.half_day : null, reason: String(req.body.reason || '').trim().slice(0, 1000),
  };
  const errors = [];
  const type = await q.get('SELECT * FROM leave_types WHERE id=? AND active=1', form.leave_type_id);
  if (!type) errors.push('Please choose a leave type.');
  if (!isISODate(form.start_date) || !isISODate(form.end_date)) errors.push('Please enter valid dates.');
  else if (form.end_date < form.start_date) errors.push('End date cannot be before start date.');
  else if ((Date.parse(form.end_date) - Date.parse(form.start_date)) / 864e5 > 120) errors.push('A single request can cover at most 120 calendar days.');
  if (form.reason.length < 3) errors.push('Please give a reason for your leave.');
  if (form.half_day && form.start_date !== form.end_date) errors.push('Half-day leave must start and end on the same day.');
  let days = 0;
  if (!errors.length) {
    days = await workingDays(form.start_date, form.end_date, !!form.half_day);
    if (days <= 0) errors.push('The selected dates are all weekends or public holidays — no leave needed.');
    const clash = await q.get(`SELECT id FROM leaves WHERE user_id=? AND status IN ('pending','approved') AND start_date <= ? AND end_date >= ?`, u.id, form.end_date, form.start_date);
    if (clash) errors.push('You already have a leave request overlapping these dates.');
    const bal = (await balances(u, Number(form.start_date.slice(0, 4)))).find((b) => b.type.id === type.id);
    if (bal && bal.remaining !== null && days > bal.remaining) errors.push(`Not enough ${type.name} balance: requesting ${days} day(s), ${bal.remaining} remaining (incl. pending).`);
  }
  if (errors.length) {
    return res.status(400).render('leaves/new', { title: 'Apply for leave', types: await q.all('SELECT * FROM leave_types WHERE active=1 ORDER BY sort, id'), errors, form, balances: await balances(u, Number(todayKL().slice(0, 4))) });
  }
  const r = await q.run('INSERT INTO leaves (user_id, leave_type_id, start_date, end_date, half_day, days, reason) VALUES (?,?,?,?,?,?,?)',
    u.id, type.id, form.start_date, form.end_date, form.half_day, days, form.reason);
  const id = Number(r.lastInsertRowid);
  await audit(req, 'leave.create', `#${id} ${type.name} ${form.start_date}..${form.end_date} (${days}d)`);
  const when = form.start_date === form.end_date ? fmtDate(form.start_date) + (form.half_day ? ` (${form.half_day})` : '') : `${fmtDate(form.start_date)} – ${fmtDate(form.end_date)}`;
  await notifyApprovers({
    applicantId: u.id, kind: 'leave',
    title: `${u.name} applied for ${type.name}`, body: `${when} · ${days} day(s)`, link: `/leaves/${id}`,
    subject: `[Naya HR] Leave request from ${u.name}`,
    email: { heading: 'New leave request', intro: `${u.name} has applied for leave and is waiting for your approval.`, rows: [['Staff', u.name], ['Type', type.name], ['Dates', when], ['Working days', String(days)], ['Reason', form.reason || '—']] },
  });
  flash(req, 'success', 'Leave request submitted. You will be notified once it is reviewed.');
  res.redirect(`/leaves/${id}`);
});

async function loadLeave(req, res, next) {
  if (!/^\d+$/.test(req.params.id)) return next('route');
  const l = await q.get(`${BASE} WHERE l.id = ?`, Number(req.params.id));
  const canDecide = l ? await canApprove(req.user, l.user_id, 'leave') : false;
  if (!l || (l.user_id !== req.user.id && !can(req.user, 'viewAll') && !canDecide)) { const e = new Error('Leave request not found.'); e.status = 404; return next(e); }
  l.canDecide = canDecide;
  req.leave = l; next();
}

router.get('/:id', loadLeave, async (req, res) => res.render('leaves/show', { title: 'Leave request', l: req.leave }));

router.post('/:id/cancel', loadLeave, async (req, res) => {
  const l = req.leave;
  if (l.user_id !== req.user.id || l.status !== 'pending') { flash(req, 'error', 'Only your own pending requests can be cancelled.'); return res.redirect(`/leaves/${l.id}`); }
  await q.run("UPDATE leaves SET status='cancelled' WHERE id=?", l.id);
  await audit(req, 'leave.cancel', `#${l.id}`);
  flash(req, 'success', 'Leave request cancelled.');
  res.redirect('/leaves');
});

function decide(status) {
  return async (req, res) => {
    const l = req.leave;
    if (l.status !== 'pending') { flash(req, 'error', 'This request has already been processed.'); return res.redirect(`/leaves/${l.id}`); }
    const note = String(req.body.note || '').trim().slice(0, 500);
    if (status === 'rejected' && !note) { flash(req, 'error', 'Please give a reason when rejecting.'); return res.redirect(`/leaves/${l.id}`); }
    await q.run("UPDATE leaves SET status=?, decided_by=?, decided_at=datetime('now'), decision_note=? WHERE id=? AND status='pending'", status, req.user.id, note, l.id);
    await audit(req, `leave.${status}`, `#${l.id} for ${l.user_email}`);
    const word = status === 'approved' ? 'approved' : 'rejected';
    const when = l.start_date === l.end_date ? fmtDate(l.start_date) : `${fmtDate(l.start_date)} – ${fmtDate(l.end_date)}`;
    await notifyUser({ id: l.user_id, email: l.user_email }, {
      title: `Your ${l.type_name} was ${word}`, body: `${when}${note ? ' · ' + note : ''}`, link: `/leaves/${l.id}`,
      subject: `[Naya HR] Leave ${word}: ${when}`,
      email: { heading: `Leave ${word}`, intro: `Hi ${l.user_name}, your leave request has been ${word} by ${req.user.name}.`, rows: [['Type', l.type_name], ['Dates', when], ['Working days', String(l.days)], ['Note', note || '—']] },
    });
    if (req.user.role !== 'owner') {
      const owners = await q.all("SELECT id FROM users WHERE role='owner' AND is_active=1");
      await Promise.all(owners.map((o) => inApp(o.id, `${req.user.name} ${word} ${l.user_name}'s ${l.type_name}`, `${when}${note ? ' · ' + note : ''}`, `/leaves/${l.id}`)));
    }
    flash(req, 'success', `Leave ${word}. ${l.user_name} has been notified.`);
    res.redirect(req.body.back === 'dashboard' ? '/' : `/leaves/${l.id}`);
  };
}
const mayDecide = (req, res, next) => { if (req.leave.canDecide) return next(); const e = new Error('You are not assigned to approve this request.'); e.status = 403; next(e); };
router.post('/:id/approve', loadLeave, mayDecide, decide('approved'));
router.post('/:id/reject', loadLeave, mayDecide, decide('rejected'));

router.post('/:id/revoke', requirePerm('manage'), loadLeave, async (req, res) => {
  const l = req.leave;
  if (l.status !== 'approved') { flash(req, 'error', 'Only approved leave can be revoked.'); return res.redirect(`/leaves/${l.id}`); }
  const note = String(req.body.note || '').trim().slice(0, 500) || 'Revoked by system owner';
  await q.run("UPDATE leaves SET status='cancelled', decided_by=?, decided_at=datetime('now'), decision_note=? WHERE id=?", req.user.id, note, l.id);
  await audit(req, 'leave.revoke', `#${l.id}`);
  await notifyUser({ id: l.user_id, email: l.user_email }, {
    title: `Your approved ${l.type_name} was cancelled`, body: note, link: `/leaves/${l.id}`, subject: '[Naya HR] Approved leave cancelled',
    email: { heading: 'Leave cancelled', intro: `Hi ${l.user_name}, your approved leave has been cancelled by ${req.user.name}.`, rows: [['Type', l.type_name], ['Dates', `${fmtDate(l.start_date)} – ${fmtDate(l.end_date)}`], ['Note', note]] },
  });
  flash(req, 'success', 'Leave revoked and staff notified.');
  res.redirect(`/leaves/${l.id}`);
});

router.post('/:id/delete', requirePerm('manage'), loadLeave, async (req, res) => {
  await q.run('DELETE FROM leaves WHERE id=?', req.leave.id);
  await audit(req, 'leave.delete', `#${req.leave.id} of ${req.leave.user_email}`);
  flash(req, 'success', 'Leave record deleted.');
  res.redirect('/leaves');
});

module.exports = router;
