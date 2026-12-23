import { randomInt } from 'node:crypto';

/**
 * Picks who `giver` gives to.
 *
 * Drawing any free name at random can strand the last person with only their own
 * name left. So each draw shuffles the whole remaining hat, reshuffles until
 * nobody holds themselves, and reveals only this one person's slip. That can
 * never dead-end, and it makes every valid overall pairing equally likely
 * whatever order people arrive in.
 *
 * @param {string} giver       the person drawing now
 * @param {string[]} givers    everyone who has not drawn yet, including giver
 * @param {string[]} receivers names still in the hat
 * @returns {string|null}      the receiver, or null if no valid draw is possible
 */
export function drawReceiver(giver, givers, receivers) {
  if (!canComplete(givers, receivers)) return null;
  const hat = [...receivers];
  // About e (2.7) shuffles are expected, whatever the size of the list.
  do shuffle(hat); while (givers.some((person, i) => person === hat[i]));
  return hat[givers.indexOf(giver)];
}

/** With enough names and two or more people left, a valid pairing always exists. */
export function canComplete(givers, receivers) {
  const onlySelfLeft = givers.length === 1 && receivers.length === 1 && givers[0] === receivers[0];
  return receivers.length >= givers.length && !onlySelfLeft;
}

function shuffle(items) {
  for (let i = items.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [items[i], items[j]] = [items[j], items[i]];
  }
}
