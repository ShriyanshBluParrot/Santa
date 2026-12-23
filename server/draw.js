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
 * @param {string[]} people  everyone taking part (duplicates are ignored)
 * @param {string} secret    DRAW_SECRET
 * @returns {Map<string, string>|null}  giver -> receiver, or null with fewer than two people
 */
export function pairing(people, secret) {
  const list = [...new Set(people)].sort();
  if (list.length < 2) return null;
  const random = randomNumbers(secret, JSON.stringify(list));
  const hat = [...list];
  // About e (2.7) shuffles are expected, whatever the size of the list.
  do shuffle(hat, random); while (list.some((person, i) => person === hat[i]));
  return new Map(list.map((person, i) => [person, hat[i]]));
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
