import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withRetries } from '../server/email.js';

const quiet = (t) => t.mock.method(console, 'error', () => {});
const failWith = (props) => Object.assign(new Error(props.message ?? 'failed'), props);

/** A sender that fails with the given errors in turn, then succeeds. */
function flaky(errors) {
  const calls = [];
  const send = async (to) => {
    calls.push(to);
    const err = errors[calls.length - 1];
    if (err) throw err;
    return 'accepted';
  };
  return { send, calls };
}

test('a dropped connection or a "try later" reply is tried again straight away', async (t) => {
  quiet(t);
  const waits = [];
  const { send, calls } = flaky([failWith({ code: 'ECONNRESET' }), failWith({ responseCode: 421 })]);
  const result = await withRetries(send, { wait: async (ms) => { waits.push(ms); } })('a@bluparrot.in', {});
  assert.equal(result, 'accepted');
  assert.equal(calls.length, 3);
  assert.deepEqual(waits, [2_000, 5_000]);
});

test('a permanent refusal (wrong password, no such address) is not retried', async (t) => {
  quiet(t);
  for (const responseCode of [535, 550]) {
    const { send, calls } = flaky([failWith({ responseCode, message: `refused ${responseCode}` })]);
    await assert.rejects(withRetries(send, { wait: async () => {} })('a@bluparrot.in', {}), { message: `refused ${responseCode}` });
    assert.equal(calls.length, 1);
  }
});

test('it gives up after three tries, with the last error', async (t) => {
  quiet(t);
  const { send, calls } = flaky([failWith({ message: 'one' }), failWith({ message: 'two' }), failWith({ message: 'three' }), null]);
  await assert.rejects(withRetries(send, { wait: async () => {} })('a@bluparrot.in', {}), { message: 'three' });
  assert.equal(calls.length, 3);
});

test('no new try starts once the time budget is used up, so a reply never hangs', async (t) => {
  quiet(t);
  let clock = 0;
  const send = async () => { clock += 29_000; throw failWith({ code: 'ETIMEDOUT', message: 'slow' }); };
  await assert.rejects(withRetries(send, { now: () => clock, wait: async (ms) => { clock += ms; } })('a@bluparrot.in', {}), { message: 'slow' });
  assert.equal(clock, 29_000, 'one try only: a second would start after the 30 s budget');
});

test('Resend says which failures are temporary', async (t) => {
  quiet(t);
  const { send, calls } = flaky([failWith({ temporary: true }), failWith({ temporary: false, message: 'bad key' })]);
  await assert.rejects(withRetries(send, { wait: async () => {} })('a@bluparrot.in', {}), { message: 'bad key' });
  assert.equal(calls.length, 2);
});
