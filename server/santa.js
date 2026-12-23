import { createHash } from 'node:crypto';
import { parsePhoneNumberFromString } from 'libphonenumber-js/max';
import { pairing, withoutPeople } from './draw.js';
import { AppError } from './errors.js';
import { cleanText, nameKey } from './roster.js';
import { NOT_DRAWN, REMOVED } from './store.js';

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
/** Rows of people who have drawn. */
const drawn = (state) => state.registrations.filter((r) => r.receiver.trim());
/** Everyone taking part: one row each. Fixed once the first person draws. */
const takingPart = (state) => state.registrations.filter((r) => r.name.trim());
const drawStarted = (state) => drawn(state).length > 0;
const isRemoved = (row) => row.assignmentStatus === REMOVED;
const DRAW_STARTED = 'People have already started drawing, so the list can’t change any more.';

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

/** FIXED_PAIRS as name keys, after checking every name is on the list and nobody is used twice. */
function fixedPairs(people, pairs = []) {
  const keyOf = (typed) => {
    const person = people.find((p) => nameKey(p.name) === nameKey(typed));
    if (!person) throw new Error(`"${typed}" is not on the list`);
    return nameKey(person.name);
  };
  const keys = pairs.map(([giver, receiver]) => [keyOf(giver), keyOf(receiver)]);
  if (keys.some(([giver, receiver]) => giver === receiver)) throw new Error('someone is paired with themselves');
  if (new Set(keys.map((pair) => pair[0])).size !== keys.length) throw new Error('someone gives twice');
  if (new Set(keys.map((pair) => pair[1])).size !== keys.length) throw new Error('someone is given twice');
  return keys;
}

export function createSanta(store, { defaultCountry, drawSecret, fixedPairs: setPairs = [], emailDomains = [] }) {
  /** Who gives to whom: worked out from everyone on the list, then with removed people taken out. */
  const pairsFor = (people, fixed) => withoutPeople(
    pairing(people.map((r) => nameKey(r.name)), drawSecret, fixed) ?? new Map(),
    people.filter(isRemoved).map((r) => nameKey(r.name)),
  );
  const setPairsFor = (people) => {
    try {
      return fixedPairs(people, setPairs);
    } catch (err) {
      console.error(`FIXED_PAIRS can't be used: ${err.message}.`);
      throw new AppError(409, 'draw_setup', 'The draw isn’t set up correctly. Please tell the organiser.');
    }
  };
  // Remembered only while the server runs. Losing them costs nothing important:
  // the assignment itself is in the sheet and in the person's email.
  const devices = new Map();
  const lastResend = new Map();

  function details({ name, phone, email }) {
    if (!nameKey(name)) throw new AppError(422, 'no_name', 'Please enter your full name.', { field: 'name' });
    const myPhone = cleanPhone(phone, defaultCountry);
    const myEmail = cleanEmail(email);
    if (emailDomains.length && !emailDomains.includes(myEmail.split('@')[1])) {
      throw new AppError(422, 'email_domain', `Please use your work email address, ending in @${emailDomains.join(' or @')}.`, { field: 'email' });
    }
    const samePhone = (other) => phoneKey(other, defaultCountry) === phoneKey(myPhone, defaultCountry);
    return { myPhone, myEmail, samePhone };
  }

  /** Finds this person's row, or says why they can't draw. Returns the row even if they have drawn. */
  function examine(state, name, myEmail, samePhone) {
    const people = takingPart(state);
    const me = findEmployee(people, name);
    if (!me) {
      if (drawStarted(state) && findEmployee(state.employees ?? [], name)) {
        throw new AppError(409, 'joined_late', 'You were added after the draw started, so you can’t join this one. Please tell the organiser.', { field: 'name' });
      }
      throw new AppError(422, 'unknown_name', 'That name isn’t on the employee list. Check the spelling, use your full name, or ask the organiser.', { field: 'name' });
    }
    if (isRemoved(me)) {
      throw new AppError(409, 'removed', 'You’re not taking part in this Secret Santa. If that’s a mistake, please talk to the organiser.', { field: 'name' });
    }
    if (!me.receiver) {
      if (drawn(state).some((r) => r.email.trim().toLowerCase() === myEmail)) {
        throw new AppError(409, 'email_used', 'This email address has already been used to draw a name.', { field: 'email' });
      }
      if (drawn(state).some((r) => samePhone(r.phone))) {
        throw new AppError(409, 'phone_used', 'This phone number has already been used to draw a name.', { field: 'phone' });
      }
    }
    return { me, people };
  }

  const alreadyDrawn = (mine, myEmail) => new AppError(
    409, 'already_drawn',
    `This name has already been used to draw. The result was sent to ${maskEmail(mine.email)}.`,
    { canResend: mine.email === myEmail },
  );

  return {
    /** Before sending a code: the same checks as a draw, without drawing. Returns the cleaned email. */
    async checkCanDraw(body = {}) {
      const { myEmail, samePhone } = details(body);
      const check = (state) => {
        const { me } = examine(state, body.name, myEmail, samePhone);
        if (me.receiver) throw alreadyDrawn(me, myEmail);
      };
      try {
        check(await store.read(3000));
      } catch (err) {
        if (!(err instanceof AppError)) throw err;
        check(await store.read()); // before refusing somebody, make sure it isn't because our copy is old
      }
      return myEmail;
    },

    /**
     * Registers an employee and fills in their row. Who they give to comes from
     * the list and DRAW_SECRET alone, so every copy of the server agrees on it.
     */
    async register({ name, phone, email, deviceKey } = {}) {
      const { myPhone, myEmail, samePhone } = details({ name, phone, email });
      if (typeof deviceKey !== 'string' || deviceKey.length < 16) {
        throw new AppError(400, 'bad_request', 'Please refresh the page and try again.');
      }
      const device = createHash('sha256').update(deviceKey).digest('hex');

      let tried = null; // the row this request tried to save
      const result = await store.update((draft, { uncertain }) => {
        const { me, people } = examine(draft, name, myEmail, samePhone);
        const myKey = nameKey(me.name);
        const teamOf = (person) => draft.employees?.find((e) => nameKey(e.name) === nameKey(person))?.team ?? '';

        const mine = me.receiver ? me : null;
        if (mine) {
          // The same submission from the same browser tab, for example after the
          // connection dropped, shows the same result again.
          // Or this request's own save, whose reply was lost: the row is exactly what it wrote.
          const ownLostSave = uncertain && tried === JSON.stringify(Object.values(mine));
          if ((devices.get(myKey) === device || ownLostSave) && mine.email === myEmail && samePhone(mine.phone)) {
            return { name: me.name, receiver: mine.receiver, receiverTeam: teamOf(mine.receiver) };
          }
          throw alreadyDrawn(mine, myEmail);
        }

        const fixed = setPairsFor(people);
        const receiverKey = pairsFor(people, fixed).get(myKey);
        const receiver = people.find((r) => nameKey(r.name) === receiverKey);
        if (!receiver) {
          throw new AppError(409, 'nobody_left', 'There’s no name left that you could draw. Please tell the organiser.');
        }
        if (drawn(draft).some((r) => nameKey(r.receiver) === receiverKey)) {
          // Only possible if the list or DRAW_SECRET was changed by hand mid-draw.
          console.error(`Refused a draw: ${receiver.name} was already given to someone. The list or DRAW_SECRET changed after the draw started.`);
          throw new AppError(409, 'draw_changed', 'The draw was changed after it started, so it can’t go on safely. Please tell the organiser.');
        }
        // "Sending": this copy of the server emails it right away (see delivery.js).
        Object.assign(me, {
          phone: myPhone, email: myEmail, receiver: receiver.name,
          registeredAt: localTime(), assignmentStatus: 'Assigned', emailStatus: 'Sending',
        });
        tried = JSON.stringify(Object.values(me));
        return { name: me.name, receiver: receiver.name, receiverTeam: teamOf(receiver.name) };
      });
      // Only once it is saved: a draft can be thrown away and run again, and a
      // device remembered from a discarded draft would be shown the result.
      devices.set(nameKey(result.name), device);
      return result;
    },

    /** Sends only to the address already on file, and the reply never says whether it matched. */
    async requestResend({ name, email } = {}) {
      const address = cleanEmail(email);
      return store.update((draft) => {
        const me = findEmployee(takingPart(draft), name);
        const mine = me?.receiver && me.email === address ? me : null;
        if (!mine || Date.now() - (lastResend.get(address) ?? 0) < RESEND_COOLDOWN_MS) return null;
        lastResend.set(address, Date.now());
        mine.emailStatus = 'Pending';
        return mine.name; // for the server only: the reply never says whether it matched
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
        if (drawStarted(draft)) throw new AppError(409, 'draw_started', DRAW_STARTED);
        const known = new Set(draft.employees.map((e) => nameKey(e.name)));
        const fresh = people.filter((p) => !known.has(nameKey(p.name)));
        draft.employees.push(...fresh);
        return { added: fresh.length, skipped: [...people.filter((p) => !fresh.includes(p)).map((p) => p.name), ...repeated] };
      });
    },

    /**
     * Before the first draw, takes the person off the list. After it, takes them
     * out of the game without changing anyone else's pair: their row stays,
     * marked removed. Whoever had already drawn their name has that draw cleared,
     * and drawing again gives them the removed person's person.
     * Returns whose draw was cleared, if anyone's.
     */
    async removeEmployee(name) {
      const key = nameKey(name);
      return store.update((draft) => {
        if (!drawStarted(draft)) {
          const person = draft.employees.find((e) => nameKey(e.name) === key);
          if (!person) throw new AppError(404, 'not_found', 'That employee is no longer on the list.');
          draft.employees = draft.employees.filter((e) => e !== person);
          return { redraw: null };
        }
        const people = takingPart(draft);
        const me = people.find((r) => nameKey(r.name) === key);
        if (!me || isRemoved(me)) throw new AppError(404, 'not_found', 'That person is no longer in the game.');
        if (me.receiver) {
          throw new AppError(409, 'already_drew', `${me.name} has already drawn a name, so they can’t be removed now.`);
        }
        const fixed = setPairsFor(people);
        if (fixed.some((pair) => pair.includes(key))) {
          throw new AppError(409, 'in_set_pairs', `${me.name} is in one of the set pairs, so they can’t be removed.`);
        }
        const pairs = pairsFor(people, fixed);
        const next = pairs.get(key);
        const giverKey = [...pairs].find(([, receiver]) => receiver === key)?.[0];
        if (!next || !giverKey || next === giverKey) {
          throw new AppError(409, 'cannot_remove', `Removing ${me.name} would leave someone with nobody to gift, so they can’t be removed.`);
        }
        const giver = people.find((r) => nameKey(r.name) === giverKey);
        me.assignmentStatus = REMOVED;
        if (!giver.receiver) return { redraw: null }; // when they draw, they get the new person
        if (nameKey(giver.receiver) !== key) {
          throw new AppError(409, 'draw_changed', 'The draw was changed after it started, so it can’t go on safely.');
        }
        Object.assign(giver, { phone: '', email: '', receiver: '', registeredAt: '', assignmentStatus: NOT_DRAWN, emailStatus: '' });
        return { redraw: giver.name };
      });
    },

    /** Everything for the dashboard and the Excel export. Pairs are left out unless asked for. */
    async overview({ withPairs, maxAgeMs = 0 }) {
      const state = await store.read(maxAgeMs);
      const started = drawStarted(state);
      // "order" is the order people drew in, oldest first.
      const inOrder = drawn(state).map((r, row) => ({ r, row })).sort((a, b) => a.r.registeredAt.localeCompare(b.r.registeredAt) || a.row - b.row);
      const byName = new Map(inOrder.map(({ r }, order) => [nameKey(r.name), { ...r, order }]));
      const teams = new Map((state.employees ?? []).map((e) => [nameKey(e.name), e.team]));
      // Before the first draw the rows follow the employee list; after it, the rows are who takes part.
      const list = started ? takingPart(state).filter((r) => !isRemoved(r)).map((r) => ({ name: r.name, team: teams.get(nameKey(r.name)) ?? '' })) : state.employees ?? [];
      const people = list.map(({ name, team }) => {
        const { receiver, ...registration } = byName.get(nameKey(name)) ?? {};
        return {
          name,
          team,
          removable: !started || !receiver,
          registration: receiver ? { ...registration, ...(withPairs && { receiver }) } : null,
        };
      });
      return { people, sheetUrl: state.sheetUrl, started };
    },
  };
}
