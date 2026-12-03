'use strict';
const express = require('express');
const multer = require('multer');
const config = require('../config');
const { q } = require('../db');
const { can, canApprove, requirePerm, audit, csrfCheck } = require('../security');
const { notifyApprovers, notifyUser, inApp, notifyEveryone } = require('../notify');
const { sendLeaveInvite, cancelLeaveInvite } = require('../calendar-invite');
const { todayKL, isISODate, workingDays, balances, splitByYear, fmtDate, csvCell, klStamp, advanceSplit, annualEarned } = require('../utils');

const router = express.Router();
const flash = (req, type, msg) => { req.session.flash = { type, msg }; };

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: config.maxUploadMb * 1024 * 1024, files: 1, fields: 20 } });
// Supporting documents (e.g. MC): identified from the file's bytes, never the browser's label.
function sniffDoc(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf.subarray(0, 4).toString() === '%PDF') return { mime: 'application/pdf', ext: 'pdf' };
  if (buf[0] === 0x89 && buf.subarray(1, 4).toString() === 'PNG') return { mime: 'image/png', ext: 'png' };
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  if (buf.subarray(0, 4).toString() === 'RIFF' && buf.subarray(8, 12).toString() === 'WEBP') return { mime: 'image/webp', ext: 'webp' };
  return null;
}
const docName = (n, ext) => `${(String(n || 'document').replace(/\.[^.]+$/, '').replace(/[^\w.\- ]+/g, '_').trim().slice(0, 100) || 'document')}.${ext}`;

const BASE = `SELECT l.*, (SELECT filename FROM leave_attachments a WHERE a.leave_id = l.id) doc_name, t.requires_doc, u.name user_name, u.email user_email, t.name type_name, t.color, d.name decider_name, ap.name approver_name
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
  if (/^\d{4}$/.test(req.query.year || '')) { where.push('l.start_date <= ? AND l.end_date >= ?'); params.push(`${req.query.year}-12-31`, `${req.query.year}-01-01`); }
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
  const head = ['ID', 'Staff', 'Email', 'Type', 'Start', 'End', 'Half day', 'Days', 'Status', 'Reason', 'Decided by', 'Decision note', 'Applied at (KL)'];
  const body = rows.map((r) => [r.id, r.user_name, r.user_email, r.type_name, r.start_date, r.end_date, r.half_day || '', r.days, r.status, r.reason, r.decider_name || '', r.decision_note, klStamp(r.created_at)].map(csvCell).join(','));
  await audit(req, 'leave.export', `${rows.length} rows`);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="naya-leaves-${todayKL()}.csv"`);
  res.send('﻿' + [head.map(csvCell).join(','), ...body].join('\r\n'));
});

router.get('/days', async (req, res) => {
  const { start, end, half } = req.query;
  if (!isISODate(start) || !isISODate(end) || end < start) return res.json({ days: 0 });
  const halfDay = half === 'AM' || half === 'PM';
  const days = await workingDays(start, end, halfDay);
  const type = /^\d+$/.test(String(req.query.type || '')) ? await q.get('SELECT * FROM leave_types WHERE id=?', Number(req.query.type)) : null;
  let advance = 0;
  if (type && type.rule === 'annual') {
    const y = Number(start.slice(0, 4));
    const d = (await splitByYear(start, end, halfDay))[y] || 0;
    const bal = (await balances(req.user, y)).find((b) => b.type.id === type.id);
    // When editing a draft, its own (still pending) days must not count against it.
    const ex = /^\d+$/.test(String(req.query.exclude || '')) && await q.get("SELECT * FROM leaves WHERE id=? AND user_id=? AND status='pending'", Number(req.query.exclude), req.user.id);
    const back = ex && ex.leave_type_id === type.id ? ((await splitByYear(ex.start_date, ex.end_date, !!ex.half_day))[y] || 0) : 0;
    if (bal && bal.entitled !== null) advance = (await advanceSplit(req.user, type, start, d, bal.used + bal.pending - back)).advance;
  }
  res.json({ days, advance });
});

async function withEarned(user, bals) {
  for (const b of bals) b.earned = await annualEarned(user, b.type, todayKL());
  return bals;
}
router.get('/new', (req, res) => renderForm(res, req.user, [], {}, null));

const formTypes = () => q.all('SELECT * FROM leave_types WHERE active=1 ORDER BY sort, id');
const renderForm = async (res, u, errors, form, editing) => res.status(errors.length ? 400 : 200).render('leaves/new', {
  title: editing ? 'Edit leave request' : 'Apply for leave', types: await formTypes(), errors, form, editing: editing || null,
  balances: await withEarned(u, await balances(u, Number(todayKL().slice(0, 4)))),
});

// Shared by "apply" (existing = null) and "resubmit after editing a draft" (existing = the leave row).
async function submitLeave(req, res, existing) {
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
  let doc = null;
  if (req.file && req.file.size) {
    doc = sniffDoc(req.file.buffer);
    if (!doc) errors.push('The supporting document must be a PDF, JPG, PNG or WEBP file.');
  } else if (type && type.requires_doc && !(existing && existing.doc_name)) {
    errors.push(`Please attach your medical certificate (MC) or supporting document for ${type.name}.`);
  }
  let days = 0; let advance = 0;
  if (!errors.length) {
    days = await workingDays(form.start_date, form.end_date, !!form.half_day);
    if (days <= 0) errors.push('The selected dates are all weekends or public holidays — no leave needed.');
    const clash = await q.get(`SELECT id FROM leaves WHERE user_id=? AND status IN ('pending','approved') AND start_date <= ? AND end_date >= ? AND id != ?`, u.id, form.end_date, form.start_date, existing ? existing.id : 0);
    if (clash) errors.push('You already have a leave request overlapping these dates.');
    // The request being edited is still counted as pending, so give its own days back before checking.
    const own = existing && existing.leave_type_id === type.id ? await splitByYear(existing.start_date, existing.end_date, !!existing.half_day) : {};
    // Check the balance of each year the leave touches (leave can cross New Year).
    const perYear = await splitByYear(form.start_date, form.end_date, !!form.half_day);
    for (const [y, d] of Object.entries(perYear)) {
      const bal = (await balances(u, Number(y))).find((b) => b.type.id === type.id);
      const back = own[y] || 0;
      if (bal && bal.remaining !== null && d > bal.remaining + back) {
        errors.push(`Not enough ${type.name} balance for ${y}: requesting ${d} day(s), ${bal.remaining + back} remaining (incl. pending).`);
      } else if (bal && Number(y) === Number(form.start_date.slice(0, 4))) {
        advance = (await advanceSplit(u, type, form.start_date, d, bal.used + bal.pending - back)).advance;
      }
    }
  }
  if (errors.length) return renderForm(res, u, errors, form, existing);
  let id;
  if (existing) {
    const r = await q.run(`UPDATE leaves SET leave_type_id=?, start_date=?, end_date=?, half_day=?, days=?, reason=?, advance_days=?,
        editing=0, editing_since=NULL, edit_count=edit_count+1, resubmitted_at=datetime('now') WHERE id=? AND status='pending' AND editing=1`,
    type.id, form.start_date, form.end_date, form.half_day, days, form.reason, advance, existing.id);
    if (!r.changes) { flash(req, 'error', 'This request is no longer being edited.'); return res.redirect(`/leaves/${existing.id}`); }
    id = existing.id;
    if (doc) {
      await q.run(`INSERT INTO leave_attachments (leave_id, filename, mime, size, data) VALUES (?,?,?,?,?)
        ON CONFLICT(leave_id) DO UPDATE SET filename=excluded.filename, mime=excluded.mime, size=excluded.size, data=excluded.data, uploaded_at=datetime('now')`,
      id, docName(req.file.originalname, doc.ext), doc.mime, req.file.size, req.file.buffer);
    }
  } else {
    const r = await q.run('INSERT INTO leaves (user_id, leave_type_id, start_date, end_date, half_day, days, reason, advance_days) VALUES (?,?,?,?,?,?,?,?)',
      u.id, type.id, form.start_date, form.end_date, form.half_day, days, form.reason, advance);
    id = Number(r.lastInsertRowid);
    if (doc) await q.run('INSERT INTO leave_attachments (leave_id, filename, mime, size, data) VALUES (?,?,?,?,?)', id, docName(req.file.originalname, doc.ext), doc.mime, req.file.size, req.file.buffer);
  }
  await audit(req, existing ? 'leave.resubmit' : 'leave.create', `#${id} ${type.name} ${form.start_date}..${form.end_date} (${days}d${advance ? `, ${advance} advance` : ''})`);
  const daysText = advance ? `${days} (${days - advance} earned + ${advance} advance)` : String(days);
  const when = form.start_date === form.end_date ? fmtDate(form.start_date) + (form.half_day ? ` (${form.half_day})` : '') : `${fmtDate(form.start_date)} – ${fmtDate(form.end_date)}`;
  const hasDoc = doc || (existing && existing.doc_name);
  await notifyApprovers({
    applicantId: u.id, kind: 'leave',
    title: existing ? `${u.name} updated their ${type.name} request` : `${u.name} applied for ${type.name}`, body: `${when} · ${daysText} day(s)`, link: `/leaves/${id}`,
    subject: existing ? `[Naya HR] Leave request updated by ${u.name}` : `[Naya HR] Leave request from ${u.name}`,
    email: { heading: existing ? 'Leave request updated' : 'New leave request', intro: existing ? `${u.name} has edited their leave request and submitted it again. It is waiting for your approval.` : `${u.name} has applied for leave and is waiting for your approval.`, rows: [['Staff', u.name], ['Type', type.name], ['Dates', when], ['Working days', daysText], ...(advance ? [['Advance leave', `${advance} day(s) not yet earned. Deducted from final salary if the staff member leaves before earning them.`]] : []), ['Reason', form.reason || '—'], ['Document', hasDoc ? 'Attached (open in Naya HR)' : '—']] },
  });
  const done = existing ? 'Changes saved and submitted again.' : 'Leave request submitted.';
  flash(req, 'success', advance ? `${done} ${advance} of the ${days} day(s) are advance leave (not yet earned). If you leave the company before earning them, they will be deducted from your final salary. You will be notified once it is reviewed.` : `${done} You will be notified once it is reviewed.`);
  res.redirect(`/leaves/${id}`);
}

router.post('/', upload.single('document'), csrfCheck, (req, res) => submitLeave(req, res, null));

async function loadLeave(req, res, next) {
  if (!/^\d+$/.test(req.params.id)) return next('route');
  const l = await q.get(`${BASE} WHERE l.id = ?`, Number(req.params.id));
  const canDecide = l ? await canApprove(req.user, l.user_id, 'leave') : false;
  if (!l || (l.user_id !== req.user.id && !can(req.user, 'viewAll') && !canDecide)) { const e = new Error('Leave request not found.'); e.status = 404; return next(e); }
  l.canDecide = canDecide;
  req.leave = l; next();
}

router.get('/:id', loadLeave, async (req, res) => res.render('leaves/show', { title: 'Leave request', l: req.leave }));

// View / download the supporting document (same people who can open the request).
router.get('/:id/document', loadLeave, async (req, res, next) => {
  const a = await q.get('SELECT filename, mime, data FROM leave_attachments WHERE leave_id = ?', req.leave.id);
  if (!a) return next();
  res.setHeader('Content-Type', a.mime);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox");
  res.setHeader('Content-Disposition', `${req.query.download ? 'attachment' : 'inline'}; filename="${a.filename.replace(/["\r\n]/g, '')}"`);
  res.send(Buffer.from(a.data));
});

// Applicant adds or replaces the document while the request is still pending (e.g. MC received later).
router.post('/:id/document', loadLeave, upload.single('document'), csrfCheck, async (req, res) => {
  const l = req.leave;
  if (l.user_id !== req.user.id || l.status !== 'pending') { flash(req, 'error', 'You can only add a document to your own pending request.'); return res.redirect(`/leaves/${l.id}`); }
  const doc = req.file && req.file.size ? sniffDoc(req.file.buffer) : null;
  if (!doc) { flash(req, 'error', 'Please choose a PDF, JPG, PNG or WEBP file.'); return res.redirect(`/leaves/${l.id}`); }
  await q.run(`INSERT INTO leave_attachments (leave_id, filename, mime, size, data) VALUES (?,?,?,?,?)
    ON CONFLICT(leave_id) DO UPDATE SET filename=excluded.filename, mime=excluded.mime, size=excluded.size, data=excluded.data, uploaded_at=datetime('now')`,
  l.id, docName(req.file.originalname, doc.ext), doc.mime, req.file.size, req.file.buffer);
  await audit(req, 'leave.document', `#${l.id}`);
  flash(req, 'success', 'Document saved. Your approver can now see it.');
  res.redirect(`/leaves/${l.id}`);
});

// ---- Draft editing: the applicant pulls a pending request back, approvers are locked out until it is resubmitted.
const ownPending = (req, l) => l.user_id === req.user.id && l.status === 'pending';
router.post('/:id/draft', loadLeave, async (req, res) => {
  const l = req.leave;
  if (!ownPending(req, l)) { flash(req, 'error', 'Only your own pending requests can be edited.'); return res.redirect(`/leaves/${l.id}`); }
  if (!l.editing) {
    await q.run("UPDATE leaves SET editing=1, editing_since=datetime('now') WHERE id=? AND status='pending'", l.id);
    await audit(req, 'leave.draft', `#${l.id}`);
  }
  res.redirect(`/leaves/${l.id}/edit`);
});
router.get('/:id/edit', loadLeave, async (req, res) => {
  const l = req.leave;
  if (!ownPending(req, l) || !l.editing) { flash(req, 'error', 'Click "Edit request" on a pending request first.'); return res.redirect(`/leaves/${l.id}`); }
  renderForm(res, req.user, [], { leave_type_id: l.leave_type_id, start_date: l.start_date, end_date: l.end_date, half_day: l.half_day, reason: l.reason }, l);
});
router.post('/:id/edit', loadLeave, upload.single('document'), csrfCheck, (req, res) => {
  const l = req.leave;
  if (!ownPending(req, l) || !l.editing) { flash(req, 'error', 'This request is not being edited.'); return res.redirect(`/leaves/${l.id}`); }
  return submitLeave(req, res, l);
});
// Leave draft without changes: unlock it as it was.
router.post('/:id/unlock', loadLeave, async (req, res) => {
  const l = req.leave;
  if (ownPending(req, l) && l.editing) {
    await q.run('UPDATE leaves SET editing=0, editing_since=NULL WHERE id=?', l.id);
    await audit(req, 'leave.unlock', `#${l.id}`);
    flash(req, 'success', 'No changes made. Your request is back with your approver.');
  }
  res.redirect(`/leaves/${l.id}`);
});

router.post('/:id/cancel', loadLeave, async (req, res) => {
  const l = req.leave;
  if (l.user_id !== req.user.id || l.status !== 'pending') { flash(req, 'error', 'Only your own pending requests can be cancelled.'); return res.redirect(`/leaves/${l.id}`); }
  await q.run("UPDATE leaves SET status='cancelled', editing=0, editing_since=NULL WHERE id=?", l.id);
  await audit(req, 'leave.cancel', `#${l.id}`);
  flash(req, 'success', 'Leave request cancelled.');
  res.redirect('/leaves');
});

function decide(status) {
  return async (req, res) => {
    const l = req.leave;
    if (l.status !== 'pending') { flash(req, 'error', 'This request has already been processed.'); return res.redirect(`/leaves/${l.id}`); }
    if (l.editing) { flash(req, 'error', `${l.user_name} is editing this request right now. You can review it once it is submitted again.`); return res.redirect(`/leaves/${l.id}`); }
    const note = String(req.body.note || '').trim().slice(0, 500);
    if (status === 'rejected' && !note) { flash(req, 'error', 'Please give a reason when rejecting.'); return res.redirect(`/leaves/${l.id}`); }
    const upd = await q.run("UPDATE leaves SET status=?, decided_by=?, decided_at=datetime('now'), decision_note=? WHERE id=? AND status='pending' AND editing=0", status, req.user.id, note, l.id);
    if (!upd.changes) { flash(req, 'error', 'This request changed while you were looking at it. Please check it again.'); return res.redirect(`/leaves/${l.id}`); }
    await audit(req, `leave.${status}`, `#${l.id} for ${l.user_email}`);
    const word = status === 'approved' ? 'approved' : 'rejected';
    const when = l.start_date === l.end_date ? fmtDate(l.start_date) : `${fmtDate(l.start_date)} – ${fmtDate(l.end_date)}`;
    await notifyUser({ id: l.user_id, email: l.user_email }, {
      title: `Your ${l.type_name} was ${word}`, body: `${when}${note ? ' · ' + note : ''}`, link: `/leaves/${l.id}`,
      subject: `[Naya HR] Leave ${word}: ${when}`,
      email: { heading: `Leave ${word}`, intro: `Hi ${l.user_name}, your leave request has been ${word} by ${req.user.name}.`, rows: [['Type', l.type_name], ['Dates', when], ['Working days', String(l.days)], ['Note', note || '—']] },
    });
    if (status === 'approved') {
      const invited = await sendLeaveInvite({ ...l, status }).catch((e) => { console.error('[calendar]', e.message); return []; });
      await notifyEveryone({
        skipEmails: invited,
        link: `/calendar?m=${l.start_date.slice(0, 7)}`, exclude: [l.user_id, req.user.id], // everyone can open the calendar; the request itself is private
        title: `${l.user_name} is on leave`, body: `${l.type_name} · ${when}${l.half_day ? ` (${l.half_day})` : ''} · ${l.days} day(s)`,
        subject: `[Naya HR] Leave approved: ${l.user_name} · ${when}`,
        email: { heading: 'Leave approved', intro: `${l.user_name}'s leave has been approved. Please plan around these dates.`, rows: [['Staff', l.user_name], ['Type', l.type_name], ['Dates', when + (l.half_day ? ` (${l.half_day})` : '')], ['Working days', String(l.days)]] },
      });
    }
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
  await cancelLeaveInvite(l).catch((e) => console.error('[calendar]', e.message));
  await notifyUser({ id: l.user_id, email: l.user_email }, {
    title: `Your approved ${l.type_name} was cancelled`, body: note, link: `/leaves/${l.id}`, subject: '[Naya HR] Approved leave cancelled',
    email: { heading: 'Leave cancelled', intro: `Hi ${l.user_name}, your approved leave has been cancelled by ${req.user.name}.`, rows: [['Type', l.type_name], ['Dates', `${fmtDate(l.start_date)} – ${fmtDate(l.end_date)}`], ['Note', note]] },
  });
  flash(req, 'success', 'Leave revoked and staff notified.');
  res.redirect(`/leaves/${l.id}`);
});

router.post('/:id/delete', requirePerm('manage'), loadLeave, async (req, res) => {
  if (req.leave.status === 'approved') await cancelLeaveInvite(req.leave).catch((e) => console.error('[calendar]', e.message));
  await q.batch([['DELETE FROM leave_attachments WHERE leave_id=?', req.leave.id], ['DELETE FROM leaves WHERE id=?', req.leave.id]]);
  await audit(req, 'leave.delete', `#${req.leave.id} of ${req.leave.user_email}`);
  flash(req, 'success', 'Leave record deleted.');
  res.redirect('/leaves');
});

module.exports = router;
