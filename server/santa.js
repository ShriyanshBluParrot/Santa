import { createHash } from 'node:crypto';
import { parsePhoneNumberFromString } from 'libphonenumber-js/max';
import { canComplete, drawReceiver } from './draw.js';
import { AppError } from './errors.js';
import { cleanText, nameKey } from './roster.js';

const EMAIL_PATTERN = /^[a-z0-9][a-z0-9._%+'-]*@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/;
const RESEND_COOLDOWN_MS = 2 * 60_000;

/** Local date and time as sortable text, e.g. 2026-12-24 10:05:31. */
export const localTime = (date = new Date()) =>
  date.toLocaleString('sv-SE', { timeZone: process.env.TIMEZONE || 'Asia/Kolkata' });

export function cleanEmail(value) {
  const email = cleanText(value).toLowerCase();
  if (email.length > 254 || !EMAIL_PATTERN.test(email)) {
    throw new AppError(422, 'bad_email', 'That email address doesn’t look right. Please check it.', { field: 'email' });
  }
  return email;
}

// Written without a leading "+", which spreadsheets can read as the start of a
// formula: "98765 43210" for numbers from the home country, "001 212 555 0100" otherwise.
function cleanPhone(value, country) {
  const phone = parsePhoneNumberFromString(cleanText(value), country);
  if (!phone?.isValid()) {
    throw new AppError(422, 'bad_phone', 'That phone number doesn’t look right. Please check the digits.', { field: 'phone' });
  }
  return phone.country === country
    ? phone.formatNational().replace(/^0/, '')
    : `00${phone.formatInternational().slice(1)}`;
}
/** The same phone, however it was written, gives the same key. */
const phoneKey = (text, country) =>
  parsePhoneNumberFromString(String(text ?? ''), country)?.number ?? String(text ?? '').replace(/\D/g, '');
const maskEmail = (email) => email.replace(/^(.).*(@.*)$/, '$1•••$2');
const drawn = (state) => state.registrations.filter((r) => r.name.trim());

/**
 * Finds the employee somebody means without ever suggesting other people's names.
 * Accepts the listed name, the listed name plus a surname ("Shriyansh Verma" for
 * "Shriyansh"), or one wrong letter in a longer name. Anything that could mean
 * two people is refused.
 */
export function findEmployee(employees, typed) {
  const key = nameKey(typed);
  const exact = employees.find((e) => nameKey(e.name) === key);
  if (exact) return exact;

  const words = key.split(' ');
  const joined = key.replace(/[^\p{L}\p{N}]/gu, '');
  const rules = [
    (listed) => listed.replace(/[^\p{L}\p{N}]/gu, '') === joined,
    (listed) => listed.split(' ')[0] === words[0] && listed.split(' ').every((word) => words.includes(word)),
    (listed) => joined.length >= 7 && oneLetterApart(listed.replace(/[^\p{L}\p{N}]/gu, ''), joined),
  ];
  for (const rule of rules) {
    const matches = employees.filter((e) => rule(nameKey(e.name)));
    if (matches.length) return matches.length === 1 ? matches[0] : undefined;
  }
  return undefined;
}

function oneLetterApart(a, b) {
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  return a.slice(i + 1) === b.slice(i + 1) || a.slice(i) === b.slice(i + 1) || a.slice(i + 1) === b.slice(i);
}

/** Who has not drawn yet, and whose names nobody has drawn yet. */
function hat(state) {
  const gave = new Set(drawn(state).map((r) => nameKey(r.name)));
  const taken = new Set(drawn(state).map((r) => nameKey(r.receiver)));
  const keys = state.employees.map((e) => nameKey(e.name));
  return { givers: keys.filter((key) => !gave.has(key)), receivers: keys.filter((key) => !taken.has(key)) };
}

export function createSanta(store, { defaultCountry }) {
  // Remembered only while the server runs. Losing them costs nothing important:
  // the assignment itself is in the sheet and in the person's email.
  const devices = new Map();
  const lastResend = new Map();

  return {
    /**
     * Registers an employee and permanently reserves their person. The checks,
     * the draw and the new row are one all-or-nothing store update.
     */
    async register({ name, phone, email, deviceKey } = {}) {
      if (!nameKey(name)) throw new AppError(422, 'no_name', 'Please enter your full name.', { field: 'name' });
      const myPhone = cleanPhone(phone, defaultCountry);
      const samePhone = (other) => phoneKey(other, defaultCountry) === phoneKey(myPhone, defaultCountry);
      const myEmail = cleanEmail(email);
      if (typeof deviceKey !== 'string' || deviceKey.length < 16) {
        throw new AppError(400, 'bad_request', 'Please refresh the page and try again.');
      }
      const device = createHash('sha256').update(deviceKey).digest('hex');

      return store.update((draft) => {
        const me = findEmployee(draft.employees, name);
        if (!me) {
          throw new AppError(422, 'unknown_name', 'That name isn’t on the employee list. Check the spelling, use your full name, or ask the organiser.', { field: 'name' });
        }
        const myKey = nameKey(me.name);
        const teamOf = (person) => draft.employees.find((e) => nameKey(e.name) === nameKey(person))?.team ?? '';

        const mine = drawn(draft).find((r) => nameKey(r.name) === myKey);
        if (mine) {
          // The same submission from the same browser tab, for example after the
          // connection dropped, shows the same result again.
          if (devices.get(myKey) === device && mine.email === myEmail && samePhone(mine.phone)) {
            return { name: me.name, receiver: mine.receiver, receiverTeam: teamOf(mine.receiver) };
          }
          throw new AppError(
            409, 'already_drawn',
            `This name has already been used to draw. The result was sent to ${maskEmail(mine.email)}.`,
            { canResend: mine.email === myEmail },
          );
        }
        if (drawn(draft).some((r) => r.email.trim().toLowerCase() === myEmail)) {
          throw new AppError(409, 'email_used', 'This email address has already been used to draw a name.', { field: 'email' });
        }
        if (drawn(draft).some((r) => samePhone(r.phone))) {
          throw new AppError(409, 'phone_used', 'This phone number has already been used to draw a name.', { field: 'phone' });
        }

        const { givers, receivers } = hat(draft);
        const receiverKey = drawReceiver(myKey, givers, receivers);
        if (!receiverKey) {
          throw new AppError(409, 'nobody_left', 'There’s no name left that you could draw. Please tell the organiser.');
        }
        const receiver = draft.employees.find((e) => nameKey(e.name) === receiverKey);
        draft.registrations.push({
          name: me.name, phone: myPhone, email: myEmail, receiver: receiver.name,
          registeredAt: localTime(), assignmentStatus: 'Assigned', emailStatus: 'Pending',
        });
        devices.set(myKey, device);
        return { name: me.name, receiver: receiver.name, receiverTeam: receiver.team };
      });
    },

    /** Sends only to the address already on file, and the reply never says whether it matched. */
    async requestResend({ name, email } = {}) {
      const address = cleanEmail(email);
      await store.update((draft) => {
        const me = findEmployee(draft.employees, name);
        const mine = me && drawn(draft).find((r) => nameKey(r.name) === nameKey(me.name) && r.email === address);
        if (!mine || Date.now() - (lastResend.get(address) ?? 0) < RESEND_COOLDOWN_MS) return;
        lastResend.set(address, Date.now());
        mine.emailStatus = 'Pending';
      });
    },

    /** Admin: send again, optionally to a corrected address. The assignment never changes. */
    async adminResend(name, newEmail) {
      const email = newEmail === undefined ? null : cleanEmail(newEmail);
      await store.update((draft) => {
        const row = drawn(draft).find((r) => nameKey(r.name) === nameKey(name));
        if (!row) throw new AppError(404, 'not_found', 'That registration is no longer in the sheet.');
        if (email && drawn(draft).some((r) => r !== row && r.email === email)) {
          throw new AppError(409, 'email_used', 'Another employee registered with that email address.');
        }
        if (email) row.email = email;
        row.emailStatus = 'Pending';
      });
    },

    async addEmployees({ people, repeated }) {
      if (!people.length) throw new AppError(422, 'no_names', 'No names were found. Put one name on each line.');
      if (people.length > 2000) throw new AppError(422, 'too_many', 'That list has more than 2,000 names.');
      return store.update((draft) => {
        const known = new Set(draft.employees.map((e) => nameKey(e.name)));
        const fresh = people.filter((p) => !known.has(nameKey(p.name)));
        draft.employees.push(...fresh);
        return { added: fresh.length, skipped: [...people.filter((p) => !fresh.includes(p)).map((p) => p.name), ...repeated] };
      });
    },

    async removeEmployee(name) {
      const key = nameKey(name);
      await store.update((draft) => {
        const person = draft.employees.find((e) => nameKey(e.name) === key);
        if (!person) throw new AppError(404, 'not_found', 'That employee is no longer on the list.');
        const { givers, receivers } = hat(draft);
        if (!givers.includes(key)) {
          throw new AppError(409, 'has_drawn', `${person.name} has already drawn a name, so they can’t be removed.`);
        }
        if (!receivers.includes(key)) {
          throw new AppError(409, 'was_drawn', `Someone has already drawn ${person.name}, so they can’t be removed.`);
        }
        const without = (keys) => keys.filter((other) => other !== key);
        if (givers.length > 1 && !canComplete(without(givers), without(receivers))) {
          throw new AppError(409, 'would_strand', `Removing ${person.name} would leave the last person with only their own name.`);
        }
        draft.employees = draft.employees.filter((e) => e !== person);
      });
    },

    /** Everything for the dashboard and the Excel export. Pairs are left out unless asked for. */
    async overview({ withPairs, maxAgeMs = 0 }) {
      const state = await store.read(maxAgeMs);
      const { givers, receivers } = hat(state);
      // The sheet lists registrations in the order they happened.
      const byName = new Map(drawn(state).map((r, order) => [nameKey(r.name), { ...r, order }]));
      const people = state.employees.map(({ name, team }) => {
        const { receiver, ...registration } = byName.get(nameKey(name)) ?? {};
        return {
          name,
          team,
          removable: givers.includes(nameKey(name)) && receivers.includes(nameKey(name)),
          registration: receiver ? { ...registration, ...(withPairs && { receiver }) } : null,
        };
      });
      return { people, sheetUrl: state.sheetUrl };
    },
  };
}
