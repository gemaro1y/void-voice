'use strict';

const path = require('path');
const http = require('http');
const express = require('express');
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

/** @type {Map<string, Map<string, {id:string,name:string,state:object}>>} */
const rooms = new Map();

app.disable('x-powered-by');
app.set('trust proxy', 1);

app.use(
  express.static(path.join(__dirname, 'public'), {
    extensions: ['html'],
    setHeaders(res, filePath) {
      if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
    },
  })
);

app.get('/healthz', (_req, res) => {
  let people = 0;
  for (const room of rooms.values()) people += room.size;
  res.json({ ok: true, rooms: rooms.size, people, uptime: Math.round(process.uptime()) });
});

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

io.on('connection', (socket) => {
  /** @type {{room:string,name:string,state:object}|null} */
  let session = null;

  const leaveRoom = () => {
    if (!session) return;
    const { room, name } = session;
    const members = rooms.get(room);
    session = null;
    if (!members) return;
    if (members.get(socket.id)) {
      members.delete(socket.id);
      socket.to(room).emit('peer-left', { id: socket.id });
      socket.to(room).emit('system', { text: `${name} вышел из комнаты`, ts: Date.now() });
    }
    if (members.size === 0) rooms.delete(room);
    socket.leave(room);
  };

  socket.on('join', (payload, ack) => {
    if (typeof ack !== 'function') ack = () => {};
    const room = cleanRoom(payload && payload.room) || 'general';
    const name = clampText(payload && payload.name, 24) || 'Гость';

    const clientId = clampText(payload && payload.clientId, 64) || socket.id;

    let members = rooms.get(room);
    if (!members) {
      members = new Map();
      rooms.set(room, members);
    }

    // убираем «призрака» от предыдущего подключения этого же браузера
    for (const [id, entry] of [...members]) {
      if (id !== socket.id && entry.clientId === clientId) {
        members.delete(id);
        io.to(room).emit('peer-left', { id });
        io.to(room).emit('system', { text: `${entry.name} переподключился`, ts: Date.now() });
      }
    }

    const isSameRoom = session && session.room === room && members.has(socket.id);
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
        room,
        peers: [...members.values()]
          .filter((p) => p.id !== socket.id)
          .map((p) => ({ id: p.id, name: p.name, state: p.state })),
      });
      return;
    }

    const state = cleanState(payload && payload.state);
    members.set(socket.id, { id: socket.id, name, state, clientId });
    session = { room, name, state, clientId };
    socket.join(room);

    const peers = [...members.values()]
      .filter((p) => p.id !== socket.id)
      .map((p) => ({ id: p.id, name: p.name, state: p.state }));

    ack({ selfId: socket.id, room, peers });
    socket.to(room).emit('peer-joined', { id: socket.id, name, state });
    socket.to(room).emit('system', { text: `${name} зашёл в комнату`, ts: Date.now() });
  });

  socket.on('signal', (data) => {
    if (!session || !data || typeof data !== 'object') return;
    const members = rooms.get(session.room);
    if (!members || !members.has(data.to)) return;
    io.to(data.to).emit('signal', {
      from: socket.id,
      description: data.description || null,
      candidate: data.candidate || null,
    });
  });

  socket.on('state', (patch) => {
    if (!session) return;
    const members = rooms.get(session.room);
    if (!members) return;
    const entry = members.get(socket.id);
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
    socket.data.lastChat = now;
    io.to(session.room).emit('chat', {
      id: socket.id,
      name: session.name,
      text,
      ts: now,
    });
    if (typeof ack === 'function') ack({ ok: true });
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
