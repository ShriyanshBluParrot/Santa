import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { readSheet } from 'read-excel-file/node';
import writeExcelFile from 'write-excel-file/node';
import { createApp } from '../server/app.js';
import { createDelivery } from '../server/delivery.js';
import { pairing } from '../server/draw.js';
import { nameKey, parseRosterText } from '../server/roster.js';
import { createSanta } from '../server/santa.js';
import { NOT_DRAWN, REMOVED, SHEET_COLUMNS, createStore } from '../server/store.js';
import { createZohoSheet } from '../server/zoho.js';
import { FAKE_SETTINGS, createFakeZoho } from './fake-zoho.js';

const ROSTER = parseRosterText(readFileSync(new URL('../data/employees.csv', import.meta.url), 'utf8')).people;
const SIZE = ROSTER.length;
const DRAW_SECRET = 'test-draw-secret-0123456789';
const ADMIN_PASSWORD = 'test-password-123';

const person = (name, n, extra = {}) => ({
  name, phone: `98765${43210 + n}`, email: `person${n}@example.com`, deviceKey: `device-key-number-${n}`, ...extra,
});

/** The real app and real Zoho client on a spare port, with a pretend Zoho and fake email. No test can reach a real person. */
async function startApp(t, { zoho = createFakeZoho(), sendEmail = null, employees = ROSTER, fixedPairs = [], emailDomains = [] } = {}) {
  const jobs = []; // work the app hands to background(), as Vercel's waitUntil would get it
  const config = { production: false, trustProxy: 0, adminPassword: ADMIN_PASSWORD, drawSecret: DRAW_SECRET, fixedPairs, emailDomains, defaultCountry: 'IN', email: { provider: sendEmail ? 'smtp' : '' } };
  const sheet = createZohoSheet(FAKE_SETTINGS, { fetch: zoho.fetch, perMinute: Infinity });
  const store = createStore(sheet.call, { seedEmployees: employees });
  const delivery = createDelivery(store, sendEmail);
  // Code emails are kept here; the test's own sendEmail sees only assignment emails.
  const codes = new Map();
  const mailer = sendEmail && (async (to, message) => {
    const code = message.subject.match(/code: (\d{6})/)?.[1];
    if (code) codes.set(to, code);
    else await sendEmail(to, message);
  });
  const app = createApp({ santa: createSanta(store, config), config, delivery, sendEmail: mailer, background: (work) => jobs.push(work) });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  let cookie = '';

  async function call(method, url, body) {
    const isForm = body instanceof FormData;
    const response = await fetch(`http://127.0.0.1:${server.address().port}${url}`, {
      method,
      headers: { cookie, ...(body && !isForm && { 'content-type': 'application/json' }) },
      body: isForm ? body : body && JSON.stringify(body),
    });
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0];
    const isJson = response.headers.get('content-type')?.includes('json');
    return { status: response.status, headers: response.headers, body: isJson ? await response.json() : Buffer.from(await response.arrayBuffer()) };
  }
  /** Both steps, as the page does them: ask for a code, then draw with it. */
  async function draw(who) {
    const asked = await call('POST', '/api/code', who);
    if (asked.status !== 200) return asked;
    if (!asked.body.needed) return call('POST', '/api/register', who);
    const email = String(who.email).trim().toLowerCase();
    return call('POST', '/api/register', { ...who, token: asked.body.token, code: codes.get(email) });
  }
  return {
    zoho, sheet, store, delivery, call, codes, draw,
    /** Waits for the background work (emails) the app started. */
    settle: async () => { while (jobs.length) await jobs.shift(); },
    signIn: () => call('POST', '/api/admin/login', { password: ADMIN_PASSWORD }),
    /** Rows of people who have drawn. */
    rows: () => zoho.tab('Sheet1').slice(1).filter((r) => r[3]),
  };
}

function assertPerfectDraw(rows, size) {
  assert.equal(rows.length, size);
  for (const column of [0, 1, 2, 3]) assert.equal(new Set(rows.map((r) => r[column])).size, size, `column ${column} has no repeats`);
  rows.forEach((r) => assert.notEqual(r[0], r[3]));
}

test('the first start fills in the sheet: the employees, and one "not drawn yet" row each', async (t) => {
  const { zoho, store } = await startApp(t);
  await store.read();
  assert.deepEqual(zoho.tab('Employees')[0], ['Name', 'Designation']);
  assert.equal(zoho.tab('Employees').length, SIZE + 1);
  assert.deepEqual(zoho.tab('Employees')[2], ['Shriyansh', 'AI Team']);
  assert.deepEqual(zoho.tab('Employees').at(-1), ['Aarushi Malhotra', 'Co-Founder']);
  assert.deepEqual(zoho.tab('Sheet1')[0], SHEET_COLUMNS);
  assert.deepEqual(zoho.tab('Sheet1').slice(1), ROSTER.map((e) => [e.name, '', '', '', '', NOT_DRAWN]));
});

test('everyone pressing the button together: one unique person, row and email each', async (t) => {
  const sent = [];
  const zoho = createFakeZoho({ delayMs: 40 });
  const app = await startApp(t, { zoho, sendEmail: async (to, message) => { sent.push({ to, ...message }); } });
  const results = await Promise.all(ROSTER.map((e, i) => app.draw(person(e.name, i))));
  assert.deepEqual([...new Set(results.map((r) => r.status))], [200]);

  await app.delivery.kick();
  await app.delivery.kick();
  assertPerfectDraw(app.rows(), SIZE);
  assert.equal(sent.length, SIZE);
  const reads = zoho.calls.filter((m) => m === 'worksheet.content.get').length;
  assert.ok(reads <= 10, `the sheet is read only a few times (${reads})`);
  assert.ok(zoho.calls.length < 90, `the draws and emails are saved together (${zoho.calls.length} calls)`);
  results.forEach(({ body }, i) => {
    const row = app.rows().find((r) => r[0] === body.name);
    assert.deepEqual([row[2], row[3], row[5], row[6]], [`person${i}@example.com`, body.receiver, 'Assigned', 'Sent']);
    assert.match(row[1], /^\d{5} \d{5}$/, 'phones are written without a leading +');
    assert.match(row[4], /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
    const mail = sent.find((m) => m.to === row[2]);
    assert.ok(mail.text.includes(`Hello ${body.name},`) && mail.text.includes(`🎁 ${body.receiver}`));
  });
});

test('one person hammering the button gets exactly one assignment', async (t) => {
  const app = await startApp(t);
  const same = await Promise.all(Array.from({ length: 10 }, () => app.call('POST', '/api/register', person('Kunal', 1))));
  assert.equal(new Set(same.map((r) => r.body.receiver)).size, 1, 'retries from the same tab show the same name');

  const other = await app.draw(person('Kunal', 1, { deviceKey: 'some-other-device-key' }));
  assert.equal(other.status, 409);
  assert.equal(other.body.canResend, true);
  assert.equal(other.body.receiver, undefined, 'another device never sees the assignment');
  const stranger = await app.draw(person('kunal ', 2));
  assert.equal(stranger.body.error, 'already_drawn');
  assert.equal(stranger.body.canResend, false);
  assert.ok(!stranger.body.message.includes('person1@'), 'the address on file is masked');

  assert.equal((await app.draw(person('Riya', 3, { email: ' PERSON1@example.com ' }))).body.error, 'email_used');
  assert.equal((await app.draw(person('Riya', 3, { phone: '+91 98765-43211' }))).body.error, 'phone_used');
  assert.equal((await app.draw(person('Riya', 3, { phone: '098765 43211' }))).body.error, 'phone_used');
  assert.equal(app.rows().length, 1);
});

test('names are matched without ever revealing anybody else’s', async (t) => {
  const app = await startApp(t);
  const drawnAs = async (typed, n) => (await app.draw(person(typed, n))).body.name;
  assert.equal(await drawnAs('  shriyansh   VERMA ', 1), 'Shriyansh');
  assert.equal(await drawnAs('Shahnawaz', 2), 'Shah Nawaz');
  assert.equal(await drawnAs('Chaitanya Mittal', 3), 'Chatanya Mittal');
  assert.equal(await drawnAs('Raj Kumar', 4), 'Raj Kumar');
  assert.equal(await drawnAs('Rajan Kumar', 5), 'Rajan Kumar');

  for (const typed of ['Raj', 'Kumar', 'Raja Kumar', 'Priya', 'Ankit', 'Aman Verma', 'a']) {
    const { status, body } = await app.draw(person(typed, 9));
    assert.equal(status, 422, typed);
    assert.equal(body.field, 'name');
    for (const { name } of ROSTER) assert.ok(!body.message.includes(name), `"${typed}" must not reveal ${name}`);
  }
  assert.equal((await app.call('GET', '/api/names?q=raj')).status, 404);
});

test('text reaches the sheet exactly as typed, including + and %', async (t) => {
  const app = await startApp(t);
  await app.draw(person('Riya', 1, { email: 'sb+santa.test@example.com' }));
  assert.equal(app.rows()[0][2], 'sb+santa.test@example.com');
  const failing = await startApp(t, { sendEmail: async () => { throw new Error('quota 100% used'); } });
  t.mock.method(console, 'error', () => {});
  await failing.draw(person('Riya', 1));
  await failing.delivery.kick();
  assert.equal(failing.rows()[0][6], 'Pending: will retry (quota 100% used)');
  assert.equal(app.zoho.tab('Employees')[13][1], 'SIS & MSCI Full Stack Team');
  assert.equal((await app.draw(person('Kunal', 2, { email: 'SB+santa.test@example.com' }))).body.error, 'email_used');
});

test('an employee list cannot put formulas in the sheet', async (t) => {
  const app = await startApp(t);
  await app.signIn();
  const res = await app.call('POST', '/api/admin/employees', { text: '=Bob Fernandes\t=1+1\nMeera Nair\t= Sales\n' });
  assert.equal(res.status, 200);
  const added = app.zoho.tab('Employees').slice(-2);
  assert.deepEqual(added, [['Bob Fernandes', '1+1'], ['Meera Nair', 'Sales']]);
});

test('bad details are refused with a message for the right field', async (t) => {
  const app = await startApp(t);
  const field = async (extra) => (await app.draw(person('Riya', 1, extra))).body.field;
  assert.equal(await field({ name: '' }), 'name');
  assert.equal(await field({ phone: '12345' }), 'phone');
  assert.equal(await field({ email: 'riya@company' }), 'email');
  assert.equal(await field({ email: '=cmd@company.com' }), 'email');
  assert.equal((await app.draw({ name: ['x'], phone: {}, email: 5 })).status, 422);
  assert.equal((await app.call('POST', '/api/register')).status, 422);
  assert.equal((await app.call('POST', '/api/code')).status, 422);
});

test('with email on, everyone proves their address with a one-time code first', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const sent = [];
  const app = await startApp(t, { sendEmail: async (to) => { sent.push(to); } });
  const riya = person('Riya', 1);
  const register = (extra) => app.call('POST', '/api/register', { ...riya, ...extra });

  assert.equal((await register({})).body.error, 'no_code', 'no drawing without a code');
  const asked = await app.call('POST', '/api/code', riya);
  assert.equal(asked.status, 200);
  assert.equal(asked.body.needed, true);
  const code = app.codes.get('person1@example.com');
  assert.match(code, /^\d{6}$/);
  assert.ok(!JSON.stringify(asked.body).includes(code), 'the page never gets the code itself');
  assert.equal((await app.call('POST', '/api/code', riya)).body.error, 'code_wait', 'one code per half minute');

  const wrong = String((Number(code) + 1) % 1_000_000).padStart(6, '0');
  assert.equal((await register({ token: asked.body.token, code: wrong })).body.error, 'bad_code');
  assert.equal((await register({ token: asked.body.token, code, email: 'person2@example.com' })).body.error, 'no_code', 'a code only works for its address');
  assert.equal(app.rows().length, 0);
  t.mock.timers.tick(11 * 60_000);
  assert.equal((await register({ token: asked.body.token, code })).body.error, 'code_expired');

  const fresh = await app.call('POST', '/api/code', riya);
  const drew = await register({ token: fresh.body.token, code: app.codes.get('person1@example.com') });
  assert.equal(drew.status, 200);
  assert.ok(drew.body.receiver);
  assert.equal((await app.call('POST', '/api/code', riya)).body.error, 'already_drawn', 'no code is sent to someone who has drawn');
  assert.equal((await app.call('POST', '/api/code', person('Riya', 2, { name: 'Priya Sharma' }))).body.error, 'unknown_name');
});

test('only work email addresses can draw', async (t) => {
  const app = await startApp(t, { emailDomains: ['bluparrot.in'] });
  for (const email of ['riya@gmail.com', 'riya@bluparrot.in.evil.com', 'riya@notbluparrot.in']) {
    const { status, body } = await app.draw(person('Riya', 1, { email }));
    assert.deepEqual([status, body.error, body.field], [422, 'email_domain', 'email'], email);
  }
  assert.match((await app.draw(person('Riya', 1, { email: 'x@gmail.com' }))).body.message, /@bluparrot\.in/);
  assert.equal((await app.draw(person('Riya', 1, { email: ' Riya@BluParrot.in ' }))).status, 200);
});

test('pairs set by the organiser are kept, and everyone else is drawn as usual', async (t) => {
  const fixedPairs = [['Aarushi Malhotra', 'Shriyansh'], ['Shriyansh', 'Khushi Tiwari'], ['Nimish', 'Palak'], ['palak', 'NIMISH']];
  const app = await startApp(t, { fixedPairs });
  const results = await Promise.all(ROSTER.map((e, i) => app.draw(person(e.name, i))));
  assert.deepEqual([...new Set(results.map((r) => r.status))], [200]);
  assertPerfectDraw(app.rows(), SIZE);
  const gives = Object.fromEntries(app.rows().map((r) => [r[0], r[3]]));
  assert.deepEqual([gives['Aarushi Malhotra'], gives.Shriyansh, gives.Nimish, gives.Palak], ['Shriyansh', 'Khushi Tiwari', 'Palak', 'Nimish']);

  const broken = await startApp(t, { fixedPairs: [['Shriyansh', 'Someone Else']] });
  t.mock.method(console, 'error', () => {});
  assert.equal((await broken.draw(person('Kunal', 1))).body.error, 'draw_setup', 'a set pair with an unknown name stops the draw');
});

/** The planned pairs, and someone who can be taken out: not in a set pair, and not in a two-person swap. */
function removalPlan(fixedPairs) {
  const plan = pairing(ROSTER.map((e) => nameKey(e.name)), DRAW_SECRET, fixedPairs.map(([g, r]) => [nameKey(g), nameKey(r)]));
  const nameOf = new Map(ROSTER.map((e) => [nameKey(e.name), e.name]));
  const inSetPairs = new Set(fixedPairs.flat().map(nameKey));
  const giverOf = (key) => [...plan].find(([, receiver]) => receiver === key)[0];
  const goneKey = [...nameOf.keys()].find((key) => !inSetPairs.has(key) && giverOf(key) !== plan.get(key));
  return {
    gone: nameOf.get(goneKey), giver: nameOf.get(giverOf(goneKey)), next: nameOf.get(plan.get(goneKey)),
    planned: (name) => nameOf.get(plan.get(nameKey(name))),
    index: (name) => ROSTER.findIndex((e) => e.name === name),
  };
}

test('someone can be taken out mid-draw: only the person who had their name draws again', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const fixedPairs = [['Aarushi Malhotra', 'Shriyansh'], ['Shriyansh', 'Khushi Tiwari'], ['Nimish', 'Palak'], ['Palak', 'Nimish']];
  const sent = [];
  const app = await startApp(t, { fixedPairs, sendEmail: async (to, message) => { sent.push({ to, ...message }); } });
  const { gone, giver, next, planned, index } = removalPlan(fixedPairs);
  const sheetRow = (name) => app.zoho.tab('Sheet1').find((r) => r[0] === name);

  // The person who has their name has drawn, and so have a few others.
  const early = [giver, ...ROSTER.map((e) => e.name).filter((n) => n !== gone && n !== giver).slice(0, 5)];
  for (const name of early) assert.equal((await app.draw(person(name, index(name)))).status, 200);
  await app.settle();
  assert.equal(sheetRow(giver)[3], gone);

  await app.signIn();
  const removed = await app.call('POST', '/api/admin/employees/remove', { name: gone });
  assert.equal(removed.status, 200);
  assert.equal(removed.body.redraw, true);
  assert.deepEqual(sheetRow(gone).slice(3, 6), ['', '', REMOVED]);
  assert.deepEqual(sheetRow(giver).slice(0, 6), [giver, '', '', '', '', NOT_DRAWN], 'their draw is cleared');
  assert.ok(!sheetRow(giver)[6]);

  // Later they fill in the form again, with the same details, and get the removed person's person.
  t.mock.timers.tick(31_000);
  const again = await app.draw(person(giver, index(giver)));
  assert.deepEqual([again.status, again.body.receiver], [200, next]);
  await app.settle();
  assert.equal(sheetRow(giver)[6], 'Sent');
  assert.equal(sent.filter((m) => m.to === person(giver, index(giver)).email).length, 2, 'the first email, then the new one');

  // They can't draw, and can't be removed twice.
  const refused = await app.draw(person(gone, index(gone)));
  assert.deepEqual([refused.status, refused.body.error], [409, 'removed']);
  assert.equal((await app.call('POST', '/api/admin/employees/remove', { name: gone })).status, 404);

  // Everyone else draws exactly the person they would have drawn anyway.
  const rest = ROSTER.map((e) => e.name).filter((n) => n !== gone && !early.includes(n));
  const results = await Promise.all(rest.map((name) => app.draw(person(name, index(name)))));
  assert.deepEqual([...new Set(results.map((r) => r.status))], [200]);
  assertPerfectDraw(app.rows(), SIZE - 1);
  for (const r of app.rows()) {
    assert.notEqual(r[3], gone);
    if (r[0] !== giver) assert.equal(r[3], planned(r[0]), `${r[0]} keeps their person`);
  }
  const overview = await app.call('GET', '/api/admin/overview');
  assert.equal(overview.body.people.length, SIZE - 1);
  assert.ok(!overview.body.people.some((p) => p.name === gone));

  const drewAlready = await app.call('POST', '/api/admin/employees/remove', { name: giver });
  assert.deepEqual([drewAlready.status, drewAlready.body.error], [409, 'already_drew']);
});

test('if the person who has their name hasn’t drawn yet, they simply draw the new person', async (t) => {
  const sent = [];
  const app = await startApp(t, { sendEmail: async (to, message) => { sent.push(message.subject); } });
  const { gone, giver, next, index } = removalPlan([]);
  const other = ROSTER.map((e) => e.name).find((n) => n !== gone && n !== giver);
  assert.equal((await app.draw(person(other, index(other)))).status, 200);
  await app.signIn();
  const removed = await app.call('POST', '/api/admin/employees/remove', { name: gone });
  assert.deepEqual([removed.status, removed.body.redraw], [200, false]);
  const drew = await app.draw(person(giver, index(giver)));
  assert.equal(drew.body.receiver, next);
  await app.settle();
  assert.ok(!sent.some((subject) => /Change/.test(subject)), 'nobody needed a change email');
});

test('a draw can only be cleared when the person drawn was taken out of the game', async () => {
  const zoho = createFakeZoho();
  const sheet = createZohoSheet(FAKE_SETTINGS, { fetch: zoho.fetch, perMinute: Infinity });
  const asha = ['Asha', '1', 'a@b.co', 'Bimal', 'now', 'Assigned', 'Sent'];
  const bimal = ['Bimal', '', '', '', '', NOT_DRAWN, ''];
  const cleared = ['Asha', '', '', '', '', NOT_DRAWN, ''];
  const { version } = (await sheet.call({ action: 'read' })).state;
  await sheet.call({ action: 'commit', version, registrations: [{ row: 2, values: asha }, { row: 3, values: bimal }] });
  const clearAsha = { row: 2, values: cleared, was: asha };
  await assert.rejects(sheet.call({ action: 'commit', registrations: [clearAsha] }), /never be changed/);
  await assert.rejects(sheet.call({ action: 'commit', registrations: [{ ...clearAsha, values: [...asha.slice(0, 3), 'Chitra', ...asha.slice(4)] }, { row: 3, values: [...bimal.slice(0, 5), REMOVED, ''], was: bimal }] }), /never be changed/, 'never swapped for someone else directly');
  await sheet.call({ action: 'commit', registrations: [clearAsha, { row: 3, values: [...bimal.slice(0, 5), REMOVED, ''], was: bimal }] });
  assert.deepEqual(zoho.tab('Sheet1').slice(1, 3).map((r) => r.slice(0, 6)), [cleared.slice(0, 6), ['Bimal', '', '', '', '', REMOVED]]);
});

test('if Zoho’s reply is lost after saving, the person still sees the name that was saved', async (t) => {
  t.mock.method(console, 'error', () => {});
  const app = await startApp(t);
  await app.store.read();
  app.zoho.loseNextWrite = true;
  const { status, body } = await app.draw(person('Palak', 1));
  assert.equal(status, 200);
  assert.deepEqual(app.rows().map((r) => r[3]), [body.receiver]);
});

test('if Zoho is down nobody is assigned, and it works again afterwards', async (t) => {
  t.mock.method(console, 'error', () => {});
  const app = await startApp(t);
  await app.store.read();
  app.zoho.down = true;
  const { status, body } = await app.draw(person('Palak', 1));
  assert.equal(status, 503);
  assert.ok(!JSON.stringify(body).includes('fetch failed'), 'technical detail is not shown to employees');
  app.zoho.down = false;
  assert.equal(app.rows().length, 0);
  assert.equal((await app.draw(person('Palak', 1))).status, 200);
});

test('changes made by hand in the sheet are respected, but the list is fixed once drawing starts', async (t) => {
  const app = await startApp(t, { employees: [{ name: 'Asha', team: '' }, { name: 'Bimal', team: '' }, { name: 'Chitra', team: '' }] });
  await app.draw(person('Asha', 1));
  app.zoho.grid('Sheet1').length = 1; // the organiser deletes the test registrations
  app.zoho.grid('Employees').push(['Deepa', 'HR']); // and adds someone before the real draw
  assert.equal((await app.draw(person('Asha', 1, { deviceKey: 'a-different-device' }))).status, 200);
  assert.equal(app.zoho.tab('Sheet1').length, 5, 'Deepa got a row');
  app.zoho.grid('Employees').push(['Esha', 'HR']); // too late: people have drawn
  const late = await app.draw(person('Esha', 5));
  assert.equal(late.body.error, 'joined_late');
  for (const [i, name] of ['Bimal', 'Chitra', 'Deepa'].entries()) assert.equal((await app.draw(person(name, i + 2))).status, 200);
  assertPerfectDraw(app.rows(), 4);
});

test('two copies of the server (as on Vercel) drawing at once never clash', async (t) => {
  const zoho = createFakeZoho({ delayMs: 30 });
  const sent = [];
  const sendEmail = async (to) => { sent.push(to); };
  const [a, b] = [await startApp(t, { zoho, sendEmail }), await startApp(t, { zoho, sendEmail })];
  await a.store.read(); // the rows are set up before the link is shared
  const results = await Promise.all(ROSTER.map((e, i) => (i % 2 ? a : b).draw(person(e.name, i))));
  assert.deepEqual([...new Set(results.map((r) => r.status))], [200]);
  await Promise.all([a.delivery.kick(), b.delivery.kick()]);
  await Promise.all([a.delivery.kick(), b.delivery.kick()]);
  assertPerfectDraw(a.rows(), SIZE);
  results.forEach(({ body }) => assert.equal(a.rows().find((r) => r[0] === body.name)[3], body.receiver));
  assert.equal(sent.length, SIZE, 'one email each, none twice');
  assert.deepEqual([...new Set(a.rows().map((r) => r[6]))], ['Sent']);
  // Right after a draw on one copy, the other copy refuses the same person.
  await a.draw(person('Kunal', 98, { deviceKey: 'kunal-device-on-a' })).then(() => {});
  const fresh = await startApp(t, { zoho });
  await fresh.store.read();
  const [onA, onFresh] = await Promise.all([
    a.call('GET', '/api/health'),
    fresh.draw(person('Kunal', 97, { deviceKey: 'kunal-device-on-fresh' })),
  ]);
  assert.equal(onA.status, 200);
  assert.equal(onFresh.body.error, 'already_drawn');
  // A copy that hasn't seen the newest draw yet never shows it to another device,
  // even with the same phone and email.
  const late = await startApp(t, { employees: ROSTER.slice(0, 4) });
  await late.store.read();
  const other = await startApp(t, { zoho: late.zoho, employees: ROSTER.slice(0, 4) });
  await other.store.read(); // "other" now holds a view without the next draw
  assert.equal((await late.draw(person(ROSTER[0].name, 1))).status, 200);
  const copycat = await other.draw(person(ROSTER[0].name, 1, { deviceKey: 'someone-elses-device' }));
  assert.equal(copycat.status, 409);
  assert.equal(copycat.body.receiver, undefined);
  // A third copy, started later, agrees on everything and refuses repeats.
  const c = await startApp(t, { zoho });
  assert.equal((await c.draw(person('Kunal', 99))).body.error, 'already_drawn');
});

test('failed emails are retried, reported, and never affect the assignment', async (t) => {
  t.mock.method(console, 'error', () => {});
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  let works = false;
  const sent = [];
  const app = await startApp(t, { sendEmail: async (to) => { if (!works) throw new Error('mailbox on fire'); sent.push(to); } });
  const { body } = await app.draw(person('Palak', 1));
  await app.delivery.kick();
  assert.equal(app.rows()[0][6], 'Pending: will retry (mailbox on fire)');
  await app.delivery.kick();
  for (let i = 0; i < 4; i++) { t.mock.timers.tick(61 * 60_000); await app.delivery.kick(); }
  assert.equal(app.rows()[0][6], 'Failed: mailbox on fire', 'gives up after five attempts');

  works = true;
  await app.signIn();
  assert.equal((await app.call('POST', '/api/admin/resend', { name: 'Palak', email: 'palak.fixed@example.com' })).status, 200);
  await app.delivery.kick();
  await app.delivery.kick();
  assert.deepEqual(sent, ['palak.fixed@example.com']);
  assert.deepEqual([app.rows()[0][2], app.rows()[0][3], app.rows()[0][6]], ['palak.fixed@example.com', body.receiver, 'Sent']);
});

test('an email still waiting for a retry goes out when the next person draws', async (t) => {
  t.mock.method(console, 'error', () => {});
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  let works = false;
  const sent = [];
  const app = await startApp(t, { sendEmail: async (to) => { if (!works) throw new Error('connection dropped'); sent.push(to); } });
  await app.draw(person('Riya', 1));
  await app.settle();
  assert.equal(app.rows()[0][6], 'Pending: will retry (connection dropped)');

  works = true;
  t.mock.timers.tick(61_000);
  await app.draw(person('Kunal', 2));
  await app.settle();
  assert.deepEqual(sent.sort(), ['person1@example.com', 'person2@example.com']);
  assert.deepEqual(app.rows().map((r) => r[6]), ['Sent', 'Sent']);
});

test('employees can only have it re-sent to the address on file, with a cooldown', async (t) => {
  const sent = [];
  const app = await startApp(t, { sendEmail: async (to) => { sent.push(to); } });
  await app.draw(person('Nimish', 1));
  await app.delivery.kick();
  const resend = async (email) => { const r = await app.call('POST', '/api/resend', { name: 'Nimish', email }); await app.delivery.kick(); return r.body; };
  assert.deepEqual(await resend('thief@example.com'), { ok: true }, 'the reply gives nothing away');
  assert.equal(sent.length, 1);
  await resend('person1@example.com');
  await resend('person1@example.com');
  assert.deepEqual(sent, ['person1@example.com', 'person1@example.com']);
});

test('admin data needs a session, and pairs are only sent when asked for', async (t) => {
  const app = await startApp(t);
  for (const [method, url] of [['GET', '/overview'], ['GET', '/export.xlsx'], ['POST', '/employees'], ['POST', '/employees/remove'], ['POST', '/resend'], ['POST', '/logout']]) {
    assert.equal((await app.call(method, `/api/admin${url}`)).status, 401, `${method} ${url}`);
  }
  assert.equal((await app.call('POST', '/api/admin/login', { password: 'wrong' })).status, 401);
  assert.match((await app.signIn()).headers.get('set-cookie'), /HttpOnly.*SameSite=Strict/);

  const { body } = await app.draw(person('Kartik', 1));
  const view = async (query) => (await app.call('GET', `/api/admin/overview${query}`)).body;
  const kartik = (data) => data.people.find((p) => p.name === 'Kartik').registration;
  assert.equal(JSON.stringify(kartik(await view(''))).includes('receiver'), false);
  assert.equal(kartik(await view('?pairs=1')).receiver, body.receiver);
  assert.equal((await view('')).sheetUrl, 'https://sheet.zoho.in/sheet/open/fakesheet0000000000000000000000000001');

  await app.call('POST', '/api/admin/logout');
  assert.equal((await app.call('GET', '/api/admin/overview')).status, 401);
});

test('password guessing is cut off', async (t) => {
  const app = await startApp(t);
  const statuses = [];
  for (let i = 0; i < 12; i++) statuses.push((await app.call('POST', '/api/admin/login', { password: `guess ${i}` })).status);
  assert.deepEqual(statuses.slice(9), [401, 429, 429]);
});

test('the admin can paste, upload and remove names until the first draw', async (t) => {
  const app = await startApp(t, { employees: [] });
  await app.signIn();
  const pasted = await app.call('POST', '/api/admin/employees', { text: '1\tAsha Rao\tAI Team\n2\tBimal\tSales\n3\tasha  rao\tHR\n' });
  assert.deepEqual(pasted.body, { added: 2, skipped: ['asha rao'] });

  const upload = async (filename, content) => {
    const form = new FormData();
    form.append('file', new Blob([content]), filename);
    return app.call('POST', '/api/admin/employees/upload', form);
  };
  assert.deepEqual((await upload('more.csv', '\uFEFFS.No,Employee Name,Designation\r\n1,"Rao, Chitra",Zoho\r\n2,Bimal,Sales\r\n')).body, { added: 1, skipped: ['Bimal'] });
  const xlsx = await writeExcelFile([['Name', 'Team'], ['Deepa', 'HR']].map((row) => row.map((value) => ({ value })))).toBuffer();
  assert.deepEqual((await upload('more.xlsx', xlsx)).body, { added: 1, skipped: [] });
  assert.equal((await upload('photo.png', 'nope')).status, 422);
  assert.equal((await upload('broken.xlsx', 'nope')).status, 422);
  assert.deepEqual(app.zoho.tab('Employees').slice(1), [['Asha Rao', 'AI Team'], ['Bimal', 'Sales'], ['Rao, Chitra', 'Zoho'], ['Deepa', 'HR']]);

  const people = async () => (await app.call('GET', '/api/admin/overview?pairs=1')).body.people;
  const remove = async (name) => app.call('POST', '/api/admin/employees/remove', { name });
  assert.equal((await people()).filter((p) => p.removable).length, 4);
  assert.equal((await remove('Deepa')).status, 200);
  assert.equal(app.zoho.tab('Employees').length, 4, 'the removed name is cleared from the sheet');
  assert.deepEqual(app.zoho.tab('Sheet1').slice(1).map((r) => r[0]), ['Asha Rao', 'Bimal', 'Rao, Chitra'], 'and from the rows');

  await app.draw(person('Asha Rao', 1));
  assert.equal((await remove('Asha Rao')).body.error, 'already_drew');
  assert.equal((await app.call('POST', '/api/admin/employees', { text: 'Esha' })).body.error, 'draw_started');
  assert.deepEqual((await people()).filter((p) => p.removable).map((p) => p.name), ['Bimal', 'Rao, Chitra'], 'after the first draw, only people who haven’t drawn');
  for (const [i, name] of ['Bimal', 'Rao, Chitra'].entries()) assert.equal((await app.draw(person(name, i + 2))).status, 200);
  assertPerfectDraw(app.rows(), 3);
});

test('the Excel export lists assignments in order and who is missing', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const app = await startApp(t);
  await app.signIn();
  const first = (await app.draw(person('Suhel', 1))).body;
  t.mock.timers.tick(2000);
  await app.draw(person('Anmol', 2));
  const file = await app.call('GET', '/api/admin/export.xlsx');
  assert.match(file.headers.get('content-disposition'), /secret-santa-\d{4}-\d\d-\d\d\.xlsx/);
  const assignments = await readSheet(file.body, 'Assignments');
  assert.deepEqual(assignments[0], SHEET_COLUMNS);
  assert.deepEqual(assignments[1].slice(0, 4), ['Suhel', '98765 43211', 'person1@example.com', first.receiver]);
  assert.equal(assignments[2][0], 'Anmol');
  assert.equal((await readSheet(file.body, 'Not yet participated')).length, SIZE - 1);
});

// ---- The Zoho client on its own ----------------------------------------------

test('a first tab that holds other data is left alone, and a "Secret Santa" tab is used', async (t) => {
  const zoho = createFakeZoho({ firstTab: [['Name', 'Designation'], ['Asha', 'HR']] });
  const app = await startApp(t, { zoho });
  assert.equal((await app.draw(person('Riya', 1))).status, 200);
  assert.deepEqual(zoho.tab('Sheet1'), [['Name', 'Designation'], ['Asha', 'HR']]);
  assert.deepEqual(zoho.tabNames(), ['Sheet1', 'Secret Santa', 'Employees']);
  assert.equal(zoho.tab('Secret Santa').slice(1).filter((r) => r[3]).map((r) => r[0]).join(), 'Riya');
});

test('the Zoho client refuses stale saves and changes to an existing assignment', async () => {
  const zoho = createFakeZoho();
  const sheet = createZohoSheet(FAKE_SETTINGS, { fetch: zoho.fetch });
  const row = (name, receiver) => ({ row: 2, values: [name, '1', 'a@b.co', receiver, 'now', 'Assigned', 'Pending'] });
  const { version } = (await sheet.call({ action: 'read' })).state;
  const saved = await sheet.call({ action: 'commit', version, registrations: [row('Asha', 'Bimal')] });
  assert.equal((await sheet.call({ action: 'commit', version, registrations: [row('Chitra', 'Bimal')] })).conflict, true);
  const changeIt = { ...row('Asha', 'Chitra'), was: row('Asha', 'Bimal').values };
  await assert.rejects(sheet.call({ action: 'commit', version: saved.version, registrations: [changeIt] }), /never be changed/);
  assert.equal(zoho.tab('Sheet1')[1][3], 'Bimal');
});

test('an expired Zoho sign-in is renewed on its own; a wrong secret says what to fix', async () => {
  const zoho = createFakeZoho();
  const sheet = createZohoSheet(FAKE_SETTINGS, { fetch: zoho.fetch });
  await sheet.call({ action: 'read' });
  zoho.expireToken();
  assert.ok((await sheet.call({ action: 'read' })).ok);
  const wrong = createZohoSheet({ ...FAKE_SETTINGS, clientSecret: 'wrong' }, { fetch: zoho.fetch });
  await assert.rejects(wrong.call({ action: 'read' }), /invalid_client.*ZOHO_CLIENT_SECRET/);
});

test('when Zoho blocks sign-ins, the app says so and waits a minute before asking again', async () => {
  let clock = 0;
  const zoho = createFakeZoho();
  const sheet = createZohoSheet(FAKE_SETTINGS, { fetch: zoho.fetch, now: () => clock });
  zoho.refuseSignIns = true;
  for (let i = 0; i < 5; i++) {
    await assert.rejects(sheet.call({ action: 'read' }), (err) => err.message.startsWith('Zoho is refusing new sign-ins'));
  }
  assert.equal(zoho.signIns, 1, 'only one sign-in was tried during the block');
  zoho.refuseSignIns = false;
  clock += 61_000;
  assert.ok((await sheet.call({ action: 'read' })).ok);
  assert.equal(zoho.signIns, 2);
});

test('copies of the server share one Zoho sign-in, and a refusal, through the shared cache', async () => {
  let clock = 1_000_000;
  const now = () => clock;
  const zoho = createFakeZoho();
  const entries = new Map();
  const sharedCache = {
    get: async (key) => (entries.has(key) && entries.get(key).until > clock ? entries.get(key).value : null),
    set: async (key, value, { ttl }) => { entries.set(key, { value, until: clock + ttl * 1000 }); },
  };
  const copy = () => createZohoSheet(FAKE_SETTINGS, { fetch: zoho.fetch, now, sharedCache });
  const [a, b, c] = [copy(), copy(), copy()];
  for (const sheet of [a, b, c]) assert.ok((await sheet.call({ action: 'read' })).ok);
  assert.equal(zoho.signIns, 1, 'three copies, one sign-in');

  zoho.expireToken(); // Zoho stops accepting it: each copy signs in again rather than reuse it
  assert.ok((await a.call({ action: 'read' })).ok);
  assert.ok((await b.call({ action: 'read' })).ok);
  assert.equal(zoho.signIns, 2, 'b picked up the token a just got');

  clock += 2 * 3600_000; // tokens have run out
  zoho.refuseSignIns = true;
  await assert.rejects(a.call({ action: 'read' }), /refusing new sign-ins/);
  await assert.rejects(c.call({ action: 'read' }), /refusing new sign-ins/);
  assert.equal(zoho.signIns, 3, 'after one refusal, the other copies wait instead of asking Zoho again');

  const broken = createZohoSheet(FAKE_SETTINGS, { fetch: zoho.fetch, now, sharedCache: { get: async () => { throw new Error('cache down'); }, set: async () => { throw new Error('cache down'); } } });
  zoho.refuseSignIns = false;
  clock += 61_000;
  assert.ok((await broken.call({ action: 'read' })).ok, 'a broken cache never stops the app');
});

test('calls are spaced out so Zoho’s per-minute limit is never hit', async () => {
  let clock = 0;
  const now = () => clock;
  const zoho = createFakeZoho({ limitPerMinute: 3, now });
  const sheet = createZohoSheet(FAKE_SETTINGS, { fetch: zoho.fetch, now, wait: async (ms) => { clock += ms; }, perMinute: 3, trustMs: 0 });
  for (let i = 0; i < 5; i++) await sheet.call({ action: 'read' });
  assert.ok(clock >= 60_000, 'it waited instead of going over the limit');
});

test('reset deletes every registration but keeps the headers and employees', async (t) => {
  const app = await startApp(t);
  await app.draw(person('Riya', 1));
  await app.draw(person('Kunal', 2));
  assert.equal(await app.sheet.clearRegistrations(), 2);
  assert.deepEqual(app.zoho.tab('Sheet1'), [SHEET_COLUMNS]);
  assert.equal(app.zoho.tab('Employees').length, SIZE + 1);
  assert.equal((await app.draw(person('Riya', 1, { deviceKey: 'fresh-start-device' }))).status, 200, 'people can draw again');
  assert.equal(app.zoho.tab('Sheet1').length, SIZE + 1, 'and the rows are set up again');
});
