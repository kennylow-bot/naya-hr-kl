'use strict';
const express = require('express');
const bcrypt = require('bcryptjs');
const rateLimit = require('express-rate-limit');
const { q } = require('../db');
const config = require('../config');
const { passwordProblems, audit, requireLogin } = require('../security');

const router = express.Router();
// Precomputed hash so unknown emails take the same time as wrong passwords (no user enumeration by timing).
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password-x', config.bcryptRounds);

// Per network: 30 *failed* sign-ins per 15 minutes. Successful sign-ins don't count, so a whole office
// sharing one internet connection can sign in freely; each account also locks after 5 wrong passwords.
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, limit: 30, skipSuccessfulRequests: true, standardHeaders: 'draft-7', legacyHeaders: false,
  handler: async (req, res) => res.status(429).render('login', { title: 'Sign in', error: 'Too many sign-in attempts from your network. Please wait 15 minutes and try again.', email: '' }),
});

router.get('/login', async (req, res) => {
  if (req.user) return res.redirect('/');
  res.render('login', { title: 'Sign in', error: null, email: '' });
});

router.post('/login', loginLimiter, async (req, res, next) => {
  const email = String(req.body.email || '').trim().toLowerCase().slice(0, 254);
  const password = String(req.body.password || '').slice(0, 128);
  const fail = (msg) => res.status(401).render('login', { title: 'Sign in', error: msg || 'Incorrect email or password.', email });

  const u = await q.get('SELECT * FROM users WHERE email = ?', email);
  if (!u) { bcrypt.compareSync(password, DUMMY_HASH); await audit(req, 'login.fail', `unknown ${email}`); return fail(); }
  if (u.locked_until && new Date(u.locked_until + 'Z') > new Date()) {
    await audit(req, 'login.locked', email);
    return fail(`This account is temporarily locked after too many failed attempts. Try again in ${config.lockMinutes} minutes or ask the system owner to unlock it.`);
  }
  const ok = bcrypt.compareSync(password, u.password_hash);
  if (!ok || !u.is_active) {
    if (u.is_active) {
      const n = u.failed_attempts + 1;
      if (n >= config.maxFailedLogins) {
        await q.run(`UPDATE users SET failed_attempts=0, locked_until=datetime('now', ?) WHERE id=?`, `+${config.lockMinutes} minutes`, u.id);
      } else await q.run('UPDATE users SET failed_attempts=? WHERE id=?', n, u.id);
    }
    await audit(req, 'login.fail', email);
    return fail();
  }
  if (u.must_change_password && u.temp_password_expires_at && new Date(u.temp_password_expires_at + 'Z') < new Date()) {
    await audit(req, 'login.temp_expired', email);
    return fail('Your temporary password has expired. Please ask the system owner to reset it.');
  }
  const returnTo = req.session.returnTo;
  req.session.regenerate(async (err) => { // new session id on login prevents session fixation
    if (err) return next(err);
    await q.run("UPDATE users SET failed_attempts=0, locked_until=NULL, last_login_at=datetime('now') WHERE id=?", u.id);
    req.session.userId = u.id;
    req.session.pwdStamp = u.password_changed_at;
    req.user = u;
    await audit(req, 'login.success');
    req.session.save(() => res.redirect(u.must_change_password ? '/change-password' : (returnTo && returnTo.startsWith('/') && !returnTo.startsWith('//') ? returnTo : '/')));
  });
});

router.post('/logout', async (req, res) => {
  if (req.user) await audit(req, 'logout');
  req.session.destroy(() => { res.clearCookie('naya.sid'); res.redirect('/login'); });
});

router.get('/change-password', requireLogin, async (req, res) => {
  res.render('change-password', { title: 'Change password', errors: [], forced: !!req.user.must_change_password });
});

router.post('/change-password', requireLogin, async (req, res) => {
  const u = req.user;
  const { current = '', password = '', confirm = '' } = req.body;
  const errors = [];
  if (!bcrypt.compareSync(String(current).slice(0, 128), u.password_hash)) errors.push('Your current password is incorrect.');
  const probs = passwordProblems(password, u.email);
  if (probs.length) errors.push('New password must have ' + probs.join(', ') + '.');
  if (password !== confirm) errors.push('New passwords do not match.');
  if (!errors.length && bcrypt.compareSync(password, u.password_hash)) errors.push('New password must be different from the current one.');
  if (errors.length) return res.status(400).render('change-password', { title: 'Change password', errors, forced: !!u.must_change_password });

  const hash = bcrypt.hashSync(password, config.bcryptRounds);
  await q.run("UPDATE users SET password_hash=?, must_change_password=0, temp_password_expires_at=NULL, password_changed_at=datetime('now') WHERE id=?", hash, u.id);
  await q.run('DELETE FROM sessions WHERE sess LIKE ?', `%"userId":${u.id},%`); // sign out other devices
  const fresh = await q.get('SELECT password_changed_at FROM users WHERE id=?', u.id);
  await audit(req, 'password.change');
  req.session.regenerate(() => {
    req.session.userId = u.id;
    req.session.pwdStamp = fresh.password_changed_at;
    req.session.flash = { type: 'success', msg: 'Password updated. Welcome to Naya HR!' };
    req.session.save(() => res.redirect('/'));
  });
});

module.exports = router;
