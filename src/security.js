'use strict';
const crypto = require('crypto');
const session = require('express-session');
const { q } = require('./db');

/* ---------- Session store in SQLite (survives restarts, no extra service) ---------- */
class SqliteStore extends session.Store {
  get(sid, cb) {
    q.get('SELECT sess, expires FROM sessions WHERE sid = ?', sid)
      .then((row) => cb(null, row && row.expires >= Date.now() ? JSON.parse(row.sess) : null), cb);
  }
  set(sid, sess, cb) {
    const exp = sess.cookie && sess.cookie.expires ? new Date(sess.cookie.expires).getTime() : Date.now() + 8 * 3600e3;
    q.run('INSERT INTO sessions (sid, sess, expires) VALUES (?,?,?) ON CONFLICT(sid) DO UPDATE SET sess=excluded.sess, expires=excluded.expires',
      sid, JSON.stringify(sess), exp)
      .then(() => {
        // Occasionally sweep expired sessions (no background timers on serverless hosts).
        if (Math.random() < 0.02) q.run('DELETE FROM sessions WHERE expires < ?', Date.now()).catch(() => {});
        cb && cb(null);
      }, (e) => cb && cb(e));
  }
  destroy(sid, cb) { q.run('DELETE FROM sessions WHERE sid = ?', sid).then(() => cb && cb(null), (e) => cb && cb(e)); }
  touch(sid, sess, cb) { this.set(sid, sess, cb); }
}

/* ---------- Roles & permissions ---------- */
const ROLES = {
  owner: { label: 'System Owner', viewAll: true, manage: true },
  super_admin: { label: 'Super Admin', viewAll: true, manage: false },
  staff: { label: 'Staff', viewAll: false, manage: false },
};
const can = (user, perm) => !!(user && ROLES[user.role] && ROLES[user.role][perm]);

/* ---------- Approvers ----------
   The owner can approve anything. Anyone else can approve a request only if the owner assigned them
   as that person's leave (or claim) approver, and never their own request. */
async function canApprove(user, subjectId, kind) {
  if (!user) return false;
  if (user.role === 'owner') return true;
  if (subjectId === user.id) return false;
  const col = kind === 'claim' ? 'claim_approver_id' : 'leave_approver_id';
  const r = await q.get(`SELECT ${col} a FROM users WHERE id = ?`, subjectId);
  return !!(r && r.a === user.id);
}
async function approvesAnyone(user, kind) {
  if (!user) return false;
  const col = kind === 'claim' ? 'claim_approver_id' : 'leave_approver_id';
  return !!(await q.get(`SELECT 1 FROM users WHERE ${col} = ? AND id != ? AND is_active = 1 LIMIT 1`, user.id, user.id));
}

/* ---------- CSRF (synchronizer token pattern) ---------- */
function csrfToken(req) {
  if (!req.session.csrf) req.session.csrf = crypto.randomBytes(32).toString('hex');
  return req.session.csrf;
}
function csrfValid(req) {
  const sent = (req.body && req.body._csrf) || req.get('x-csrf-token') || '';
  const real = req.session && req.session.csrf;
  if (!real || typeof sent !== 'string' || sent.length !== real.length) return false;
  return crypto.timingSafeEqual(Buffer.from(sent), Buffer.from(real));
}
// Global check for urlencoded/json bodies. Multipart routes call csrfCheck after multer has parsed the body.
function csrfProtect(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  if (req.is('multipart/form-data')) return next();
  return csrfCheck(req, res, next);
}
function csrfCheck(req, res, next) {
  if (csrfValid(req)) return next();
  const err = new Error('Your session expired or the form was tampered with. Please refresh the page and try again.');
  err.status = 403;
  next(err);
}

/* ---------- Auth guards ---------- */
async function loadUser(req, res, next) {
  res.locals.user = null;
  if (!req.session.userId) return next();
  const u = await q.get('SELECT * FROM users WHERE id = ?', req.session.userId);
  // Kill the session if the user was deactivated/deleted or their password changed elsewhere.
  if (!u || !u.is_active || u.password_changed_at !== req.session.pwdStamp) {
    return req.session.regenerate(() => next());
  }
  req.user = u;
  res.locals.user = u;
  res.locals.unread = (await q.get('SELECT COUNT(*) c FROM notifications WHERE user_id = ? AND is_read = 0', u.id)).c;
  res.locals.pendingLeaves = 0; res.locals.pendingClaims = 0;
  if (can(u, 'viewAll')) { // waiting-for-approval counts for the side menu
    const p = await q.get("SELECT (SELECT COUNT(*) FROM leaves WHERE status='pending' AND editing=0) l, (SELECT COUNT(*) FROM claims WHERE status='pending' AND editing=0) c");
    res.locals.pendingLeaves = p.l; res.locals.pendingClaims = p.c;
  } else { // assigned approvers: requests from the people they approve for
    const p = await q.get(`SELECT
      (SELECT COUNT(*) FROM leaves l JOIN users s ON s.id = l.user_id WHERE l.status='pending' AND l.editing=0 AND s.leave_approver_id = ? AND l.user_id != ?) l,
      (SELECT COUNT(*) FROM claims c JOIN users s ON s.id = c.user_id WHERE c.status='pending' AND c.editing=0 AND s.claim_approver_id = ? AND c.user_id != ?) c`, u.id, u.id, u.id, u.id);
    res.locals.pendingLeaves = p.l; res.locals.pendingClaims = p.c;
  }
  res.locals.isLeaveApprover = await approvesAnyone(u, 'leave');
  res.locals.isClaimApprover = await approvesAnyone(u, 'claim');
  next();
}
function requireLogin(req, res, next) {
  if (!req.user) {
    if (req.method === 'GET') req.session.returnTo = req.originalUrl;
    return res.redirect('/login');
  }
  if (req.user.must_change_password && !['/change-password', '/logout'].includes(req.path)) {
    return res.redirect('/change-password');
  }
  next();
}
const requirePerm = (perm) => (req, res, next) => {
  if (can(req.user, perm)) return next();
  const err = new Error('You do not have permission to do that.');
  err.status = 403;
  next(err);
};

/* ---------- Password policy ---------- */
function passwordProblems(pwd, email) {
  const p = [];
  if (typeof pwd !== 'string' || pwd.length < 10) p.push('at least 10 characters');
  if (pwd && pwd.length > 128) p.push('at most 128 characters');
  if (!/[a-z]/.test(pwd || '')) p.push('a lowercase letter');
  if (!/[A-Z]/.test(pwd || '')) p.push('an uppercase letter');
  if (!/[0-9]/.test(pwd || '')) p.push('a number');
  const local = (email || '').split('@')[0].toLowerCase();
  if (local && local.length >= 3 && (pwd || '').toLowerCase().includes(local)) p.push('not contain your email name');
  if (/^(password|naya|qwerty|12345)/i.test(pwd || '')) p.push('not start with a common word');
  return p;
}

/* ---------- Audit ---------- */
async function audit(req, action, details = '') {
  try {
    await q.run('INSERT INTO audit_log (user_id, user_email, action, details, ip) VALUES (?,?,?,?,?)',
      req.user ? req.user.id : null, req.user ? req.user.email : (req.body && req.body.email) || null,
      action, String(details).slice(0, 1000), req.ip || '');
  } catch (e) { console.error('audit failed', e); }
}

module.exports = { SqliteStore, ROLES, can, canApprove, approvesAnyone, csrfToken, csrfProtect, csrfCheck, loadUser, requireLogin, requirePerm, passwordProblems, audit };
