/* =========================================================
   ORBISYNC — Security window (two-factor authentication, signed-in devices, company rule)
   Opened from the user menu ("Security"), from Team & settings ("2FA on/off" per person) and, when the company or the
   platform-owner role requires two-factor, on its own until setup is finished.
   Builds everything with DOM calls (no HTML strings). The only server markup used is the QR image, parsed as XML.
   Relies on helpers from script.js: getAuthHeaders, hasPermission, notify.
   ========================================================= */
(function () {
  const modal = document.getElementById('securityModal');
  const body = document.getElementById('securityBody');
  const closeButton = document.getElementById('closeSecurity');
  if (!modal || !body) return;

  let forced = false;
  let showing = 0; // bumped on every render, so a slow answer from an older render is ignored

  const text = (tag, className, value) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (value !== undefined && value !== null) node.textContent = String(value);
    return node;
  };
  const button = (label, className = 'btn btn-ghost small', onClick) => {
    const node = text('button', className, label);
    node.type = 'button';
    if (onClick) node.addEventListener('click', onClick);
    return node;
  };
  function field(label, attrs) {
    const wrap = text('label', 'span-2', label);
    const input = Object.assign(document.createElement('input'), attrs);
    wrap.append(input);
    return { wrap, input };
  }
  async function api(method, url, payload) {
    const response = await fetch(url, { method, headers: getAuthHeaders(), body: payload === undefined ? undefined : JSON.stringify(payload) });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error(data.message || 'The request failed.'), { code: data.code });
    return data;
  }
  const when = (iso) => {
    if (!iso) return 'unknown';
    return typeof formatTimestamp === 'function' ? formatTimestamp(iso) : new Date(iso).toLocaleString();
  };

  function setOpen(open) { modal.classList.toggle('hidden', !open); }
  function close() { if (!forced) setOpen(false); }
  closeButton?.addEventListener('click', close);
  modal.addEventListener('click', (event) => { if (event.target === modal) close(); });
  document.addEventListener('keydown', (event) => { if (event.key === 'Escape' && !modal.classList.contains('hidden')) close(); });

  function section(title, hint) {
    const box = text('section', 'sec-section');
    box.append(text('h3', 'sec-title', title));
    if (hint) box.append(text('p', 'muted', hint));
    return box;
  }
  const message = () => { const node = text('p', 'shipment-form-message', ''); node.setAttribute('role', 'status'); return node; };
  const loading = () => body.replaceChildren(text('p', 'muted', 'Loading…'));
  const failed = (error) => body.replaceChildren(text('p', 'shipment-form-message', error.message), button('Try again', 'btn btn-ghost small', () => openSelf()));

  /* ---------- backup codes: shown once, saved by the person ---------- */
  function showBackupCodes(codes, onDone) {
    const box = section('Your backup codes', 'Each code works once, if you lose your phone. Save them somewhere safe now: they are shown only this one time.');
    const grid = text('div', 'sec-codes');
    for (const code of codes) grid.append(text('code', '', code));
    const copy = button('Copy', 'btn btn-ghost small', async () => {
      try { await navigator.clipboard.writeText(codes.join('\n')); notify('Backup codes copied.', 'ok'); } catch (error) { notify('Copy did not work. Use Download.', 'error'); }
    });
    const download = button('Download', 'btn btn-ghost small', () => {
      const url = URL.createObjectURL(new Blob([`Orbisync backup codes\n${codes.join('\n')}\n`], { type: 'text/plain' }));
      const link = Object.assign(document.createElement('a'), { href: url, download: 'veyra-backup-codes.txt' });
      document.body.append(link); link.click(); link.remove(); URL.revokeObjectURL(url);
    });
    const saved = Object.assign(document.createElement('input'), { type: 'checkbox', id: 'secSaved' });
    const savedLabel = text('label', 'sec-check', 'I saved these codes');
    savedLabel.prepend(saved);
    const done = button('Done', 'btn btn-primary', onDone);
    done.disabled = true;
    saved.addEventListener('change', () => { done.disabled = !saved.checked; });
    const row = text('div', 'sec-row');
    row.append(copy, download);
    box.append(grid, row, savedLabel, done);
    body.replaceChildren(box);
  }

  /* ---------- set up: password, then QR and first code ---------- */
  function renderSetupStart(card) {
    const form = text('form', 'sec-form');
    const password = field('Your password', { name: 'currentPassword', type: 'password', autocomplete: 'current-password', maxLength: 200, required: true });
    const note = message();
    const go = text('button', 'btn btn-primary', 'Continue');
    go.type = 'submit';
    form.append(password.wrap, go, note);
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      go.disabled = true;
      try { renderSetupCode(card, await api('POST', '/api/me/mfa/setup', { currentPassword: password.input.value })); }
      catch (error) { note.textContent = error.message; go.disabled = false; }
    });
    card.replaceChildren(card.querySelector('.sec-title'), text('p', 'muted', 'Confirm it is you. Then you will scan a QR code with an authenticator app (Google Authenticator, Microsoft Authenticator, 1Password, Authy).'), form);
    password.input.focus();
  }

  function renderSetupCode(card, setup) {
    const qr = text('div', 'sec-qr');
    try {
      const svg = new DOMParser().parseFromString(setup.qrSvg, 'image/svg+xml').documentElement;
      if (svg.nodeName === 'svg') qr.append(document.importNode(svg, true));
    } catch (error) { /* the key below works without the picture */ }
    const key = text('code', 'sec-key', String(setup.secret).replace(/(.{4})/g, '$1 ').trim());
    const form = text('form', 'sec-form');
    const code = field('6-digit code from the app', { name: 'code', type: 'text', inputMode: 'numeric', autocomplete: 'one-time-code', maxLength: 7, required: true });
    const note = message();
    const go = text('button', 'btn btn-primary', 'Turn on');
    go.type = 'submit';
    form.append(code.wrap, go, note);
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      go.disabled = true;
      try {
        const result = await api('POST', '/api/me/mfa/confirm', { code: code.input.value });
        notify('Two-factor authentication is on. Other devices were signed out.', 'ok');
        showBackupCodes(result.backupCodes, () => { if (forced) location.reload(); else openSelf(); });
      } catch (error) { note.textContent = error.message; go.disabled = false; }
    });
    card.replaceChildren(card.querySelector('.sec-title'),
      text('p', 'muted', '1. Scan this picture with your authenticator app, or type the key by hand.'), qr, key,
      text('p', 'muted', '2. Type the 6-digit code the app shows.'), form);
    code.input.focus();
  }

  // A form that asks for the password and a code, then runs one action (new backup codes, switch off).
  function renderConfirmAction(card, { label, hint, run }) {
    const form = text('form', 'sec-form');
    const password = field('Your password', { name: 'currentPassword', type: 'password', autocomplete: 'current-password', maxLength: 200, required: true });
    const code = field('Code from the app (or a backup code)', { name: 'code', type: 'text', autocomplete: 'one-time-code', maxLength: 20, required: true });
    const note = message();
    const go = text('button', 'btn btn-primary', label);
    go.type = 'submit';
    form.append(password.wrap, code.wrap, go, note);
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      go.disabled = true;
      try { await run({ currentPassword: password.input.value, code: code.input.value }); }
      catch (error) { note.textContent = error.message; go.disabled = false; }
    });
    card.replaceChildren(card.querySelector('.sec-title'), text('p', 'muted', hint), form);
    password.input.focus();
  }

  function mfaCard(status) {
    const card = section('Two-factor authentication', null);
    if (!status.enabled) {
      card.append(text('p', 'muted', 'Adds a code from your phone to your password. Even if someone learns your password, they cannot sign in.'));
      const start = button('Set up', 'btn btn-primary small', () => renderSetupStart(card));
      card.append(start);
      return card;
    }
    const left = status.backupCodesLeft;
    card.append(text('p', '', 'On. You are asked for a code from your authenticator app each time you sign in.'));
    card.append(text('p', left <= 3 ? 'sec-warn' : 'muted', left === 0 ? 'You have no backup codes left. Make new ones.' : `${left} backup code${left === 1 ? '' : 's'} left.`));
    const row = text('div', 'sec-row');
    row.append(button('New backup codes', 'btn btn-ghost small', () => renderConfirmAction(card, {
      label: 'Make new codes', hint: 'The old backup codes stop working.',
      run: async (values) => showBackupCodes((await api('POST', '/api/me/mfa/backup-codes', values)).backupCodes, () => openSelf())
    })));
    if (status.required) {
      row.append(text('span', 'muted', status.companyRequires ? 'Your company requires it, so it cannot be turned off.' : 'Required for your role.'));
    } else {
      row.append(button('Turn off', 'btn btn-ghost small', () => renderConfirmAction(card, {
        label: 'Turn off', hint: 'Other devices will be signed out.',
        run: async (values) => { await api('POST', '/api/me/mfa/disable', values); notify('Two-factor authentication is off.', 'info'); openSelf(); }
      })));
    }
    card.append(row);
    return card;
  }

  /* ---------- signed-in devices ---------- */
  function deviceRows(sessions, { onSignOut }) {
    const list = text('ul', 'sec-list');
    if (!sessions.length) list.append(text('li', 'muted', 'No other devices are signed in.'));
    for (const item of sessions) {
      const row = text('li', 'sec-row');
      const meta = text('div', 'sec-meta');
      const title = text('strong', '', item.device);
      if (item.current) title.after(text('span', 'sec-badge', 'This device'));
      meta.append(title, text('span', 'muted', `${item.ip ? `${item.ip} · ` : ''}last active ${when(item.lastSeenAt)}${item.twoFactor ? ' · two-factor' : ''}`));
      row.append(meta);
      if (!item.current && onSignOut) row.append(button('Sign out', 'btn btn-ghost small', () => onSignOut(item)));
      list.append(row);
    }
    return list;
  }

  function devicesCard(sessions) {
    const card = section('Signed-in devices', 'Sessions last 8 hours. Sign out any you do not recognise.');
    const refresh = async () => { try { card.replaceWith(devicesCard((await api('GET', '/api/me/sessions')).sessions)); } catch (error) { notify(error.message, 'error'); } };
    card.append(deviceRows(sessions, { onSignOut: async (item) => { try { await api('DELETE', `/api/me/sessions/${encodeURIComponent(item.id)}`); notify('Device signed out.', 'ok'); refresh(); } catch (error) { notify(error.message, 'error'); } } }));
    if (sessions.some((item) => !item.current)) {
      card.append(button('Sign out all other devices', 'btn btn-ghost small', async () => {
        try { await api('POST', '/api/me/sessions/revoke-others'); notify('Other devices signed out.', 'ok'); refresh(); } catch (error) { notify(error.message, 'error'); }
      }));
    }
    return card;
  }

  /* ---------- company rule (administrators) ---------- */
  function policyCard(policy) {
    const card = section('Company rule', 'When this is on, everyone in the company must use two-factor authentication. People who have not set it up yet are taken to the setup window the next time they use Orbisync; nobody is locked out.');
    const box = Object.assign(document.createElement('input'), { type: 'checkbox', checked: policy.requireMfa, id: 'secRequire' });
    const label = text('label', 'sec-check', 'Require two-factor authentication for everyone');
    label.prepend(box);
    const note = message();
    const count = text('p', policy.usersWithoutMfa ? 'sec-warn' : 'muted', policy.usersWithoutMfa ? `${policy.usersWithoutMfa} active ${policy.usersWithoutMfa === 1 ? 'person has' : 'people have'} not turned it on yet.` : 'Everyone has turned it on.');
    box.addEventListener('change', async () => {
      box.disabled = true;
      try {
        const result = await api('PUT', '/api/settings/security', { requireMfa: box.checked });
        notify(result.requireMfa ? 'Two-factor is now required for everyone.' : 'Two-factor is now optional.', 'ok');
        card.replaceWith(policyCard(result));
      } catch (error) { box.checked = !box.checked; box.disabled = false; note.textContent = error.message; }
    });
    card.append(label, count, note);
    return card;
  }

  // Two-factor and device changes of the last 30 days (administrators; older lines are removed automatically).
  const EVENT_TEXT = {
    'mfa.setup_started': 'Started two-factor setup', 'mfa.enabled': 'Turned two-factor on', 'mfa.disabled': 'Turned two-factor off',
    'mfa.login': 'Signed in with a code', 'mfa.login_failed': 'Wrong code at sign-in', 'mfa.backup_codes_regenerated': 'New backup codes',
    'mfa.reset': 'Two-factor reset by an administrator', 'mfa.reset_cli': 'Two-factor reset on the server', 'mfa.policy_changed': 'Company rule changed',
    'session.revoked': 'Device signed out', 'session.revoked_others': 'Other devices signed out', 'session.revoked_all': 'All devices signed out by an administrator'
  };
  function eventsCard(data) {
    const card = section('Security events', 'Last 30 days. Older lines are removed automatically. No codes or keys are ever recorded.');
    if (!data.events.length) { card.append(text('p', 'muted', 'Nothing recorded in the last 30 days.')); return card; }
    const list = document.createElement('ul');
    list.className = 'sec-events';
    for (const event of data.events.slice(0, 50)) {
      const item = document.createElement('li');
      const who = [event.actor, event.detail].filter(Boolean).join(' - ');
      const where = [event.device, event.ip].filter(Boolean).join(', ');
      item.textContent = `${EVENT_TEXT[event.action] || event.action}${who ? `: ${who}` : ''}${where ? ` (${where})` : ''} - ${when(event.createdAt)}`;
      list.append(item);
    }
    card.append(list);
    return card;
  }

  /* ---------- entry points ---------- */
  async function openSelf() {
    const turn = ++showing;
    setOpen(true);
    closeButton?.classList.toggle('hidden', forced);
    loading();
    try {
      const status = (await api('GET', '/api/me/mfa')).mfa;
      if (turn !== showing) return;
      const head = text('div', 'shipment-form-heading');
      head.append(text('span', 'eyebrow', 'ACCOUNT'), Object.assign(text('h2', '', 'Security'), { id: 'securityTitle' }));
      const nodes = [head];
      if (forced || status.setupRequired) {
        forced = true;
        closeButton?.classList.add('hidden');
        const banner = text('p', 'sec-banner', 'Your company requires two-factor authentication. Set it up to continue.');
        banner.append(' ', button('Log out', 'btn btn-ghost small', () => document.getElementById('logoutTrigger')?.click()));
        nodes.push(banner, mfaCard(status));
        body.replaceChildren(...nodes);
        return;
      }
      nodes.push(mfaCard(status));
      const [sessions, policy, events] = await Promise.all([
        api('GET', '/api/me/sessions').catch(() => null),
        typeof hasPermission === 'function' && hasPermission('settings:write') ? api('GET', '/api/settings/security').catch(() => null) : null,
        typeof hasPermission === 'function' && hasPermission('settings:write') ? api('GET', '/api/settings/security/events').catch(() => null) : null
      ]);
      if (turn !== showing) return;
      if (sessions) nodes.push(devicesCard(sessions.sessions));
      if (policy) nodes.push(policyCard(policy));
      if (events) nodes.push(eventsCard(events));
      body.replaceChildren(...nodes);
    } catch (error) { failed(error); }
  }

  // An administrator looks at one person: two-factor status, reset, and their devices.
  async function openFor(person) {
    let me = null;
    try { me = JSON.parse(localStorage.getItem('veyraUser') || 'null'); } catch (error) { me = null; }
    if (me && me.id === person.id) { openSelf(); return; }
    forced = false;
    const turn = ++showing;
    setOpen(true);
    closeButton?.classList.remove('hidden');
    loading();
    try {
      const { sessions } = await api('GET', `/api/admin/users/${Number(person.id)}/sessions`);
      if (turn !== showing) return;
      const head = text('div', 'shipment-form-heading');
      head.append(text('span', 'eyebrow', 'TEAM MEMBER'), Object.assign(text('h2', '', person.name), { id: 'securityTitle' }), text('p', '', person.email));
      const mfa = section('Two-factor authentication', person.twoFactor ? 'On for this person.' : 'Not turned on for this person.');
      if (person.twoFactor) {
        const reset = button('Reset two-factor', 'btn btn-ghost small', () => {
          const form = text('form', 'sec-form');
          const password = field('Your password', { name: 'currentPassword', type: 'password', autocomplete: 'current-password', maxLength: 200, required: true });
          const note = message();
          const go = text('button', 'btn btn-primary', 'Reset and sign them out');
          go.type = 'submit';
          form.append(text('p', 'muted', `${person.name} will be signed out everywhere and must set it up again. Use this if they lost their phone and their backup codes.`), password.wrap, go, note);
          form.addEventListener('submit', async (event) => {
            event.preventDefault();
            go.disabled = true;
            try { await api('POST', `/api/admin/users/${Number(person.id)}/mfa/reset`, { currentPassword: password.input.value }); notify('Two-factor reset.', 'ok'); setOpen(false); window.VeyraViews?.refresh?.(); }
            catch (error) { note.textContent = error.message; go.disabled = false; }
          });
          reset.replaceWith(form);
          password.input.focus();
        });
        mfa.append(reset);
      }
      const devices = section('Signed-in devices', null);
      devices.append(deviceRows(sessions, { onSignOut: null }));
      if (sessions.length) {
        devices.append(button('Sign out everywhere', 'btn btn-ghost small', async () => {
          try { await api('POST', `/api/admin/users/${Number(person.id)}/sessions/revoke`); notify(`${person.name} was signed out.`, 'ok'); openFor(person); } catch (error) { notify(error.message, 'error'); }
        }));
      }
      body.replaceChildren(head, mfa, devices);
    } catch (error) { failed(error); }
  }

  function forceSetup() { forced = true; openSelf(); }

  document.getElementById('userMenuSecurity')?.addEventListener('click', () => { document.getElementById('userMenu')?.classList.add('hidden'); forced = false; openSelf(); });
  window.VeyraSecurity = { open: () => { forced = false; return openSelf(); }, openFor, forceSetup };
})();
