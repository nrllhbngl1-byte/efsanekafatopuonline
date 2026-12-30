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

function buildProfile(key) {
  const u = usersDb[key];
  if (!u) return null;
  const s = u.stats || { played: 0, wins: 0, draws: 0, losses: 0, goalsFor: 0, goalsAgainst: 0 };
  return {
    username: u.username,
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
      return { username: u.username, wins, draws, losses, goalsFor, goalsAgainst, goalDiff: goalsFor - goalsAgainst, points: wins * 3 + draws };
    })
    .sort((a, b) => b.points - a.points || b.goalDiff - a.goalDiff || b.wins - a.wins || a.username.localeCompare(b.username, 'tr'))
    .map((r, i) => ({ rank: i + 1, ...r }));

  return { totalPlayers: rows.length, rows: rows.slice(0, 10), allUsers: rows };
}

function emitLeaderboard(target = io) { target.emit('leaderboard_data', buildLeaderboard()); }

function getAuthedUser(socket) {
  const token = socket.data?.authToken;
  if (!token) return null;
  const key = sessionTokens.get(token);
  if (!key || !usersDb[key]) return null;
  return { key, user: usersDb[key] };
}

function removeFromQueue(socketId) {
  const idx = matchQueue.findIndex((item) => item.socketId === socketId);
  if (idx !== -1) matchQueue.splice(idx, 1);
}

function emitQueueStatus(socket, extra = {}) {
  const idx = matchQueue.findIndex((item) => item.socketId === socket.id);
  socket.emit('queue_status', { queued: idx !== -1, position: idx !== -1 ? idx + 1 : 0, queueSize: matchQueue.length, ...extra });
}

function createRoom(code) {
  return { code, players: {}, ready: { p1: false, p2: false }, rematch: { p1: false, p2: false }, score: [0, 0], timeLeft: MATCH_SECONDS, started: false, finished: false, historySaved: false, chatHistory: [] };
}

function broadcastRoom(room) {
  const players = ['p1', 'p2'].filter((side) => room.players[side]).map((side) => ({ side, name: room.players[side].name, ready: Boolean(room.ready[side]) }));
  io.to(room.code).emit('room_state', { code: room.code, players, score: room.score, timeLeft: room.timeLeft, started: room.started, finished: room.finished });
}

function startRoomMatch(room) {
  room.started = true; room.finished = false; room.historySaved = false;
  room.ready = { p1: false, p2: false }; room.rematch = { p1: false, p2: false };
  room.score = [0, 0]; room.timeLeft = MATCH_SECONDS;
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
    u.stats.goalsFor += item.gf; u.stats.goalsAgainst += item.ga;
    u.matches.unshift({ roomCode: room.code, opponent: item.opp, score: `${item.gf} - ${item.ga}`, result: item.res, playedAt: nowIso });
    u.matches = u.matches.slice(0, 30);
  }

  if (updated) {
    saveUsers();
    emitLeaderboard(io);
    for (const s of io.sockets.sockets.values()) {
      const auth = getAuthedUser(s);
      if (auth && (auth.key === p1.accountKey || auth.key === p2.accountKey)) s.emit('profile_data', buildProfile(auth.key));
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

io.on('connection', (socket) => {
  socket.data = { roomCode: null, side: null, authToken: null };
  emitQueueStatus(socket);
  emitLeaderboard(socket);

  socket.on('auth_register', ({ username, password } = {}) => {
    const clean = normalizeUsername(username), pass = String(password || '');
    if (clean.length < 2) return socket.emit('auth_result', { ok: false, message: 'Kullanıcı adı en az 2 karakter olmalı.' });
    if (pass.length < 4) return socket.emit('auth_result', { ok: false, message: 'Şifre en az 4 karakter olmalı.' });
    const key = clean.toLowerCase();
    if (usersDb[key]) return socket.emit('auth_result', { ok: false, message: 'Bu kullanıcı adı zaten kayıtlı.' });
    usersDb[key] = { username: clean, passwordHash: hashPassword(pass), createdAt: new Date().toISOString(), stats: { played: 0, wins: 0, draws: 0, losses: 0, goalsFor: 0, goalsAgainst: 0 }, matches: [] };
    saveUsers(); emitLeaderboard(io);
    const token = crypto.randomBytes(24).toString('hex');
    sessionTokens.set(token, key); socket.data.authToken = token;
    socket.emit('auth_result', { ok: true, token, message: 'Kayıt başarılı.', profile: buildProfile(key) });
  });

  socket.on('auth_login', ({ username, password } = {}) => {
    const key = normalizeUsername(username).toLowerCase(), u = usersDb[key];
    if (!u || !verifyPassword(password, u.passwordHash)) return socket.emit('auth_result', { ok: false, message: 'Kullanıcı adı veya şifre hatalı.' });
    const token = crypto.randomBytes(24).toString('hex');
    sessionTokens.set(token, key); socket.data.authToken = token;
    socket.emit('auth_result', { ok: true, token, message: 'Giriş başarılı.', profile: buildProfile(key) });
  });

  socket.on('auth_resume', ({ token } = {}) => {
    const key = sessionTokens.get(String(token || ''));
    if (!key || !usersDb[key]) return socket.emit('auth_result', { ok: false, silent: true });
    socket.data.authToken = token;
    socket.emit('auth_result', { ok: true, token, silent: true, profile: buildProfile(key) });
  });

  socket.on('auth_logout', () => {
    if (socket.data.authToken) sessionTokens.delete(socket.data.authToken);
    socket.data.authToken = null;
    socket.emit('auth_result', { ok: false, message: 'Çıkış yapıldı.' });
  });

  socket.on('get_profile', () => { const auth = getAuthedUser(socket); socket.emit('profile_data', auth ? buildProfile(auth.key) : null); });
  socket.on('get_leaderboard', () => emitLeaderboard(socket));

  socket.on('queue_join', ({ guestName } = {}) => {
    if (socket.data.roomCode) return;
    const auth = getAuthedUser(socket);
    const name = auth ? auth.user.username : (normalizeUsername(guestName) || 'Misafir');
    removeFromQueue(socket.id);
    matchQueue.push({ socketId: socket.id, name, accountKey: auth ? auth.key : null });
    emitQueueStatus(socket); tryPairMatchmaking();
  });

  socket.on('queue_leave', () => { removeFromQueue(socket.id); emitQueueStatus(socket); });

  socket.on('set_ready', (isReady) => {
    const room = rooms.get(socket.data.roomCode), side = socket.data.side;
    if (!room || !side) return;
    room.ready[side] = Boolean(isReady);
    if (room.players.p1 && room.players.p2 && room.ready.p1 && room.ready.p2) startRoomMatch(room);
    else broadcastRoom(room);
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
  });

  socket.on('leave_room', () => { cleanupRoomMembership(socket); socket.emit('room_left'); });
  socket.on('disconnect', () => { cleanupRoomMembership(socket); });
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
