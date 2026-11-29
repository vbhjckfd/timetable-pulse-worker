import { pairUp, parseMessage, scoreMiss, allowMessage } from './pong.js';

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
 * Attachment: { id, stop, since, partner?, role?, score?, seen }
 */
export class PongRoom {
  constructor(state) {
    this.state = state;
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
      this.leave(ws, me);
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
      close(ws, 'over');
      close(peer, 'over');
    }
  }

  webSocketClose(ws) {
    this.leave(ws, ws.deserializeAttachment());
  }

  webSocketError(ws) {
    this.leave(ws, ws.deserializeAttachment());
  }

  async alarm() {
    const now = Date.now();
    for (const ws of this.state.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (a?.partner && now - a.seen > IDLE_MS) {
        close(ws, 'idle');
        this.leave(ws, a);
      }
    }
    await this.match(now);
  }

  socket(id) {
    return this.state.getWebSockets(id)[0];
  }

  /** Tell the partner, drop them too — a match cannot continue one-sided. */
  leave(ws, me) {
    this.rates.delete(ws);
    if (!me?.partner) {
      return;
    }
    const peer = this.socket(me.partner);
    if (peer) {
      send(peer, { t: 'gone' });
      close(peer, 'gone');
    }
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
    for (const { a, b, sameStop } of pairs) {
      const seed = crypto.getRandomValues(new Uint32Array(1))[0];
      const score = { a: 0, b: 0 };
      for (const [id, role, partner] of [[a, 'a', b], [b, 'b', a]]) {
        const [ws, att] = byId.get(id);
        ws.serializeAttachment({ ...att, partner, role, score, seen: now });
        send(ws, { t: 'matched', role, seed, sameStop });
      }
      playing = true;
    }

    const wakes = [nextCheckAt, playing ? now + SWEEP_MS : null].filter((t) => t != null);
    if (wakes.length) {
      await this.state.storage.setAlarm(Math.min(...wakes));
    }
  }
}
