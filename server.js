const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');

const PORT = Number(process.env.PORT) || 3000;
const MATCH_DURATION = 60;

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] }
});

const DATA_DIR = path.join(__dirname, 'data');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
fs.mkdirSync(DATA_DIR, { recursive: true });

app.use(express.json({ limit: '64kb' }));
app.use(express.static(path.join(__dirname, 'public')));

let users = [];
if (fs.existsSync(USERS_FILE)) {
  try {
    const parsed = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
    if (Array.isArray(parsed)) users = parsed;
  } catch (_) {
    users = [];
  }
}

const sessions = new Map(); // token -> username
const socketAuth = new Map(); // socket.id -> username
const matchQueue = []; // array of socket.id
const rooms = new Map(); // code -> room object

function saveUsers() {
  const tmpFile = `${USERS_FILE}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(users, null, 2));
  fs.renameSync(tmpFile, USERS_FILE);
}

function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}

function normalizeStats(stats) {
  return {
    played: Number(stats?.played || 0),
    wins: Number(stats?.wins || 0),
    draws: Number(stats?.draws || 0),
    losses: Number(stats?.losses || 0),
    points: Number(stats?.points || 0),
    goalsFor: Number(stats?.goalsFor || 0),
    goalsAgainst: Number(stats?.goalsAgainst || 0)
  };
}

function toProfile(user) {
  return {
    username: user.username,
    role: user.role || 'user',
    stats: normalizeStats(user.stats),
    matches: Array.isArray(user.matches) ? user.matches.slice(0, 15) : []
  };
}

function findUser(username) {
  if (!username) return null;
  return users.find((u) => u.username.toLowerCase() === String(username).toLowerCase()) || null;
}

function registerUser(rawUser, rawPass) {
  const username = String(rawUser || '').trim().slice(0, 16);
  const password = String(rawPass || '');
  if (username.length < 2) return { ok: false, message: 'Kullanıcı adı en az 2 karakter olmalı.' };
  if (password.length < 4) return { ok: false, message: 'Şifre en az 4 karakter olmalı.' };
  if (findUser(username)) return { ok: false, message: 'Bu kullanıcı adı zaten kayıtlı.' };

  const salt = crypto.randomBytes(16).toString('hex');
  const user = {
    username,
    role: users.length === 0 ? 'admin' : 'user',
    salt,
    passwordHash: hashPassword(password, salt),
    stats: normalizeStats(null),
    matches: []
  };
  users.push(user);
  saveUsers();

  const token = crypto.randomBytes(24).toString('hex');
  sessions.set(token, username);
  return { ok: true, token, profile: toProfile(user), message: 'Kayıt başarılı! Hoş geldin.' };
}

function loginUser(rawUser, rawPass) {
  const username = String(rawUser || '').trim();
  const password = String(rawPass || '');
  const user = findUser(username);
  if (!user) return { ok: false, message: 'Kullanıcı bulunamadı.' };

  const computed = hashPassword(password, user.salt);
  const ok = crypto.timingSafeEqual(Buffer.from(computed, 'hex'), Buffer.from(user.passwordHash, 'hex'));
  if (!ok) return { ok: false, message: 'Şifre hatalı.' };

  const token = crypto.randomBytes(24).toString('hex');
  sessions.set(token, user.username);
  return { ok: true, token, profile: toProfile(user), message: 'Giriş başarılı.' };
}

function buildLeaderboardPayload() {
  const sorted = [...users]
    .map((u) => {
      const st = normalizeStats(u.stats);
      return {
        username: u.username,
        points: st.points,
        wins: st.wins,
        draws: st.draws,
        losses: st.losses,
        goalDiff: st.goalsFor - st.goalsAgainst
      };
    })
    .sort((a, b) => (b.points - a.points) || (b.goalDiff - a.goalDiff) || (b.wins - a.wins))
    .map((row, idx) => ({ rank: idx + 1, ...row }));

  return {
    rows: sorted.slice(0, 10),
    allUsers: sorted,
    totalPlayers: sorted.length
  };
}

function buildAdminSnapshot() {
  const roomList = [];
  for (const r of rooms.values()) {
    roomList.push({
      code: r.code,
      status: r.status,
      score: r.score,
      timeLeft: r.timeLeft,
      players: r.players.map((p) => p.name)
    });
  }
  return {
    liveUsers: io.engine.clientsCount,
    activeSessionsCount: sessions.size,
    roomCount: rooms.size,
    registeredCount: users.length,
    bannedUsersCount: 0,
    rooms: roomList
  };
}

function removeFromQueue(socketId) {
  const idx = matchQueue.indexOf(socketId);
  if (idx !== -1) matchQueue.splice(idx, 1);
}

function broadcastQueueStatus() {
  const size = matchQueue.length;
  matchQueue.forEach((sid, idx) => {
    io.to(sid).emit('queue_status', {
      queued: true,
      matched: false,
      position: idx + 1,
      queueSize: size
    });
  });
}

function findRoomBySocket(socketId) {
  for (const room of rooms.values()) {
    if (room.players.some((p) => p.socketId === socketId)) return room;
  }
  return null;
}

function stopRoomTimer(room) {
  if (room?.timer) {
    clearInterval(room.timer);
    room.timer = null;
  }
}

function recordMatchResult(room) {
  if (!room || room.recorded) return;
  room.recorded = true;
  const [s1, s2] = room.score;
  const p1 = room.players.find((p) => p.side === 'p1');
  const p2 = room.players.find((p) => p.side === 'p2');
  if (!p1 || !p2) return;

  const u1 = findUser(p1.name);
  const u2 = findUser(p2.name);

  const applyFor = (user, oppName, gf, ga) => {
    if (!user) return;
    user.stats = normalizeStats(user.stats);
    user.stats.played += 1;
    user.stats.goalsFor += gf;
    user.stats.goalsAgainst += ga;
    let result = 'draw';
    if (gf > ga) {
      result = 'win';
      user.stats.wins += 1;
      user.stats.points += 3;
    } else if (gf < ga) {
      result = 'loss';
      user.stats.losses += 1;
    } else {
      user.stats.draws += 1;
      user.stats.points += 1;
    }
    user.matches = Array.isArray(user.matches) ? user.matches : [];
    user.matches.unshift({ opponent: oppName, score: `${gf}-${ga}`, result });
    user.matches = user.matches.slice(0, 15);
  };

  applyFor(u1, p2.name, s1, s2);
  applyFor(u2, p1.name, s2, s1);
  saveUsers();

  for (const p of room.players) {
    const u = findUser(p.name);
    if (u) io.to(p.socketId).emit('profile_data', toProfile(u));
  }
  io.emit('leaderboard_data', buildLeaderboardPayload());
}

function startRoomMatch(room) {
  stopRoomTimer(room);
  room.status = 'playing';
  room.score = [0, 0];
  room.timeLeft = MATCH_DURATION;
  room.recorded = false;
  room.rematch = { p1: false, p2: false };
  room.players.forEach((p) => { p.ready = false; });

  for (const p of room.players) {
    io.to(p.socketId).emit('match_start');
  }

  room.timer = setInterval(() => {
    if (!rooms.has(room.code)) return stopRoomTimer(room);
    room.timeLeft = Math.max(0, room.timeLeft - 1);
    for (const p of room.players) {
      io.to(p.socketId).emit('timer_sync', { timeLeft: room.timeLeft, score: room.score });
    }
    if (room.timeLeft <= 0) {
      stopRoomTimer(room);
      room.status = 'finished';
      recordMatchResult(room);
      for (const p of room.players) {
        io.to(p.socketId).emit('match_over', { score: room.score });
      }
    }
  }, 1000);
}

function createRoomFromPair(sockA, sockB) {
  const nameA = socketAuth.get(sockA.id);
  const nameB = socketAuth.get(sockB.id);
  if (!nameA || !nameB) return;

  const code = `RM-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
  const room = {
    code,
    status: 'lobby',
    score: [0, 0],
    timeLeft: MATCH_DURATION,
    recorded: false,
    rematch: { p1: false, p2: false },
    chatHistory: [],
    timer: null,
    players: [
      { socketId: sockA.id, name: nameA, side: 'p1', ready: false },
      { socketId: sockB.id, name: nameB, side: 'p2', ready: false }
    ]
  };
  rooms.set(code, room);

  sockA.join(code);
  sockB.join(code);

  sockA.emit('queue_status', { queued: false, matched: true, opponent: nameB, code });
  sockB.emit('queue_status', { queued: false, matched: true, opponent: nameA, code });

  sockA.emit('room_joined', { code, side: 'p1', opponent: nameB, chatHistory: room.chatHistory });
  sockB.emit('room_joined', { code, side: 'p2', opponent: nameA, chatHistory: room.chatHistory });

  io.to(code).emit('room_state', {
    code,
    score: room.score,
    timeLeft: room.timeLeft,
    players: room.players.map((p) => ({ side: p.side, name: p.name, ready: p.ready }))
  });
}

function leaveCurrentRoom(socket, notifyOpponent = true) {
  const room = findRoomBySocket(socket.id);
  if (!room) return;

  socket.leave(room.code);
  room.players = room.players.filter((p) => p.socketId !== socket.id);
  stopRoomTimer(room);
  socket.emit('room_left');

  if (room.players.length === 0) {
    rooms.delete(room.code);
    return;
  }

  const remaining = room.players[0];
  remaining.ready = false;
  room.status = 'lobby';
  room.rematch = { p1: false, p2: false };
  if (notifyOpponent) {
    io.to(remaining.socketId).emit('opponent_left');
  }
}

function tryMatchQueue() {
  while (matchQueue.length >= 2) {
    const idA = matchQueue.shift();
    const idB = matchQueue.shift();
    const sockA = io.sockets.sockets.get(idA);
    const sockB = io.sockets.sockets.get(idB);
    if (!sockA || !socketAuth.has(sockA.id)) {
      if (sockB && socketAuth.has(sockB.id)) matchQueue.unshift(sockB.id);
      continue;
    }
    if (!sockB || !socketAuth.has(sockB.id)) {
      matchQueue.unshift(sockA.id);
      continue;
    }
    createRoomFromPair(sockA, sockB);
  }
  broadcastQueueStatus();
}

app.get('/healthz', (_req, res) => {
  res.status(200).json({ ok: true, socketClients: io.engine.clientsCount, rooms: rooms.size });
});

app.post('/api/auth/register', (req, res) => {
  const result = registerUser(req.body?.username, req.body?.password);
  res.status(result.ok ? 200 : 400).json(result);
});

app.post('/api/auth/login', (req, res) => {
  const result = loginUser(req.body?.username, req.body?.password);
  res.status(result.ok ? 200 : 401).json(result);
});

app.get('*', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

io.on('connection', (socket) => {
  socket.on('auth_register', ({ username, password } = {}) => {
    const result = registerUser(username, password);
    if (result.ok) socketAuth.set(socket.id, result.profile.username);
    socket.emit('auth_result', result);
    if (result.ok) io.emit('leaderboard_data', buildLeaderboardPayload());
  });

  socket.on('auth_login', ({ username, password } = {}) => {
    const result = loginUser(username, password);
    if (result.ok) socketAuth.set(socket.id, result.profile.username);
    socket.emit('auth_result', result);
  });

  socket.on('auth_resume', ({ token } = {}) => {
    const username = sessions.get(token);
    const user = findUser(username);
    if (!user) return socket.emit('auth_result', { ok: false, silent: true });
    socketAuth.set(socket.id, user.username);
    socket.emit('auth_result', { ok: true, token, profile: toProfile(user) });
  });

  socket.on('auth_logout', () => {
    removeFromQueue(socket.id);
    leaveCurrentRoom(socket, true);
    socketAuth.delete(socket.id);
  });

  socket.on('get_profile', () => {
    const username = socketAuth.get(socket.id);
    const user = findUser(username);
    socket.emit('profile_data', user ? toProfile(user) : null);
  });

  socket.on('get_leaderboard', () => {
    socket.emit('leaderboard_data', buildLeaderboardPayload());
  });

  socket.on('admin_get_snapshot', () => {
    const username = socketAuth.get(socket.id);
    const user = findUser(username);
    if (!user || user.role !== 'admin') return;
    socket.emit('admin_snapshot', buildAdminSnapshot());
  });

  socket.on('queue_join', () => {
    const username = socketAuth.get(socket.id);
    if (!username) {
      return socket.emit('auth_required', { message: 'Eşleşme kuyruğuna girmek için kayıt ol veya giriş yap.' });
    }
    if (findRoomBySocket(socket.id)) {
      return socket.emit('queue_status', { queued: false, matched: false, message: 'Zaten bir odadasın.' });
    }
    if (!matchQueue.includes(socket.id)) {
      matchQueue.push(socket.id);
    }
    tryMatchQueue();
  });

  socket.on('queue_leave', () => {
    removeFromQueue(socket.id);
    socket.emit('queue_status', { queued: false, matched: false, message: 'Kuyruktan ayrıldın.' });
    broadcastQueueStatus();
  });

  socket.on('set_ready', (ready) => {
    const room = findRoomBySocket(socket.id);
    if (!room) return;
    const player = room.players.find((p) => p.socketId === socket.id);
    if (!player) return;

    player.ready = Boolean(ready);
    io.to(room.code).emit('room_state', {
      code: room.code,
      score: room.score,
      timeLeft: room.timeLeft,
      players: room.players.map((p) => ({ side: p.side, name: p.name, ready: p.ready }))
    });

    if (room.players.length === 2 && room.players.every((p) => p.ready)) {
      startRoomMatch(room);
    }
  });

  socket.on('leave_room', () => {
    leaveCurrentRoom(socket, true);
  });

  socket.on('player_sync', (payload = {}) => {
    const room = findRoomBySocket(socket.id);
    if (!room || room.status !== 'playing') return;
    const player = room.players.find((p) => p.socketId === socket.id);
    if (!player) return;

    const safePayload = {
      side: player.side,
      x: Number(payload.x),
      y: Number(payload.y),
      vx: Number(payload.vx),
      vy: Number(payload.vy),
      facing: payload.facing === -1 ? -1 : 1,
      scaleY: Number(payload.scaleY),
      kickAnim: Number(payload.kickAnim),
      armedPower: Boolean(payload.armedPower),
      ball: player.side === 'p1' && payload.ball ? {
        x: Number(payload.ball.x),
        y: Number(payload.ball.y),
        vx: Number(payload.ball.vx),
        vy: Number(payload.ball.vy),
        spin: Number(payload.ball.spin),
        fire: Boolean(payload.ball.fire)
      } : undefined
    };

    socket.to(room.code).emit('player_sync', safePayload);
  });

  socket.on('report_goal', ({ scorer } = {}) => {
    const room = findRoomBySocket(socket.id);
    if (!room || room.status !== 'playing') return;
    const player = room.players.find((p) => p.socketId === socket.id);
    if (!player || player.side !== scorer) return;

    room.score[scorer === 'p2' ? 1 : 0] += 1;
    io.to(room.code).emit('goal_sync', { score: room.score, scorer });
  });

  socket.on('chat_message', (rawText) => {
    const room = findRoomBySocket(socket.id);
    const player = room?.players.find((p) => p.socketId === socket.id);
    if (!room || !player) return;

    const text = String(rawText || '').trim().slice(0, 140);
    if (!text) return;

    const msg = { side: player.side, name: player.name, text };
    room.chatHistory.push(msg);
    room.chatHistory = room.chatHistory.slice(-40);
    io.to(room.code).emit('chat_message', msg);
  });

  socket.on('request_rematch', () => {
    const room = findRoomBySocket(socket.id);
    const player = room?.players.find((p) => p.socketId === socket.id);
    if (!room || !player) return;

    room.rematch[player.side] = true;
    io.to(room.code).emit('rematch_state', { ready: room.rematch });

    if (room.rematch.p1 && room.rematch.p2) {
      startRoomMatch(room);
    }
  });

  socket.on('disconnect', () => {
    removeFromQueue(socket.id);
    leaveCurrentRoom(socket, true);
    socketAuth.delete(socket.id);
    broadcastQueueStatus();
  });
});

server.listen(PORT, () => {
  console.log(`Efsane Kafa Topu V3 Socket.IO server running on port ${PORT}`);
});
