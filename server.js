'use strict';

const path = require('path');
const http = require('http');
const express = require('express');
const compression = require('compression');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);

const io = new Server(server, {
  cors: { origin: '*' },
  maxHttpBufferSize: 1e6,
  pingInterval: 20000,
  pingTimeout: 25000,
});

const PORT = process.env.PORT || 3000;
const MAX_PEERS = Math.max(2, Math.min(24, Number(process.env.MAX_PEERS) || 12));
const HISTORY_MAX = 100; // сколько сообщений храним на комнату
const HISTORY_SEND = 60; // сколько отдаём при входе

/** @type {Map<string, {members:Map<string,{id,name,state,clientId}>, history:Array<{id,name,text,ts,cid}>, media:{url:string,playing:boolean,position:number,updatedAt:number}|null}>} */
const rooms = new Map();

app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(compression());

/* ─────────────── security headers ─────────────── */
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: https://i.ytimg.com",
      "media-src 'self' blob: mediastream:",
      "connect-src 'self' ws: wss:",
      "frame-src https://www.youtube.com https://www.youtube-nocookie.com",
      "font-src 'self'",
      "object-src 'none'",
      "base-uri 'self'",
      "frame-ancestors 'none'",
    ].join('; ')
  );
  res.setHeader(
    'Permissions-Policy',
    'camera=(self), microphone=(self), display-capture=(self), geolocation=(), payment=()'
  );
  next();
});

app.use(
  express.static(path.join(__dirname, 'public'), {
    extensions: ['html'],
    setHeaders(res, filePath) {
      if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
    },
  })
);

/* ─────────────── TURN из переменных окружения ───────────────
   TURN_URLS="turn:host:3478?transport=udp,turns:host:443" TURN_USERNAME=... TURN_CREDENTIAL=...
   Без них — STUN по умолчанию и публичный OpenRelay. */
const DEFAULT_ICE = [
  { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
  { urls: 'stun:stun.cloudflare.com:3478' },
  {
    urls: ['turn:openrelay.metered.ca:80', 'turn:openrelay.metered.ca:443', 'turns:openrelay.metered.ca:443'],
    username: 'openrelayproject',
    credential: 'openrelayproject',
  },
];

app.get('/api/rtc', (_req, res) => {
  const urls = String(process.env.TURN_URLS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const iceServers = urls.length
    ? [
        { urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] },
        {
          urls,
          username: String(process.env.TURN_USERNAME || ''),
          credential: String(process.env.TURN_CREDENTIAL || ''),
        },
      ]
    : DEFAULT_ICE;

  res.set('Cache-Control', 'no-store');
  res.json({ iceServers, customTurn: urls.length > 0 });
});

app.get('/healthz', (_req, res) => {
  let people = 0;
  const list = [];
  for (const [name, room] of rooms) {
    people += room.members.size;
    list.push({ room: name, people: room.members.size });
  }
  res.json({ ok: true, rooms: rooms.size, people, list, uptime: Math.round(process.uptime()) });
});

/* ─────────────── утилиты ─────────────── */
const clampText = (value, max) =>
  String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim()
    .slice(0, max);

const cleanRoom = (value) =>
  String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '')
    .slice(0, 32);

const cleanState = (input) => {
  const s = input && typeof input === 'object' ? input : {};
  return {
    muted: Boolean(s.muted),
    deafened: Boolean(s.deafened),
    video: Boolean(s.video),
    screen: Boolean(s.screen),
    speaking: Boolean(s.speaking),
  };
};

const getRoom = (name) => {
  let room = rooms.get(name);
  if (!room) {
    room = { members: new Map(), history: [], media: null };
    rooms.set(name, room);
  }
  return room;
};

const clampTime = (value) => Math.max(0, Math.min(Number(value) || 0, 360000));

const cleanMediaUrl = (value) => {
  try {
    const u = new URL(String(value));
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    return u.href.slice(0, 600);
  } catch {
    return null;
  }
};

/* скользящее окно на сокет: rate(socket, key, max, windowMs) */
const rate = (socket, key, max, windowMs) => {
  const now = Date.now();
  const rl = socket.data.rl || (socket.data.rl = {});
  const bucket = rl[key];
  if (!bucket || now >= bucket.reset) {
    rl[key] = { count: 1, reset: now + windowMs };
    return true;
  }
  if (bucket.count >= max) return false;
  bucket.count += 1;
  return true;
};

const REACTIONS = new Set(['👍', '❤️', '😂', '🔥', '🎉', '😮', '😢', '👏']);
const SDP_TYPES = new Set(['offer', 'answer', 'pranswer', 'rollback']);

/* ─────────────── сигналинг ─────────────── */
io.on('connection', (socket) => {
  /** @type {{room:string,name:string,state:object}|null} */
  let session = null;

  const leaveRoom = () => {
    if (!session) return;
    const { room, name } = session;
    const r = rooms.get(room);
    session = null;
    if (!r) return;
    if (r.members.get(socket.id)) {
      r.members.delete(socket.id);
      socket.to(room).emit('peer-left', { id: socket.id });
      socket.to(room).emit('system', { text: `${name} вышел из комнаты`, ts: Date.now() });
    }
    if (r.members.size === 0) rooms.delete(room);
    socket.leave(room);
  };

  socket.on('join', (payload, ack) => {
    if (typeof ack !== 'function') ack = () => {};
    if (!rate(socket, 'join', 6, 15000)) return ack({ error: 'Слишком часто. Подожди пару секунд.' });

    const roomName = cleanRoom(payload && payload.room) || 'general';
    const name = clampText(payload && payload.name, 24) || 'Гость';
    const clientId = clampText(payload && payload.clientId, 64) || socket.id;
    const r = getRoom(roomName);
    const members = r.members;

    // убираем «призрака» от предыдущего подключения этого же браузера
    for (const [id, entry] of [...members]) {
      if (id !== socket.id && entry.clientId === clientId) {
        members.delete(id);
        io.to(roomName).emit('peer-left', { id });
        io.to(roomName).emit('system', { text: `${entry.name} переподключился`, ts: Date.now() });
      }
    }

    const isSameRoom = session && session.room === roomName && members.has(socket.id);
    if (!isSameRoom && members.size >= MAX_PEERS) {
      ack({ error: `В комнате уже ${MAX_PEERS} человек — это максимум.` });
      return;
    }

    // переподключение / смена комнаты
    if (session && !isSameRoom) leaveRoom();
    if (session && isSameRoom) {
      // обновляем ник и состояние без повторного broadcast
      session.name = name;
      session.state = cleanState(payload && payload.state);
      members.set(socket.id, { id: socket.id, name, state: session.state, clientId });
      ack({
        selfId: socket.id,
        room: roomName,
        peers: [...members.values()]
          .filter((p) => p.id !== socket.id)
          .map((p) => ({ id: p.id, name: p.name, state: p.state })),
        history: r.history.slice(-HISTORY_SEND),
        media: r.media ? { ...r.media } : null,
      });
      return;
    }

    const state = cleanState(payload && payload.state);
    members.set(socket.id, { id: socket.id, name, state, clientId });
    session = { room: roomName, name, state, clientId };
    socket.join(roomName);

    const peers = [...members.values()]
      .filter((p) => p.id !== socket.id)
      .map((p) => ({ id: p.id, name: p.name, state: p.state }));

    ack({ selfId: socket.id, room: roomName, peers, history: r.history.slice(-HISTORY_SEND), media: r.media ? { ...r.media } : null });
    socket.to(roomName).emit('peer-joined', { id: socket.id, name, state });
    socket.to(roomName).emit('system', { text: `${name} зашёл в комнату`, ts: Date.now() });
  });

  socket.on('signal', (data) => {
    if (!session || !data || typeof data !== 'object') return;
    if (!rate(socket, 'signal', 150, 10000)) return;

    const to = typeof data.to === 'string' ? data.to.slice(0, 64) : '';
    const r = rooms.get(session.room);
    if (!to || !r || !r.members.has(to)) return;

    let description = null;
    let candidate = null;

    if (data.description && typeof data.description === 'object' && SDP_TYPES.has(data.description.type)) {
      // SDP многострочный — нельзя прогонять через clampText (он съедает \n)
      const sdp = String(data.description.sdp ?? '');
      if (!sdp || sdp.length > 100000) return;
      description = { type: data.description.type, sdp };
    } else if (data.candidate && typeof data.candidate === 'object') {
      candidate = { candidate: clampText(data.candidate.candidate || '', 2000) };
      if (data.candidate.sdpMid != null) candidate.sdpMid = String(data.candidate.sdpMid).slice(0, 8);
      if (data.candidate.sdpMLineIndex != null) candidate.sdpMLineIndex = Number(data.candidate.sdpMLineIndex) | 0;
      if (!candidate.candidate) return;
    } else {
      return;
    }

    io.to(to).emit('signal', { from: socket.id, description, candidate });
  });

  socket.on('state', (patch) => {
    if (!session) return;
    if (!rate(socket, 'state', 30, 5000)) return;
    const r = rooms.get(session.room);
    if (!r) return;
    const entry = r.members.get(socket.id);
    if (!entry) return;
    entry.state = cleanState({ ...entry.state, ...(patch || {}) });
    session.state = entry.state;
    socket.to(session.room).emit('peer-state', { id: socket.id, state: entry.state });
  });

  socket.on('chat', (raw, ack) => {
    if (!session) return;
    const text = clampText(raw, 1000);
    if (!text) {
      if (typeof ack === 'function') ack({ error: 'Пустое сообщение' });
      return;
    }
    const now = Date.now();
    if (socket.data.lastChat && now - socket.data.lastChat < 250) {
      if (typeof ack === 'function') ack({ error: 'Слишком быстро' });
      return;
    }
    if (!rate(socket, 'chat', 10, 10000)) {
      if (typeof ack === 'function') ack({ error: 'Слишком много сообщений' });
      return;
    }
    socket.data.lastChat = now;

    const msg = { id: socket.id, name: session.name, text, ts: now, cid: session.clientId };
    const r = rooms.get(session.room);
    if (r) {
      r.history.push(msg);
      if (r.history.length > HISTORY_MAX) r.history.splice(0, r.history.length - HISTORY_MAX);
    }
    io.to(session.room).emit('chat', msg);
    if (typeof ack === 'function') ack({ ok: true });
  });

  /* реакции: 🎉 и подобное — летит всем, включая отправителя */
  socket.on('reaction', (emoji) => {
    if (!session || typeof emoji !== 'string' || !REACTIONS.has(emoji)) return;
    if (!rate(socket, 'reaction', 6, 5000)) return;
    io.to(session.room).emit('reaction', { emoji, id: socket.id, name: session.name, ts: Date.now() });
  });

  /* «печатает…» */
  socket.on('typing', (on) => {
    if (!session) return;
    if (!rate(socket, 'typing', 8, 5000)) return;
    socket.to(session.room).emit('typing', { id: socket.id, name: session.name, on: Boolean(on) });
  });

  /* кинозал: синхронный просмотр ссылок */
  socket.on('media', (data) => {
    if (!session || !data || typeof data !== 'object') return;
    if (!rate(socket, 'media', 60, 10000)) return;
    const r = rooms.get(session.room);
    if (!r) return;

    const action = typeof data.action === 'string' ? data.action : '';
    const now = Date.now();

    if (action === 'load') {
      const url = cleanMediaUrl(data.url);
      if (!url) return;
      r.media = { url, playing: true, position: 0, updatedAt: now };
    } else if (action === 'close') {
      r.media = null;
    } else if (action === 'play' || action === 'pause' || action === 'seek' || action === 'sync') {
      const time = clampTime(data.time);
      const playing = action === 'pause' ? false : action === 'sync' ? Boolean(data.playing) : true;
      if (r.media) {
        r.media.playing = playing;
        r.media.position = time;
        r.media.updatedAt = now;
      }
    } else {
      return;
    }

    io.to(session.room).emit('media', {
      from: socket.id,
      name: session.name,
      action,
      url: data.url ? cleanMediaUrl(data.url) : undefined,
      time: clampTime(data.time),
      playing: action === 'pause' ? false : action === 'play' ? true : Boolean(data.playing),
      ts: now,
    });
  });

  socket.on('leave', () => {
    leaveRoom();
  });

  socket.on('disconnect', () => {
    leaveRoom();
  });
});

server.listen(PORT, () => {
  console.log(`voice-room listening on http://localhost:${PORT} (max ${MAX_PEERS} peers)`);
});

const shutdown = () => {
  io.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
