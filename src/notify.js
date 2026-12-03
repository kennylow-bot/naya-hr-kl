'use strict';
const fs = require('fs');
const path = require('path');
const nodemailer = require('nodemailer');
const config = require('./config');
const { q } = require('./db');

const smtpOn = !!config.smtp.host;
const transport = smtpOn
  ? nodemailer.createTransport({
    host: config.smtp.host, port: config.smtp.port, secure: config.smtp.secure,
    auth: config.smtp.user ? { user: config.smtp.user, pass: config.smtp.pass } : undefined,
    requireTLS: !config.smtp.secure,
  })
  : null;
const outbox = path.join(path.dirname(config.dbPath), 'outbox.log');

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function emailHtml({ heading, intro, rows = [], cta, ctaUrl, footnote, message, imageCid }) {
  const rowsHtml = rows.map(([k, v]) => `<tr><td style="padding:8px 0;color:#64748b;width:140px;vertical-align:top">${esc(k)}</td><td style="padding:8px 0;color:#0b1c34;font-weight:500">${esc(v)}</td></tr>`).join('');
  return `<!doctype html><html><body style="margin:0;background:#f3f6fb;font-family:Segoe UI,Helvetica,Arial,sans-serif">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="padding:32px 12px"><tr><td align="center">
  <table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;background:#fff;border-radius:16px;overflow:hidden;box-shadow:0 4px 24px rgba(11,28,52,.08)">
    <tr><td style="height:6px;background:linear-gradient(90deg,#0866d7,#25b48f,#2cc06e)"></td></tr>
    <tr><td style="padding:28px 32px 8px"><img src="${config.appUrl}/img/naya-logo.png" alt="NAYA" width="96" style="display:block"></td></tr>
    <tr><td style="padding:8px 32px 0"><h1 style="margin:0 0 8px;font-size:20px;color:#0b1c34">${esc(heading)}</h1>
      <p style="margin:0 0 16px;color:#334155;line-height:1.55">${esc(intro)}</p>
      ${message ? `<div style="margin:0 0 16px;color:#0b1c34;line-height:1.6;white-space:pre-wrap;font-size:15px">${esc(message)}</div>` : ''}
      ${imageCid ? `<img src="cid:${imageCid}" alt="" style="display:block;max-width:100%;border-radius:10px;margin:0 0 16px">` : ''}
      ${rowsHtml ? `<table role="presentation" width="100%" style="border-top:1px solid #e2e8f0;font-size:14px">${rowsHtml}</table>` : ''}</td></tr>
    ${cta ? `<tr><td style="padding:20px 32px 8px"><a href="${esc(ctaUrl)}" style="display:inline-block;background:#0866d7;color:#fff;text-decoration:none;padding:12px 22px;border-radius:10px;font-weight:600">${esc(cta)}</a></td></tr>` : ''}
    <tr><td style="padding:16px 32px 28px;color:#94a3b8;font-size:12px;line-height:1.5">${esc(footnote || 'This is an automated message from Naya HR. Please do not reply.')}</td></tr>
  </table></td></tr></table></body></html>`;
}

async function sendEmail(to, subject, opts) {
  const html = emailHtml(opts);
  const text = [opts.heading, '', opts.intro, '', opts.message || '', ...(opts.rows || []).map(([k, v]) => `${k}: ${v}`), '', opts.ctaUrl || ''].join('\n');
  if (!transport) {
    if (config.isVercel) { console.log(`[mail] SMTP not configured, email not sent -> ${to}: ${subject}`); return; }
    try { fs.mkdirSync(path.dirname(outbox), { recursive: true }); fs.appendFileSync(outbox, `\n--- ${new Date().toISOString()} ---\nTo: ${to}\nSubject: ${subject}\n${text}\n`); } catch (e) { /* read-only disk */ }
    console.log(`[mail:dev] SMTP not configured, logged to data/outbox.log -> ${to}: ${subject}`);
    return;
  }
  try {
    await transport.sendMail({ from: config.smtp.from, to, bcc: opts.bcc, subject, html, text, attachments: opts.attachments || [] });
  } catch (e) {
    console.error(`[mail] failed to send to ${to}:`, e.message);
  }
}

// Low-level send used for calendar invites. Returns true when handed to the mail server (or logged in dev).
async function sendRaw({ to, subject, text, icalEvent }) {
  const list = [].concat(to);
  if (!transport) {
    if (config.isVercel) { console.log(`[mail] SMTP not configured, calendar invite not sent -> ${list.length} guest(s): ${subject}`); return false; }
    try { fs.mkdirSync(path.dirname(outbox), { recursive: true }); fs.appendFileSync(outbox, `\n--- ${new Date().toISOString()} ---\nTo: ${list.join(', ')}\nSubject: ${subject}\n${text}\n[calendar ${icalEvent.method}]\n${icalEvent.content}\n`); } catch (e) { /* read-only disk */ }
    console.log(`[mail:dev] calendar invite logged to data/outbox.log -> ${list.length} guest(s): ${subject}`);
    return true;
  }
  try {
    await transport.sendMail({ from: config.smtp.from, to: list, subject, text, icalEvent });
    return true;
  } catch (e) {
    console.error(`[mail] calendar invite failed (${subject}):`, e.message);
    return false;
  }
}

async function inApp(userId, title, body, link) {
  await q.run('INSERT INTO notifications (user_id, title, body, link) VALUES (?,?,?,?)', userId, title, body, link || '');
}

// Owner gets email + in-app; super admins get in-app (email optional via EMAIL_SUPER_ADMINS=true).
// Awaited so the work finishes before a serverless function is frozen.
async function notifyApprovers({ title, body, link, subject, email, applicantId, kind }) {
  const owners = await q.all("SELECT id, email FROM users WHERE role='owner' AND is_active=1");
  let supers = await q.all("SELECT id, email FROM users WHERE role='super_admin' AND is_active=1");
  const jobs = [];
  // The person assigned to approve this applicant's requests gets an email + in-app alert.
  if (applicantId) {
    const col = kind === 'claim' ? 'claim_approver_id' : 'leave_approver_id';
    const ap = await q.get(`SELECT a.id, a.email, a.role FROM users s JOIN users a ON a.id = s.${col} WHERE s.id = ? AND a.is_active = 1 AND a.id != s.id`, applicantId);
    if (ap && ap.role !== 'owner') {
      supers = supers.filter((x) => x.id !== ap.id);
      jobs.push(inApp(ap.id, title, body, link), sendEmail(ap.email, subject, { ...email, cta: 'Review request', ctaUrl: config.appUrl + link }));
    }
  }
  owners.forEach((u) => jobs.push(inApp(u.id, title, body, link), sendEmail(u.email, subject, { ...email, cta: 'Review request', ctaUrl: config.appUrl + link })));
  supers.forEach((u) => {
    jobs.push(inApp(u.id, title, body, link));
    if (config.emailSuperAdmins) jobs.push(sendEmail(u.email, subject, { ...email, cta: 'View request', ctaUrl: config.appUrl + link }));
  });
  await Promise.allSettled(jobs);
}

async function notifyUser(user, { title, body, link, subject, email }) {
  await Promise.allSettled([inApp(user.id, title, body, link), sendEmail(user.email, subject, { ...email, cta: 'Open Naya HR', ctaUrl: config.appUrl + link })]);
}

// Approved leave (anyone's, owner included) is announced to every active user by email + in-app,
// except the person on leave (they get their own approval message) and the person who approved it.
// One email with everyone in Bcc (not one email each), to stay under Microsoft 365's 30-messages-per-minute limit.
// People who already received a calendar invite for this leave (skipEmails) get the in-app note only.
async function notifyEveryone({ title, body, subject, email, link, exclude = [], skipEmails = [] }) {
  const users = (await q.all('SELECT id, email FROM users WHERE is_active=1')).filter((u) => !exclude.includes(u.id));
  const skip = new Set(skipEmails.map((e) => e.toLowerCase()));
  const jobs = users.map((u) => inApp(u.id, title, body, link));
  const bcc = users.map((u) => u.email).filter((e) => !skip.has(e.toLowerCase()));
  if (bcc.length) {
    const from = (/<([^>]+)>/.exec(config.smtp.from) || [null, config.smtp.from])[1];
    jobs.push(transport ? sendEmail(from, subject, { ...email, bcc, cta: 'Open the leave calendar', ctaUrl: config.appUrl + link })
      : Promise.all(bcc.map((e) => sendEmail(e, subject, { ...email, cta: 'Open the leave calendar', ctaUrl: config.appUrl + link })))); // dev log: one entry per person
  }
  await Promise.allSettled(jobs);
}

module.exports = { sendEmail, inApp, notifyApprovers, notifyUser, notifyEveryone, sendRaw, smtpOn };
