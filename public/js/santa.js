import { burst, startSnow } from './effects.js';

const $ = (id) => document.getElementById(id);
const form = $('form');
const inputs = { name: $('name'), phone: $('phone'), email: $('email'), code: $('code') };
const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;

if (!calm) startSnow($('snow'));

async function api(url, body) {
  let response;
  try {
    response = await fetch(url, body && {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
  } catch {
    throw { message: 'We couldn’t reach the server. Check your connection and press the button again.' };
  }
  const data = await response.json().catch(() => ({ message: 'Something went wrong. Please try again in a moment.' }));
  if (!response.ok) throw data;
  return data;
}

// Identifies this tab, so pressing the button again after a dropped connection
// shows the same result instead of "already drawn".
function deviceKey() {
  let key = sessionStorage.getItem('santa-key');
  if (!key) {
    key = Array.from(crypto.getRandomValues(new Uint8Array(24)), (b) => b.toString(16).padStart(2, '0')).join('');
    sessionStorage.setItem('santa-key', key);
  }
  return key;
}

function setNote(field, text, bad = false) {
  const box = form.querySelector(`[data-field="${field}"]`);
  box.classList.toggle('bad', bad);
  box.querySelector('.note').textContent = text;
  inputs[field].setAttribute('aria-invalid', String(bad));
}

// ---- Submit -----------------------------------------------------------------

const problem = $('problem');
function showProblem(text, { good = false, canResend = false } = {}) {
  problem.hidden = !text;
  problem.classList.toggle('good', good);
  $('problem-text').textContent = text;
  $('resend').hidden = !canResend;
}

for (const field of ['name', 'phone', 'email', 'code']) inputs[field].addEventListener('input', () => setNote(field, ''));

function missingDetail() {
  if (!inputs.name.value.trim()) return ['name', 'Please enter your full name.'];
  if (inputs.phone.value.replace(/\D/g, '').length < 8) return ['phone', 'Please enter your phone number.'];
  if (!/^\S+@\S+\.\S+$/.test(inputs.email.value.trim())) return ['email', 'Please enter your email address.'];
  return null;
}

// Two steps: the details get a one-time code by email, and the code reveals the name.
const button = $('submit');
let token = null; // set once a code has been sent

function codeStep(on) {
  $('code-field').hidden = !on;
  for (const field of ['name', 'phone', 'email']) inputs[field].readOnly = on;
  button.textContent = on ? 'Verify & Reveal' : 'Reveal My Secret Santa';
  if (!on) token = null;
}

const details = () => ({ name: inputs.name.value, phone: inputs.phone.value, email: inputs.email.value });

function showError(error) {
  if (error.field && error.field !== 'code' && token) codeStep(false); // the details need fixing
  if (error.field) {
    setNote(error.field, error.message, true);
    inputs[error.field].focus();
  } else showProblem(error.message, error);
}

async function sendCode() {
  button.disabled = true;
  button.textContent = 'Sending your code…';
  try {
    const reply = await api('/api/code', details());
    if (!reply.needed) return await draw(); // email is switched off: no code needed
    token = reply.token;
    codeStep(true);
    $('code-sent').textContent = `We’ve emailed a 6-digit code to ${inputs.email.value.trim()}. It works for ${reply.minutes} minutes. Can’t see it? Check your spam folder.`;
    inputs.code.value = '';
    inputs.code.focus();
  } catch (error) {
    showError(error);
  } finally {
    button.disabled = false;
    button.textContent = token ? 'Verify & Reveal' : 'Reveal My Secret Santa';
  }
}

async function draw() {
  button.disabled = true;
  button.textContent = 'Shuffling the chits…';
  const stopRattling = rattle();
  try {
    const result = await api('/api/register', { ...details(), deviceKey: deviceKey(), token, code: inputs.code.value });
    await stopRattling();
    await openPresent(result);
  } catch (error) {
    await stopRattling();
    $('present').classList.remove('wrapped');
    showError(error);
    button.disabled = false;
    button.textContent = token ? 'Verify & Reveal' : 'Reveal My Secret Santa';
  }
}

form.addEventListener('submit', (event) => {
  event.preventDefault();
  showProblem('');
  if (!token) {
    const missing = missingDetail();
    if (missing) {
      setNote(missing[0], missing[1], true);
      return inputs[missing[0]].focus();
    }
    return sendCode();
  }
  if (inputs.code.value.replace(/\D/g, '').length !== 6) {
    setNote('code', 'Please type the 6-digit code from the email.', true);
    return inputs.code.focus();
  }
  return draw();
});

$('new-code').addEventListener('click', () => { showProblem(''); setNote('code', ''); sendCode(); });
$('change').addEventListener('click', () => { showProblem(''); codeStep(false); inputs.name.focus(); });

$('resend').addEventListener('click', async () => {
  $('resend').hidden = true;
  try {
    await api('/api/resend', { name: inputs.name.value, email: inputs.email.value });
    showProblem(`Done. Look for a new email at ${inputs.email.value.trim()} in the next few minutes, and check your spam folder.`, { good: true });
  } catch (error) {
    showProblem(error.message, { canResend: true });
  }
});

// ---- The reveal -------------------------------------------------------------

/**
 * Saving to the sheet takes a couple of seconds, so the present wraps itself and
 * rattles meanwhile. Quick answers, such as a mistyped email, skip this.
 */
function rattle() {
  const present = $('present');
  let animation;
  const timer = setTimeout(() => {
    present.classList.add('wrapped');
    present.scrollIntoView({ block: 'center', behavior: calm ? 'auto' : 'smooth' });
    if (calm) return;
    animation = present.animate([
      { transform: 'none' }, { transform: 'rotate(-1deg)', offset: 0.1 }, { transform: 'rotate(1deg)', offset: 0.2 },
      { transform: 'rotate(-.6deg)', offset: 0.3 }, { transform: 'none', offset: 0.4 }, { transform: 'none' },
    ], { duration: 900, iterations: Infinity });
  }, 400);
  return async () => {
    clearTimeout(timer);
    animation?.cancel();
  };
}

async function openPresent({ name, receiver, receiverTeam, emailOn }) {
  const present = $('present');
  const box = $('box');
  const lid = $('lid');
  document.activeElement?.blur();
  $('result-label').textContent = `${name}, you’re gifting`;
  $('who').textContent = receiver;
  $('team').textContent = receiverTeam;
  $('mail-line').textContent = emailOn ? `We’re also emailing it to ${inputs.email.value.trim()}.` : '';

  const play = (element, frames, options) => (calm ? null : element.animate(frames, { fill: 'forwards', ...options }).finished);

  const startHeight = box.offsetHeight;
  present.classList.add('wrapped');
  present.scrollIntoView({ block: 'center', behavior: calm ? 'auto' : 'smooth' });

  // Three shakes, each stronger than the last.
  for (const force of [1, 1.8, 3]) {
    await play(present, [
      { transform: 'none' }, { transform: `rotate(${-force}deg) translateX(${-force * 2}px)` },
      { transform: `rotate(${force}deg) translateX(${force * 2}px)` }, { transform: `rotate(${-force * 0.6}deg)` }, { transform: 'none' },
    ], { duration: 330, delay: 170, easing: 'ease-in-out' });
  }

  play(lid, [
    { transform: 'none', opacity: 1 },
    { transform: 'translate(-30px, -150px) rotate(-14deg)', opacity: 1, offset: 0.45 },
    { transform: 'translate(-140px, -340px) rotate(-52deg)', opacity: 0 },
  ], { duration: 900, easing: 'cubic-bezier(.2,.7,.4,1)' });
  if (calm) lid.style.visibility = 'hidden';

  present.classList.add('opened');
  form.hidden = true;
  $('result').hidden = false;
  const endHeight = box.offsetHeight;
  play(box, [{ height: `${startHeight}px` }, { height: `${endHeight}px` }], { duration: 600, easing: 'ease-out', fill: 'none' });
  if (!calm) {
    const edge = box.getBoundingClientRect();
    burst($('confetti'), edge.left + edge.width / 2, Math.max(edge.top, 80));
  }
  // The folded chit flies out of the box, then unfolds.
  await play($('chit'), [
    { transform: 'translateY(110px) scale(.35, .12) rotate(-16deg)', opacity: 0 },
    { transform: 'translateY(-70px) scale(.62, .12) rotate(9deg)', opacity: 1, offset: 0.45 },
    { transform: 'translateY(-20px) scale(.9, .14) rotate(-2deg)', opacity: 1, offset: 0.65 },
    { transform: 'scale(1.03, 1.06)', opacity: 1, offset: 0.88 },
    { transform: 'none', opacity: 1 },
  ], { duration: 1250, easing: 'ease-out' });
  $('result').focus({ preventScroll: true });
}

$('hide').addEventListener('click', () => {
  const hidden = $('chit').classList.toggle('masked');
  $('who').setAttribute('aria-hidden', String(hidden));
  $('hide').setAttribute('aria-pressed', String(hidden));
  $('hide').textContent = hidden ? 'Show the name' : 'Hide the name';
});
