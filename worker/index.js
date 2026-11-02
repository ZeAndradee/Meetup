import { DurableObject } from 'cloudflare:workers';

const ROOM_RE = /^[a-z0-9][a-z0-9-]{2,47}$/;
const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const GRACE_MS = 15000;
const QUEUE_MAX = 1000;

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

function cleanState(input) {
  const s = input && typeof input === 'object' ? input : {};
  return {
    name: String(s.name ?? '').slice(0, 32),
    muted: !!s.muted,
    deafened: !!s.deafened,
    sharing: !!s.sharing,
    codec: typeof s.codec === 'string' ? s.codec.slice(0, 32) : null,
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

function raw(ws, msg) {
  try {
    ws.send(JSON.stringify(msg));
  } catch {}
}

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.away = new Map();
    this.max = Number(env.MAX_PEERS) || 12;
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"t":"ping"}', '{"t":"pong"}'));
  }

  fetch(request) {
    const room = new URL(request.url).searchParams.get('room');
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ room, id: null, state: null });
    return new Response(null, { status: 101, webSocket: client });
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

  enqueue(entry, msg) {
    entry.queue.push(msg);
    if (entry.queue.length > QUEUE_MAX) entry.queue.shift();
  }

  send(id, msg) {
    const live = this.sockets().find((m) => m.id === id);
    if (live) raw(live.ws, msg);
    else if (this.away.has(id)) this.enqueue(this.away.get(id), msg);
  }

  broadcast(msg, exceptId) {
    for (const m of this.sockets()) if (m.id !== exceptId) raw(m.ws, msg);
    for (const a of this.away.values()) if (a.id !== exceptId) this.enqueue(a, msg);
  }

  join(ws, att, msg) {
    const room = typeof msg.room === 'string' ? msg.room.toLowerCase() : '';
    const id = typeof msg.id === 'string' ? msg.id : '';
    if (room !== att.room || !ROOM_RE.test(room) || !ID_RE.test(id)) {
      raw(ws, { t: 'error', code: 'bad-request' });
      return;
    }
    const state = cleanState(msg.state);
    const away = this.away.get(id);
    const live = this.sockets().find((m) => m.id === id);
    if (away || live) {
      if (away) {
        clearTimeout(away.timer);
        this.away.delete(id);
      }
      if (live) {
        live.ws.serializeAttachment({ room, id: null, state: null });
        try {
          live.ws.close(4000, 'Replaced');
        } catch {}
      }
      ws.serializeAttachment({ room, id, state });
      raw(ws, { t: 'resumed' });
      for (const queued of away?.queue ?? []) raw(ws, queued);
      this.broadcast({ t: 'state', id, state }, id);
      return;
    }
    if (this.members().length >= this.max) {
      raw(ws, { t: 'error', code: 'room-full', max: this.max });
      return;
    }
    this.broadcast({ t: 'peer-joined', peer: { id, state } });
    const peers = this.members().map((m) => ({ id: m.id, state: m.state }));
    ws.serializeAttachment({ room, id, state });
    raw(ws, { t: 'joined', id, peers });
  }

  webSocketMessage(ws, message) {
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
      const state = cleanState(msg.state);
      ws.serializeAttachment({ ...att, state });
      this.broadcast({ t: 'state', id: att.id, state }, att.id);
    } else if (msg.t === 'leave') {
      ws.serializeAttachment({ ...att, id: null, state: null });
      this.broadcast({ t: 'peer-left', id: att.id }, att.id);
    }
  }

  webSocketClose(ws) {
    this.drop(ws);
  }

  webSocketError(ws) {
    this.drop(ws);
  }

  drop(ws) {
    const att = ws.deserializeAttachment();
    try {
      ws.close(1000, 'Closed');
    } catch {}
    if (!att?.id || this.away.has(att.id)) return;
    if (this.sockets().some((m) => m.id === att.id)) return;
    this.away.set(att.id, {
      id: att.id,
      state: att.state,
      queue: [],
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
