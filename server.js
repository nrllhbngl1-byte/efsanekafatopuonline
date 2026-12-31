const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');

const PORT = Number(process.env.PORT) || 3000;
const MATCH_DURATION = 60;

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] }
});

const publicDir = path.join(__dirname, 'public');
const indexCandidates = [
  path.join(publicDir, 'index.html'),
  path.join(__dirname, 'index.html')
];
const jsCandidates = [
  path.join(publicDir, 'javascript.js'),
  path.join(__dirname, 'javascript.js')
];

function findExistingFile(candidates) {
  for (const filePath of candidates) {
    if (fs.existsSync(filePath)) return filePath;
  }
  return null;
}

app.use(express.static(publicDir));
app.use(express.static(__dirname));

app.get('/healthz', (_req, res) => res.status(200).json({ ok: true }));

app.get('/', (_req, res) => {
  const indexFile = findExistingFile(indexCandidates);
  if (!indexFile) return res.status(404).send('index.html bulunamadi');
  res.type('html; charset=utf-8').sendFile(indexFile);
});

app.get('/javascript.js', (_req, res) => {
  const jsFile = findExistingFile(jsCandidates);
  if (!jsFile) {
    return res.type('application/javascript; charset=utf-8').send('/* fallback: inline client active */');
  }
  res.type('application/javascript; charset=utf-8').sendFile(jsFile);
});

const guestNames = new Map();
const queue = [];
const rooms = new Map();
const socketToRoom = new Map();
const statsTable = new Map();

function sanitizeName(raw, fallback) {
  const clean = String(raw || '').trim().replace(/\s+/g, ' ').slice(0, 16);
  return clean || fallback;
}

function ensureStats(username) {
  if (!statsTable.has(username)) {
    statsTable.set(username, {
      username,
      played: 0,
      wins: 0,
      draws: 0,
      losses: 0,
      goalsFor: 0,
      goalsAgainst: 0,
      points: 0
    });
  }
  return statsTable.get(username);
}

function buildLeaderboard() {
  const allUsers = Array.from(statsTable.values())
    .map((u) => ({ ...u, goalDiff: u.goalsFor - u.goalsAgainst }))
    .sort((a, b) =>
      b.points - a.points ||
      b.goalDiff - a.goalDiff ||
      b.goalsFor - a.goalsFor ||
      a.username.localeCompare(b.username, 'tr')
    )
    .map((u, idx) => ({ ...u, rank: idx + 1 }));

  return { rows: allUsers.slice(0, 15), allUsers, totalPlayers: allUsers.length };
}

function removeFromQueue(socketId) {
  const idx = queue.indexOf(socketId);
  if (idx !== -1) queue.splice(idx, 1);
}

function emitQueuePositions() {
  queue.forEach((sid, idx) => {
    io.to(sid).emit('queue_status', {
      queued: true,
      position: idx + 1,
      queueSize: queue.length
    });
  });
}

function stopTimer(room) {
  if (room.timer) {
    clearInterval(room.timer);
    room.timer = null;
  }
}

function roomStatePayload(room) {
  return {
    code: room.code,
    score: room.score,
    timeLeft: room.timeLeft,
    players: [
      { side: 'p1', name: room.players.p1.name, ready: room.players.p1.ready },
      { side: 'p2', name: room.players.p2.name, ready: room.players.p2.ready }
    ]
  };
}

function finalizeMatch(room) {
  if (room.finished) return;
  room.finished = true;
  room.started = false;
  stopTimer(room);

  const [s1, s2] = room.score;
  const p1 = ensureStats(room.players.p1.name);
  const p2 = ensureStats(room.players.p2.name);

  p1.played += 1; p2.played += 1;
  p1.goalsFor += s1; p1.goalsAgainst += s2;
  p2.goalsFor += s2; p2.goalsAgainst += s1;

  if (s1 > s2) { p1.wins += 1; p1.points += 3; p2.losses += 1; }
  else if (s2 > s1) { p2.wins += 1; p2.points += 3; p1.losses += 1; }
  else { p1.draws += 1; p1.points += 1; p2.draws += 1; p2.points += 1; }

  room.rematch = { p1: false, p2: false };
  io.to(room.code).emit('match_over', { score: room.score });
  io.emit('leaderboard_data', buildLeaderboard());
}

function startMatch(room) {
  stopTimer(room);
  room.timeLeft = MATCH_DURATION;
  room.score = [0, 0];
  room.started = true;
  room.finished = false;
  room.rematch = { p1: false, p2: false };

  io.to(room.code).emit('match_start');
  io.to(room.code).emit('timer_sync', { timeLeft: room.timeLeft, score: room.score });

  room.timer = setInterval(() => {
    if (!rooms.has(room.code)) return stopTimer(room);
    room.timeLeft = Math.max(0, room.timeLeft - 1);
    io.to(room.code).emit('timer_sync', { timeLeft: room.timeLeft, score: room.score });
    if (room.timeLeft <= 0) finalizeMatch(room);
  }, 1000);
}

function cleanupRoom(room, leavingId) {
  stopTimer(room);
  rooms.delete(room.code);

  for (const side of ['p1', 'p2']) {
    const p = room.players[side];
    if (!p) continue;
    socketToRoom.delete(p.id);
    if (p.id !== leavingId) io.to(p.id).emit('opponent_left');
    io.to(p.id).emit('room_left');
  }
}

function tryMatchPlayers() {
  while (queue.length >= 2) {
    const id1 = queue.shift();
    const id2 = queue.shift();
    const s1 = io.sockets.sockets.get(id1);
    const s2 = io.sockets.sockets.get(id2);

    if (!s1?.connected) { if (s2?.connected) queue.unshift(id2); continue; }
    if (!s2?.connected) { queue.unshift(id1); continue; }

    const code = crypto.randomBytes(3).toString('hex').toUpperCase();
    const name1 = guestNames.get(id1) || `Oyuncu_${id1.slice(0, 4)}`;
    const name2 = guestNames.get(id2) || `Oyuncu_${id2.slice(0, 4)}`;

    const room = {
      code,
      players: {
        p1: { id: id1, name: name1, ready: false },
        p2: { id: id2, name: name2, ready: false }
      },
      score: [0, 0],
      timeLeft: MATCH_DURATION,
      started: false,
      finished: false,
      rematch: { p1: false, p2: false },
      chatHistory: [],
      timer: null
    };

    rooms.set(code, room);
    socketToRoom.set(id1, code);
    socketToRoom.set(id2, code);
    s1.join(code);
    s2.join(code);

    s1.emit('queue_status', { queued: false, matched: true, opponent: name2, code });
    s2.emit('queue_status', { queued: false, matched: true, opponent: name1, code });
    s1.emit('room_joined', { code, side: 'p1', opponent: name2, chatHistory: room.chatHistory });
    s2.emit('room_joined', { code, side: 'p2', opponent: name1, chatHistory: room.chatHistory });
    io.to(code).emit('room_state', roomStatePayload(room));
  }
  emitQueuePositions();
}

io.on('connection', (socket) => {
  const fallbackName = `Oyuncu_${socket.id.slice(0, 4)}`;
  guestNames.set(socket.id, fallbackName);
  ensureStats(fallbackName);
  socket.emit('leaderboard_data', buildLeaderboard());

  socket.on('guest_join', ({ username } = {}) => {
    const clean = sanitizeName(username, fallbackName);
    guestNames.set(socket.id, clean);
    ensureStats(clean);

    const room = rooms.get(socketToRoom.get(socket.id));
    if (room) {
      if (room.players.p1.id === socket.id) room.players.p1.name = clean;
      if (room.players.p2.id === socket.id) room.players.p2.name = clean;
      io.to(room.code).emit('room_state', roomStatePayload(room));
    }
  });

  socket.on('get_leaderboard', () => socket.emit('leaderboard_data', buildLeaderboard()));

  socket.on('queue_join', () => {
    if (socketToRoom.has(socket.id)) return;
    if (!queue.includes(socket.id)) queue.push(socket.id);
    tryMatchPlayers();
  });

  socket.on('queue_leave', () => {
    removeFromQueue(socket.id);
    socket.emit('queue_status', { queued: false, message: 'Kuyruktan ayrıldın.' });
    emitQueuePositions();
  });

  socket.on('set_ready', (flag) => {
    const room = rooms.get(socketToRoom.get(socket.id));
    if (!room) return;
    const side = room.players.p1.id === socket.id ? 'p1' : room.players.p2.id === socket.id ? 'p2' : null;
    if (!side) return;
    room.players[side].ready = Boolean(flag);
    io.to(room.code).emit('room_state', roomStatePayload(room));
    if (room.players.p1.ready && room.players.p2.ready && !room.started) startMatch(room);
  });

  socket.on('player_sync', (payload = {}) => {
    const room = rooms.get(socketToRoom.get(socket.id));
    if (!room?.started) return;
    const side = room.players.p1.id === socket.id ? 'p1' : room.players.p2.id === socket.id ? 'p2' : null;
    if (!side) return;
    socket.to(room.code).emit('player_sync', {
      side,
      x: payload.x, y: payload.y, vx: payload.vx, vy: payload.vy,
      facing: payload.facing, scaleY: payload.scaleY, kickAnim: payload.kickAnim, armedPower: payload.armedPower,
      ball: side === 'p1' ? payload.ball : undefined
    });
  });

  socket.on('report_goal', ({ scorer } = {}) => {
    const room = rooms.get(socketToRoom.get(socket.id));
    if (!room?.started || room.finished || room.players.p1.id !== socket.id) return;
    const side = scorer === 'p2' ? 'p2' : 'p1';
    room.score[side === 'p1' ? 0 : 1] += 1;
    io.to(room.code).emit('goal_sync', { score: room.score, scorer: side });
  });

  socket.on('request_rematch', () => {
    const room = rooms.get(socketToRoom.get(socket.id));
    if (!room?.finished) return;
    const side = room.players.p1.id === socket.id ? 'p1' : room.players.p2.id === socket.id ? 'p2' : null;
    if (!side) return;
    room.rematch[side] = true;
    io.to(room.code).emit('rematch_state', { ready: room.rematch });
    if (room.rematch.p1 && room.rematch.p2) {
      room.players.p1.ready = false;
      room.players.p2.ready = false;
      startMatch(room);
    }
  });

  socket.on('chat_message', (text) => {
    const room = rooms.get(socketToRoom.get(socket.id));
    if (!room) return;
    const clean = String(text || '').trim().slice(0, 140);
    if (!clean) return;
    const side = room.players.p1.id === socket.id ? 'p1' : 'p2';
    const entry = { side, name: room.players[side].name, text: clean };
    room.chatHistory.push(entry);
    if (room.chatHistory.length > 40) room.chatHistory.shift();
    io.to(room.code).emit('chat_message', entry);
  });

  socket.on('leave_room', () => {
    removeFromQueue(socket.id);
    const room = rooms.get(socketToRoom.get(socket.id));
    if (room) cleanupRoom(room, socket.id);
  });

  socket.on('disconnect', () => {
    removeFromQueue(socket.id);
    guestNames.delete(socket.id);
    const room = rooms.get(socketToRoom.get(socket.id));
    if (room) cleanupRoom(room, socket.id);
    emitQueuePositions();
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Server running on http://0.0.0.0:${PORT}`);
});
