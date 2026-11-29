'use strict';
const express = require('express');
const { q } = require('../db');

const router = express.Router();

// One list for everything. Announcements are notifications whose link points to /announcements/.
const kindOf = (n) => (n.link || '').startsWith('/announcements/') ? 'announcement'
  : (n.link || '').startsWith('/leaves/') ? 'leave' : (n.link || '').startsWith('/claims/') ? 'claim' : 'general';

router.get('/', async (req, res) => {
  const tab = ['announcements', 'updates'].includes(req.query.tab) ? req.query.tab : 'all';
  const rows = (await q.all(`SELECT n.*, a.image IS NOT NULL has_image, a.id ann_id FROM notifications n
      LEFT JOIN announcements a ON n.link = '/announcements/' || a.id
      WHERE n.user_id=? ORDER BY n.created_at DESC, n.id DESC LIMIT 300`, req.user.id))
    .map((n) => ({ ...n, kind: kindOf(n) }));
  const unreadAnn = rows.filter((n) => n.kind === 'announcement' && !n.is_read).length;
  const unreadUpd = rows.filter((n) => n.kind !== 'announcement' && !n.is_read).length;
  const items = tab === 'announcements' ? rows.filter((n) => n.kind === 'announcement')
    : tab === 'updates' ? rows.filter((n) => n.kind !== 'announcement') : rows;
  res.render('notifications', { title: 'Notifications', items, tab, unreadAnn, unreadUpd });
});

router.post('/read-all', async (req, res) => {
  await q.run('UPDATE notifications SET is_read=1 WHERE user_id=?', req.user.id);
  res.redirect('/notifications');
});

router.post('/:id/open', async (req, res) => {
  const n = /^\d+$/.test(req.params.id) && await q.get('SELECT * FROM notifications WHERE id=? AND user_id=?', Number(req.params.id), req.user.id);
  if (!n) return res.redirect('/notifications');
  await q.run('UPDATE notifications SET is_read=1 WHERE id=?', n.id);
  // Only follow internal links
  res.redirect(n.link && n.link.startsWith('/') && !n.link.startsWith('//') ? n.link : '/notifications');
});

module.exports = router;
