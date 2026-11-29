import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pairUp, STOP_FIRST_MS } from '../src/pong.js';

const NOW = 1_000_000;

test('two players at the same stop are paired at once', () => {
  const { pairs } = pairUp([
    { id: 'a', stop: '707', since: NOW - 1000 },
    { id: 'b', stop: '707', since: NOW },
  ], NOW);
  assert.deepEqual(pairs, [{ a: 'a', b: 'b', sameStop: true }]);
});

test('players at different stops wait, and say when to look again', () => {
  const { pairs, nextCheckAt } = pairUp([
    { id: 'a', stop: '707', since: NOW - 3000 },
    { id: 'b', stop: '101', since: NOW - 1000 },
  ], NOW);
  assert.deepEqual(pairs, []);
  assert.equal(nextCheckAt, NOW - 3000 + STOP_FIRST_MS);
});

test('after the stop-first wait anyone in the city will do', () => {
  const { pairs, nextCheckAt } = pairUp([
    { id: 'a', stop: '707', since: NOW - STOP_FIRST_MS },
    { id: 'b', stop: '101', since: NOW },
  ], NOW);
  assert.deepEqual(pairs, [{ a: 'a', b: 'b', sameStop: false }]);
  assert.equal(nextCheckAt, null);
});

test('a same-stop partner beats an older city-wide one', () => {
  const { pairs } = pairUp([
    { id: 'a', stop: '707', since: NOW - 12_000 },
    { id: 'b', stop: '101', since: NOW - 11_000 },
    { id: 'c', stop: '707', since: NOW },
  ], NOW);
  assert.deepEqual(pairs, [{ a: 'a', b: 'c', sameStop: true }]);
});

test('a player with no stop only matches city-wide', () => {
  const fresh = pairUp([
    { id: 'a', stop: null, since: NOW - 1000 },
    { id: 'b', stop: null, since: NOW },
  ], NOW);
  assert.deepEqual(fresh.pairs, []);
  const later = pairUp([
    { id: 'a', stop: null, since: NOW - STOP_FIRST_MS },
    { id: 'b', stop: null, since: NOW },
  ], NOW);
  assert.deepEqual(later.pairs, [{ a: 'a', b: 'b', sameStop: false }]);
});

test('a lone player waits with no check scheduled — the next join triggers one', () => {
  const { pairs, nextCheckAt } = pairUp([{ id: 'a', stop: '707', since: NOW }], NOW);
  assert.deepEqual(pairs, []);
  assert.equal(nextCheckAt, null);
});

import { parseMessage, scoreMiss, WIN_SCORE, allowMessage } from '../src/pong.js';

test('paddle message keeps only x', () => {
  assert.deepEqual(parseMessage('{"t":"paddle","x":0.4,"evil":"<script>"}'), { t: 'paddle', x: 0.4 });
});

test('hit message keeps only ball fields', () => {
  assert.deepEqual(
    parseMessage(JSON.stringify({ t: 'hit', x: 0.5, y: 1.5, vx: 0.3, vy: -1, junk: 1 })),
    { t: 'hit', x: 0.5, y: 1.5, vx: 0.3, vy: -1 },
  );
});

test('miss message has no fields', () => {
  assert.deepEqual(parseMessage('{"t":"miss","x":1}'), { t: 'miss' });
});

test('bad messages are rejected', () => {
  for (const raw of [
    'nope',
    '{"t":"chat","text":"hi"}',
    '{"t":"paddle","x":2}',
    '{"t":"paddle","x":"0.5"}',
    '{"t":"paddle"}',
    '{"t":"hit","x":0.5,"y":2,"vx":0,"vy":1}',
    '{"t":"hit","x":0.5,"y":1,"vx":3,"vy":3}',
    JSON.stringify({ t: 'paddle', x: 0.5, pad: 'x'.repeat(300) }),
    new ArrayBuffer(4),
  ]) {
    assert.equal(parseMessage(raw), null, String(raw).slice(0, 60));
  }
});

test('a miss gives the other side a point', () => {
  assert.deepEqual(scoreMiss({ a: 0, b: 0 }, 'a'), { score: { a: 0, b: 1 }, winner: null });
});

test('reaching WIN_SCORE ends the match', () => {
  assert.deepEqual(scoreMiss({ a: WIN_SCORE - 1, b: 2 }, 'b'), { score: { a: WIN_SCORE, b: 2 }, winner: 'a' });
});

test('message rate is capped per second', () => {
  let win;
  for (let i = 0; i < 40; i++) {
    win = allowMessage(win, NOW);
    assert.ok(win, `message ${i} allowed`);
  }
  assert.equal(allowMessage(win, NOW + 500), null);
  assert.ok(allowMessage(win, NOW + 1000), 'new second, new budget');
});

test('games today count up within a Kyiv day and restart on the next one', async () => {
  const { gamesToday, kyivDay } = await import('../src/pong.js');
  // 22:30 UTC on 1 Dec is already 2 Dec in Kyiv (UTC+2 in winter).
  assert.equal(kyivDay(Date.UTC(2026, 11, 1, 22, 30)), '2026-12-02');
  const day = '2026-12-02';
  assert.deepEqual(gamesToday(undefined, day, 1), { day, n: 1 });
  assert.deepEqual(gamesToday({ day, n: 4 }, day, 2), { day, n: 6 });
  assert.deepEqual(gamesToday({ day: '2026-12-01', n: 9 }, day, 0), { day, n: 0 });
});
