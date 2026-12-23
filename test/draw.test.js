import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canComplete, drawReceiver } from '../server/draw.js';

function drawAll(order) {
  let givers = [...order].sort();
  let receivers = [...givers];
  const pairs = new Map();
  for (const giver of order) {
    const receiver = drawReceiver(giver, givers, receivers);
    pairs.set(giver, receiver);
    givers = givers.filter((name) => name !== giver);
    receivers = receivers.filter((name) => name !== receiver);
  }
  return pairs;
}

test('every full draw is complete, unique and never gives anyone themselves', () => {
  for (let size = 2; size <= 45; size++) {
    for (let round = 0; round < 60; round++) {
      const order = Array.from({ length: size }, (_, i) => `p${i}`).sort(() => Math.random() - 0.5);
      const pairs = drawAll(order);
      assert.equal(new Set(pairs.values()).size, size);
      for (const [giver, receiver] of pairs) {
        assert.ok(receiver, `${giver} got nobody`);
        assert.notEqual(giver, receiver);
      }
    }
  }
});

test('all valid pairings are equally likely, so arriving first or last makes no difference', () => {
  const rounds = 45_000;
  const counts = new Map();
  for (let i = 0; i < rounds; i++) {
    const outcome = [...drawAll(['c', 'a', 'd', 'b'])].sort().map((pair) => pair[1]).join('');
    counts.set(outcome, (counts.get(outcome) ?? 0) + 1);
  }
  assert.equal(counts.size, 9); // four people have exactly nine valid pairings
  const expected = rounds / 9;
  const chiSquare = [...counts.values()].reduce((sum, n) => sum + (n - expected) ** 2 / expected, 0);
  assert.ok(chiSquare < 31, `chi-square ${chiSquare} (31 is about p = 0.0001 for 8 degrees of freedom)`);
});

test('recognises the situations that cannot be completed', () => {
  assert.equal(drawReceiver('a', ['a'], ['a']), null);
  assert.equal(drawReceiver('a', ['a'], ['b']), 'b');
  assert.equal(canComplete(['a', 'b'], ['a']), false);
  assert.equal(canComplete(['a'], ['a', 'b']), true);
});
