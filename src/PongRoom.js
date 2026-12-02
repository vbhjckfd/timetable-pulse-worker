import { recordEvent } from './newrelic.js';
import { pairUp, parseMessage, scoreMiss, allowMessage, gamesToday, kyivDay } from './pong.js';

// Matched players silent this long are dropped — a backgrounded tab or a lost
// phone signal would otherwise hold the partner in a dead match forever.
const IDLE_MS = 15_000;
const SWEEP_MS = 5_000;

// Either side may already be gone; a dead socket must not abort the handler.
const send = (ws, msg) => {
  try {
    ws.send(JSON.stringify(msg));
  } catch (_) {}
};
const close = (ws, reason) => {
  try {
    ws.close(1000, reason);
  } catch (_) {}
};

/**
 * Lobby and relay for stop pong. One instance for the whole city: it holds
 * every waiting and playing socket, pairs them (see pairUp) and forwards
 * validated frames between partners. All per-player state lives in the socket
 * attachment, so it survives hibernation.
 *
 * Attachment: { id, stop, since, partner?, role?, score?, seen, matchedAt?, sameStop?, ended? }
 * `ended` marks a match already reported, so the closes that follow do not
 * report it again or tell an already-finished partner that the other one left.
 */
const matchAttrs = (me, now) => ({
  sameStop: !!me.sameStop,
  durationMs: me.matchedAt ? now - me.matchedAt : null,
});

export class PongRoom {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    // Last stats pushed to the pulse feed, so unchanged counts are not resent.
    this.lastStats = null;
    // Per-socket rate window. In memory only: losing it on hibernation just
    // hands a socket a fresh budget, which is harmless.
    this.rates = new Map();
  }

  async fetch(request) {
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('Expected WebSocket upgrade', { status: 426 });
    }
    const stopParam = new URL(request.url).searchParams.get('stop') ?? '';
    const stop = /^\d{1,6}$/.test(stopParam) ? stopParam : null;

    const [client, server] = Object.values(new WebSocketPair());
    const id = crypto.randomUUID();
    this.state.acceptWebSocket(server, [id]);
    const now = Date.now();
    server.serializeAttachment({ id, stop, since: now, seen: now });
    send(server, { t: 'waiting' });
    await this.match(now);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, raw) {
    const me = ws.deserializeAttachment();
    const now = Date.now();
    const win = allowMessage(this.rates.get(ws), now);
    if (!win) {
      ws.close(1008, 'rate');
      return;
    }
    this.rates.set(ws, win);

    const msg = parseMessage(raw);
    if (!msg || !me?.partner) {
      return;
    }
    const peer = this.socket(me.partner);
    if (!peer) {
      await this.leave(ws, me, 'gone');
      return;
    }
    ws.serializeAttachment({ ...me, seen: now });

    if (msg.t !== 'miss') {
      send(peer, msg);
      return;
    }
    // The side the ball was heading to reports its own miss; the server owns
    // the score so neither client can award itself points.
    const { score, winner } = scoreMiss(me.score, me.role);
    const out = { t: 'score', ...score, winner };
    for (const s of [ws, peer]) {
      s.serializeAttachment({ ...s.deserializeAttachment(), score, seen: now });
      send(s, out);
    }
    if (winner) {
      for (const s of [ws, peer]) {
        s.serializeAttachment({ ...s.deserializeAttachment(), ended: true });
        close(s, 'over');
      }
      await this.track('ended', { ...matchAttrs(me, now), reason: 'over', scoreA: score.a, scoreB: score.b });
      await this.reportStats();
    }
  }

  async webSocketClose(ws) {
    await this.leave(ws, ws.deserializeAttachment(), 'gone');
    await this.reportStats(ws);
  }

  async webSocketError(ws) {
    await this.leave(ws, ws.deserializeAttachment(), 'gone');
    await this.reportStats(ws);
  }

  async alarm() {
    const now = Date.now();
    for (const ws of this.state.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (a?.partner && !a.ended && now - a.seen > IDLE_MS) {
        ws.serializeAttachment({ ...a, ended: true });
        close(ws, 'idle');
        await this.leave(ws, a, 'idle');
      }
    }
    await this.match(now);
  }

  socket(id) {
    return this.state.getWebSockets(id)[0];
  }

  /** Tell the partner, drop them too — a match cannot continue one-sided. */
  async leave(ws, me, reason) {
    this.rates.delete(ws);
    if (!me || me.ended) {
      return;
    }
    const now = Date.now();
    if (!me.partner) {
      // Gave up in the lobby: demand nobody met.
      await this.track('abandoned', { waitMs: now - me.since, atStop: me.stop != null });
      return;
    }
    const peer = this.socket(me.partner);
    if (peer) {
      peer.serializeAttachment({ ...peer.deserializeAttachment(), ended: true });
      send(peer, { t: 'gone' });
      close(peer, 'gone');
    }
    const score = me.score ?? { a: 0, b: 0 };
    await this.track('ended', { ...matchAttrs(me, now), reason, scoreA: score.a, scoreB: score.b });
  }

  /** One `PongEvent` in New Relic: matched, ended (over|gone|idle) or abandoned. */
  track(action, attrs) {
    return recordEvent(this.env, 'PongEvent', { action, ...attrs });
  }

  async match(now) {
    const byId = new Map();
    const waiters = [];
    let playing = false;
    for (const ws of this.state.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (!a) {
        continue;
      }
      if (a.partner) {
        playing = true;
        continue;
      }
      byId.set(a.id, [ws, a]);
      waiters.push(a);
    }

    const { pairs, nextCheckAt } = pairUp(waiters, now);
    if (pairs.length) {
      const day = kyivDay(now);
      const games = gamesToday(await this.state.storage.get('games'), day, pairs.length);
      await this.state.storage.put('games', games);
    }
    for (const { a, b, sameStop } of pairs) {
      const seed = crypto.getRandomValues(new Uint32Array(1))[0];
      const score = { a: 0, b: 0 };
      for (const [id, role, partner] of [[a, 'a', b], [b, 'b', a]]) {
        const [ws, att] = byId.get(id);
        ws.serializeAttachment({ ...att, partner, role, score, seen: now, matchedAt: now, sameStop });
        // Their stop lets the client show where the opponent waits (name + distance).
        const partnerStop = byId.get(partner)[1].stop;
        send(ws, { t: 'matched', role, seed, sameStop, partnerStop });
      }
      // `a` is the older waiter (pairUp serves oldest first): the longest wait.
      await this.track('matched', { sameStop, waitMs: now - byId.get(a)[1].since });
      playing = true;
    }

    const wakes = [nextCheckAt, playing ? now + SWEEP_MS : null].filter((t) => t != null);
    if (wakes.length) {
      await this.state.storage.setAlarm(Math.min(...wakes));
    }
    await this.reportStats();
  }

  /**
   * Push live counts to the pulse feed (/pulse page). Only open sockets count:
   * one being closed — `closing`, or a partner just told to leave — is CLOSING.
   */
  async reportStats(closing) {
    let playing = 0;
    let waiting = 0;
    for (const ws of this.state.getWebSockets()) {
      if (ws === closing || ws.readyState !== 1 /* OPEN */) {
        continue;
      }
      const a = ws.deserializeAttachment();
      if (a?.partner) {
        playing += 1;
      } else if (a) {
        waiting += 1;
      }
    }
    const day = kyivDay(Date.now());
    const { n: games } = gamesToday(await this.state.storage.get('games'), day, 0);
    const stats = { playing, waiting, games, day };
    const key = JSON.stringify(stats);
    if (key === this.lastStats) {
      return;
    }
    this.lastStats = key;
    try {
      const room = this.env.PULSE_ROOM.get(this.env.PULSE_ROOM.idFromName('global'));
      await room.fetch('https://pulse/pong-stats', { method: 'POST', body: key });
    } catch (_) {
      // Stats are decoration; a failed push must not break a match.
      this.lastStats = null;
    }
  }
}
