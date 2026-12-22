// Control panel UI. All privileged work happens in the main process via window.shackle.
const $ = (id) => document.getElementById(id);
const T = window.shackle;
let state = null;
let enrollFormTouched = false;

const fmtCode = (c) => (c ? String(c).replace(/(\d{3})(?=\d)/g, '$1 ') : '--- --- ---');
const fmtPass = (p) => (p ? `${p.slice(0, 4)} ${p.slice(4)}` : '--------');

function msg(id, text, ok = false) {
  const el = $(id);
  el.textContent = text || '';
  el.classList.toggle('ok', ok);
}

async function act(name, payload, msgId) {
  const res = await T.action(name, payload);
  if (!res.ok && msgId) msg(msgId, res.error || 'That did not work.');
  return res;
}

$('my-computers').addEventListener('click', async () => {
  msg('computers-msg', '');
  await act('openComputers', null, 'computers-msg');
});

for (const b of document.querySelectorAll('.nav[data-tab]')) {
  b.addEventListener('click', () => {
    document.querySelector('main').scrollTop = 0;
    for (const n of document.querySelectorAll('.nav[data-tab]')) {
      n.classList.toggle('on', n === b);
      if (n === b) n.setAttribute('aria-current', 'page');
      else n.removeAttribute('aria-current');
    }
    for (const t of document.querySelectorAll('.tab')) t.hidden = t.id !== `tab-${b.dataset.tab}`;
  });
}

function renderHistory(list) {
  const ul = $('history');
  ul.replaceChildren();
  if (!list || !list.length) {
    const li = document.createElement('li');
    li.className = 'none';
    li.textContent = 'Nobody has connected yet.';
    return ul.append(li);
  }
  const fmt = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  for (const h of list) {
    const li = document.createElement('li');
    const mins = h.end ? Math.max(1, Math.round((h.end - h.start) / 60000)) : null;
    for (const text of [h.viewer, fmt.format(h.start), mins ? `${mins} min` : 'in progress']) {
      const span = document.createElement('span');
      span.textContent = text;
      li.append(span);
    }
    ul.append(li);
  }
}

function render(s) {
  state = s;
  renderHistory(s.history);
  const status = s.session ? 'In session'
    : s.connection === 'online' ? 'Ready'
    : s.connection === 'connecting' ? 'Connecting…'
    : !s.serverUrl ? 'No server set' : 'Waking the server…';
  $('status').textContent = status;
  $('dot').className = `dot ${s.session ? 'warn' : s.connection === 'online' ? 'on' : s.connection === 'connecting' ? 'warn' : 'off'}`;

  $('session').hidden = !s.session;
  if (s.session) $('session-viewer').textContent = s.session.viewer;

  const needPerms = s.platform === 'darwin' && (!s.permissions.screen || !s.permissions.accessibility);
  $('perms').hidden = !needPerms;
  $('perm-screen').classList.toggle('granted', s.permissions.screen);
  $('perm-accessibility').classList.toggle('granted', s.permissions.accessibility);

  const urlInput = $('server-form').elements.url;
  if (document.activeElement !== urlInput) urlInput.value = s.serverUrl || '';
  if (s.serverUrl && s.serverUrl.startsWith('http://') && !/^http:\/\/(localhost|127\.|\[::1\])/.test(s.serverUrl)) {
    msg('server-msg', 'This address is not encrypted (http). Use https for anything beyond a private network.');
  } else if (!$('server-msg').classList.contains('ok')) {
    msg('server-msg', '');
  }

  const online = s.connection === 'online';
  $('code').textContent = online ? fmtCode(s.code) : '--- --- ---';
  $('pass').textContent = online ? fmtPass(s.supportPassword) : '--------';
  $('copy').disabled = $('copy-id').disabled = !online;
  $('new-code').disabled = !online || !!s.session;

  $('enroll').hidden = !!s.device;
  $('enrolled').hidden = !s.device;
  if (!s.device && !enrollFormTouched) $('enroll').elements.name.value = s.deviceName || '';
  $('opt-login').checked = !!s.startAtLogin;
  $('opt-awake').checked = !!s.keepAwake;
  if (s.device) {
    $('dev-name').textContent = `${s.deviceName} · ${fmtCode(s.device.id)}`;
    $('dev-account').textContent = s.device.account || '';
    $('pw-state').textContent = s.unattendedSet ? 'Set' : 'Not set: unattended access is off';
    $('pw-state').style.color = s.unattendedSet ? 'var(--accent)' : 'var(--warn)';
  }
  $('version').textContent = `Version ${s.version}${s.inputAvailable ? '' : ' · input control unavailable'}`;
}

$('server-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  msg('server-msg', '');
  const res = await act('setServer', { url: e.target.elements.url.value }, 'server-msg');
  if (res.ok) {
    msg('server-msg', 'Saved.', true);
    msg('enroll-msg', '');
    msg('connect-msg', '');
  }
  e.target.elements.url.blur();
});

$('connect-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = e.target.elements.code;
  const btn = e.target.querySelector('button');
  msg('connect-msg', '');
  btn.disabled = true;
  const res = await act('connectTo', { code: input.value }, 'connect-msg');
  btn.disabled = false;
  if (res.ok) input.value = '';
});
$('connect-form').elements.code.addEventListener('input', (e) => {
  e.target.value = e.target.value.replace(/\D/g, '').slice(0, 9).replace(/(\d{3})(?=\d)/g, '$1 ');
});

for (const button of [$('copy'), $('copy-id')]) {
  const label = button.querySelector('span');
  const original = label?.textContent || button.title;
  let timer;
  button.addEventListener('click', async () => {
    if (!state?.code) return;
    const id = fmtCode(state.code);
    const text = button.id === 'copy-id' ? id : `Shackle ID: ${id}\nPassword: ${state.supportPassword}`;
    const result = await act('copy', { text });
    if (!result.ok) return;
    clearTimeout(timer);
    button.classList.add('copied');
    if (label) label.textContent = 'Copied';
    else button.title = 'ID copied';
    timer = setTimeout(() => {
      button.classList.remove('copied');
      if (label) label.textContent = original;
      else button.title = original;
    }, 1500);
  });
}
$('new-code').addEventListener('click', () => act('newCode'));
$('end-session').addEventListener('click', () => act('endSession'));

$('enroll').addEventListener('input', () => { enrollFormTouched = true; });
$('enroll').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target.elements;
  const btn = e.target.querySelector('button');
  msg('enroll-msg', '');
  btn.disabled = true;
  const res = await T.action('enroll', { name: f.name.value, email: f.email.value, password: f.password.value, totp: f.totp.value });
  btn.disabled = false;
  if (res.ok) {
    e.target.reset();
    enrollFormTouched = false;
    $('enroll-totp').hidden = true;
  } else {
    if (res.code === 'totp_required' || res.code === 'invalid_totp') {
      $('enroll-totp').hidden = false;
      f.totp.focus();
    }
    msg('enroll-msg', res.error);
  }
});

$('access').addEventListener('submit', async (e) => {
  e.preventDefault();
  msg('access-msg', '');
  const res = await act('setAccessPassword', { password: e.target.elements.password.value }, 'access-msg');
  if (res.ok) {
    e.target.reset();
    msg('access-msg', 'Access password saved. Connect from My computers and choose to trust this device for one-click access.', true);
  }
});

$('opt-login').addEventListener('change', (e) => act('setOption', { key: 'startAtLogin', value: e.target.checked }));
$('opt-awake').addEventListener('change', (e) => act('setOption', { key: 'keepAwake', value: e.target.checked }));
$('unenroll').addEventListener('click', () => {
  if (confirm('Remove this computer from the account? Unattended access will stop.')) act('unenroll');
});
for (const b of document.querySelectorAll('[data-perm]')) {
  b.addEventListener('click', () => act('openPermission', { which: b.dataset.perm }));
}

T.onState(render);
T.getState().then(render);
