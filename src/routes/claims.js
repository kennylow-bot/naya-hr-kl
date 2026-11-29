'use strict';
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const multer = require('multer');
const config = require('../config');
const { q } = require('../db');
const { can, canApprove, requirePerm, audit, csrfCheck } = require('../security');
const { notifyApprovers, notifyUser, inApp } = require('../notify');
const { todayKL, isISODate, money, fmtDate, csvCell, klStamp } = require('../utils');

const router = express.Router();
const flash = (req, type, msg) => { req.session.flash = { type, msg }; };
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: config.maxUploadMb * 1024 * 1024, files: 1, fields: 20 } });

// Identify file type from its first bytes, never trust the browser-supplied mime type.
function sniff(buf) {
  if (buf.length < 12) return null;
  if (buf.subarray(0, 4).toString() === '%PDF') return { mime: 'application/pdf', ext: '.pdf' };
  if (buf[0] === 0x89 && buf.subarray(1, 4).toString() === 'PNG') return { mime: 'image/png', ext: '.png' };
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { mime: 'image/jpeg', ext: '.jpg' };
  if (buf.subarray(0, 4).toString() === 'RIFF' && buf.subarray(8, 12).toString() === 'WEBP') return { mime: 'image/webp', ext: '.webp' };
  return null;
}

const BASE = `SELECT c.*, u.name user_name, u.email user_email, t.name type_name, d.name decider_name, ap.name approver_name
  FROM claims c JOIN users u ON u.id=c.user_id JOIN claim_types t ON t.id=c.claim_type_id LEFT JOIN users d ON d.id=c.decided_by
  LEFT JOIN users ap ON ap.id = u.claim_approver_id AND ap.is_active = 1 AND ap.id != u.id`;

function listQuery(req) {
  // scope: 'all' (owner & super admin, default), 'team' (people I'm assigned to approve), 'mine'
  const scope = req.query.scope === 'team' ? 'team' : (can(req.user, 'viewAll') && req.query.scope !== 'mine') ? 'all' : 'mine';
  const all = scope === 'all';
  const where = []; const params = [];
  if (scope === 'mine') { where.push('c.user_id = ?'); params.push(req.user.id); }
  else if (scope === 'team') { where.push('c.user_id IN (SELECT id FROM users WHERE claim_approver_id = ?) AND c.user_id != ?'); params.push(req.user.id, req.user.id); }
  if (scope !== 'mine' && req.query.user && /^\d+$/.test(req.query.user)) { where.push('c.user_id = ?'); params.push(Number(req.query.user)); }
  if (['pending', 'approved', 'rejected', 'paid', 'cancelled'].includes(req.query.status)) { where.push('c.status = ?'); params.push(req.query.status); }
  if (/^\d{4}-\d{2}$/.test(req.query.month || '')) { where.push('substr(c.expense_date,1,7) = ?'); params.push(req.query.month); }
  return { all, scope, sql: `${BASE} ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY (c.status='pending') DESC, c.created_at DESC LIMIT 500`, params };
}

router.get('/', async (req, res) => {
  const { all, scope, sql, params } = listQuery(req);
  const claims = await q.all(sql, ...params);
  const totals = { pending: 0, approved: 0, paid: 0 };
  claims.forEach((c) => { if (totals[c.status] !== undefined) totals[c.status] += c.amount_cents; });
  res.render('claims/index', { title: 'Claims', claims, all, scope, totals, filters: req.query, users: can(req.user, 'viewAll') ? await q.all('SELECT id, name FROM users ORDER BY name') : [] });
});

router.get('/export.csv', requirePerm('viewAll'), async (req, res) => {
  req.query.scope = 'all';
  const { sql, params } = listQuery(req);
  const rows = await q.all(sql, ...params);
  const head = ['ID', 'Staff', 'Email', 'Type', 'Expense date', 'Amount (MYR)', 'Description', 'Status', 'Decided by', 'Decision note', 'Paid at (KL)', 'Submitted at (KL)'];
  const body = rows.map((r) => [r.id, r.user_name, r.user_email, r.type_name, r.expense_date, (r.amount_cents / 100).toFixed(2), r.description, r.status, r.decider_name || '', r.decision_note, klStamp(r.paid_at), klStamp(r.created_at)].map(csvCell).join(','));
  await audit(req, 'claim.export', `${rows.length} rows`);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="naya-claims-${todayKL()}.csv"`);
  res.send('﻿' + [head.map(csvCell).join(','), ...body].join('\r\n'));
});

router.get('/new', async (req, res) => {
  res.render('claims/new', { title: 'Submit a claim', types: await q.all('SELECT * FROM claim_types WHERE active=1 ORDER BY sort, id'), errors: [], form: {}, today: todayKL() });
});

router.post('/', upload.single('receipt'), csrfCheck, async (req, res) => {
  const u = req.user;
  const form = {
    claim_type_id: Number(req.body.claim_type_id), expense_date: String(req.body.expense_date || ''),
    amount: String(req.body.amount || '').replace(/[,\s]/g, ''), description: String(req.body.description || '').trim().slice(0, 1000),
  };
  const errors = [];
  const type = await q.get('SELECT * FROM claim_types WHERE id=? AND active=1', form.claim_type_id);
  if (!type) errors.push('Please choose a claim type.');
  if (!isISODate(form.expense_date)) errors.push('Please enter a valid expense date.');
  else if (form.expense_date > todayKL()) errors.push('Expense date cannot be in the future.');
  if (!/^\d{1,7}(\.\d{1,2})?$/.test(form.amount) || Number(form.amount) <= 0) errors.push('Please enter a valid amount in RM (e.g. 45.90).');
  if (!form.description) errors.push('Please describe what the claim is for.');
  let file = null;
  if (!req.file) errors.push('Please attach a receipt (PDF, JPG, PNG or WEBP).');
  else { file = sniff(req.file.buffer); if (!file) errors.push('Receipt must be a PDF, JPG, PNG or WEBP file.'); }
  if (errors.length) {
    return res.status(400).render('claims/new', { title: 'Submit a claim', types: await q.all('SELECT * FROM claim_types WHERE active=1 ORDER BY sort, id'), errors, form, today: todayKL() });
  }
  const stored = crypto.randomBytes(16).toString('hex') + file.ext;
  const cents = Math.round(Number(form.amount) * 100);
  const origName = path.basename(req.file.originalname || 'receipt').replace(/[^\w.\- ]+/g, '_').slice(0, 120);
  const r = await q.run('INSERT INTO claims (user_id, claim_type_id, expense_date, amount_cents, description, receipt_file, receipt_name, receipt_mime) VALUES (?,?,?,?,?,?,?,?)',
    u.id, type.id, form.expense_date, cents, form.description, stored, origName, file.mime);
  const id = Number(r.lastInsertRowid);
  await q.run('INSERT INTO receipts (claim_id, data) VALUES (?,?)', id, req.file.buffer);
  await audit(req, 'claim.create', `#${id} ${type.name} ${money(cents)}`);
  await notifyApprovers({
    applicantId: u.id, kind: 'claim',
    title: `${u.name} submitted a ${type.name} claim`, body: `${money(cents)} · ${fmtDate(form.expense_date)}`, link: `/claims/${id}`,
    subject: `[Naya HR] Claim from ${u.name}: ${money(cents)}`,
    email: { heading: 'New expense claim', intro: `${u.name} has submitted a claim that needs your approval.`, rows: [['Staff', u.name], ['Type', type.name], ['Amount', money(cents)], ['Expense date', fmtDate(form.expense_date)], ['Description', form.description]] },
  });
  flash(req, 'success', 'Claim submitted. You will be notified once it is reviewed.');
  res.redirect(`/claims/${id}`);
});

async function loadClaim(req, res, next) {
  if (!/^\d+$/.test(req.params.id)) return next('route');
  const c = await q.get(`${BASE} WHERE c.id = ?`, Number(req.params.id));
  const canDecide = c ? await canApprove(req.user, c.user_id, 'claim') : false;
  if (!c || (c.user_id !== req.user.id && !can(req.user, 'viewAll') && !canDecide)) { const e = new Error('Claim not found.'); e.status = 404; return next(e); }
  c.canDecide = canDecide;
  req.claim = c; next();
}

router.get('/:id', loadClaim, async (req, res) => res.render('claims/show', { title: 'Claim', c: req.claim }));

router.get('/:id/receipt', loadClaim, async (req, res, next) => {
  const c = req.claim;
  const r = c.receipt_file && await q.get('SELECT data FROM receipts WHERE claim_id = ?', c.id);
  if (!r || !r.data) return next();
  res.setHeader('Content-Type', c.receipt_mime);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox");
  res.setHeader('Content-Disposition', `${req.query.download ? 'attachment' : 'inline'}; filename="${(c.receipt_name || 'receipt').replace(/["\r\n]/g, '')}"`);
  res.send(Buffer.from(r.data));
});

router.post('/:id/cancel', loadClaim, async (req, res) => {
  const c = req.claim;
  if (c.user_id !== req.user.id || c.status !== 'pending') { flash(req, 'error', 'Only your own pending claims can be cancelled.'); return res.redirect(`/claims/${c.id}`); }
  await q.run("UPDATE claims SET status='cancelled' WHERE id=?", c.id);
  await audit(req, 'claim.cancel', `#${c.id}`);
  flash(req, 'success', 'Claim cancelled.');
  res.redirect('/claims');
});

async function tell(c, req, word, note) {
  await notifyUser({ id: c.user_id, email: c.user_email }, {
    title: `Your ${c.type_name} claim (${money(c.amount_cents)}) was ${word}`, body: note || '', link: `/claims/${c.id}`,
    subject: `[Naya HR] Claim ${word}: ${money(c.amount_cents)}`,
    email: { heading: `Claim ${word}`, intro: `Hi ${c.user_name}, your expense claim has been ${word} by ${req.user.name}.`, rows: [['Type', c.type_name], ['Amount', money(c.amount_cents)], ['Expense date', fmtDate(c.expense_date)], ['Note', note || '—']] },
  });
}

function decide(status) {
  return async (req, res) => {
    const c = req.claim;
    if (c.status !== 'pending') { flash(req, 'error', 'This claim has already been processed.'); return res.redirect(`/claims/${c.id}`); }
    const note = String(req.body.note || '').trim().slice(0, 500);
    if (status === 'rejected' && !note) { flash(req, 'error', 'Please give a reason when rejecting.'); return res.redirect(`/claims/${c.id}`); }
    await q.run("UPDATE claims SET status=?, decided_by=?, decided_at=datetime('now'), decision_note=? WHERE id=? AND status='pending'", status, req.user.id, note, c.id);
    await audit(req, `claim.${status}`, `#${c.id} ${money(c.amount_cents)} for ${c.user_email}`);
    await tell(c, req, status, note);
    if (req.user.role !== 'owner') {
      const owners = await q.all("SELECT id FROM users WHERE role='owner' AND is_active=1");
      await Promise.all(owners.map((o) => inApp(o.id, `${req.user.name} ${status} ${c.user_name}'s ${c.type_name} claim (${money(c.amount_cents)})`, note || '', `/claims/${c.id}`)));
    }
    flash(req, 'success', `Claim ${status}. ${c.user_name} has been notified.`);
    res.redirect(req.body.back === 'dashboard' ? '/' : `/claims/${c.id}`);
  };
}
const mayDecide = (req, res, next) => { if (req.claim.canDecide) return next(); const e = new Error('You are not assigned to approve this request.'); e.status = 403; next(e); };
router.post('/:id/approve', loadClaim, mayDecide, decide('approved'));
router.post('/:id/reject', loadClaim, mayDecide, decide('rejected'));

router.post('/:id/paid', requirePerm('manage'), loadClaim, async (req, res) => {
  const c = req.claim;
  if (c.status !== 'approved') { flash(req, 'error', 'Only approved claims can be marked as paid.'); return res.redirect(`/claims/${c.id}`); }
  await q.run("UPDATE claims SET status='paid', paid_at=datetime('now') WHERE id=?", c.id);
  await audit(req, 'claim.paid', `#${c.id}`);
  await tell(c, req, 'paid', 'Reimbursement has been processed.');
  flash(req, 'success', 'Claim marked as paid.');
  res.redirect(`/claims/${c.id}`);
});

router.post('/:id/delete', requirePerm('manage'), loadClaim, async (req, res) => {
  const c = req.claim;
  await q.batch([['DELETE FROM receipts WHERE claim_id=?', c.id], ['DELETE FROM claims WHERE id=?', c.id]]);
  await audit(req, 'claim.delete', `#${c.id} of ${c.user_email}`);
  flash(req, 'success', 'Claim deleted.');
  res.redirect('/claims');
});

module.exports = router;
