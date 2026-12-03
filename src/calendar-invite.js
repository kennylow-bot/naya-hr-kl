'use strict';
// Calendar invites for approved leave.
// Sent by email from the Naya HR mailbox (MAIL_FROM, e.g. digital@naya.asia) as a standard iCalendar
// invitation, so it lands in each guest's Google Calendar or Outlook calendar without any Google setup.
const config = require('./config');
const { q } = require('./db');
const { sendRaw } = require('./notify');
const { addDays } = require('./utils');

const getSetting = async (key, fallback) => {
  const r = await q.get('SELECT value FROM app_settings WHERE key = ?', key);
  return r ? r.value : fallback;
};
const setSetting = (key, value) => q.run('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, String(value));

async function calendarSettings() {
  return {
    enabled: (await getSetting('cal_invites', '0')) === '1',
    includeApplicant: (await getSetting('cal_include_applicant', '1')) === '1',
  };
}

const fromAddress = () => { const m = /<([^>]+)>/.exec(config.smtp.from); return (m ? m[1] : config.smtp.from).trim(); };
const esc = (s) => String(s || '').replace(/\\/g, '\\\\').replace(/;/g, '\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
// RFC 5545: lines longer than 75 octets are folded.
function fold(line) {
  const out = []; let buf = Buffer.from(line, 'utf8');
  while (buf.length > 75) {
    let cut = 75; while (cut > 0 && (buf[cut] & 0xc0) === 0x80) cut--; // don't split a UTF-8 character
    out.push(buf.slice(0, cut).toString('utf8')); buf = Buffer.concat([Buffer.from(' '), buf.slice(cut)]);
  }
  out.push(buf.toString('utf8'));
  return out.join('\r\n');
}
const stamp = (d = new Date()) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
const ymd = (iso) => iso.replace(/-/g, '');

// Half days are timed (KL office hours, UTC+8 all year): AM 09:00–13:00, PM 14:00–18:00. Full days are all-day events.
function when(l) {
  if (l.half_day === 'AM') return [`DTSTART:${ymd(l.start_date)}T010000Z`, `DTEND:${ymd(l.start_date)}T050000Z`];
  if (l.half_day === 'PM') return [`DTSTART:${ymd(l.start_date)}T060000Z`, `DTEND:${ymd(l.start_date)}T100000Z`];
  return [`DTSTART;VALUE=DATE:${ymd(l.start_date)}`, `DTEND;VALUE=DATE:${ymd(addDays(l.end_date, 1))}`];
}

function buildIcs(l, guests, method, seq) {
  const org = fromAddress();
  const title = `${l.user_name} – ${l.type_name}${l.half_day ? ` (${l.half_day})` : ''}`;
  const lines = [
    'BEGIN:VCALENDAR', 'PRODID:-//NAYA//Naya HR//EN', 'VERSION:2.0', 'CALSCALE:GREGORIAN', `METHOD:${method}`,
    'BEGIN:VEVENT', `UID:leave-${l.id}@naya-hr`, `SEQUENCE:${seq}`, `DTSTAMP:${stamp()}`, ...when(l),
    `SUMMARY:${esc(title)}`,
    `DESCRIPTION:${esc(`${l.user_name} is on ${l.type_name}. ${l.days} working day(s). Sent automatically by Naya HR.`)}`,
    `ORGANIZER;CN=Naya HR:mailto:${org}`,
    ...guests.map((g) => `ATTENDEE;CN=${esc(g.name)};ROLE=OPT-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=FALSE:mailto:${g.email}`),
    'TRANSP:TRANSPARENT', 'X-MICROSOFT-CDO-BUSYSTATUS:FREE', 'X-MICROSOFT-CDO-ALLDAYEVENT:' + (l.half_day ? 'FALSE' : 'TRUE'),
    `STATUS:${method === 'CANCEL' ? 'CANCELLED' : 'CONFIRMED'}`,
    'END:VEVENT', 'END:VCALENDAR',
  ];
  return lines.map(fold).join('\r\n') + '\r\n';
}

async function guestList(applicantId) {
  const s = await calendarSettings();
  const users = await q.all('SELECT id, name, email FROM users WHERE is_active = 1 AND cal_guest = 1 ORDER BY name');
  return users.filter((u) => s.includeApplicant || u.id !== applicantId);
}

// Called when leave is approved. Returns the emails invited (also stored on the leave for cancellations).
async function sendLeaveInvite(l) {
  const s = await calendarSettings();
  if (!s.enabled) return [];
  const guests = await guestList(l.user_id);
  if (!guests.length) return [];
  const seq = (l.cal_seq || 0);
  const ics = buildIcs(l, guests, 'REQUEST', seq);
  const range = l.start_date === l.end_date ? l.start_date : `${l.start_date} to ${l.end_date}`;
  // One email to all guests (not one each), to stay well under Microsoft 365's 30-messages-per-minute limit.
  const ok = await sendRaw({
    to: guests.map((g) => g.email), subject: `${l.user_name} – ${l.type_name} (${range})`,
    text: `${l.user_name} is on ${l.type_name}: ${range}, ${l.days} working day(s).\n\nThis calendar entry was added automatically by Naya HR.`,
    icalEvent: { method: 'REQUEST', filename: 'leave.ics', content: ics },
  });
  if (!ok) return [];
  const emails = guests.map((g) => g.email);
  await q.run('UPDATE leaves SET cal_guests = ?, cal_seq = ? WHERE id = ?', JSON.stringify(emails), seq, l.id);
  return emails;
}

// Called when approved leave is revoked or deleted: removes the event from the guests' calendars.
async function cancelLeaveInvite(l) {
  let emails = [];
  try { emails = JSON.parse(l.cal_guests || '[]'); } catch (e) { emails = []; }
  if (!emails.length) return false;
  const seq = (l.cal_seq || 0) + 1;
  const ics = buildIcs(l, emails.map((e) => ({ email: e, name: e })), 'CANCEL', seq);
  const ok = await sendRaw({
    to: emails, subject: `Cancelled: ${l.user_name} – ${l.type_name}`,
    text: `${l.user_name}'s ${l.type_name} has been cancelled. The calendar entry has been removed.\n\nSent automatically by Naya HR.`,
    icalEvent: { method: 'CANCEL', filename: 'cancel.ics', content: ics },
  });
  if (ok) await q.run('UPDATE leaves SET cal_guests = NULL, cal_seq = ? WHERE id = ?', seq, l.id).catch(() => {});
  return ok;
}

module.exports = { calendarSettings, setSetting, sendLeaveInvite, cancelLeaveInvite, buildIcs, fromAddress };
