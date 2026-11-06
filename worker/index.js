import { DurableObject } from 'cloudflare:workers';
import { Backlog, JOIN_TIMEOUT_MS, Limiter, MAX_MESSAGE_BYTES, TOKEN_RE, sameToken } from '../shared/protocol.js';

const ROOM_RE = /^[a-z0-9][a-z0-9-]{2,47}$/;
const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const GRACE_MS = 15000;

function json(body) {
  return new Response(JSON.stringify(body), {
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

function iceServers(env) {
  const servers = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }];
  if (env.TURN_URL) {
    servers.push({
      urls: env.TURN_URL.split(',').map((u) => u.trim()),
      username: env.TURN_USERNAME || '',
      credential: env.TURN_CREDENTIAL || '',
    });
  }
  return servers;
}

function cleanState(input, max) {
  const s = input && typeof input === 'object' ? input : {};
  return {
    name: String(s.name ?? '').slice(0, 32),
    muted: !!s.muted,
    deafened: !!s.deafened,
    sharing: !!s.sharing,
    codec: typeof s.codec === 'string' ? s.codec.slice(0, 32) : null,
    viewers: Array.isArray(s.viewers) ? s.viewers.filter((v) => typeof v === 'string' && ID_RE.test(v)).slice(0, max) : [],
  };
}

function parse(message) {
  try {
    const msg = JSON.parse(typeof message === 'string' ? message : new TextDecoder().decode(message));
    return msg && typeof msg === 'object' ? msg : null;
  } catch {
    return null;
  }
}

function transmit(ws, text) {
  try {
    ws.send(text);
  } catch {}
}

function raw(ws, msg) {
  transmit(ws, JSON.stringify(msg));
}

function shut(ws, code, reason) {
  try {
    ws.close(code, reason);
  } catch {}
}

function attachment(ws) {
  try {
    return ws.deserializeAttachment();
  } catch {
    return null;
  }
}

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.away = new Map();
    this.limits = new WeakMap();
    this.max = Number(env.MAX_PEERS) || 12;
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"t":"ping"}', '{"t":"pong"}'));
  }

  fetch(request) {
    const room = new URL(request.url).searchParams.get('room');
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ room, id: null, token: '', state: null });
    setTimeout(() => {
      if (!attachment(server)?.id) shut(server, 1008, 'Join timeout');
    }, JOIN_TIMEOUT_MS);
    return new Response(null, { status: 101, webSocket: client });
  }

  limiter(ws) {
    let limiter = this.limits.get(ws);
    if (!limiter) {
      limiter = new Limiter();
      this.limits.set(ws, limiter);
    }
    return limiter;
  }

  reject(ws, msg) {
    raw(ws, msg);
    shut(ws, 1008, 'Rejected');
  }

  sockets() {
    const list = [];
    for (const ws of this.ctx.getWebSockets()) {
      if (ws.readyState !== 1) continue;
      const att = ws.deserializeAttachment();
      if (att?.id) list.push({ ws, id: att.id, state: att.state });
    }
    return list;
  }

  members() {
    return [...this.sockets(), ...this.away.values()];
  }

  send(id, msg) {
    const text = JSON.stringify(msg);
    const live = this.sockets().find((m) => m.id === id);
    if (live) transmit(live.ws, text);
    else this.away.get(id)?.queue.push(text);
  }

  broadcast(msg, exceptId) {
    const text = JSON.stringify(msg);
    for (const m of this.sockets()) if (m.id !== exceptId) transmit(m.ws, text);
    for (const a of this.away.values()) if (a.id !== exceptId) a.queue.push(text);
  }

  join(ws, att, msg) {
    const room = typeof msg.room === 'string' ? msg.room.toLowerCase() : '';
    const id = typeof msg.id === 'string' ? msg.id : '';
    const token = typeof msg.token === 'string' ? msg.token : '';
    if (room !== att.room || !ROOM_RE.test(room) || !ID_RE.test(id) || (token && !TOKEN_RE.test(token))) {
      this.reject(ws, { t: 'error', code: 'bad-request' });
      return;
    }
    const state = cleanState(msg.state, this.max);
    const away = this.away.get(id);
    let owner = away?.token;
    const stale = [];
    for (const other of this.ctx.getWebSockets()) {
      if (other === ws) continue;
      const theirs = attachment(other);
      if (theirs?.id !== id) continue;
      stale.push(other);
      owner ??= theirs.token ?? '';
    }
    if (away || stale.length) {
      if (!sameToken(owner ?? '', token)) {
        this.reject(ws, { t: 'error', code: 'bad-request' });
        return;
      }
      if (away) {
        clearTimeout(away.timer);
        this.away.delete(id);
      }
      for (const old of stale) {
        old.serializeAttachment({ room, id: null, token: '', state: null });
        shut(old, 4000, 'Replaced');
      }
      ws.serializeAttachment({ room, id, token, state });
      raw(ws, { t: 'resumed' });
      for (const text of away?.queue.drain() ?? []) transmit(ws, text);
      this.broadcast({ t: 'state', id, state }, id);
      return;
    }
    if (this.members().length >= this.max) {
      this.reject(ws, { t: 'error', code: 'room-full', max: this.max });
      return;
    }
    this.broadcast({ t: 'peer-joined', peer: { id, state } });
    const peers = this.members().map((m) => ({ id: m.id, state: m.state }));
    ws.serializeAttachment({ room, id, token, state });
    raw(ws, { t: 'joined', id, peers });
  }

  webSocketMessage(ws, message) {
    if (ws.readyState !== 1) return;
    const size = typeof message === 'string' ? message.length : message.byteLength;
    if (size > MAX_MESSAGE_BYTES) {
      shut(ws, 1009, 'Too large');
      return;
    }
    if (!this.limiter(ws).allow(size)) {
      shut(ws, 1008, 'Rate limit');
      return;
    }
    const msg = parse(message);
    if (!msg) return;
    const att = ws.deserializeAttachment() || {};
    if (msg.t === 'join') {
      if (!att.id) this.join(ws, att, msg);
      return;
    }
    if (!att.id) return;
    if (msg.t === 'signal') {
      if (typeof msg.to === 'string' && msg.to !== att.id) {
        this.send(msg.to, { t: 'signal', from: att.id, data: msg.data });
      }
    } else if (msg.t === 'state') {
      const state = cleanState(msg.state, this.max);
      ws.serializeAttachment({ ...att, state });
      this.broadcast({ t: 'state', id: att.id, state }, att.id);
    } else if (msg.t === 'leave') {
      ws.serializeAttachment({ ...att, id: null, token: '', state: null });
      this.broadcast({ t: 'peer-left', id: att.id }, att.id);
      shut(ws, 1000, 'Left');
    }
  }

  webSocketClose(ws) {
    this.drop(ws);
  }

  webSocketError(ws) {
    this.drop(ws);
  }

  drop(ws) {
    const att = attachment(ws);
    shut(ws, 1000, 'Closed');
    if (!att?.id || this.away.has(att.id)) return;
    if (this.sockets().some((m) => m.id === att.id)) return;
    this.away.set(att.id, {
      id: att.id,
      token: att.token ?? '',
      state: att.state,
      queue: new Backlog(),
      timer: setTimeout(() => this.remove(att.id), GRACE_MS),
    });
  }

  remove(id) {
    if (this.away.delete(id)) this.broadcast({ t: 'peer-left', id });
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/config') return json({ iceServers: iceServers(env) });
    if (url.pathname === '/healthz') return json({ ok: true });
    if (url.pathname === '/ws') {
      if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
        return new Response('Expected a WebSocket upgrade', { status: 426 });
      }
      const room = (url.searchParams.get('room') || '').toLowerCase();
      if (!ROOM_RE.test(room)) return new Response('Invalid room', { status: 400 });
      const stub = env.ROOMS.get(env.ROOMS.idFromName(room));
      url.searchParams.set('room', room);
      return stub.fetch(new Request(url, request));
    }
    return env.ASSETS.fetch(request);
  },
};
