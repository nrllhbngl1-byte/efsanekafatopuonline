const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.join(__dirname, 'data');
const USERS_FILE = path.join(DATA_DIR, 'users.json');

fs.mkdirSync(PUBLIC_DIR, { recursive: true });
fs.mkdirSync(DATA_DIR, { recursive: true });

app.use(express.static(PUBLIC_DIR));

app.get('/javascript.js', (req, res) => {
  const jsPath = path.join(PUBLIC_DIR, 'javascript.js');
  if (fs.existsSync(jsPath)) {
    res.type('application/javascript');
    return res.sendFile(jsPath);
  }
  res.status(404).type('text/plain').send('javascript.js not found');
});

const MATCH_SECONDS = 60;

const rooms = new Map();
const matchQueue = [];
const sessionTokens = new Map();
const registerLocks = new Set();

function loadJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch (_) {
    return fallback;
  }
}

function saveJsonSafe(filePath, data) {
  try {
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
  } catch (err) {
    console.error(`Dosya yazılamadı (${filePath}):`, err.message);
  }
}

let usersDb = loadJsonSafe(USERS_FILE, {});
function saveUsers() { saveJsonSafe(USERS_FILE, usersDb); }

function normalizeUsername(raw) {
  return String(raw || '').trim().replace(/\s+/g, ' ').slice(0, 16);
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password || ''), salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  const [salt, keyHex] = String(stored || '').split(':');
  if (!salt || !keyHex) return false;
  const keyBuf = Buffer.from(keyHex, 'hex');
  const testBuf = crypto.scryptSync(String(password || ''), salt, keyBuf.length || 64);
  if (keyBuf.length !== testBuf.length) return false;
  return crypto.timingSafeEqual(keyBuf, testBuf);
}

function hasAnyAdmin() {
  return Object.values(usersDb).some((u) => u && u.role === 'admin');
}

function buildProfile(key) {
  const u = usersDb[key];
  if (!u) return null;
  const s = u.stats || { played: 0, wins: 0, draws: 0, losses: 0, goalsFor: 0, goalsAgainst: 0 };
  return {
    username: u.username,
    role: u.role === 'admin' ? 'admin' : 'user',
    createdAt: u.createdAt,
    stats: { ...s, points: s.wins * 3 + s.draws },
    matches: Array.isArray(u.matches) ? u.matches.slice(0, 20) : []
  };
}

function buildLeaderboard() {
  const rows = Object.values(usersDb)
    .map((u) => {
      const s = u.stats || {};
      const wins = s.wins || 0, draws = s.draws || 0, losses = s.losses || 0;
      const goalsFor = s.goalsFor || 0, goalsAgainst = s.goalsAgainst || 0;
      return {
        username: u.username,
        role: u.role === 'admin' ? 'admin' : 'user',
        wins, draws, losses, goalsFor, goalsAgainst,
        goalDiff: goalsFor - goalsAgainst,
        points: wins * 3 + draws
      };
    })
    .sort((a, b) => b.points - a.points || b.goalDiff - a.goalDiff || b.wins - a.wins || a.username.localeCompare(b.username, 'tr'))
    .map((r, i) => ({ rank: i + 1, ...r }));

  return { totalPlayers: rows.length, rows: rows.slice(0, 10), allUsers: rows };
}

function emitLeaderboard(target = io) {
  target.emit('leaderboard_data', buildLeaderboard());
}

function getAuthedUser(socket) {
  const token = socket.data?.authToken;
  if (!token) return null;
  const key = sessionTokens.get(token);
  if (!key || !usersDb[key]) return null;
  return { key, user: usersDb[key] };
}

function isAdminSocket(socket) {
  const auth = getAuthedUser(socket);
  return auth && auth.user.role === 'admin' ? auth : null;
}

function removeFromQueue(socketId) {
  const idx = matchQueue.findIndex((item) => item.socketId === socketId);
  if (idx !== -1) matchQueue.splice(idx, 1);
}

function emitQueueStatus(socket, extra = {}) {
  const idx = matchQueue.findIndex((item) => item.socketId === socket.id);
  socket.emit('queue_status', {
    queued: idx !== -1,
    position: idx !== -1 ? idx + 1 : 0,
    queueSize: matchQueue.length,
    ...extra
  });
}

function createRoom(code) {
  return {
    code,
    players: {},
    ready: { p1: false, p2: false },
    rematch: { p1: false, p2: false },
    score: [0, 0],
    timeLeft: MATCH_SECONDS,
    started: false,
    finished: false,
    historySaved: false,
    chatHistory: []
  };
}

function broadcastRoom(room) {
  const players = ['p1', 'p2']
    .filter((side) => room.players[side])
    .map((side) => ({ side, name: room.players[side].name, ready: Boolean(room.ready[side]) }));
  io.to(room.code).emit('room_state', {
    code: room.code,
    players,
    score: room.score,
    timeLeft: room.timeLeft,
    started: room.started,
    finished: room.finished
  });
}

function startRoomMatch(room) {
  room.started = true;
  room.finished = false;
  room.historySaved = false;
  room.ready = { p1: false, p2: false };
  room.rematch = { p1: false, p2: false };
  room.score = [0, 0];
  room.timeLeft = MATCH_SECONDS;
  io.to(room.code).emit('rematch_state', { ready: room.rematch });
  io.to(room.code).emit('match_start', { timeLeft: room.timeLeft });
  broadcastRoom(room);
}

function saveMatchResult(room) {
  if (room.historySaved) return;
  room.historySaved = true;
  const p1 = room.players.p1, p2 = room.players.p2;
  if (!p1 || !p2) return;

  const [s1, s2] = room.score, nowIso = new Date().toISOString();
  const entries = [
    { entry: p1, opp: p2.name, gf: s1, ga: s2, res: s1 > s2 ? 'win' : s1 < s2 ? 'loss' : 'draw' },
    { entry: p2, opp: p1.name, gf: s2, ga: s1, res: s2 > s1 ? 'win' : s2 < s1 ? 'loss' : 'draw' }
  ];

  let updated = false;
  for (const item of entries) {
    if (!item.entry.accountKey || !usersDb[item.entry.accountKey]) continue;
    updated = true;
    const u = usersDb[item.entry.accountKey];
    u.stats.played += 1;
    if (item.res === 'win') u.stats.wins += 1;
    else if (item.res === 'loss') u.stats.losses += 1;
    else u.stats.draws += 1;
    u.stats.goalsFor += item.gf;
    u.stats.goalsAgainst += item.ga;
    u.matches.unshift({ roomCode: room.code, opponent: item.opp, score: `${item.gf} - ${item.ga}`, result: item.res, playedAt: nowIso });
    u.matches = u.matches.slice(0, 30);
  }

  if (updated) {
    saveUsers();
    emitLeaderboard(io);
    for (const s of io.sockets.sockets.values()) {
      const auth = getAuthedUser(s);
      if (auth && (auth.key === p1.accountKey || auth.key === p2.accountKey)) {
        s.emit('profile_data', buildProfile(auth.key));
      }
    }
  }
}

function buildAdminSnapshot() {
  const onlineSockets = io.sockets.sockets.size;
  const activeSocketIds = new Set(io.sockets.sockets.keys());
  const users = Object.entries(usersDb).map(([key, u]) => {
    const s = u.stats || {};
    const online = Array.from(io.sockets.sockets.values()).some((sock) => {
      const tok = sock.data?.authToken;
      return tok && sessionTokens.get(tok) === key;
    });
    return {
      key,
      username: u.username,
      role: u.role === 'admin' ? 'admin' : 'user',
      online,
      createdAt: u.createdAt,
      stats: {
        played: s.played || 0,
        wins: s.wins || 0,
        draws: s.draws || 0,
        losses: s.losses || 0,
        goalsFor: s.goalsFor || 0,
        goalsAgainst: s.goalsAgainst || 0,
        points: (s.wins || 0) * 3 + (s.draws || 0)
      }
    };
  });

  const roomList = Array.from(rooms.values()).map((r) => ({
    code: r.code,
    score: [...r.score],
    timeLeft: r.timeLeft,
    started: r.started,
    finished: r.finished,
    players: ['p1', 'p2']
      .filter((side) => r.players[side])
      .map((side) => ({
        side,
        socketId: r.players[side].id,
        name: r.players[side].name,
        online: activeSocketIds.has(r.players[side].id)
      }))
  }));

  const queueList = matchQueue.map((q, idx) => ({
    position: idx + 1,
    socketId: q.socketId,
    name: q.name,
    accountKey: q.accountKey || null
  }));

  return {
    liveUsers: onlineSockets,
    instantUsers: onlineSockets,
    queueSize: matchQueue.length,
    roomCount: rooms.size,
    registeredCount: users.length,
    rooms: roomList,
    queue: queueList,
    users
  };
}

function emitAdminSnapshot(target = null) {
  const snap = buildAdminSnapshot();
  if (target) {
    target.emit('admin_snapshot', snap);
    return;
  }
  for (const s of io.sockets.sockets.values()) {
    const auth = getAuthedUser(s);
    if (auth && auth.user.role === 'admin') {
      s.emit('admin_snapshot', snap);
    }
  }
}

function tryPairMatchmaking() {
  while (matchQueue.length >= 2) {
    const a = matchQueue.shift(), b = matchQueue.shift();
    const sockA = io.sockets.sockets.get(a.socketId), sockB = io.sockets.sockets.get(b.socketId);
    if (!sockA && !sockB) continue;
    if (!sockA) { matchQueue.unshift(b); continue; }
    if (!sockB) { matchQueue.unshift(a); continue; }

    const code = `EQ-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
    const room = createRoom(code);
    rooms.set(code, room);
    room.players.p1 = { id: sockA.id, name: a.name, accountKey: a.accountKey };
    room.players.p2 = { id: sockB.id, name: b.name, accountKey: b.accountKey };
    sockA.join(code); sockB.join(code);
    sockA.data.roomCode = code; sockA.data.side = 'p1';
    sockB.data.roomCode = code; sockB.data.side = 'p2';

    const welcome = { id: `${Date.now()}-sys`, side: 'system', name: 'Sistem', text: `${a.name} ve ${b.name} eşleşti.` };
    room.chatHistory.push(welcome);

    sockA.emit('room_joined', { code, side: 'p1', opponent: b.name, chatHistory: room.chatHistory });
    sockB.emit('room_joined', { code, side: 'p2', opponent: a.name, chatHistory: room.chatHistory });
    emitQueueStatus(sockA, { matched: true, code, opponent: b.name });
    emitQueueStatus(sockB, { matched: true, code, opponent: a.name });
    broadcastRoom(room);
  }
  emitAdminSnapshot();
}

function cleanupRoomMembership(socket) {
  removeFromQueue(socket.id);
  const code = socket.data?.roomCode, side = socket.data?.side, room = rooms.get(code);
  if (room && side) {
    socket.leave(code);
    delete room.players[side];
    room.ready[side] = false; room.rematch[side] = false; room.started = false;
    if (Object.keys(room.players).length === 0) rooms.delete(code);
    else { io.to(code).emit('opponent_left', { side }); broadcastRoom(room); }
  }
  socket.data.roomCode = null; socket.data.side = null;
}

function kickSocketFromGame(targetSocket, reason = 'Admin tarafından oyundan atıldın.') {
  if (!targetSocket) return;
  removeFromQueue(targetSocket.id);
  const code = targetSocket.data?.roomCode;
  const side = targetSocket.data?.side;
  const room = rooms.get(code);
  if (room && side) {
    targetSocket.leave(code);
    delete room.players[side];
    room.ready[side] = false;
    room.rematch[side] = false;
    room.started = false;
    if (Object.keys(room.players).length === 0) rooms.delete(code);
    else {
      io.to(code).emit('opponent_left', { side });
      broadcastRoom(room);
    }
  }
  targetSocket.data.roomCode = null;
  targetSocket.data.side = null;
  targetSocket.emit('admin_kicked', { message: reason });
  targetSocket.emit('room_left');
  emitQueueStatus(targetSocket);
}

io.on('connection', (socket) => {
  socket.data = { roomCode: null, side: null, authToken: null };
  emitQueueStatus(socket);
  emitLeaderboard(socket);
  emitAdminSnapshot();

  socket.on('auth_register', ({ username, password } = {}) => {
    const clean = normalizeUsername(username), pass = String(password || '');
    if (clean.length < 2) return socket.emit('auth_result', { ok: false, message: 'Kullanıcı adı en az 2 karakter olmalı.' });
    if (pass.length < 4) return socket.emit('auth_result', { ok: false, message: 'Şifre en az 4 karakter olmalı.' });
    const key = clean.toLowerCase();
    if (registerLocks.has(key)) return socket.emit('auth_result', { ok: false, message: 'Kayıt işlemi sürüyor.' });
    if (usersDb[key]) return socket.emit('auth_result', { ok: false, message: 'Bu kullanıcı adı zaten kayıtlı.' });

    registerLocks.add(key);
    try {
      const isFirstAdmin = Object.keys(usersDb).length === 0 || !hasAnyAdmin();
      usersDb[key] = {
        username: clean,
        role: isFirstAdmin ? 'admin' : 'user',
        passwordHash: hashPassword(pass),
        createdAt: new Date().toISOString(),
        stats: { played: 0, wins: 0, draws: 0, losses: 0, goalsFor: 0, goalsAgainst: 0 },
        matches: []
      };
      saveUsers();
      emitLeaderboard(io);
      const token = crypto.randomBytes(24).toString('hex');
      sessionTokens.set(token, key);
      socket.data.authToken = token;
      socket.emit('auth_result', {
        ok: true,
        token,
        message: isFirstAdmin ? 'İlk kayıt! Admin yetkisi verildi.' : 'Kayıt başarılı.',
        profile: buildProfile(key)
      });
      emitAdminSnapshot();
    } finally {
      registerLocks.delete(key);
    }
  });

  socket.on('auth_login', ({ username, password } = {}) => {
    const key = normalizeUsername(username).toLowerCase(), u = usersDb[key];
    if (!u || !verifyPassword(password, u.passwordHash)) {
      return socket.emit('auth_result', { ok: false, message: 'Kullanıcı adı veya şifre hatalı.' });
    }
    const token = crypto.randomBytes(24).toString('hex');
    sessionTokens.set(token, key);
    socket.data.authToken = token;
    socket.emit('auth_result', { ok: true, token, message: 'Giriş başarılı.', profile: buildProfile(key) });
    emitAdminSnapshot();
  });

  socket.on('auth_resume', ({ token } = {}) => {
    const key = sessionTokens.get(String(token || ''));
    if (!key || !usersDb[key]) return socket.emit('auth_result', { ok: false, silent: true });
    socket.data.authToken = token;
    socket.emit('auth_result', { ok: true, token, silent: true, profile: buildProfile(key) });
    emitAdminSnapshot();
  });

  socket.on('auth_logout', () => {
    if (socket.data.authToken) sessionTokens.delete(socket.data.authToken);
    socket.data.authToken = null;
    socket.emit('auth_result', { ok: false, message: 'Çıkış yapıldı.' });
    emitAdminSnapshot();
  });

  socket.on('get_profile', () => {
    const auth = getAuthedUser(socket);
    socket.emit('profile_data', auth ? buildProfile(auth.key) : null);
  });
  socket.on('get_leaderboard', () => emitLeaderboard(socket));

  socket.on('queue_join', ({ guestName } = {}) => {
    if (socket.data.roomCode) return;
    const auth = getAuthedUser(socket);
    const name = auth ? auth.user.username : (normalizeUsername(guestName) || 'Misafir');
    removeFromQueue(socket.id);
    matchQueue.push({ socketId: socket.id, name, accountKey: auth ? auth.key : null });
    emitQueueStatus(socket);
    tryPairMatchmaking();
    emitAdminSnapshot();
  });

  socket.on('queue_leave', () => { removeFromQueue(socket.id); emitQueueStatus(socket); emitAdminSnapshot(); });

  socket.on('set_ready', (isReady) => {
    const room = rooms.get(socket.data.roomCode), side = socket.data.side;
    if (!room || !side) return;
    room.ready[side] = Boolean(isReady);
    if (room.players.p1 && room.players.p2 && room.ready.p1 && room.ready.p2) startRoomMatch(room);
    else broadcastRoom(room);
    emitAdminSnapshot();
  });

  socket.on('request_rematch', () => {
    const room = rooms.get(socket.data.roomCode), side = socket.data.side;
    if (!room || !side) return;
    room.rematch[side] = true;
    io.to(room.code).emit('rematch_state', { ready: room.rematch });
    if (room.players.p1 && room.players.p2 && room.rematch.p1 && room.rematch.p2) startRoomMatch(room);
  });

  socket.on('chat_message', (rawText) => {
    const room = rooms.get(socket.data.roomCode), side = socket.data.side;
    if (!room || !side) return;
    const text = String(rawText || '').trim().replace(/\s+/g, ' ').slice(0, 140);
    if (!text) return;
    const msg = { id: `${Date.now()}-${crypto.randomBytes(2).toString('hex')}`, side, name: room.players[side]?.name || side.toUpperCase(), text };
    room.chatHistory = [...room.chatHistory.slice(-19), msg];
    io.to(room.code).emit('chat_message', msg);
  });

  socket.on('report_goal', ({ scorer } = {}) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || !room.started || room.finished) return;
    if (scorer === 'p1') room.score[0] += 1;
    else if (scorer === 'p2') room.score[1] += 1;
    else return;
    io.to(room.code).emit('goal_sync', { score: room.score, scorer });
    emitAdminSnapshot();
  });

  socket.on('leave_room', () => { cleanupRoomMembership(socket); socket.emit('room_left'); emitAdminSnapshot(); });
  socket.on('disconnect', () => { cleanupRoomMembership(socket); emitAdminSnapshot(); });

  // --- ADMIN YÖNETİM OLAYLARI ---
  socket.on('admin_get_snapshot', () => {
    if (!isAdminSocket(socket)) return socket.emit('admin_error', { message: 'Admin yetkisi gerekli.' });
    emitAdminSnapshot(socket);
  });

  socket.on('admin_set_score', ({ code, p1, p2 } = {}) => {
    if (!isAdminSocket(socket)) return socket.emit('admin_error', { message: 'Admin yetkisi gerekli.' });
    const room = rooms.get(String(code || '').trim());
    if (!room) return socket.emit('admin_error', { message: 'Oda bulunamadı.' });
    const s1 = Math.max(0, Math.min(99, Number.parseInt(p1, 10) || 0));
    const s2 = Math.max(0, Math.min(99, Number.parseInt(p2, 10) || 0));
    room.score = [s1, s2];
    io.to(room.code).emit('goal_sync', { score: room.score, scorer: 'admin' });
    broadcastRoom(room);
    emitAdminSnapshot();
  });

  socket.on('admin_end_match', ({ code } = {}) => {
    if (!isAdminSocket(socket)) return socket.emit('admin_error', { message: 'Admin yetkisi gerekli.' });
    const room = rooms.get(String(code || '').trim());
    if (!room) return socket.emit('admin_error', { message: 'Oda bulunamadı.' });
    room.started = false;
    room.finished = true;
    room.timeLeft = 0;
    saveMatchResult(room);
    io.to(room.code).emit('match_over', { score: room.score });
    broadcastRoom(room);
    emitAdminSnapshot();
  });

  socket.on('admin_close_room', ({ code } = {}) => {
    if (!isAdminSocket(socket)) return socket.emit('admin_error', { message: 'Admin yetkisi gerekli.' });
    const roomCode = String(code || '').trim();
    const room = rooms.get(roomCode);
    if (!room) return socket.emit('admin_error', { message: 'Oda bulunamadı.' });
    for (const side of ['p1', 'p2']) {
      const pl = room.players[side];
      if (!pl) continue;
      const sock = io.sockets.sockets.get(pl.id);
      if (sock) {
        sock.leave(roomCode);
        sock.data.roomCode = null;
        sock.data.side = null;
        sock.emit('admin_kicked', { message: 'Oda admin tarafından kapatıldı.' });
        sock.emit('room_left');
      }
    }
    rooms.delete(roomCode);
    emitAdminSnapshot();
  });

  socket.on('admin_kick_player', ({ socketId, targetKey } = {}) => {
    if (!isAdminSocket(socket)) return socket.emit('admin_error', { message: 'Admin yetkisi gerekli.' });
    let targetSock = socketId ? io.sockets.sockets.get(String(socketId)) : null;
    if (!targetSock && targetKey) {
      const k = String(targetKey).trim().toLowerCase();
      targetSock = Array.from(io.sockets.sockets.values()).find((s) => s.data?.authToken && sessionTokens.get(s.data.authToken) === k);
    }
    if (!targetSock) {
      removeFromQueue(String(socketId || ''));
      emitAdminSnapshot();
      return socket.emit('admin_error', { message: 'Oyuncu aktif oturumda bulunamadı.' });
    }
    kickSocketFromGame(targetSock, 'Admin tarafından oyundan atıldın.');
    emitAdminSnapshot();
  });

  socket.on('admin_update_user', ({ targetKey, username, role, stats } = {}) => {
    const auth = isAdminSocket(socket);
    if (!auth) return socket.emit('admin_error', { message: 'Admin yetkisi gerekli.' });
    const key = String(targetKey || '').trim().toLowerCase();
    const target = usersDb[key];
    if (!target) return socket.emit('admin_error', { message: 'Kullanıcı bulunamadı.' });

    const cleanName = normalizeUsername(username);
    if (cleanName.length >= 2) target.username = cleanName;
    if (role === 'admin' || role === 'user') {
      if (key === auth.key && role !== 'admin') {
        return socket.emit('admin_error', { message: 'Kendi admin rolünü kaldıramazsın.' });
      }
      target.role = role;
    }
    if (stats && typeof stats === 'object') {
      target.stats = {
        played: Math.max(0, Number.parseInt(stats.played, 10) || 0),
        wins: Math.max(0, Number.parseInt(stats.wins, 10) || 0),
        draws: Math.max(0, Number.parseInt(stats.draws, 10) || 0),
        losses: Math.max(0, Number.parseInt(stats.losses, 10) || 0),
        goalsFor: Math.max(0, Number.parseInt(stats.goalsFor, 10) || 0),
        goalsAgainst: Math.max(0, Number.parseInt(stats.goalsAgainst, 10) || 0)
      };
    }
    saveUsers();
    emitLeaderboard(io);
    for (const s of io.sockets.sockets.values()) {
      if (s.data?.authToken && sessionTokens.get(s.data.authToken) === key) {
        s.emit('profile_data', buildProfile(key));
      }
    }
    emitAdminSnapshot();
  });

  socket.on('admin_delete_user', ({ targetKey } = {}) => {
    const auth = isAdminSocket(socket);
    if (!auth) return socket.emit('admin_error', { message: 'Admin yetkisi gerekli.' });
    const key = String(targetKey || '').trim().toLowerCase();
    if (!key || !usersDb[key]) return socket.emit('admin_error', { message: 'Kullanıcı bulunamadı.' });
    if (key === auth.key) return socket.emit('admin_error', { message: 'Kendi admin hesabını silemezsin.' });

    for (const s of io.sockets.sockets.values()) {
      if (s.data?.authToken && sessionTokens.get(s.data.authToken) === key) {
        s.data.authToken = null;
        kickSocketFromGame(s, 'Hesabın admin tarafından silindi.');
        s.emit('auth_result', { ok: false, message: 'Hesabın silindi.' });
      }
    }
    for (const [tok, k] of sessionTokens.entries()) {
      if (k === key) sessionTokens.delete(tok);
    }
    delete usersDb[key];
    saveUsers();
    emitLeaderboard(io);
    emitAdminSnapshot();
  });
});

setInterval(() => {
  for (const [code, room] of rooms.entries()) {
    if (!room.started || room.finished) continue;
    room.timeLeft = Math.max(0, room.timeLeft - 1);
    io.to(code).emit('timer_sync', { timeLeft: room.timeLeft, score: room.score });
    if (room.timeLeft <= 0) {
      room.started = false; room.finished = true;
      saveMatchResult(room);
      io.to(code).emit('match_over', { score: room.score });
      broadcastRoom(room);
    }
  }
}, 1000);

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Kafa Topu V2 aktif: http://localhost:${PORT}`));
