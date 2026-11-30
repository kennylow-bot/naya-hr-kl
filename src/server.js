'use strict';
const path = require('path');
const express = require('express');
const session = require('express-session');
const helmet = require('helmet');
const config = require('./config');
const { init } = require('./db');
const sec = require('./security');
const utils = require('./utils');
const { render } = require('./render');

const app = express();
app.disable('x-powered-by');
app.locals.appName = config.appName;
// Changes on every deploy so browsers fetch the new CSS/JS instead of a cached copy.
app.locals.assetV = (process.env.VERCEL_GIT_COMMIT_SHA || String(Date.now())).slice(0, 10);
if (config.trustProxy) app.set('trust proxy', 1);

// Templates come from the bundled module so they also work on serverless hosts.
app.use((req, res, next) => {
  res.render = (view, locals = {}) => {
    try { res.send(render(view, { ...app.locals, ...res.locals, ...locals })); } catch (e) { next(e); }
  };
  next();
});

app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:', 'blob:'],
      fontSrc: ["'self'"],
      formAction: ["'self'"],
      frameAncestors: ["'none'"],
      objectSrc: ["'none'"],
      upgradeInsecureRequests: config.isProd ? [] : null,
    },
  },
  hsts: config.isProd,
  crossOriginEmbedderPolicy: false,
}));

// On Vercel, files in public/ are served by its CDN and this line is skipped automatically.
app.use(express.static(path.join(__dirname, '..', 'public'), { maxAge: config.isProd ? '1d' : 0 }));

function setupPage(res, items) {
  const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  res.status(503).set('Cache-Control', 'no-store').type('html').send(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Naya HR setup</title><link rel="stylesheet" href="/css/app.css"></head>
<body><div class="error-page"><div style="max-width:620px;text-align:left" class="card card-pad"><img src="/img/naya-logo.png" alt="NAYA" style="height:48px"><h2 class="mt">Naya HR needs one more setup step</h2>
<p class="muted">The app is deployed but can't start yet. Fix the item(s) below in your hosting dashboard, then redeploy:</p><ul>${items.map((i) => `<li style="margin:8px 0">${esc(i)}</li>`).join('')}</ul>
<p class="small faint">This page only appears until setup is complete. It never shows secret values.</p></div></div></body></html>`);
}

// Show missing settings clearly instead of crashing.
app.use((req, res, next) => (config.setupProblems.length ? setupPage(res, config.setupProblems) : next()));

// Make sure the database is ready (tables + first-run data) before handling a request.
app.use((req, res, next) => {
  init().then(() => next(), (e) => {
    console.error('Database initialisation failed:', e);
    const msg = String((e && (e.code || '') + ' ' + (e.message || '')) || e).trim().slice(0, 200);
    setupPage(res, [`Could not connect to the database: ${msg}. Check that TURSO_DATABASE_URL and TURSO_AUTH_TOKEN are correct and belong to the same database, then redeploy.`]);
  });
});

app.use(express.urlencoded({ extended: false, limit: '100kb' }));
app.use(session({
  name: 'naya.sid',
  secret: config.sessionSecret,
  store: new sec.SqliteStore(),
  resave: false,
  saveUninitialized: false,
  rolling: true,
  proxy: config.trustProxy,
  cookie: { httpOnly: true, sameSite: 'lax', secure: config.isProd, maxAge: config.sessionHours * 3600 * 1000 },
}));
app.use(sec.loadUser);

app.use((req, res, next) => {
  res.locals.csrf = sec.csrfToken(req);
  res.locals.path = req.path;
  res.locals.appName = config.appName;
  res.locals.appUrl = config.appUrl;
  res.locals.advanceNote = config.advanceNote;
  res.locals.ROLES = sec.ROLES;
  res.locals.can = (perm) => sec.can(req.user, perm);
  res.locals.u = utils;
  res.locals.flash = req.session.flash || null;
  delete req.session.flash;
  res.setHeader('Cache-Control', 'no-store'); // pages contain personal data
  next();
});
app.use(sec.csrfProtect);

app.use(require('./routes/auth'));
app.use(sec.requireLogin);
app.use(require('./routes/dashboard'));
app.use('/leaves', require('./routes/leaves'));
app.use('/claims', require('./routes/claims'));
app.use('/calendar', require('./routes/calendar'));
app.use('/notifications', require('./routes/notifications'));
app.use('/announcements', require('./routes/announcements'));
app.use('/admin/documents', require('./routes/documents'));
app.use('/admin', require('./routes/admin'));

app.use((req, res) => res.status(404).render('error', { title: 'Not found', status: 404, message: "We couldn't find that page." }));
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  const status = err.status || (err.code === 'LIMIT_FILE_SIZE' ? 413 : 500);
  if (status >= 500) console.error(err);
  const message = status >= 500 ? 'Something went wrong on our side. Please try again.'
    : err.code === 'LIMIT_FILE_SIZE' ? `File is too large (max ${config.maxUploadMb} MB).` : err.message;
  try {
    res.status(status).send(render('error', { ...app.locals, ...res.locals, title: 'Error', status, message, user: res.locals.user || null, csrf: res.locals.csrf || '' }));
  } catch (e) {
    res.status(status).type('text').send(message);
  }
});

module.exports = app;

// Run a normal server when started with `npm start` (Render, a VPS, your computer).
// On Vercel the exported app is used directly.
if (require.main === module) {
  init()
    .then(() => app.listen(config.port, () => console.log(`Naya HR running at ${config.appUrl} (port ${config.port})`)))
    .catch((e) => { console.error('Failed to start:', e); process.exit(1); });
}
