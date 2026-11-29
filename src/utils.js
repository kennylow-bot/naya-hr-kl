'use strict';
const { q } = require('./db');
const config = require('./config');

// "Today" in Kuala Lumpur, regardless of server timezone.
function todayKL() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: config.timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
const isISODate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s + 'T00:00:00Z'))
  && new Date(s + 'T00:00:00Z').toISOString().slice(0, 10) === s;
function addDays(iso, n) { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
const dow = (iso) => new Date(iso + 'T00:00:00Z').getUTCDay();

// Working days between two dates (inclusive): Mon–Fri, excluding KL public holidays.
async function workingDays(start, end, halfDay) {
  const hol = new Set((await q.all('SELECT date FROM holidays WHERE date BETWEEN ? AND ?', start, end)).map((r) => r.date));
  let n = 0;
  for (let d = start; d <= end; d = addDays(d, 1)) {
    const w = dow(d);
    if (w !== 0 && w !== 6 && !hol.has(d)) n++;
  }
  if (halfDay && start === end && n === 1) return 0.5;
  return n;
}

// Years of completed service at the start of a given year.
function serviceYears(joinDate, year) {
  if (!joinDate) return 0;
  const j = new Date(joinDate + 'T00:00:00Z');
  const ref = new Date(`${year}-01-01T00:00:00Z`);
  let y = ref.getUTCFullYear() - j.getUTCFullYear();
  if (ref < new Date(Date.UTC(ref.getUTCFullYear(), j.getUTCMonth(), j.getUTCDate()))) y--;
  return Math.max(0, y);
}

// Entitlement: explicit owner override > Employment Act scale > type default.
async function entitlement(user, type, year) {
  const ov = await q.get('SELECT days FROM leave_entitlements WHERE user_id=? AND leave_type_id=? AND year=?', user.id, type.id, year);
  if (ov) return ov.days;
  if (type.default_days == null) return null;
  const s = serviceYears(user.join_date, year);
  if (type.rule === 'annual') return s >= 5 ? 16 : s >= 2 ? 12 : type.default_days; // EA 1955 s.60E(1)
  if (type.rule === 'sick') return s >= 5 ? 22 : s >= 2 ? 18 : type.default_days;    // EA 1955 s.60F(1)(aa)
  return type.default_days;
}

// Working days of a leave that fall inside one calendar year (leave can cross New Year).
async function daysInYear(leave, year) {
  const y0 = `${year}-01-01`; const y1 = `${year}-12-31`;
  if (leave.end_date < y0 || leave.start_date > y1) return 0;
  if (leave.start_date >= y0 && leave.end_date <= y1) return leave.days; // fully inside: use the stored figure
  return workingDays(leave.start_date < y0 ? y0 : leave.start_date, leave.end_date > y1 ? y1 : leave.end_date, false);
}
// Split a requested date range into working days per year: { 2027: 2, 2028: 2 }
async function splitByYear(start, end, halfDay) {
  const out = {};
  for (let y = Number(start.slice(0, 4)); y <= Number(end.slice(0, 4)); y++) {
    const s = start > `${y}-01-01` ? start : `${y}-01-01`;
    const e = end < `${y}-12-31` ? end : `${y}-12-31`;
    const d = await workingDays(s, e, halfDay && start === end);
    if (d) out[y] = d;
  }
  return out;
}
// Used / pending days per user and leave type within a year, counting only the days inside that year.
async function usageInYear(year, userId) {
  const rows = await q.all(`SELECT user_id, leave_type_id, status, start_date, end_date, days FROM leaves
    WHERE status IN ('approved','pending') AND start_date <= ? AND end_date >= ?${userId ? ' AND user_id = ?' : ''}`,
  `${year}-12-31`, `${year}-01-01`, ...(userId ? [userId] : []));
  const map = {};
  for (const r of rows) {
    const k = `${r.user_id}:${r.leave_type_id}`;
    map[k] = map[k] || { approved: 0, pending: 0 };
    map[k][r.status] += await daysInYear(r, year);
  }
  return map;
}

async function balances(user, year) {
  const types = await q.all('SELECT * FROM leave_types WHERE active = 1 ORDER BY sort, id');
  const usage = await usageInYear(year, user.id);
  const out = [];
  for (const t of types) {
    const u = usage[`${user.id}:${t.id}`] || { approved: 0, pending: 0 };
    const ent = await entitlement(user, t, year);
    out.push({ type: t, entitled: ent, used: u.approved, pending: u.pending, remaining: ent == null ? null : ent - u.approved - u.pending });
  }
  return out;
}

const money = (cents) => 'RM ' + (cents / 100).toLocaleString('en-MY', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmtDate = (iso) => iso ? new Date(iso.slice(0, 10) + 'T00:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }) : '';
function fmtDateTime(sqlTs) { // stored as UTC 'YYYY-MM-DD HH:MM:SS'
  if (!sqlTs) return '';
  return new Date(sqlTs.replace(' ', 'T') + 'Z').toLocaleString('en-GB', { timeZone: config.timezone, day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}
function klStamp(sqlTs) { // UTC 'YYYY-MM-DD HH:MM:SS' -> KL 'YYYY-MM-DD HH:MM' (for exports)
  if (!sqlTs) return '';
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: config.timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(sqlTs.replace(' ', 'T') + 'Z')).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}
const fmtDateKL = (sqlTs) => sqlTs ? fmtDate(klStamp(sqlTs)) : '';
const csvCell = (v) => { let s = v == null ? '' : String(v); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return '"' + s.replace(/"/g, '""') + '"'; };

module.exports = { todayKL, isISODate, addDays, dow, workingDays, serviceYears, entitlement, balances, daysInYear, splitByYear, usageInYear, money, fmtDate, fmtDateTime, klStamp, fmtDateKL, csvCell };
