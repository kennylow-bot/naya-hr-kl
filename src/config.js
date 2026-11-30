'use strict';
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });

const env = process.env;
const root = path.join(__dirname, '..');
const isProd = env.NODE_ENV === 'production' || !!env.VERCEL;

// Setup problems are shown on a friendly page instead of crashing the server.
const setupProblems = [];
if (isProd && (!env.SESSION_SECRET || env.SESSION_SECRET.trim().length < 32)) {
  setupProblems.push('SESSION_SECRET is missing or shorter than 32 characters. Add it under Settings → Environment Variables, then redeploy.');
}
if (env.VERCEL && !env.TURSO_DATABASE_URL) {
  setupProblems.push('TURSO_DATABASE_URL is missing. Connect a Turso database under Storage (or add TURSO_DATABASE_URL and TURSO_AUTH_TOKEN yourself), then redeploy.');
}
if (env.VERCEL && env.TURSO_DATABASE_URL && !env.TURSO_AUTH_TOKEN && !/^file:/.test(env.TURSO_DATABASE_URL)) {
  setupProblems.push('TURSO_AUTH_TOKEN is missing. It comes with the Turso integration, or create a token in the Turso dashboard, then redeploy.');
}

module.exports = {
  setupProblems,
  isProd,
  port: parseInt(env.PORT || '3000', 10),
  appUrl: (env.APP_URL || env.RENDER_EXTERNAL_URL || (env.VERCEL_PROJECT_PRODUCTION_URL && `https://${env.VERCEL_PROJECT_PRODUCTION_URL}`) || `http://localhost:${env.PORT || 3000}`).replace(/\/$/, ''),
  appName: env.APP_NAME || 'Naya HR',
  timezone: 'Asia/Kuala_Lumpur',
  // Annual Leave by service, from the NAYA employment contract (under 2 years uses the Annual Leave type's default, 13).
  annualBands: { twoToFive: 17, over5: 21 },
  advanceNote: 'Advance leave is Annual Leave taken before it is earned (13 days ÷ 12 = about 1 day earned per full month of service). If you leave the company and the advance leave you have taken is more than what you have earned for the months you served, the difference will be deducted from your final salary.',
  sessionSecret: env.SESSION_SECRET || 'dev-only-insecure-secret-change-me-please-0000',
  trustProxy: env.TRUST_PROXY === 'true' || !!env.VERCEL,
  tursoUrl: env.TURSO_DATABASE_URL || '',
  tursoToken: env.TURSO_AUTH_TOKEN || '',
  isVercel: !!env.VERCEL,
  dbPath: env.DB_PATH ? path.resolve(root, env.DB_PATH) : path.join(root, 'data', 'naya-hr.db'),
  ownerEmail: (env.OWNER_EMAIL || 'kennylow@naya.asia').toLowerCase(),
  ownerName: env.OWNER_NAME || 'Kenny Low',
  allowedDomain: (env.ALLOWED_EMAIL_DOMAIN || 'naya.asia').toLowerCase(),
  // Security knobs (see README "Security" for why these defaults)
  bcryptRounds: 12,
  maxFailedLogins: 5,
  lockMinutes: 15,
  sessionHours: parseInt(env.SESSION_HOURS || '8', 10),
  tempPasswordDays: parseInt(env.TEMP_PASSWORD_DAYS || '7', 10),
  maxUploadMb: 4, // Vercel rejects request bodies over 4.5 MB
  smtp: {
    host: env.SMTP_HOST || '',
    port: parseInt(env.SMTP_PORT || '587', 10),
    secure: env.SMTP_SECURE === 'true',
    user: env.SMTP_USER || '',
    pass: env.SMTP_PASS || '',
    from: env.MAIL_FROM || 'Naya HR <no-reply@naya.asia>',
  },
  emailSuperAdmins: env.EMAIL_SUPER_ADMINS === 'true',
};
