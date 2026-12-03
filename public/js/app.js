(function () {
  'use strict';
  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));

  // ---- Loading bar (top of screen) while the next page loads ----
  const bar = document.createElement('div');
  bar.id = 'loadbar'; bar.innerHTML = '<i></i>';
  document.body.appendChild(bar);
  let barTimer;
  function startBar() {
    bar.classList.remove('done'); bar.classList.add('on');
    clearTimeout(barTimer); barTimer = setTimeout(stopBar, 10000); // never stick forever
  }
  function stopBar() {
    clearTimeout(barTimer);
    bar.classList.add('done');
    setTimeout(() => bar.classList.remove('on', 'done'), 250);
  }
  window.addEventListener('pageshow', () => { stopBar(); $$('.btn.is-loading').forEach((b) => { b.classList.remove('is-loading'); b.disabled = false; }); });
  document.addEventListener('click', (e) => {
    const a = e.target.closest('a[href]');
    if (!a || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const href = a.getAttribute('href');
    if (!href || href.startsWith('#') || a.target === '_blank' || a.hasAttribute('download')) return;
    if (/export\.csv|\/template\/|download=1|\/receipt|\/image|\/file\//.test(href)) return; // file downloads don't change page
    const url = new URL(href, location.href);
    if (url.origin !== location.origin) return;
    if (url.pathname === location.pathname && url.search === location.search && url.hash) return;
    startBar();
  });
  // Show a spinner on the button that was pressed, and block double-submits.
  function startSubmit(form, btn) {
    startBar();
    btn = btn || form.querySelector('button[type=submit], button:not([type])');
    if (btn) { btn.classList.add('is-loading'); btn.setAttribute('aria-busy', 'true'); }
    setTimeout(() => $$('button[type=submit], button:not([type])', form).forEach((b) => { b.disabled = true; }), 0);
  }
  window.__nayaStartSubmit = startSubmit;

  // Any submit that isn't stopped (validation passed, confirmation given) shows loading state.
  document.addEventListener('submit', (e) => {
    setTimeout(() => { if (!e.defaultPrevented && e.target.method !== 'get') startSubmit(e.target, e.submitter); else if (!e.defaultPrevented) startBar(); }, 0);
  });

  // Mobile sidebar
  $$('[data-toggle-nav]').forEach((b) => b.addEventListener('click', () => document.body.classList.toggle('nav-open')));
  document.addEventListener('click', (e) => {
    if (document.body.classList.contains('nav-open') && !e.target.closest('.sidebar') && !e.target.closest('[data-toggle-nav]')) document.body.classList.remove('nav-open');
  });

  // ---- Confirmation pop-up for every action form ----
  // Message comes from data-confirm on the clicked button, or on the form.
  // Optional: data-confirm-ok (button text), data-confirm-tone (primary|success|danger),
  //           data-require="fieldId" + data-require-msg (field must be filled first).
  let modal;
  function buildModal() {
    modal = document.createElement('div');
    modal.className = 'modal-backdrop';
    modal.innerHTML = '<div class="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title">'
      + '<div class="modal-icon"></div><h2 id="modal-title"></h2><p class="modal-msg"></p>'
      + '<div class="modal-actions"><button type="button" class="btn ghost" data-act="cancel">Cancel</button>'
      + '<button type="button" class="btn primary" data-act="ok">Confirm</button></div></div>';
    document.body.appendChild(modal);
  }
  function openModal({ title, message, ok, tone, alertOnly }) {
    if (!modal) buildModal();
    return new Promise((resolve) => {
      const okBtn = modal.querySelector('[data-act="ok"]');
      const cancelBtn = modal.querySelector('[data-act="cancel"]');
      modal.querySelector('#modal-title').textContent = title;
      modal.querySelector('.modal-msg').textContent = message;
      modal.querySelector('.modal-icon').className = 'modal-icon ' + (tone || 'primary');
      modal.querySelector('.modal-icon').textContent = tone === 'danger' ? '!' : tone === 'success' ? '✓' : '?';
      okBtn.textContent = ok || 'Confirm';
      okBtn.className = 'btn ' + (tone === 'danger' ? 'danger solid' : tone === 'success' ? 'success' : 'primary');
      cancelBtn.style.display = alertOnly ? 'none' : '';
      const last = document.activeElement;
      const close = (val) => {
        modal.classList.remove('open'); document.removeEventListener('keydown', onKey);
        okBtn.onclick = cancelBtn.onclick = modal.onclick = null;
        if (last && last.focus) last.focus();
        resolve(val);
      };
      const onKey = (e) => {
        if (e.key === 'Escape') close(false);
        if (e.key === 'Tab') { e.preventDefault(); (document.activeElement === okBtn && !alertOnly ? cancelBtn : okBtn).focus(); }
      };
      okBtn.onclick = () => close(true);
      cancelBtn.onclick = () => close(false);
      modal.onclick = (e) => { if (e.target === modal) close(false); };
      document.addEventListener('keydown', onKey);
      modal.classList.add('open');
      setTimeout(() => okBtn.focus(), 30);
    });
  }
  document.addEventListener('submit', (e) => {
    const form = e.target;
    if (form.dataset.confirmed === '1') { form.dataset.confirmed = ''; return; }
    const btn = e.submitter && e.submitter.dataset.confirm ? e.submitter : null;
    const src = btn || (form.dataset.confirm ? form : null);
    if (!src) return;
    e.preventDefault();
    const reqId = src.dataset.require;
    if (reqId) {
      const field = document.getElementById(reqId);
      if (field && !field.value.trim()) {
        openModal({ title: 'One more thing', message: src.dataset.requireMsg || 'Please fill in the required field first.', ok: 'OK', tone: 'primary', alertOnly: true })
          .then(() => field.focus());
        return;
      }
    }
    const label = (e.submitter && e.submitter.textContent.trim()) || 'Confirm';
    openModal({ title: (src.dataset.confirmOk || label) + '?', message: src.dataset.confirm, ok: src.dataset.confirmOk || label, tone: src.dataset.confirmTone })
      .then((yes) => {
        if (!yes) return;
        form.dataset.confirmed = '1';
        const sub = e.submitter;
        // Re-submit with the same button so formaction (e.g. Reject) is respected.
        if (form.requestSubmit && sub) form.requestSubmit(sub); else { startSubmit(form); form.submit(); }
      });
  });

  // Clickable table rows
  $$('tr[data-href]').forEach((tr) => tr.addEventListener('click', (e) => { if (!e.target.closest('a,button,form,input')) window.location = tr.dataset.href; }));

  // Copy buttons
  $$('[data-copy]').forEach((b) => b.addEventListener('click', () => {
    const text = b.dataset.copy;
    (navigator.clipboard ? navigator.clipboard.writeText(text) : Promise.reject()).then(() => {
      const old = b.textContent; b.textContent = 'Copied ✓'; setTimeout(() => { b.textContent = old; }, 1600);
    }).catch(() => window.prompt('Copy this:', text));
  }));

  // Show / hide password
  $$('[data-pw-toggle]').forEach((b) => b.addEventListener('click', () => {
    const i = document.getElementById(b.dataset.pwToggle);
    i.type = i.type === 'password' ? 'text' : 'password';
    b.textContent = i.type === 'password' ? 'SHOW' : 'HIDE';
  }));

  // Live password rules
  const pw = $('#password');
  const rules = $('.pw-rules');
  if (pw && rules) {
    const checks = { len: (v) => v.length >= 10, lower: (v) => /[a-z]/.test(v), upper: (v) => /[A-Z]/.test(v), num: (v) => /\d/.test(v) };
    const run = () => $$('li', rules).forEach((li) => li.classList.toggle('ok', checks[li.dataset.rule](pw.value)));
    pw.addEventListener('input', run); run();
  }

  // Leave form: half-day only for single day, and live working-day count
  const lf = $('#leave-form');
  if (lf) {
    const s = $('#start_date'); const e = $('#end_date'); const halfWrap = $('#half-wrap'); const out = $('#days-count');
    const half = () => { const c = $('input[name="half_day"]:checked', lf); return c ? c.value : ''; };
    const update = () => {
      if (s.value && (!e.value || e.value < s.value)) e.value = s.value;
      const single = s.value && s.value === e.value;
      halfWrap.style.display = single ? '' : 'none';
      if (!single) { const full = $('input[name="half_day"][value=""]', lf); if (full) full.checked = true; }
      if (!s.value || !e.value) { out.textContent = '–'; return; }
      out.innerHTML = '<span class="spinner-inline" aria-label="Calculating"></span>';
      fetch(`/leaves/days?start=${encodeURIComponent(s.value)}&end=${encodeURIComponent(e.value)}&half=${encodeURIComponent(half())}&type=${encodeURIComponent(typeSel.value || '')}${lf.dataset.exclude ? '&exclude=' + lf.dataset.exclude : ''}`, { credentials: 'same-origin' })
        .then((r) => r.json()).then((d) => { out.textContent = d.advance ? `${d.days} (${d.days - d.advance} earned + ${d.advance} advance)` : d.days; summary(d.days, d.advance); }).catch(() => { out.textContent = '?'; });
    };
    // The confirmation pop-up repeats exactly what will be submitted.
    const fmt = (v) => new Date(v + 'T00:00:00').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
    const typeSel = $('#leave_type_id');
    function summary(days, adv) {
      const t = typeSel.selectedIndex > 0 ? typeSel.options[typeSel.selectedIndex].text : 'leave';
      const when = s.value === e.value ? fmt(s.value) + (half() ? ` (${half()} half day)` : '') : `${fmt(s.value)} – ${fmt(e.value)}`;
      lf.dataset.confirm = `${t}: ${when}, ${days} working day${days === 1 ? '' : 's'}${adv ? ` (${days - adv} earned + ${adv} advance leave)` : ''}. Submit this request for approval?${adv && lf.dataset.advanceNote ? '\n\n' + lf.dataset.advanceNote : ''}`;
    }
    // Medical certificate: required (and highlighted) for leave types that need one.
    const docInput = $('#leave-doc'); const docLabel = $('[data-doc-label]'); const docHint = $('[data-doc-hint]');
    const syncDoc = () => {
      const opt = typeSel.options[typeSel.selectedIndex];
      const need = !!(opt && opt.dataset.doc === '1');
      if (docInput) docInput.required = need && lf.dataset.hasDoc !== '1';
      if (docLabel) docLabel.innerHTML = need ? 'Medical certificate (MC) <span class="req">*</span>' : 'Supporting document <span class="faint">(optional)</span>';
      if (docHint) docHint.hidden = !need;
    };
    syncDoc();
    typeSel.addEventListener('change', () => { syncDoc(); if (s.value && e.value) update(); });
    [s, e].forEach((i) => i.addEventListener('change', update));
    $$('input[name="half_day"]', lf).forEach((i) => i.addEventListener('change', update));
    update();
  }

  // Claim form: confirmation pop-up repeats the amount and category
  const cf = $('#claim-form');
  if (cf) {
    const amt = $('#amount', cf); const typ = $('#claim_type_id', cf);
    const sync = () => {
      const t = typ.selectedIndex > 0 ? typ.options[typ.selectedIndex].text : 'expense';
      const n = Number(String(amt.value).replace(/[,\s]/g, ''));
      cf.dataset.confirm = n > 0 ? `Submit a ${t} claim for RM ${n.toLocaleString('en-MY', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} for approval?` : 'Submit this claim for approval?';
    };
    amt.addEventListener('input', sync); typ.addEventListener('change', sync); sync();
  }

  // File input label
  $$('.filebox input[type=file]:not([data-multi])').forEach((i) => i.addEventListener('change', () => {
    const lab = i.closest('.filebox').querySelector('[data-file-label]');
    if (i.files[0] && i.files[0].size > 4 * 1024 * 1024) {
      window.alert('This file is larger than 4 MB. Please take a smaller photo or compress the PDF.');
      i.value = ''; if (lab) lab.textContent = 'PDF, JPG, PNG or WEBP · max 4 MB'; return;
    }
    if (lab && i.files[0]) lab.textContent = i.files[0].name + ' · ' + Math.ceil(i.files[0].size / 1024) + ' KB';
  }));

  // Multiple receipts: shrink big photos in the browser so all files fit the 4 MB upload limit.
  const MAX_TOTAL = 4 * 1024 * 1024;
  function shrinkImage(file) {
    if (!/^image\/(jpeg|png|webp)$/.test(file.type) || file.size < 900 * 1024) return Promise.resolve(file);
    return new Promise((resolve) => {
      const url = URL.createObjectURL(file); const img = new Image();
      img.onload = () => {
        const scale = Math.min(1, 1800 / Math.max(img.naturalWidth, img.naturalHeight));
        const cv = document.createElement('canvas'); cv.width = Math.round(img.naturalWidth * scale); cv.height = Math.round(img.naturalHeight * scale);
        const cx = cv.getContext('2d'); cx.fillStyle = '#fff'; cx.fillRect(0, 0, cv.width, cv.height); cx.drawImage(img, 0, 0, cv.width, cv.height);
        URL.revokeObjectURL(url);
        cv.toBlob((b) => resolve(b && b.size < file.size ? new File([b], file.name.replace(/\.\w+$/, '') + '.jpg', { type: 'image/jpeg' }) : file), 'image/jpeg', 0.82);
      };
      img.onerror = () => { URL.revokeObjectURL(url); resolve(file); };
      img.src = url;
    });
  }
  $$('.filebox input[data-multi]').forEach((input) => {
    const lab = input.closest('.filebox').querySelector('[data-file-label]'); const initial = lab ? lab.textContent : '';
    const max = Number(input.dataset.multi) || 5; let busy = false;
    input.addEventListener('change', async () => {
      if (busy) return;
      const picked = Array.from(input.files);
      if (!picked.length) { if (lab) lab.textContent = initial; return; }
      if (picked.length > max) { window.alert(`You can attach up to ${max} receipts per claim.`); input.value = ''; if (lab) lab.textContent = initial; return; }
      busy = true; if (lab) lab.textContent = 'Preparing receipts…';
      const files = await Promise.all(picked.map(shrinkImage));
      const total = files.reduce((n, f) => n + f.size, 0);
      if (total > MAX_TOTAL) {
        window.alert(`These receipts add up to ${(total / 1048576).toFixed(1)} MB, over the 4 MB limit. Please remove one or use a smaller PDF.`);
        input.value = ''; if (lab) lab.textContent = initial; busy = false; return;
      }
      try { const dt = new DataTransfer(); files.forEach((f) => dt.items.add(f)); input.files = dt.files; } catch (e) { /* older browsers: send the originals */ }
      if (lab) lab.textContent = `${files.length} receipt${files.length === 1 ? '' : 's'} · ${files.map((f) => f.name).join(', ')} · ${Math.ceil(total / 1024)} KB`;
      busy = false;
    });
  });

  // Editing a claim: strike through receipts ticked for removal
  $$('[data-remove-file]').forEach((c) => c.addEventListener('change', () => c.closest('li').classList.toggle('removing', c.checked)));

  // Calendar invite guests: tick / untick all, live count
  const guestBoxes = $$('.guest-list input[name=guest]'); const guestCount = $('[data-guest-count]');
  const countGuests = () => { if (guestCount) guestCount.textContent = guestBoxes.filter((b) => b.checked).length; };
  guestBoxes.forEach((b) => b.addEventListener('change', countGuests));
  $$('[data-guests]').forEach((btn) => btn.addEventListener('click', () => { guestBoxes.forEach((b) => { b.checked = btn.dataset.guests === 'all'; }); countGuests(); }));

  // Announcement form: show the person picker only for "One person", and preview the image
  const annForm = $('#ann-form');
  if (annForm) {
    const wrap = $('#target-wrap'); const sel = $('#target_user_id');
    const sync = () => { const one = $('input[name="audience"]:checked', annForm).value === 'user'; wrap.style.display = one ? '' : 'none'; sel.required = one; };
    $$('input[name="audience"]', annForm).forEach((r) => r.addEventListener('change', sync)); sync();
    const img = $('#ann-image'); const prev = $('#ann-preview');
    img.addEventListener('change', () => { if (img.files[0]) { prev.src = URL.createObjectURL(img.files[0]); prev.hidden = false; } else prev.hidden = true; });
  }

  // "Replace…" buttons: choosing a file submits the form (with the usual confirmation)
  $$('input[type=file][data-autoform]').forEach((i) => i.addEventListener('change', () => {
    if (!i.files[0]) return;
    if (i.files[0].size > 4 * 1024 * 1024) { window.alert('This file is larger than 4 MB.'); i.value = ''; return; }
    i.form.requestSubmit ? i.form.requestSubmit() : i.form.submit();
  }));

  // Reorder lists (claim categories): move items up/down, then Save.
  $$('.sortable').forEach((list) => {
    const renumber = () => $$('[data-sort-item]', list).forEach((li, i) => {
      const n = li.querySelector('.sort-num'); if (n) n.textContent = i + 1;
      const up = li.querySelector('[data-move=up]'); const dn = li.querySelector('[data-move=down]');
      if (up) up.disabled = i === 0;
      if (dn) dn.disabled = !li.nextElementSibling;
    });
    list.addEventListener('click', (e) => {
      const b = e.target.closest('[data-move]'); if (!b) return;
      const li = b.closest('[data-sort-item]');
      const other = b.dataset.move === 'up' ? li.previousElementSibling : li.nextElementSibling;
      if (!other) return;
      if (b.dataset.move === 'up') list.insertBefore(li, other); else list.insertBefore(other, li);
      li.classList.remove('moved'); void li.offsetWidth; li.classList.add('moved');
      renumber();
      const hint = list.closest('form').querySelector('.sort-hint'); if (hint) hint.hidden = false;
      b.focus();
    });
    renumber();
  });

  // Auto-submit filter selects
  $$('form[data-autosubmit] select').forEach((sel) => sel.addEventListener('change', () => sel.form.submit()));
})();
