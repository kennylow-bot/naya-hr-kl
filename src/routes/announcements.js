'use strict';
const express = require('express');
const multer = require('multer');
const config = require('../config');
const { q } = require('../db');
const { can, requirePerm, audit, csrfCheck } = require('../security');
const { inApp, sendEmail } = require('../notify');

const router = express.Router();
const flash = (req, type, msg) => { req.session.flash = { type, msg }; };
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: config.maxUploadMb * 1024 * 1024, files: 1, fields: 20 } });

// Images only, identified from the file's bytes.
function sniffImage(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf.subarray(1, 4).toString() === 'PNG') return { mime: 'image/png', ext: 'png' };
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  if (buf.subarray(0, 4).toString() === 'RIFF' && buf.subarray(8, 12).toString() === 'WEBP') return { mime: 'image/webp', ext: 'webp' };
  if (buf.subarray(0, 6).toString() === 'GIF87a' || buf.subarray(0, 6).toString() === 'GIF89a') return { mime: 'image/gif', ext: 'gif' };
  return null;
}

// Who may see an announcement: everyone for "all"; otherwise the recipient, plus owner & super admins.
const visibleSql = `(a.audience = 'all' OR a.target_user_id = ? OR ?)`;

const LIST = `SELECT a.id, a.title, a.body, a.audience, a.target_user_id, a.emailed, a.created_at, (a.image IS NOT NULL) has_image,
  u.name author_name, t.name target_name FROM announcements a LEFT JOIN users u ON u.id = a.created_by LEFT JOIN users t ON t.id = a.target_user_id`;

router.get('/', async (req, res) => {
  const items = await q.all(`${LIST} WHERE ${visibleSql} ORDER BY a.created_at DESC, a.id DESC LIMIT 200`, req.user.id, can(req.user, 'viewAll') ? 1 : 0);
  res.render('announcements/index', { title: 'Announcements', items });
});

router.get('/new', requirePerm('manage'), async (req, res) => {
  res.render('announcements/new', { title: 'New announcement', errors: [], form: { audience: 'all', send_email: '1' }, users: await q.all('SELECT id, name, email, role FROM users WHERE is_active=1 ORDER BY name') });
});

router.post('/', requirePerm('manage'), upload.single('image'), csrfCheck, async (req, res) => {
  const form = {
    title: String(req.body.title || '').trim().slice(0, 150),
    body: String(req.body.body || '').trim().slice(0, 5000),
    audience: req.body.audience === 'user' ? 'user' : 'all',
    target_user_id: Number(req.body.target_user_id) || null,
    send_email: req.body.send_email === '1' ? '1' : '',
  };
  const errors = [];
  if (!form.title) errors.push('Please enter a title.');
  if (!form.body) errors.push('Please write the announcement message.');
  let target = null;
  if (form.audience === 'user') {
    target = form.target_user_id && await q.get('SELECT id, name, email FROM users WHERE id=? AND is_active=1', form.target_user_id);
    if (!target) errors.push('Please choose who should receive this announcement.');
  }
  let img = null;
  if (req.file && req.file.size) {
    img = sniffImage(req.file.buffer);
    if (!img) errors.push('The attachment must be an image (JPG, PNG, WEBP or GIF).');
  }
  if (errors.length) {
    return res.status(400).render('announcements/new', { title: 'New announcement', errors, form, users: await q.all('SELECT id, name, email, role FROM users WHERE is_active=1 ORDER BY name') });
  }

  const r = await q.run('INSERT INTO announcements (title, body, audience, target_user_id, image, image_mime, emailed, created_by) VALUES (?,?,?,?,?,?,?,?)',
    form.title, form.body, form.audience, target ? target.id : null, img ? req.file.buffer : null, img ? img.mime : null, form.send_email ? 1 : 0, req.user.id);
  const id = Number(r.lastInsertRowid);
  const recipients = target ? [target] : await q.all('SELECT id, name, email FROM users WHERE is_active=1');
  const link = `/announcements/${id}`;

  // In-app notification for everyone (one batch), email only if ticked.
  await q.batch(recipients.filter((u) => u.id !== req.user.id).map((u) => ['INSERT INTO notifications (user_id, title, body, link) VALUES (?,?,?,?)', u.id, `📢 ${form.title}`, form.body.slice(0, 140), link]));
  let mailed = 0;
  if (form.send_email) {
    const attachments = img ? [{ filename: `announcement.${img.ext}`, content: req.file.buffer, contentType: img.mime, cid: 'announcement-image' }] : [];
    const queue = recipients.slice();
    const worker = async () => {
      for (let u = queue.shift(); u; u = queue.shift()) {
        await sendEmail(u.email, `[Naya HR] ${form.title}`, {
          heading: form.title, intro: `Hi ${u.name.split(' ')[0]}, there's a new announcement from ${req.user.name}.`,
          message: form.body, imageCid: img ? 'announcement-image' : null, attachments, rows: [],
          cta: 'Open in Naya HR', ctaUrl: config.appUrl + link,
        });
        mailed++;
      }
    };
    await Promise.all(Array.from({ length: Math.min(5, queue.length) }, worker)); // send 5 at a time
  }
  await audit(req, 'announcement.create', `#${id} to ${target ? target.email : 'all users'}${form.send_email ? ` (+email x${mailed})` : ''}`);
  flash(req, 'success', `Announcement sent to ${target ? target.name : `all ${recipients.length} users`}${form.send_email ? ', in the app and by email' : ', in the app'}.`);
  res.redirect(link);
});

async function loadAnn(req, res, next) {
  if (!/^\d+$/.test(req.params.id)) return next('route');
  const a = await q.get(`${LIST} WHERE a.id = ? AND ${visibleSql}`, Number(req.params.id), req.user.id, can(req.user, 'viewAll') ? 1 : 0);
  if (!a) { const e = new Error('Announcement not found.'); e.status = 404; return next(e); }
  req.ann = a; next();
}

router.get('/:id', loadAnn, async (req, res) => {
  await q.run('UPDATE notifications SET is_read=1 WHERE user_id=? AND link=? AND is_read=0', req.user.id, `/announcements/${req.ann.id}`);
  res.locals.unread = (await q.get('SELECT COUNT(*) c FROM notifications WHERE user_id = ? AND is_read = 0', req.user.id)).c;
  res.render('announcements/show', { title: req.ann.title, a: req.ann });
});

router.get('/:id/image', loadAnn, async (req, res, next) => {
  const row = await q.get('SELECT image, image_mime FROM announcements WHERE id=?', req.ann.id);
  if (!row || !row.image) return next();
  res.setHeader('Content-Type', row.image_mime);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, max-age=3600');
  res.send(Buffer.from(row.image));
});

router.post('/:id/delete', requirePerm('manage'), loadAnn, async (req, res) => {
  await q.batch([
    ['DELETE FROM notifications WHERE link = ?', `/announcements/${req.ann.id}`],
    ['DELETE FROM announcements WHERE id = ?', req.ann.id],
  ]);
  await audit(req, 'announcement.delete', `#${req.ann.id} ${req.ann.title}`);
  flash(req, 'success', 'Announcement deleted.');
  res.redirect('/announcements');
});

module.exports = router;
