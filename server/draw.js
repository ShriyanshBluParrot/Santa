import { createHmac } from 'node:crypto';

/**
 * Who gives to whom, worked out from the list of people and a secret key alone.
 *
 * Vercel may run several copies of the server at once, and they can't lock the
 * sheet. Because every copy works the pairs out the same way from the same two
 * things, they always agree without talking to each other, so two people can
 * never be given the same person.
 *
 * The list is shuffled with random numbers made from the key, and reshuffled
 * until nobody holds their own name. Every valid pairing is equally likely, and
 * without the key nobody can work out the pairs from the list.
 *
 * Pairs set by the organiser (FIXED_PAIRS) are kept as they are, and everyone
 * else is shuffled among the names that are left.
 *
 * @param {string[]} people  everyone taking part (duplicates are ignored)
 * @param {string} secret    DRAW_SECRET
 * @param {[string, string][]} fixed  giver -> receiver pairs that must be kept, already checked
 * @returns {Map<string, string>|null}  giver -> receiver, or null if no valid pairing exists
 */
export function pairing(people, secret, fixed = []) {
  const list = [...new Set(people)].sort();
  if (list.length < 2) return null;
  const pairs = new Map(fixed);
  const given = new Set(pairs.values());
  const givers = list.filter((person) => !pairs.has(person));
  const hat = list.filter((person) => !given.has(person));
  if (givers.length !== hat.length || (givers.length === 1 && givers[0] === hat[0])) return null;
  // Without set pairs, exactly the numbers the first version used: changing them
  // would change everyone's pairs in a draw that has already started.
  const random = randomNumbers(secret, JSON.stringify(pairs.size ? [list, [...pairs].sort()] : list));
  // About e (2.7) shuffles are expected, whatever the size of the list.
  if (givers.length) do shuffle(hat, random); while (givers.some((person, i) => person === hat[i]));
  givers.forEach((person, i) => pairs.set(person, hat[i]));
  return pairs;
}

/** Whole numbers below `n`, unbiased, from an endless HMAC stream: the same key and list always give the same numbers. */
function randomNumbers(secret, list) {
  let block = 0;
  let bytes = Buffer.alloc(0);
  return (n) => {
    const limit = Math.floor(2 ** 32 / n) * n; // values at or above this would favour small numbers
    for (;;) {
      if (bytes.length < 4) bytes = createHmac('sha256', secret).update(`${block++}\n${list}`).digest();
      const value = bytes.readUInt32BE(0);
      bytes = bytes.subarray(4);
      if (value < limit) return value % n;
    }
  };
}

function shuffle(items, random) {
  for (let i = items.length - 1; i > 0; i--) {
    const j = random(i + 1);
    [items[i], items[j]] = [items[j], items[i]];
  }
}

/**
 * Takes people out of a finished pairing without touching anyone else's pair:
 * whoever gave to a removed person gives to the person they would have given to.
 * A giver left with nobody (the removed person gave back to them) is dropped.
 */
export function withoutPeople(pairs, removed = []) {
  const result = new Map(pairs);
  for (const gone of removed) {
    const next = result.get(gone);
    const giver = [...result].find(([, receiver]) => receiver === gone)?.[0];
    result.delete(gone);
    if (giver === undefined) continue;
    if (next === undefined || next === giver) result.delete(giver);
    else result.set(giver, next);
  }
  return result;
}
