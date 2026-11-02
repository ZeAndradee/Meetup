import { createServer } from 'node:http';
import { createReadStream, statSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

const ROOT = fileURLToPath(new URL('./public/', import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const MAX_PEERS = Number(process.env.MAX_PEERS) || 12;
const GRACE_MS = 15000;
const ROOM_RE = /^[a-z0-9][a-z0-9-]{2,47}$/;
const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.webmanifest': 'application/manifest+json',
};

function iceServers() {
  const servers = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }];
  if (process.env.TURN_URL) {
    servers.push({
      urls: process.env.TURN_URL.split(',').map((u) => u.trim()),
      username: process.env.TURN_USERNAME || '',
      credential: process.env.TURN_CREDENTIAL || '',
    });
  }
  return servers;
}

function safeStat(file) {
  try {
    return statSync(file);
  } catch {
    return null;
  }
}

function sendJson(res, body) {
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function serveStatic(pathname, res) {
  let rel;
  try {
    rel = decodeURIComponent(pathname);
  } catch {
    rel = '/';
  }
  let file = normalize(join(ROOT, rel));
  if (!file.startsWith(ROOT)) {
    res.writeHead(403).end();
    return;
  }
  let stat = safeStat(file);
  if (stat?.isDirectory()) {
    file = join(file, 'index.html');
    stat = safeStat(file);
  }
  if (!stat?.isFile()) {
    if (extname(rel)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found');
      return;
    }
    file = join(ROOT, 'index.html');
    stat = safeStat(file);
  }
  res.writeHead(200, {
    'Content-Type': TYPES[extname(file)] || 'application/octet-stream',
    'Content-Length': stat.size,
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
  });
  createReadStream(file).pipe(res);
}

const rooms = new Map();

const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/config') return sendJson(res, { iceServers: iceServers() });
  if (url.pathname === '/healthz') return sendJson(res, { ok: true, rooms: rooms.size });
  serveStatic(url.pathname, res);
});

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 512 * 1024 });

function raw(ws, msg) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg));
}

function send(client, msg) {
  if (client.ws && client.ws.readyState === 1) {
    client.ws.send(JSON.stringify(msg));
  } else if (client.leaveTimer) {
    client.queue.push(msg);
    if (client.queue.length > 1000) client.queue.shift();
  }
}

function broadcast(room, msg, exceptId) {
  for (const client of room.values()) if (client.id !== exceptId) send(client, msg);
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

const info = (client) => ({ id: client.id, state: client.state });

function joinRoom(ws, msg) {
  const roomId = typeof msg.room === 'string' ? msg.room.toLowerCase() : '';
  const id = typeof msg.id === 'string' ? msg.id : '';
  if (!ROOM_RE.test(roomId) || !ID_RE.test(id)) {
    raw(ws, { t: 'error', code: 'bad-request' });
    return null;
  }
  let room = rooms.get(roomId);
  const existing = room?.get(id);
  if (existing) {
    clearTimeout(existing.leaveTimer);
    existing.leaveTimer = null;
    if (existing.ws && existing.ws !== ws) existing.ws.terminate();
    existing.ws = ws;
    existing.state = cleanState(msg.state);
    raw(ws, { t: 'resumed' });
    for (const queued of existing.queue.splice(0)) raw(ws, queued);
    broadcast(room, { t: 'state', id, state: existing.state }, id);
    return existing;
  }
  if (room && room.size >= MAX_PEERS) {
    raw(ws, { t: 'error', code: 'room-full', max: MAX_PEERS });
    return null;
  }
  if (!room) {
    room = new Map();
    rooms.set(roomId, room);
  }
  const client = { id, room: roomId, ws, state: cleanState(msg.state), queue: [], leaveTimer: null };
  broadcast(room, { t: 'peer-joined', peer: info(client) });
  room.set(id, client);
  raw(ws, { t: 'joined', id, peers: [...room.values()].filter((c) => c !== client).map(info) });
  return client;
}

function remove(client) {
  clearTimeout(client.leaveTimer);
  client.leaveTimer = null;
  const room = rooms.get(client.room);
  if (!room || room.get(client.id) !== client) return;
  room.delete(client.id);
  if (room.size === 0) rooms.delete(client.room);
  else broadcast(room, { t: 'peer-left', id: client.id });
}

function suspend(client) {
  client.ws = null;
  client.leaveTimer = setTimeout(() => remove(client), GRACE_MS);
}

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => {
    ws.isAlive = true;
  });
  let client = null;
  ws.on('message', (data) => {
    let msg;
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    if (msg.t === 'join') {
      if (!client) client = joinRoom(ws, msg);
      return;
    }
    if (!client || client.ws !== ws) return;
    const room = rooms.get(client.room);
    if (!room) return;
    if (msg.t === 'signal') {
      const target = typeof msg.to === 'string' ? room.get(msg.to) : null;
      if (target && target !== client) send(target, { t: 'signal', from: client.id, data: msg.data });
    } else if (msg.t === 'state') {
      client.state = cleanState(msg.state);
      broadcast(room, { t: 'state', id: client.id, state: client.state }, client.id);
    } else if (msg.t === 'leave') {
      remove(client);
      client = null;
    }
  });
  ws.on('close', () => {
    if (client && client.ws === ws) suspend(client);
  });
});

const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 15000);

wss.on('close', () => clearInterval(heartbeat));

server.listen(PORT, HOST, () => {
  console.log(`Meetup is running at http://localhost:${PORT}`);
});
