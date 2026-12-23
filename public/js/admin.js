const $ = (id) => document.getElementById(id);
const REFRESH_MS = 20_000;

let data = null;
let filter = 'all';
let withPairs = false;
let refreshTimer;

async function api(url, options = {}) {
  let response;
  try {
    response = await fetch(`/api/admin${url}`, options);
  } catch {
    throw new Error('The server can’t be reached. Check your connection.');
  }
  const body = await response.json().catch(() => ({}));
  if (response.status === 401 && url !== '/login') showSignIn();
  if (!response.ok) throw new Error(body.message ?? 'Something went wrong. Please try again.');
  return body;
}
const post = (url, body) => api(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

// Text is always added as text, never as HTML.
function el(tag, attributes = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attributes)) {
    if (key === 'onclick') node.addEventListener('click', value);
    else node.setAttribute(key, value);
  }
  node.append(...children);
  return node;
}

let toastTimer;
function toast(text) {
  $('toast').textContent = text;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 5000);
}

// ---- Signing in -------------------------------------------------------------

function showSignIn() {
  clearTimeout(refreshTimer);
  data = null;
  $('rows').replaceChildren();
  $('dashboard').hidden = true;
  $('signin').hidden = false;
  $('password').focus();
}

$('signin-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  $('signin-error').textContent = '';
  try {
    await post('/login', { password: $('password').value });
    $('password').value = '';
    await refresh();
  } catch (error) {
    $('signin-error').textContent = error.message;
  }
});
$('signout').addEventListener('click', async () => { await post('/logout', {}).catch(() => {}); showSignIn(); });

// ---- Loading and drawing ----------------------------------------------------

let loading = 0;
async function refresh() {
  clearTimeout(refreshTimer);
  const mine = ++loading;
  let problem = null;
  try {
    const latest = await api(`/overview${withPairs ? '?pairs=1' : ''}`);
    if (mine !== loading) return;
    data = latest;
  } catch (error) {
    if (mine !== loading || !$('signin').hidden && !data && error.message === 'Please sign in.') return;
    problem = error.message;
  }
  $('signin').hidden = true;
  $('dashboard').hidden = false;
  drawAlerts(problem);
  if (data) draw();
  refreshTimer = setTimeout(refresh, REFRESH_MS);
}
document.addEventListener('visibilitychange', () => {
  clearTimeout(refreshTimer);
  if (!document.hidden && !$('dashboard').hidden) refresh();
});

function drawAlerts(problem) {
  const alerts = [];
  if (problem) alerts.push(el('p', { class: 'bad' }, problem));
  if (data && !data.emailOn) alerts.push(el('p', {}, 'Email is not set up, so nobody is being emailed yet. Waiting emails go out once it is.'));
  $('alerts').replaceChildren(...alerts);
}

const emailState = (r) => (r.emailStatus.startsWith('Sent') ? 'sent' : r.emailStatus.startsWith('Failed') ? 'failed' : 'pending');
const hasProblem = (r) => emailState(r) === 'failed' || r.emailStatus.includes('(');

function draw() {
  const { people } = data;
  const drew = people.filter((p) => p.registration);
  const counts = {
    total: people.length, drawn: drew.length, waiting: people.length - drew.length,
    sent: drew.filter((p) => emailState(p.registration) === 'sent').length,
    problems: drew.filter((p) => hasProblem(p.registration)).length,
  };
  for (const [key, value] of Object.entries(counts)) $(`stat-${key}`).textContent = value;
  $('meter').firstElementChild.style.width = `${people.length ? (counts.drawn / counts.total) * 100 : 0}%`;
  $('meter').setAttribute('aria-valuemax', counts.total);
  $('meter').setAttribute('aria-valuenow', counts.drawn);
  $('sheet-link').href = data.sheetUrl;
  $('sheet-link').hidden = !data.sheetUrl;
  $('pairs').textContent = withPairs ? 'Hide pairs' : 'Show pairs';
  $('pairs').setAttribute('aria-pressed', String(withPairs));

  const words = $('search').value.toLowerCase().split(/\s+/).filter(Boolean);
  const visible = people.filter(({ name, team, registration: r }) => {
    if (filter === 'drawn' && !r) return false;
    if (filter === 'waiting' && r) return false;
    if (filter === 'problems' && !(r && hasProblem(r))) return false;
    const text = `${name} ${team} ${r ? `${r.email} ${r.phone}` : ''}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
  // Most recent registrations first, then everyone still to come.
  visible.sort((a, b) => (b.registration?.order ?? -1) - (a.registration?.order ?? -1) || a.name.localeCompare(b.name));
  $('rows').replaceChildren(...visible.map(row));

  $('empty').hidden = visible.length > 0;
  $('empty').textContent = !people.length ? 'No employees yet. Choose “Add employees” to start.'
    : words.length ? 'Nobody matches that search.'
      : { drawn: 'Nobody has participated yet. Share the employee link to begin.', waiting: 'Everyone has participated.', problems: 'No email problems.' }[filter];
}

const ICONS = { sent: 'M4 10.5 8.2 15 16 5.5', pending: 'M10 5v5.5l3.5 2M10 2a8 8 0 1 0 0 16 8 8 0 0 0 0-16', failed: 'M10 5.5v5.5M10 14v.6M10 2a8 8 0 1 0 0 16 8 8 0 0 0 0-16' };
function statusBadge(registration) {
  const state = emailState(registration);
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 20 20');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  for (const [key, value] of Object.entries({ d: ICONS[state], fill: 'none', stroke: 'currentColor', 'stroke-width': 2.2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' })) path.setAttribute(key, value);
  svg.append(path);
  const [label, ...detail] = registration.emailStatus.split(': ');
  return [el('span', { class: `status ${state}` }, svg, label), detail.length ? el('small', {}, detail.join(': ')) : ''];
}

function row({ name, team, removable, registration: r }) {
  const who = el('td', { class: 'who' }, el('span', { class: 'name' }, name), el('small', {}, team));
  if (!r) {
    const actions = removable ? [el('button', { type: 'button', 'aria-label': `Remove ${name}`, onclick: () => openRemove(name) }, 'Remove')] : [];
    return el('tr', {}, who, el('td', {}), el('td', {}), el('td', { class: 'none', 'data-label': 'Registered' }, 'Not yet'), el('td', {}), el('td', { class: 'do' }, ...actions));
  }
  return el('tr', {}, who,
    el('td', { 'data-label': 'Gifting' }, r.receiver ? el('span', { class: 'name' }, r.receiver) : el('span', { class: 'none' }, 'Hidden')),
    el('td', { class: 'contact', 'data-label': 'Contact' }, el('span', {}, r.email, el('small', {}, r.phone))),
    el('td', { class: 'time', 'data-label': 'Registered' }, formatTime(r.registeredAt)),
    el('td', { 'data-label': 'Email' }, el('span', {}, ...statusBadge(r))),
    el('td', { class: 'do' }, el('button', { type: 'button', 'aria-label': `Email ${name} again`, onclick: () => openEmail(name, r.email) }, 'Email again')));
}

// The sheet stores local time as text, so it is only reformatted, never converted.
function formatTime(text) {
  const [, year, month, day, time] = /^(\d{4})-(\d\d)-(\d\d) (\d\d:\d\d)/.exec(text) ?? [];
  if (!year) return text;
  return `${Number(day)} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][month - 1]}, ${time}`;
}

// ---- Tools ------------------------------------------------------------------

for (const button of document.querySelectorAll('[data-filter]')) {
  button.addEventListener('click', () => {
    filter = button.dataset.filter;
    document.querySelectorAll('[data-filter]').forEach((b) => b.setAttribute('aria-pressed', String(b === button)));
    if (data) draw();
  });
}
$('search').addEventListener('input', () => { if (data) draw(); });
$('pairs').addEventListener('click', () => { withPairs = !withPairs; refresh(); });
$('copy-link').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(location.origin);
    toast(`Copied ${location.origin}`);
  } catch {
    prompt('Copy this link:', location.origin);
  }
});

// ---- Dialogs ----------------------------------------------------------------

/** Runs `work` when the dialog is confirmed; keeps it open and shows the message if that fails. */
function onConfirm(dialog, work) {
  const form = dialog.querySelector('form');
  const error = form.querySelector('.error');
  form.querySelector('.cancel').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => { error.textContent = ''; });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const button = form.querySelector('[type="submit"]');
    button.disabled = true;
    error.textContent = '';
    try {
      const message = await work();
      dialog.close();
      toast(message);
      await refresh();
    } catch (problem) {
      error.textContent = problem.message;
    } finally {
      button.disabled = false;
    }
  });
}

$('add').addEventListener('click', () => { $('add-form').reset(); $('add-dialog').showModal(); });
onConfirm($('add-dialog'), async () => {
  const file = $('file').files[0];
  let result;
  if (file) {
    const form = new FormData();
    form.append('file', file);
    result = await api('/employees/upload', { method: 'POST', body: form });
  } else {
    result = await post('/employees', { text: $('paste').value });
  }
  const skipped = result.skipped.length ? ` Already listed: ${result.skipped.slice(0, 4).join(', ')}${result.skipped.length > 4 ? ` and ${result.skipped.length - 4} more` : ''}.` : '';
  return `Added ${result.added} ${result.added === 1 ? 'employee' : 'employees'}.${skipped}`;
});

let selected = null;
function openEmail(name, email) {
  selected = name;
  $('email-text').textContent = `${name} will get the same assignment again. If the address is wrong, correct it here.`;
  $('new-email').value = email;
  $('email-dialog').showModal();
}
onConfirm($('email-dialog'), async () => {
  await post('/resend', { name: selected, email: $('new-email').value });
  return `Email to ${selected} is on its way.`;
});

function openRemove(name) {
  selected = name;
  $('remove-title').textContent = `Remove ${name} from Secret Santa?`;
  $('remove-note').textContent = data?.started
    ? 'They won’t be able to draw. If someone has already drawn their name, that draw is cleared: ask that person to fill in the form again to get a new name. Everyone else keeps their person. This can’t be undone.'
    : 'They won’t be able to draw a name, and nobody will draw theirs. You can add them back later.';
  $('remove-dialog').showModal();
}
onConfirm($('remove-dialog'), async () => {
  const { redraw } = await post('/employees/remove', { name: selected });
  return redraw ? `${selected} was removed. The person who had their name can now fill in the form again.` : `${selected} was removed.`;
});

refresh();
