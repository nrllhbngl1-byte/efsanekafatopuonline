const path = require('path');
const crypto = require('crypto');
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const queue = [];
const rooms = new Map();
const socketToRoom = new Map();
const guestNames = new Map();
const statsTable = new Map();
const bannedUsers = new Set();
const adminTokens = new Set();

const ADMIN_SECRET = process.env.ADMIN_SECRET || 'dev-admin-secret';
const ADMIN_SALT = process.env.ADMIN_SALT || 'kt-v4-salt';
const ADMIN_HASH = process.env.ADMIN_HASH || crypto.scryptSync(ADMIN_SECRET, ADMIN_SALT, 64).toString('hex');

function sanitizeName(name, fallback) {
  const clean = String(name || '').trim().replace(/\s+/g, ' ').slice(0, 16);
  return clean || fallback;
}

function ensureStats(username) {
  if (!statsTable.has(username)) {
    statsTable.set(username, { username, points: 0, wins: 0, draws: 0, losses: 0, goalDiff: 0 });
  }
  return statsTable.get(username);
}

function buildLeaderboard() {
  const allUsers = Array.from(statsTable.values())
    .sort((a, b) => b.points - a.points || b.goalDiff - a.goalDiff)
    .map((u, i) => ({ ...u, rank: i + 1 }));
  return { rows: allUsers.slice(0, 20), allUsers, totalPlayers: allUsers.length };
}

app.post('/api/admin/login', (req, res) => {
  const derived = crypto.scryptSync(String(req.body?.password || ''), ADMIN_SALT, 64);
  const expected = Buffer.from(ADMIN_HASH, 'hex');
  const ok = derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
  if (!ok) return res.status(401).json({ ok: false, error: 'Geçersiz şifre' });
  const token = crypto.randomBytes(24).toString('hex');
  adminTokens.add(token);
  res.json({ ok: true, token });
});

function cleanupRoom(room, leavingId) {
  if (!room) return;
  clearInterval(room.timer);
  for (const side of ['p1', 'p2']) {
    const p = room.players[side];
    if (!p) continue;
    socketToRoom.delete(p.id);
    if (leavingId && p.id !== leavingId) io.to(p.id).emit('opponent_left');
  }
  rooms.delete(room.code);
}

io.on('connection', (socket) => {
  guestNames.set(socket.id, `Oyuncu_${socket.id.slice(0, 4)}`);

  socket.on('guest_join', ({ username } = {}) => {
    const clean = sanitizeName(username, `Oyuncu_${socket.id.slice(0, 4)}`);
    if (bannedUsers.has(clean)) return socket.disconnect(true);
    guestNames.set(socket.id, clean);
    ensureStats(clean);
  });

  socket.on('get_leaderboard', () => socket.emit('leaderboard_data', buildLeaderboard()));

  socket.on('queue_join', () => {
    if (socketToRoom.has(socket.id) || queue.includes(socket.id)) return;
    queue.push(socket.id);
    if (queue.length < 2) {
      socket.emit('queue_status', { queued: true, position: 1, queueSize: queue.length });
      return;
    }
    const id1 = queue.shift();
    const id2 = queue.shift();
    const code = `ODA_${Math.floor(1000 + Math.random() * 9000)}`;
    const room = {
      code,
      score: [0, 0],
      timeLeft: 60,
      started: false,
      finished: false,
      rematch: { p1: false, p2: false },
      chatHistory: [],
      timer: null,
      players: {
        p1: { id: id1, side: 'p1', name: guestNames.get(id1) || 'P1', ready: false },
        p2: { id: id2, side: 'p2', name: guestNames.get(id2) || 'P2', ready: false }
      }
    };
    rooms.set(code, room);
    socketToRoom.set(id1, code);
    socketToRoom.set(id2, code);
    io.sockets.sockets.get(id1)?.join(code);
    io.sockets.sockets.get(id2)?.join(code);

    io.to(id1).emit('room_joined', { code, side: 'p1', opponent: room.players.p2.name, chatHistory: [] });
    io.to(id2).emit('room_joined', { code, side: 'p2', opponent: room.players.p1.name, chatHistory: [] });
  });

  socket.on('queue_leave', () => {
    const idx = queue.indexOf(socket.id);
    if (idx !== -1) queue.splice(idx, 1);
    socket.emit('queue_status', { queued: false, message: 'Kuyruktan çıkıldı.' });
  });

  socket.on('set_ready', (ready) => {
    const room = rooms.get(socketToRoom.get(socket.id));
    if (!room) return;
    const side = room.players.p1.id === socket.id ? 'p1' : 'p2';
    room.players[side].ready = Boolean(ready);
    if (room.players.p1.ready && room.players.p2.ready && !room.started) {
      room.started = true;
      room.timeLeft = 60;
      io.to(room.code).emit('match_start');
      room.timer = setInterval(() => {
        room.timeLeft = Math.max(0, room.timeLeft - 1);
        io.to(room.code).emit('timer_sync', { timeLeft: room.timeLeft, score: room.score });
        if (room.timeLeft <= 0) {
          clearInterval(room.timer);
          room.finished = true;
          io.to(room.code).emit('match_over', { score: room.score });
        }
      }, 1000);
    }
  });

  socket.on('player_sync', (payload) => {
    const code = socketToRoom.get(socket.id);
    if (code) socket.to(code).emit('player_sync', payload);
  });

  socket.on('report_goal', ({ scorer } = {}) => {
    const room = rooms.get(socketToRoom.get(socket.id));
    if (!room || room.finished) return;
    if (scorer === 'p1') room.score[0] += 1;
    else if (scorer === 'p2') room.score[1] += 1;
    io.to(room.code).emit('goal_sync', { score: room.score, scorer });
  });

  socket.on('chat_message', (text) => {
    const room = rooms.get(socketToRoom.get(socket.id));
    const name = guestNames.get(socket.id) || 'Oyuncu';
    const side = room?.players.p2.id === socket.id ? 'p2' : 'p1';
    const msg = { name, side, text: String(text || '').slice(0, 140) };
    if (room) {
      room.chatHistory.push(msg);
      io.to(room.code).emit('chat_message', msg);
    }
  });

  socket.on('request_rematch', () => {
    const room = rooms.get(socketToRoom.get(socket.id));
    if (!room) return;
    const side = room.players.p1.id === socket.id ? 'p1' : 'p2';
    room.rematch[side] = true;
    io.to(room.code).emit('rematch_state', { ready: room.rematch });
    if (room.rematch.p1 && room.rematch.p2) {
      room.score = [0, 0];
      room.timeLeft = 60;
      room.finished = false;
      room.rematch = { p1: false, p2: false };
      io.to(room.code).emit('match_start');
    }
  });

  socket.on('leave_room', () => {
    const code = socketToRoom.get(socket.id);
    cleanupRoom(rooms.get(code), socket.id);
    socket.emit('room_left');
  });

  socket.on('disconnect', () => {
    const idx = queue.indexOf(socket.id);
    if (idx !== -1) queue.splice(idx, 1);
    cleanupRoom(rooms.get(socketToRoom.get(socket.id)), socket.id);
    guestNames.delete(socket.id);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Server listening on ${PORT}`));
app.get('/javascript.js', (req, res) => {
  res.type('application/javascript; charset=utf-8');
  res.sendFile(path.join(__dirname, 'public', 'javascript.js'));
});
