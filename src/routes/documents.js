'use strict';
// Forms & documents: blank job application form (PDF / Word) and each staff member's signed copy.
// Owner: download, replace templates, upload & delete signed forms. Super admin: view & download only. Staff: no access.
const express = require('express');
const multer = require('multer');
const config = require('../config');
const { q } = require('../db');
const { requirePerm, audit, csrfCheck } = require('../security');

const router = express.Router();
const flash = (req, type, msg) => { req.session.flash = { type, msg }; };
const view = requirePerm('viewAll');
const manage = requirePerm('manage');
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: config.maxUploadMb * 1024 * 1024, files: 1, fields: 10 } });

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
// Identify the real file type from its bytes.
function sniff(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf.subarray(0, 4).toString() === '%PDF') return { mime: 'application/pdf', ext: 'pdf' };
  if (buf[0] === 0x89 && buf.subarray(1, 4).toString() === 'PNG') return { mime: 'image/png', ext: 'png' };
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  if (buf.subarray(0, 4).toString() === 'RIFF' && buf.subarray(8, 12).toString() === 'WEBP') return { mime: 'image/webp', ext: 'webp' };
  if (buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04 && buf.includes('word/document.xml')) return { mime: DOCX_MIME, ext: 'docx' };
  return null;
}
const safeName = (n, ext) => {
  const base = String(n || 'document').replace(/\.[^.]+$/, '').replace(/[^\w.\- ]+/g, '_').trim().slice(0, 100) || 'document';
  return `${base}.${ext}`;
};
function sendFile(res, { filename, mime, data }, inline) {
  res.setHeader('Content-Type', mime);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox");
  res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${filename.replace(/["\r\n]/g, '')}"`);
  res.send(Buffer.from(data));
}

/* ---------- Overview page ---------- */
router.get('/', view, async (req, res) => {
  const templates = await q.all('SELECT kind, filename, length(data) size, updated_at, updated_by FROM form_templates');
  const staff = await q.all(`SELECT u.id, u.name, u.email, u.role, u.position, u.join_date, u.is_active,
      (SELECT COUNT(*) FROM staff_documents d WHERE d.user_id = u.id AND d.doc_type = 'application_form') forms,
      (SELECT MAX(created_at) FROM staff_documents d WHERE d.user_id = u.id AND d.doc_type = 'application_form') last_upload
    FROM users u WHERE u.role != 'owner' ORDER BY u.is_active DESC, u.name`);
  res.render('admin/documents', {
    title: 'Forms & documents', staff,
    pdf: templates.find((t) => t.kind === 'pdf'), docx: templates.find((t) => t.kind === 'docx'),
  });
});

/* ---------- Blank form templates ---------- */
router.get('/template/:kind', view, async (req, res, next) => {
  if (!['pdf', 'docx'].includes(req.params.kind)) return next();
  const t = await q.get('SELECT filename, mime, data FROM form_templates WHERE kind = ?', req.params.kind);
  if (!t) return next();
  await audit(req, 'form.download', t.filename);
  sendFile(res, t, false);
});

router.post('/template/:kind', manage, upload.single('file'), csrfCheck, async (req, res, next) => {
  const kind = req.params.kind;
  if (!['pdf', 'docx'].includes(kind)) return next();
  const f = req.file && sniff(req.file.buffer);
  if (!f || f.ext !== kind) {
    flash(req, 'error', kind === 'pdf' ? 'Please choose a PDF file.' : 'Please choose a Word (.docx) file.');
    return res.redirect('/admin/documents');
  }
  const filename = safeName(req.file.originalname, kind);
  await q.run(`INSERT INTO form_templates (kind, filename, mime, data, updated_by, updated_at) VALUES (?,?,?,?,?, datetime('now'))
    ON CONFLICT(kind) DO UPDATE SET filename=excluded.filename, mime=excluded.mime, data=excluded.data, updated_by=excluded.updated_by, updated_at=excluded.updated_at`,
  kind, filename, f.mime, req.file.buffer, req.user.id);
  await audit(req, 'form.replace', `${kind}: ${filename}`);
  flash(req, 'success', `Blank ${kind === 'pdf' ? 'PDF' : 'Word'} form replaced with ${filename}.`);
  res.redirect('/admin/documents');
});

/* ---------- Signed forms per staff ---------- */
router.post('/staff/:id', manage, upload.single('file'), csrfCheck, async (req, res) => {
  const staff = /^\d+$/.test(req.params.id) && await q.get('SELECT id, name, email FROM users WHERE id = ?', Number(req.params.id));
  if (!staff) { flash(req, 'error', 'Staff member not found.'); return res.redirect('/admin/documents'); }
  const back = req.body.back === 'documents' ? '/admin/documents' : `/admin/staff/${staff.id}`;
  const f = req.file && sniff(req.file.buffer);
  if (!f) { flash(req, 'error', 'Please choose the signed form as a PDF, Word (.docx) or photo (JPG, PNG, WEBP).'); return res.redirect(back); }
  const note = String(req.body.note || '').trim().slice(0, 200);
  const filename = safeName(req.file.originalname, f.ext);
  await q.run('INSERT INTO staff_documents (user_id, doc_type, filename, mime, size, data, note, uploaded_by) VALUES (?,?,?,?,?,?,?,?)',
    staff.id, 'application_form', filename, f.mime, req.file.size, req.file.buffer, note, req.user.id);
  await audit(req, 'staffdoc.upload', `${staff.email}: ${filename}`);
  flash(req, 'success', `Signed application form saved for ${staff.name}.`);
  res.redirect(back);
});

async function loadDoc(req, res, next) {
  const d = /^\d+$/.test(req.params.docId) && await q.get(`SELECT d.id, d.user_id, d.filename, d.mime, u.email FROM staff_documents d JOIN users u ON u.id = d.user_id WHERE d.id = ?`, Number(req.params.docId));
  if (!d) { const e = new Error('Document not found.'); e.status = 404; return next(e); }
  req.doc = d; next();
}

router.get('/file/:docId', view, loadDoc, async (req, res) => {
  const row = await q.get('SELECT filename, mime, data FROM staff_documents WHERE id = ?', req.doc.id);
  await audit(req, 'staffdoc.view', `${req.doc.email}: ${req.doc.filename}`);
  // PDFs and images open in the browser; Word files download.
  sendFile(res, row, !req.query.download && row.mime !== DOCX_MIME);
});

router.post('/file/:docId/delete', manage, loadDoc, async (req, res) => {
  await q.run('DELETE FROM staff_documents WHERE id = ?', req.doc.id);
  await audit(req, 'staffdoc.delete', `${req.doc.email}: ${req.doc.filename}`);
  flash(req, 'success', 'Document deleted.');
  res.redirect(req.body.back === 'documents' ? '/admin/documents' : `/admin/staff/${req.doc.user_id}`);
});

module.exports = router;
