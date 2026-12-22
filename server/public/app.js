// Dashboard: sign-in, device list, support-session join, account settings.
import { openSession } from './viewer.js';
import { trustFor, trustedIds, forgetTrusted } from './trust.js';
import { formatCode } from './proto.js';

const $ = (id) => document.getElementById(id);

const MESSAGES = {
  invalid_credentials: 'Wrong email or password.',
  invalid_totp: 'That authenticator code is not right.',
  totp_required: 'Enter the code from your authenticator app.',
  too_many_attempts: 'Too many attempts. Wait a few minutes and try again.',
  invalid_setup_code: 'That setup code is not right. It is printed in the server log.',
  invalid_email: 'Enter a valid email address.',
  weak_password: 'Use a password of at least 10 characters.',
  account_blocked: 'This account is blocked. Ask the person who runs this server.',
  invalid_link: 'This link has expired or was already used. Ask for a new one.',
  email_taken: 'That email already has an account here. Sign in instead.',
  accounts_off: 'Invitations are switched off on this server.',
  too_many_invites: 'There are already 50 waiting invitations. Cancel some first.',
  not_signed_in: 'Your session expired. Sign in again.',
  bad_origin: 'This page was opened from an unexpected address. Check PUBLIC_URL on the server.',
};
const say = (code) => MESSAGES[code] || 'Something went wrong. Try again.';

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && data.error === 'not_signed_in' && state.user) location.reload();
    throw Object.assign(new Error(data.error || 'server_error'), { code: data.error || 'server_error' });
  }
  return data;
}

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, '');
    else if (v !== false && v != null) el.setAttribute(k, v);
  }
  el.append(...children.filter((c) => c != null));
  return el;
}

const state = { user: null, needsSetup: false, devices: [], inSession: false, trusted: new Set() };

/* ───────────── auth ───────────── */
// Invitations and password resets arrive as /#link=…: the part after # never reaches server logs.
const LINK = /^#link=([\w-]{20,})$/.exec(location.hash)?.[1] || null;

async function showLink() {
  $('app').hidden = true;
  $('auth').hidden = false;
  const form = $('auth-form');
  try {
    state.link = await api('POST', '/api/link/check', { token: LINK });
  } catch (err) {
    form.hidden = true;
    $('auth-title').textContent = 'This link does not work';
    $('auth-sub').textContent = say(err.code);
    return;
  }
  const reset = state.link.kind === 'reset';
  $('auth-title').textContent = reset ? 'Choose a new password' : 'Create your account';
  $('auth-sub').textContent = reset ? `For ${state.link.email}. At least 10 characters.`
    : 'You have been invited. Your computers stay private to you. Use a password of at least 10 characters.';
  $('f-email').hidden = reset;
  form.elements.password.autocomplete = 'new-password';
  $('auth-submit').textContent = reset ? 'Save password' : 'Create account';
  form.elements[reset ? 'password' : 'email'].focus();
}
// Opening a link while the page is already open only changes the part after #.
window.addEventListener('hashchange', () => /^#link=/.test(location.hash) && location.reload());

async function boot() {
  if (LINK) return showLink();
  const s = await api('GET', '/api/state');
  state.user = s.user;
  state.needsSetup = s.needsSetup;
  if (s.user) return showApp();
  $('app').hidden = true;
  $('auth').hidden = false;
  if (s.needsSetup) {
    $('auth-title').textContent = 'Create the owner account';
    $('auth-sub').textContent = 'First run. This account controls every computer you add.';
    $('f-code').hidden = false;
    $('auth-submit').textContent = 'Create account';
    $('auth-form').elements.password.autocomplete = 'new-password';
  }
  $('auth-form').elements[s.needsSetup ? 'code' : 'email'].focus();
}

$('auth-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target.elements;
  const btn = $('auth-submit');
  $('auth-error').textContent = '';
  btn.disabled = true;
  try {
    if (LINK) {
      await api('POST', '/api/link/use', { token: LINK, email: f.email.value, password: f.password.value });
      history.replaceState(null, '', '/');
    } else if (state.needsSetup) {
      await api('POST', '/api/setup', { code: f.code.value, email: f.email.value, password: f.password.value });
    } else {
      await api('POST', '/api/login', { email: f.email.value, password: f.password.value, totp: f.totp.value || undefined });
    }
    location.reload();
  } catch (err) {
    if (err.code === 'totp_required') {
      $('f-totp').hidden = false;
      f.totp.focus();
    }
    $('auth-error').textContent = say(err.code);
  } finally {
    btn.disabled = false;
  }
});

/* ───────────── dashboard ───────────── */
function showApp() {
  $('auth').hidden = true;
  $('app').hidden = false;
  $('me').textContent = state.user.email;
  $('open-users').hidden = !state.user.isOwner;
  refresh();
  setInterval(() => !state.inSession && !document.hidden && refresh(), 5000);
  document.addEventListener('visibilitychange', () => !document.hidden && !state.inSession && refresh());
}

async function refresh() {
  try {
    const [{ devices }, { events }] = await Promise.all([api('GET', '/api/devices'), api('GET', '/api/audit')]);
    state.devices = devices;
    state.trusted = await trustedIds(state.user.email);
    renderDevices();
    renderActivity(events);
  } catch {
    /* transient: keep the last good view */
  }
}

// Set when the dashboard is opened from the desktop app: the computer it is running on.
const SELF = new URLSearchParams(location.search).get('self');

const PLATFORM = { win32: 'Windows', darwin: 'macOS', linux: 'Linux', unknown: 'Computer' };

function monitorIcon() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '20');
  svg.setAttribute('height', '20');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.8');
  svg.setAttribute('stroke-linecap', 'round');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', 'M4 5h16v11H4zM9 20h6M12 16v4');
  svg.append(path);
  return svg;
}

function ago(ts) {
  if (!ts) return 'never';
  const s = Math.max(0, (Date.now() - ts) / 1000);
  if (s < 90) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

function renderDevices() {
  const list = state.devices;
  $('no-devices').hidden = list.length > 0;
  const online = list.filter((d) => d.online).length;
  $('device-count').textContent = list.length ? `${online} of ${list.length} online` : '';
  $('devices').replaceChildren(
    ...list.map((d) =>
      h('article', { class: `device${d.online ? ' online' : ''}` },
        h('div', { class: 'device-head' },
          h('div', { class: 'device-icon' }, monitorIcon()),
          h('div', {},
            h('div', { class: 'device-name' }, d.name),
            h('div', { class: 'device-meta' },
              h('span', { class: `dot${d.online ? (d.busy ? ' warn' : ' on') : ''}` }),
              d.online ? (d.busy ? 'In a session' : 'Online') : `Offline · seen ${ago(d.lastSeen)}`,
              ` · ${PLATFORM[d.platform] || 'Computer'}`),
            h('div', { class: 'device-meta mono' }, formatCode(d.id),
              state.trusted.has(d.id) ? h('span', { class: 'badge', title: 'This browser connects without asking for the access password' }, 'Trusted') : null,
              d.id === SELF ? h('span', { class: 'badge' }, 'This computer') : null))),
        h('div', { class: 'device-actions' },
          h('button', { class: 'btn primary', disabled: !d.online || d.busy || d.id === SELF, onclick: () => connectDevice(d) }, 'Connect'),
          h('button', { class: 'btn', title: 'Rename', onclick: () => renameDevice(d) }, 'Rename'),
          state.trusted.has(d.id)
            ? h('button', { class: 'btn', title: 'Ask for the access password again in this browser', onclick: () => untrust(d) }, 'Forget')
            : null,
          h('button', { class: 'btn danger', title: 'Remove this computer', onclick: () => removeDevice(d) }, 'Remove')))),
  );
}

const EVENT_LABEL = {
  login: 'Signed in', login_failed: 'Failed sign-in', login_failed_2fa: 'Failed 2-step code',
  account_created: 'Account created', device_enrolled: 'Computer added', device_removed: 'Computer removed',
  session_started: 'Session started', session_ended: 'Session ended', password_changed: 'Password changed',
  invite_created: 'Invitation created', user_joined: 'Person joined', user_left: 'Person left', user_deleted: 'Account deleted',
  user_blocked: 'Account blocked', user_unblocked: 'Account unblocked', reset_link_created: 'Reset link created', password_reset: 'Password reset',
  '2fa_enabled': '2-step verification on', '2fa_disabled': '2-step verification off',
};

function renderActivity(events) {
  const fmt = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  $('activity').replaceChildren(
    ...(events.length ? events.slice(0, 25) : [{ ts: Date.now(), event: 'Nothing yet', detail: '' }]).map((e) =>
      h('li', {},
        h('time', {}, fmt.format(e.ts)),
        h('span', {}, EVENT_LABEL[e.event] || e.event),
        h('span', { class: 'detail', title: e.detail || '' }, e.detail || ''))),
  );
}

function askName(current) {
  return new Promise((resolve) => {
    const dlg = $('dlg-rename');
    const form = $('rename-form');
    form.elements.name.value = current;
    let result = null;
    form.onsubmit = () => { result = form.elements.name.value.trim(); };
    dlg.onclose = () => resolve(result);
    dlg.showModal();
    form.elements.name.select();
  });
}

async function renameDevice(d) {
  const name = await askName(d.name);
  if (!name || name.trim() === d.name) return;
  await api('PATCH', `/api/devices/${d.id}`, { name }).catch(() => {});
  refresh();
}

async function removeDevice(d) {
  if (!confirm(`Remove "${d.name}"? Unattended access to it stops immediately.`)) return;
  await api('DELETE', `/api/devices/${d.id}`).catch(() => {});
  await forgetTrusted(state.user.email, d.id);
  refresh();
}

async function untrust(d) {
  if (!confirm(`Stop trusting "${d.name}" in this browser? Connecting will ask for its access password again.`)) return;
  await forgetTrusted(state.user.email, d.id);
  refresh();
}

/* ───────────── starting sessions ───────────── */
function askPassword({ title, sub, label, error, offerTrust = false }) {
  return new Promise((resolve) => {
    const dlg = $('dlg-password');
    const form = $('pw-form');
    $('pw-title').textContent = title;
    $('pw-sub').textContent = sub;
    $('pw-label').textContent = label;
    $('pw-error').textContent = error || '';
    form.elements.password.value = '';
    $('pw-remember-row').hidden = !offerTrust;
    form.elements.remember.checked = false;
    let result = null;
    form.onsubmit = () => {
      const password = form.elements.password.value;
      result = password ? (offerTrust ? { password, remember: form.elements.remember.checked } : password) : null;
    };
    dlg.onclose = () => resolve(result);
    dlg.showModal();
    form.elements.password.focus();
  });
}

function begin(target, name, password, prompt, extra = {}) {
  state.inSession = true;
  openSession({
    target, name, password, ...extra,
    askPassword: (error) => askPassword({ ...prompt, error }),
    onClose: () => { state.inSession = false; refresh(); },
  });
}

async function connectDevice(d) {
  const prompt = {
    title: `Connect to ${d.name}`,
    sub: 'Enter the unattended access password that was set on that computer.',
    label: 'Access password',
    offerTrust: true,
  };
  const trust = trustFor(state.user.email, d.id);
  // Trusted in this browser: one click, no password. The viewer falls back to asking if the
  // remembered key no longer works.
  if (state.trusted.has(d.id)) return begin({ deviceId: d.id }, d.name, null, prompt, { trust });
  const answer = await askPassword(prompt);
  if (answer) begin({ deviceId: d.id }, d.name, answer.password, prompt, { trust, remember: answer.remember });
}

$('join-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const f = e.target.elements;
  const code = f.code.value.replace(/\D/g, '');
  if (code.length !== 9) return f.code.focus();
  if (!f.password.value.trim()) return f.password.focus();
  begin({ code }, `Support session ${formatCode(code)}`, f.password.value, {
    title: 'Session password', sub: 'Ask the other person to read the password shown in their Shackle window.', label: 'Password',
  });
  f.password.value = '';
  f.code.value = '';
});
$('join-form').elements.code.addEventListener('input', (e) => {
  e.target.value = formatCode(e.target.value.replace(/\D/g, '').slice(0, 9));
});

/* ───────────── settings ───────────── */
for (const btn of document.querySelectorAll('[data-close]')) btn.addEventListener('click', () => btn.closest('dialog').close());

/* ───────────── users (owner only) ───────────── */
function showUsers(on) {
  $('page-users').hidden = !on;
  $('page-home').hidden = on;
  window.scrollTo(0, 0);
  if (on) refreshUsers(); else refresh();
}
$('open-users').addEventListener('click', () => showUsers(true));
$('close-users').addEventListener('click', () => showUsers(false));

function showLinkDialog(token, title, sub) {
  $('link-title').textContent = title;
  $('link-sub').textContent = sub;
  $('link-url').textContent = `${location.origin}/#link=${token}`;
  $('link-copy').textContent = 'Copy link';
  $('dlg-link').showModal();
}
$('link-copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText($('link-url').textContent);
    $('link-copy').textContent = 'Copied';
  } catch {
    getSelection().selectAllChildren($('link-url')); // no clipboard access: select it for Ctrl+C
  }
});

async function usersAct(fn) {
  $('users-msg').textContent = '';
  try { await fn(); } catch (err) { $('users-msg').textContent = say(err.code); }
  refreshUsers();
}

function askReset(u) {
  const dlg = $('dlg-reset');
  const form = $('reset-form');
  $('reset-sub').textContent = `Makes a link for ${u.email} to choose a new password. Their old password keeps working until they use it. This appears in their activity list.`;
  form.elements.totp.checked = false;
  form.onsubmit = () => usersAct(async () => {
    const { token } = await api('POST', `/api/users/${u.id}/reset`, { clearTotp: form.elements.totp.checked });
    showLinkDialog(token, 'Reset link', `Send this to ${u.email}. It works once and expires after 24 hours. It is shown only now.`);
  });
  dlg.showModal();
}

async function refreshUsers() {
  let data;
  try { data = await api('GET', '/api/users'); } catch (err) { $('users-msg').textContent = say(err.code); return; }
  const { enabled, users, invites } = data;
  $('accounts-off').hidden = enabled;
  $('invite-form').hidden = !enabled;
  $('user-count').textContent = users.length === 1 ? '1 account' : `${users.length} accounts`;
  $('users').replaceChildren(...users.map((u) => h('li', {},
    h('div', {},
      h('div', { class: 'person' }, u.email,
        u.isOwner ? h('span', { class: 'badge' }, 'Owner') : null,
        u.blocked ? h('span', { class: 'badge bad' }, 'Blocked') : null),
      h('div', { class: 'muted small' },
        `${u.devices} ${u.devices === 1 ? 'computer' : 'computers'} · ${u.lastLogin ? `signed in ${ago(u.lastLogin)}` : 'not signed in yet'}`)),
    u.isOwner ? null : h('div', { class: 'person-actions' },
      h('button', { class: 'btn sm', onclick: () => askReset(u) }, 'Reset password'),
      h('button', { class: 'btn sm', onclick: () => {
        if (!u.blocked && !confirm(`Block ${u.email}? They are signed out and their computers cannot be reached until you unblock them.`)) return;
        usersAct(() => api('POST', `/api/users/${u.id}/${u.blocked ? 'unblock' : 'block'}`, {}));
      } }, u.blocked ? 'Unblock' : 'Block'),
      h('button', { class: 'btn sm danger', onclick: () => {
        if (!confirm(`Delete ${u.email}? Their account, linked computers and activity are removed. This cannot be undone.`)) return;
        usersAct(() => api('DELETE', `/api/users/${u.id}`));
      } }, 'Delete')))));
  $('invites-section').hidden = !invites.length;
  $('invites').replaceChildren(...invites.map((i) => h('li', {},
    h('div', {},
      h('div', { class: 'person' }, i.note),
      h('div', { class: 'muted small' }, `Expires ${new Date(i.expiresAt).toLocaleDateString(undefined, { dateStyle: 'medium' })}`)),
    h('div', { class: 'person-actions' },
      h('button', { class: 'btn sm danger', onclick: () => usersAct(() => api('DELETE', `/api/invites/${i.id}`)) }, 'Cancel')))));
}
$('invite-form').addEventListener('submit', (e) => {
  e.preventDefault();
  usersAct(async () => {
    const { token } = await api('POST', '/api/invites', { note: e.target.elements.note.value });
    e.target.reset();
    showLinkDialog(token, 'Invite link', 'Send this to the person you are inviting. It works once and expires after 7 days. It is shown only now.');
  });
});

function renderTotp() {
  $('totp-off').hidden = state.user.totpEnabled;
  $('totp-on').hidden = !state.user.totpEnabled;
  $('totp-setup').hidden = true;
}
const note = (text, ok = false) => {
  const el = $('settings-msg');
  el.textContent = text;
  el.className = ok ? 'ok' : 'error';
};

$('open-settings').addEventListener('click', () => {
  $('settings-email').textContent = state.user.email;
  $('delete-form').hidden = state.user.isOwner;
  note('');
  renderTotp();
  $('dlg-settings').showModal();
});
$('logout').addEventListener('click', async () => {
  await api('POST', '/api/logout', {}).catch(() => {});
  location.reload();
});
$('totp-begin').addEventListener('click', async () => {
  try {
    const { secret, uri } = await api('POST', '/api/totp/begin', {});
    $('totp-secret').textContent = secret.replace(/(.{4})/g, '$1 ').trim();
    $('totp-uri').href = uri;
    $('totp-off').hidden = true;
    $('totp-setup').hidden = false;
  } catch (err) { note(say(err.code)); }
});
$('totp-setup').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('POST', '/api/totp/enable', { code: e.target.elements.code.value });
    state.user.totpEnabled = true;
    e.target.reset();
    renderTotp();
    note('Two-step verification is on.', true);
  } catch (err) { note(say(err.code)); }
});
$('totp-on').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('POST', '/api/totp/disable', { password: e.target.elements.password.value });
    state.user.totpEnabled = false;
    e.target.reset();
    renderTotp();
    note('Two-step verification is off.', true);
  } catch (err) { note(say(err.code)); }
});
$('delete-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!confirm('Delete your account and unlink all your computers? This cannot be undone.')) return;
  try {
    await api('POST', '/api/account/delete', { password: e.target.elements.password.value });
    for (const id of await trustedIds(state.user.email)) await forgetTrusted(state.user.email, id);
    location.reload();
  } catch (err) { note(say(err.code)); }
});
$('pass-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target.elements;
  try {
    await api('POST', '/api/password', { current: f.current.value, next: f.next.value });
    e.target.reset();
    note('Password changed. Other browsers were signed out.', true);
  } catch (err) { note(say(err.code)); }
});

boot().catch(() => {
  document.body.textContent = 'Cannot reach the Shackle server.';
});
