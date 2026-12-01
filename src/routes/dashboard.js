'use strict';
const express = require('express');
const { q } = require('../db');
const { can } = require('../security');
const { todayKL, addDays, balances } = require('../utils');

const router = express.Router();

router.get('/', async (req, res) => {
  const u = req.user;
  const today = todayKL();
  const year = Number(today.slice(0, 4));
  const weekEnd = addDays(today, 14);
  const data = {
    title: 'Dashboard',
    today,
    balances: (await balances(u, year)).filter((b) => b.entitled !== null && (b.type.rule || b.used || b.pending)).slice(0, 4),
    holidays: await q.all('SELECT * FROM holidays WHERE date >= ? ORDER BY date LIMIT 8', today),
    onLeave: await q.all(`SELECT l.*, u.name, t.name type_name, t.color FROM leaves l JOIN users u ON u.id=l.user_id JOIN leave_types t ON t.id=l.leave_type_id
                    WHERE l.status='approved' AND l.end_date >= ? AND l.start_date <= ? ORDER BY l.start_date LIMIT 8`, today, weekEnd),
    myLeaves: await q.all(`SELECT l.*, t.name type_name, t.color FROM leaves l JOIN leave_types t ON t.id=l.leave_type_id WHERE l.user_id=? ORDER BY l.created_at DESC LIMIT 8`, u.id),
    myClaims: await q.all(`SELECT c.*, t.name type_name FROM claims c JOIN claim_types t ON t.id=c.claim_type_id WHERE c.user_id=? ORDER BY c.created_at DESC LIMIT 8`, u.id),
    stats: null,
    pending: [],
    approverView: false,
    latestAnn: await q.get("SELECT id, title, body, created_at FROM announcements WHERE audience='all' OR target_user_id=? ORDER BY created_at DESC, id DESC LIMIT 1", u.id),
  };
  if (can(u, 'viewAll')) {
    data.stats = {
      pendingLeaves: (await q.get("SELECT COUNT(*) c FROM leaves WHERE status='pending' AND editing=0")).c,
      pendingClaims: (await q.get("SELECT COUNT(*) c FROM claims WHERE status='pending' AND editing=0")).c,
      pendingClaimAmt: (await q.get("SELECT COALESCE(SUM(amount_cents),0) s FROM claims WHERE status='pending' AND editing=0")).s,
      staff: (await q.get('SELECT COUNT(*) c FROM users WHERE is_active=1')).c,
      outToday: (await q.get("SELECT COUNT(DISTINCT user_id) c FROM leaves WHERE status='approved' AND ? BETWEEN start_date AND end_date", today)).c,
    };
  }
  // Pending requests: everything for owner & super admin; assigned approvers see the people they approve for.
  const owner = u.role === 'owner' ? 1 : 0;
  const viewAll = can(u, 'viewAll') ? 1 : 0;
  if (viewAll || res.locals.isLeaveApprover || res.locals.isClaimApprover) {
    data.pending = await q.all(`SELECT * FROM (
        SELECT 'leave' kind, l.id, u.name, t.name label, l.start_date d1, l.end_date d2, l.days, NULL amount_cents, l.created_at AS created_at,
          CASE WHEN ? = 1 THEN 1 WHEN u.leave_approver_id = ? AND l.user_id != ? THEN 1 ELSE 0 END can_approve
        FROM leaves l JOIN users u ON u.id=l.user_id JOIN leave_types t ON t.id=l.leave_type_id WHERE l.status='pending' AND l.editing=0
      UNION ALL
        SELECT 'claim', c.id, u.name, t.name, c.expense_date, NULL, NULL, c.amount_cents, c.created_at,
          CASE WHEN ? = 1 THEN 1 WHEN u.claim_approver_id = ? AND c.user_id != ? THEN 1 ELSE 0 END
        FROM claims c JOIN users u ON u.id=c.user_id JOIN claim_types t ON t.id=c.claim_type_id WHERE c.status='pending' AND c.editing=0)
      WHERE ? = 1 OR can_approve = 1
      ORDER BY can_approve DESC, created_at LIMIT 30`, owner, u.id, u.id, owner, u.id, u.id, viewAll);
    data.approverView = true;
  }
  res.render('dashboard', data);
});

router.get('/profile', async (req, res) => {
  const year = Number(todayKL().slice(0, 4));
  res.render('profile', { title: 'My profile', balances: await balances(req.user, year), year });
});

module.exports = router;
