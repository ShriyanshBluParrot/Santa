import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import { AppError } from './errors.js';

export const CODE_MINUTES = 10;

/**
 * One-time email codes that work on every copy of the server without storing
 * anything. The page gets a token holding the address, an expiry time and a
 * keyed fingerprint of the code. Only the server's key can make or check that
 * fingerprint, so the token gives the code away to nobody, and only the person
 * who can read the email can complete it.
 */
export function createVerifier(drawSecret, { now = Date.now } = {}) {
  const key = createHmac('sha256', drawSecret).update('secret-santa email codes').digest();
  const fingerprint = (code, email, expires) => createHmac('sha256', key).update(`${code}|${email}|${expires}`).digest();

  return {
    issue(email) {
      const code = String(randomInt(1_000_000)).padStart(6, '0');
      const expires = now() + CODE_MINUTES * 60_000;
      const token = Buffer.from(JSON.stringify({ e: email, x: expires, h: fingerprint(code, email, expires).toString('base64url') })).toString('base64url');
      return { code, token };
    },
    /** Throws unless `code` is the one sent to `email` for this token, and still valid. */
    check(token, code, email) {
      let data;
      try {
        data = JSON.parse(Buffer.from(String(token ?? ''), 'base64url').toString('utf8'));
      } catch { /* handled below */ }
      if (!data?.e || !data.x || !data.h || data.e !== email) {
        throw new AppError(422, 'no_code', 'Please ask for a code first: press the button above.', { field: 'code' });
      }
      if (now() > data.x) {
        throw new AppError(422, 'code_expired', 'That code has expired. Press “Send a new code”.', { field: 'code' });
      }
      const typed = String(code ?? '').replace(/\D/g, '');
      const expected = Buffer.from(String(data.h), 'base64url');
      const actual = fingerprint(typed, email, data.x);
      if (typed.length !== 6 || expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
        throw new AppError(422, 'bad_code', 'That code isn’t right. Check the latest email from Secret Santa.', { field: 'code' });
      }
    },
  };
}
