'use strict';
const express = require('express');
const { q } = require('../db');
const { can } = require('../security');
const { todayKL, addDays, dow } = require('../utils');

const router = express.Router();

router.get('/', async (req, res) => {
  const today = todayKL();
  const m = /^\d{4}-(0[1-9]|1[0-2])$/.test(req.query.m || '') ? req.query.m : today.slice(0, 7);
  const first = `${m}-01`;
  const [y, mo] = m.split('-').map(Number);
  const last = new Date(Date.UTC(y, mo, 0)).toISOString().slice(0, 10);
  const gridStart = addDays(first, -((dow(first) + 6) % 7));       // Monday on/before the 1st
  const gridEnd = addDays(last, (7 - dow(last)) % 7);               // Sunday on/after month end
  const showPending = req.query.pending !== '0';

  const holidays = await q.all('SELECT * FROM holidays WHERE date BETWEEN ? AND ? ORDER BY date', gridStart, gridEnd);
  const pendingClause = !showPending ? '' : can(req.user, 'viewAll') ? " OR l.status='pending'" : " OR (l.status='pending' AND l.user_id = ?)";
  const params = [gridEnd, gridStart];
  if (showPending && !can(req.user, 'viewAll')) params.push(req.user.id);
  const leaves = await q.all(`SELECT l.id, l.user_id, l.start_date, l.end_date, l.half_day, l.status, u.name, t.name type_name, t.color
    FROM leaves l JOIN users u ON u.id=l.user_id JOIN leave_types t ON t.id=l.leave_type_id
    WHERE l.start_date <= ? AND l.end_date >= ? AND (l.status='approved'${pendingClause}) ORDER BY u.name`, ...params);

  const weeks = [];
  for (let d = gridStart; d <= gridEnd; d = addDays(d, 7)) {
    const week = [];
    for (let i = 0; i < 7; i++) {
      const day = addDays(d, i);
      const w = dow(day);
      week.push({
        date: day, num: Number(day.slice(8)), inMonth: day.slice(0, 7) === m, today: day === today, weekend: w === 0 || w === 6,
        holidays: holidays.filter((h) => h.date === day),
        leaves: (w === 0 || w === 6) ? [] : leaves.filter((l) => l.start_date <= day && l.end_date >= day),
      });
    }
    weeks.push(week);
  }
  const prev = new Date(Date.UTC(y, mo - 2, 1)).toISOString().slice(0, 7);
  const next = new Date(Date.UTC(y, mo, 1)).toISOString().slice(0, 7);
  const label = new Date(Date.UTC(y, mo - 1, 1)).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const monthHolidays = holidays.filter((h) => h.date.slice(0, 7) === m);
  const monthLeaves = leaves.filter((l) => l.end_date >= first && l.start_date <= last);
  res.render('calendar', { title: 'Calendar', weeks, label, m, prev, next, monthHolidays, monthLeaves, showPending, thisMonth: today.slice(0, 7) });
});

module.exports = router;
