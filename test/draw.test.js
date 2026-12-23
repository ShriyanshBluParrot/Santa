import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pairing } from '../server/draw.js';

const people = (size) => Array.from({ length: size }, (_, i) => `p${i}`);

test('every pairing is complete, unique and never gives anyone themselves', () => {
  for (let size = 2; size <= 60; size++) {
    for (let round = 0; round < 30; round++) {
      const pairs = pairing(people(size), `secret-${size}-${round}`);
      assert.equal(pairs.size, size);
      assert.equal(new Set(pairs.values()).size, size);
      for (const [giver, receiver] of pairs) assert.notEqual(giver, receiver);
    }
  }
});

test('the same key and list always give the same pairs, whatever order the list is in', () => {
  const list = people(45);
  const first = pairing(list, 'key-one');
  assert.deepEqual([...pairing([...list].reverse(), 'key-one')], [...first]);
  assert.deepEqual([...pairing([...list, 'p3'], 'key-one')], [...first], 'a repeated name changes nothing');
  assert.notDeepEqual([...pairing(list, 'key-two')], [...first], 'another key gives other pairs');
  assert.notDeepEqual([...pairing([...list, 'p45'], 'key-one')].slice(0, 45), [...first], 'another list gives other pairs');
});

test('all valid pairings are equally likely', () => {
  const rounds = 45_000;
  const counts = new Map();
  for (let i = 0; i < rounds; i++) {
    const outcome = [...pairing(['c', 'a', 'd', 'b'], `round ${i}`).values()].join('');
    counts.set(outcome, (counts.get(outcome) ?? 0) + 1);
  }
  assert.equal(counts.size, 9); // four people have exactly nine valid pairings
  const expected = rounds / 9;
  const chiSquare = [...counts.values()].reduce((sum, n) => sum + (n - expected) ** 2 / expected, 0);
  assert.ok(chiSquare < 31, `chi-square ${chiSquare} (31 is about p = 0.0001 for 8 degrees of freedom)`);
});

test('without set pairs, the pairs are exactly those of the first version (a live draw depends on it)', () => {
  assert.deepEqual([...pairing(['asha', 'bimal', 'chitra', 'deepa', 'esha', 'farid'], 'fixed-snapshot-key-123')], [
    ['asha', 'bimal'], ['bimal', 'farid'], ['chitra', 'asha'], ['deepa', 'chitra'], ['esha', 'deepa'], ['farid', 'esha'],
  ]);
});

test('set pairs are kept and the rest is a fair, complete pairing', () => {
  const fixed = [['p1', 'p2'], ['p2', 'p3'], ['p7', 'p8'], ['p8', 'p7']];
  for (let round = 0; round < 300; round++) {
    const pairs = pairing(people(20), `round ${round}`, fixed);
    for (const [giver, receiver] of fixed) assert.equal(pairs.get(giver), receiver);
    assert.equal(pairs.size, 20);
    assert.equal(new Set(pairs.values()).size, 20);
    for (const [giver, receiver] of pairs) assert.notEqual(giver, receiver);
  }
  assert.equal(pairing(['a', 'b'], 'k', [['a', 'b']]).get('b'), 'a');
  assert.equal(pairing(['a', 'b', 'c'], 'k', [['a', 'b'], ['b', 'a']]), null, 'c would be left with only themselves');
});

test('fewer than two people cannot be paired', () => {
  assert.equal(pairing([], 'k'), null);
  assert.equal(pairing(['a', 'a'], 'k'), null);
  assert.deepEqual([...pairing(['b', 'a'], 'k')], [['a', 'b'], ['b', 'a']]);
});
