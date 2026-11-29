// Pure rules for stop pong: matchmaking, message validation, scoring.
// PongRoom is the glue that applies them to sockets; keeping the rules here
// lets them be tested with plain `node --test`, without a Workers runtime.

/** How long a player waits for someone at the same stop before going city-wide. */
export const STOP_FIRST_MS = 10_000;

/**
 * Pair waiting players: same stop first, then — once either side has waited
 * STOP_FIRST_MS — anyone in the city. Oldest waiter is served first.
 *
 * @param {{id: string, stop: string|null, since: number}[]} waiters
 * @param {number} now
 * @returns {{pairs: {a: string, b: string, sameStop: boolean}[], nextCheckAt: number|null}}
 *   `nextCheckAt` is when a still-unpaired player becomes eligible city-wide,
 *   or null when nothing can change before somebody else joins.
 */
export function pairUp(waiters, now) {
  const queue = [...waiters].sort((x, y) => x.since - y.since);
  const taken = new Set();
  const pairs = [];

  for (const w of queue) {
    if (taken.has(w.id)) {
      continue;
    }
    const others = queue.filter((o) => o.id !== w.id && !taken.has(o.id));
    let partner = w.stop == null ? undefined : others.find((o) => o.stop === w.stop);
    const sameStop = !!partner;
    if (!partner && now - w.since >= STOP_FIRST_MS) {
      partner = others[0];
    }
    if (partner) {
      taken.add(w.id);
      taken.add(partner.id);
      pairs.push({ a: w.id, b: partner.id, sameStop });
    }
  }

  const left = queue.filter((w) => !taken.has(w.id));
  const nextCheckAt = left.length >= 2 ? left[0].since + STOP_FIRST_MS : null;
  return { pairs, nextCheckAt };
}

/** Points needed to win; same as the client game. */
export const WIN_SCORE = 5;
const FIELD_H = 1.6;
const MAX_SPEED = 3;
const MAX_LEN = 200;

const inRange = (v, lo, hi) => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;

/**
 * Validate a raw client frame and rebuild it from known fields only, so the
 * relay never forwards anything a client invented.
 * @returns {{t:'paddle',x:number}|{t:'hit',x:number,y:number,vx:number,vy:number}|{t:'miss'}|null}
 */
export function parseMessage(raw) {
  if (typeof raw !== 'string' || raw.length > MAX_LEN) {
    return null;
  }
  let m;
  try {
    m = JSON.parse(raw);
  } catch {
    return null;
  }
  if (m?.t === 'paddle') {
    return inRange(m.x, 0, 1) ? { t: 'paddle', x: m.x } : null;
  }
  if (m?.t === 'hit') {
    const { x, y, vx, vy } = m;
    const ok = inRange(x, 0, 1) && inRange(y, 0, FIELD_H) && inRange(vx, -MAX_SPEED, MAX_SPEED)
      && inRange(vy, -MAX_SPEED, MAX_SPEED) && Math.hypot(vx, vy) <= MAX_SPEED;
    return ok ? { t: 'hit', x, y, vx, vy } : null;
  }
  if (m?.t === 'miss') {
    return { t: 'miss' };
  }
  return null;
}

/** Score after `missedBy` ('a'|'b') lets the ball past; winner is set at WIN_SCORE. */
export function scoreMiss(score, missedBy) {
  const other = missedBy === 'a' ? 'b' : 'a';
  const next = { ...score, [other]: score[other] + 1 };
  return { score: next, winner: next[other] >= WIN_SCORE ? other : null };
}

const RATE_LIMIT = 40;
const RATE_WINDOW_MS = 1000;

/**
 * Fixed one-second window: returns the updated window, or null when over the cap.
 * @param {{start:number,count:number}|undefined} win
 */
export function allowMessage(win, now) {
  if (!win || now - win.start >= RATE_WINDOW_MS) {
    return { start: now, count: 1 };
  }
  return win.count < RATE_LIMIT ? { start: win.start, count: win.count + 1 } : null;
}

/** Calendar day in Lviv, 'YYYY-MM-DD': "games today" restarts at local midnight. */
export const kyivDay = (now) => new Date(now).toLocaleDateString('en-CA', { timeZone: 'Europe/Kyiv' });

/** Day counter of started matches; a counter from an earlier day starts over. */
export function gamesToday(counter, day, added) {
  const n = counter?.day === day ? counter.n : 0;
  return { day, n: n + added };
}
