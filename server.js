const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

app.use(express.static(path.join(__dirname, 'public')));

const DATA_DIR = path.join(__dirname, 'data');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
fs.mkdirSync(DATA_DIR, { recursive: true });

const WORLD = {
  w: 960,
  h: 520,
  groundY: 446,
  goalW: 84,
  goalH: 156,
  ballR: 17,
  playerR: 28,
  tickRate: 60,
  matchSeconds: 60
};

const GOAL_TOP = WORLD.groundY - WORLD.goalH;
const POST_R = 8;
const ROOM_CODE_RE = /^[A-Z0-9_-]{3,16}$/;

const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ADMIN_PASS = process.env.ADMIN_PASS || 'admin19952121';
const ADMIN_SALT = crypto.randomBytes(16).toString('hex');
const ADMIN_PASS_HASH = crypto.scryptSync(ADMIN_PASS, ADMIN_SALT, 64).toString('hex');

const adminTokens = new Set();
const sessionTokens = new Map(); // token -> lowerUsername
const bannedPlayers = new Map();
const rooms = new Map();
const matchQueue = []; // [{ socketId, username, lowerName, ip, joinedAt }]

function loadUsers() {
  try {
    if (!fs.existsSync(USERS_FILE)) return {};
    const parsed = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (_) {
    return {};
  }
}

let usersDb = loadUsers();

function saveUsers() {
  try {
    fs.writeFileSync(USERS_FILE, JSON.stringify(usersDb, null, 2), 'utf8');
  } catch (err) {
    console.error('Kullanıcı verisi kaydedilemedi:', err.message);
  }
}

function normalizeCode(raw) {
  const code = String(raw || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, '')
    .slice(0, 16);
  return ROOM_CODE_RE.test(code) ? code : null;
}

function normalizeName(raw) {
  return String(raw || '').trim().replace(/\s+/g, ' ').slice(0, 16);
}

function getClientIp(socket) {
  const fwd = socket.handshake.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) return fwd.split(',')[0].trim();
  return socket.handshake.address || 'local';
}

function isPlayerBanned(name, ip) {
  const key = normalizeName(name).toLowerCase();
  if (key && bannedPlayers.has(key)) return bannedPlayers.get(key);
  for (const entry of bannedPlayers.values()) {
    if (ip && entry.ip && entry.ip !== 'local' && entry.ip === ip) return entry;
  }
  return null;
}

function hashPassword(password) {
  const plain = String(password || '').trim();
  if (!plain) return null;
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(plain, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  if (!stored) return false;
  const plain = String(password || '').trim();
  const [salt, keyHex] = String(stored).split(':');
  if (!salt || !keyHex) return false;
  const keyBuf = Buffer.from(keyHex, 'hex');
  const testBuf = crypto.scryptSync(plain, salt, 64);
  if (keyBuf.length !== testBuf.length) return false;
  return crypto.timingSafeEqual(keyBuf, testBuf);
}

function verifyAdminCredentials(username, password) {
  const u = String(username || '').trim().toLowerCase();
  const p = String(password || '');
  if (u !== ADMIN_USER.toLowerCase()) return false;
  const storedBuf = Buffer.from(ADMIN_PASS_HASH, 'hex');
  const testBuf = crypto.scryptSync(p, ADMIN_SALT, 64);
  if (storedBuf.length !== testBuf.length) return false;
  return crypto.timingSafeEqual(storedBuf, testBuf);
}

function isAdminSocket(socket) {
  const token = socket.data?.adminToken;
  return Boolean(token && adminTokens.has(token));
}

function getAuthenticatedUser(socket) {
  const token = socket.data?.authToken;
  if (!token) return null;
  const key = sessionTokens.get(token);
  if (!key || !usersDb[key]) return null;
  return { key, user: usersDb[key] };
}

function buildProfilePayload(key) {
  const u = usersDb[key];
  if (!u) return null;
  return {
    username: u.username,
    createdAt: u.createdAt,
    stats: {
      played: u.stats?.played || 0,
      wins: u.stats?.wins || 0,
      draws: u.stats?.draws || 0,
      losses: u.stats?.losses || 0,
      goalsFor: u.stats?.goalsFor || 0,
      goalsAgainst: u.stats?.goalsAgainst || 0,
      points: (u.stats?.wins || 0) * 3 + (u.stats?.draws || 0)
    },
    matches: Array.isArray(u.matches) ? u.matches.slice(0, 20) : []
  };
}

function recordMatchHistoryForRoom(room) {
  if (room.historyRecorded) return;
  room.historyRecorded = true;

  const p1Name = room.names.p1 || 'P1';
  const p2Name = room.names.p2 || 'P2';
  const p1Key = room.accounts?.p1;
  const p2Key = room.accounts?.p2;
  const [s1, s2] = room.score;
  const nowIso = new Date().toISOString();

  const entries = [
    { key: p1Key, side: 'p1', opponent: p2Name, goalsFor: s1, goalsAgainst: s2, result: s1 > s2 ? 'win' : s1 < s2 ? 'loss' : 'draw' },
    { key: p2Key, side: 'p2', opponent: p1Name, goalsFor: s2, goalsAgainst: s1, result: s2 > s1 ? 'win' : s2 < s1 ? 'loss' : 'draw' }
  ];

  for (const e of entries) {
    if (!e.key || !usersDb[e.key]) continue;
    const u = usersDb[e.key];
    u.stats = u.stats || { played: 0, wins: 0, draws: 0, losses: 0, goalsFor: 0, goalsAgainst: 0 };
    u.stats.played += 1;
    if (e.result === 'win') u.stats.wins += 1;
    else if (e.result === 'loss') u.stats.losses += 1;
    else u.stats.draws += 1;
    u.stats.goalsFor += e.goalsFor;
    u.stats.goalsAgainst += e.goalsAgainst;

    u.matches = Array.isArray(u.matches) ? u.matches : [];
    u.matches.unshift({
      id: `${Date.now()}-${e.side}`,
      roomCode: room.code,
      mode: room.isMatchmaking ? 'Rastgele Eşleşme' : 'Özel/Açık Oda',
      opponent: e.opponent,
      score: `${e.goalsFor} - ${e.goalsAgainst}`,
      result: e.result,
      playedAt: nowIso
    });
    if (u.matches.length > 30) u.matches.length = 30;
  }

  if (p1Key || p2Key) {
    saveUsers();
    for (const s of io.sockets.sockets.values()) {
      const auth = getAuthenticatedUser(s);
      if (auth && (auth.key === p1Key || auth.key === p2Key)) {
        s.emit('profile_data', buildProfilePayload(auth.key));
      }
    }
  }
}

function removeFromQueue(socketId) {
  const idx = matchQueue.findIndex((item) => item.socketId === socketId);
  if (idx !== -1) matchQueue.splice(idx, 1);
}

function emitQueueStatus(socket) {
  const pos = matchQueue.findIndex((item) => item.socketId === socket.id);
  socket.emit('queue_status', {
    queued: pos !== -1,
    position: pos !== -1 ? pos + 1 : 0,
    queueSize: matchQueue.length
  });
}

function clampFinite(val, min, max, fallback = 0) {
  if (!Number.isFinite(val)) return fallback;
  return Math.max(min, Math.min(max, val));
}

function createPlayer(side) {
  const isLeft = side === 'p1';
  return {
    side,
    x: isLeft ? 250 : WORLD.w - 250,
    y: WORLD.groundY,
    vx: 0, vy: 0,
    facing: isLeft ? 1 : -1,
    scaleY: 1, kickAnim: 0,
    input: { left: false, right: false, jump: false, kick: false },
    bars: { power: 0, freeze: 0, giant: 0 },
    buffs: { powerArmed: false, frozenUntil: 0, giantUntil: 0 }
  };
}

function createBall() {
  return {
    x: WORLD.w / 2, y: WORLD.groundY - 170,
    vx: 0, vy: 0, r: WORLD.ballR,
    spin: 0, fire: false, lastTouch: null
  };
}

function createRoom(code, options = {}) {
  return {
    code,
    title: String(options.title || `${code} Arena`).trim().slice(0, 28) || `${code} Arena`,
    visibility: options.visibility === 'private' ? 'private' : 'public',
    isMatchmaking: Boolean(options.isMatchmaking),
    passwordHash: hashPassword(options.password),
    matchSeconds: clampFinite(Number(options.matchSeconds), 20, 300, WORLD.matchSeconds),
    players: {},
    accounts: { p1: null, p2: null },
    ready: { p1: false, p2: false },
    rematch: { p1: false, p2: false },
    names: { p1: 'Kurucu', p2: 'Misafir' },
    chatHistory: [],
    matchStarted: false,
    matchOver: false,
    historyRecorded: false,
    goalFreezeUntil: 0,
    ball: createBall(),
    score: [0, 0],
    timeLeft: clampFinite(Number(options.matchSeconds), 20, 300, WORLD.matchSeconds),
    lastTick: Date.now()
  };
}

function getPublicRoomsList() {
  const list = [];
  for (const room of rooms.values()) {
    if (room.visibility !== 'public') continue;
    const players = ['p1', 'p2']
      .filter((side) => room.players[side])
      .map((side) => ({ side, name: room.names[side] }));
    list.push({
      code: room.code,
      title: room.title,
      host: room.names.p1 || players[0]?.name || 'Kurucu',
      players,
      count: players.length,
      maxPlayers: 2,
      locked: Boolean(room.passwordHash),
      matchStarted: room.matchStarted
    });
  }
  return list;
}

function getAdminSnapshot() {
  const roomList = [];
  for (const room of rooms.values()) {
    const players = ['p1', 'p2']
      .filter((side) => room.players[side])
      .map((side) => ({
        side,
        id: room.players[side].id,
        name: room.names[side],
        ip: room.players[side].ip || 'local'
      }));
    roomList.push({
      code: room.code,
      title: room.title,
      visibility: room.visibility,
      locked: Boolean(room.passwordHash),
      matchStarted: room.matchStarted,
      matchSeconds: room.matchSeconds,
      score: room.score,
      players
    });
  }
  return {
    rooms: roomList,
    queueSize: matchQueue.length,
    bans: Array.from(bannedPlayers.entries()).map(([key, v]) => ({
      key,
      name: v.name,
      reason: v.reason || 'Kural ihlali',
      ip: v.ip || 'local',
      bannedAt: v.bannedAt
    }))
  };
}

function emitRoomsList(target = io) {
  target.emit('rooms_list', getPublicRoomsList());
}

function emitAdminSnapshot(target = null) {
  const snap = getAdminSnapshot();
  if (target) { target.emit('admin_snapshot', snap); return; }
  for (const s of io.sockets.sockets.values()) {
    if (isAdminSocket(s)) s.emit('admin_snapshot', snap);
  }
}

function resetPositions(room) {
  if (room.players.p1) {
    const p1 = room.players.p1.state;
    p1.x = 250; p1.y = WORLD.groundY; p1.vx = 0; p1.vy = 0; p1.facing = 1; p1.buffs.powerArmed = false;
  }
  if (room.players.p2) {
    const p2 = room.players.p2.state;
    p2.x = WORLD.w - 250; p2.y = WORLD.groundY; p2.vx = 0; p2.vy = 0; p2.facing = -1; p2.buffs.powerArmed = false;
  }
  room.ball = createBall();
}

function broadcastRoom(room) {
  const slots = ['p1', 'p2']
    .filter((side) => room.players[side])
    .map((side) => ({ side, name: room.names[side], ready: Boolean(room.ready[side]) }));

  io.to(room.code).emit('room_state', {
    code: room.code,
    title: room.title,
    visibility: room.visibility,
    locked: Boolean(room.passwordHash),
    matchSeconds: room.matchSeconds,
    players: slots,
    ready: { ...room.ready },
    rematch: { ...room.rematch },
    matchStarted: room.matchStarted,
    matchOver: room.matchOver,
    score: room.score,
    timeLeft: Math.ceil(room.timeLeft)
  });
}

function removePlayerFromRoom(room, side, reasonText, eventName = 'room_kicked') {
  const entry = room.players[side];
  if (!entry) return;
  const targetSocket = io.sockets.sockets.get(entry.id);
  delete room.players[side];
  room.accounts[side] = null;
  room.ready[side] = false;
  room.rematch[side] = false;
  room.matchStarted = false;
  room.matchOver = false;
  resetPositions(room);

  if (targetSocket) {
    targetSocket.leave(room.code);
    targetSocket.data.code = null;
    targetSocket.data.side = null;
    targetSocket.emit(eventName, { code: room.code, message: reasonText });
  }
}

function tryPairMatchmaking() {
  while (matchQueue.length >= 2) {
    const a = matchQueue.shift();
    const b = matchQueue.shift();
    const sockA = io.sockets.sockets.get(a.socketId);
    const sockB = io.sockets.sockets.get(b.socketId);
    if (!sockA && !sockB) continue;
    if (!sockA) { matchQueue.unshift(b); continue; }
    if (!sockB) { matchQueue.unshift(a); continue; }

    const code = `EQ-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
    const room = createRoom(code, { title: 'Rastgele Eşleşme', visibility: 'private', isMatchmaking: true });
    rooms.set(code, room);

    const authA = getAuthenticatedUser(sockA);
    const authB = getAuthenticatedUser(sockB);

    room.names.p1 = a.username;
    room.names.p2 = b.username;
    room.accounts.p1 = authA ? authA.key : null;
    room.accounts.p2 = authB ? authB.key : null;
    room.players.p1 = { id: sockA.id, ip: a.ip, state: createPlayer('p1') };
    room.players.p2 = { id: sockB.id, ip: b.ip, state: createPlayer('p2') };

    sockA.join(code); sockB.join(code);
    sockA.data.code = code; sockA.data.side = 'p1';
    sockB.data.code = code; sockB.data.side = 'p2';

    sockA.emit('room_joined', { code, title: room.title, side: 'p1', locked: false, isMatchmaking: true, chatHistory: [], world: WORLD });
    sockB.emit('room_joined', { code, title: room.title, side: 'p2', locked: false, isMatchmaking: true, chatHistory: [], world: WORLD });
    sockA.emit('queue_status', { queued: false, matched: true, code, opponent: b.username });
    sockB.emit('queue_status', { queued: false, matched: true, code, opponent: a.username });

    broadcastRoom(room);
    emitAdminSnapshot();
  }
}

function stepPhysics(room, dt, now) {
  const p1 = room.players.p1?.state;
  const p2 = room.players.p2?.state;
  if (!p1 || !p2) return;

  if (!room.matchOver) {
    room.timeLeft = Math.max(0, room.timeLeft - dt);
    if (room.timeLeft <= 0) {
      room.matchOver = true;
      room.matchStarted = false;
      room.rematch = { p1: false, p2: false };
      recordMatchHistoryForRoom(room);
      io.to(room.code).emit('match_over', { score: room.score, rematch: { ...room.rematch } });
      broadcastRoom(room);
      emitRoomsList();
      emitAdminSnapshot();
      return;
    }
  }

  const inGoalPause = now < room.goalFreezeUntil;

  for (const [side, p] of [['p1', p1], ['p2', p2]]) {
    const isFrozen = now < p.buffs.frozenUntil;
    const isGiant = now < p.buffs.giantUntil;
    p.scaleY += ((isGiant ? 1.56 : 1) - p.scaleY) * Math.min(1, dt * 12);
    p.bars.power = Math.min(100, p.bars.power + dt * 9.5);
    p.bars.freeze = Math.min(100, p.bars.freeze + dt * 6.8);
    p.bars.giant = Math.min(100, p.bars.giant + dt * 7.5);
    p.kickAnim = Math.max(0, p.kickAnim - dt * 5);

    if (!inGoalPause && !isFrozen) {
      const moveDir = (p.input.right ? 1 : 0) - (p.input.left ? 1 : 0);
      p.vx = moveDir * 350;
      if (moveDir !== 0) p.facing = moveDir;
      if (p.input.jump && p.y >= WORLD.groundY - 0.5) p.vy = -610;
      if (p.input.kick) p.kickAnim = Math.max(p.kickAnim, 0.85);
    } else p.vx *= 0.82;

    p.vy += 1480 * dt;
    p.x = clampFinite(p.x + p.vx * dt, WORLD.playerR + 8, WORLD.w - WORLD.playerR - 8, side === 'p1' ? 250 : WORLD.w - 250);
    p.y += p.vy * dt;
    if (p.y > WORLD.groundY) { p.y = WORLD.groundY; p.vy = 0; }
  }

  const dxP = p2.x - p1.x;
  const minSep = WORLD.playerR * 1.9;
  if (Math.abs(dxP) < minSep && Math.abs(p2.y - p1.y) < 58) {
    const push = (minSep - Math.abs(dxP)) * 0.5 * (dxP >= 0 ? 1 : -1);
    p1.x -= push; p2.x += push;
  }

  if (inGoalPause) return;

  const b = room.ball;
  b.vy += 980 * dt; b.vx *= 0.994; b.x += b.vx * dt; b.y += b.vy * dt; b.spin += b.vx * dt * 0.04;

  if (b.y - b.r < 12) { b.y = 12 + b.r; b.vy = Math.abs(b.vy) * 0.78; }
  if (b.y + b.r > WORLD.groundY) {
    b.y = WORLD.groundY - b.r; b.vy = -Math.abs(b.vy) * 0.72; b.vx *= 0.88;
    if (Math.abs(b.vy) < 60) b.vy = 0;
  }

  let hitCrossbarThisTick = false;
  for (const post of [{ x: WORLD.goalW, y: GOAL_TOP }, { x: WORLD.w - WORLD.goalW, y: GOAL_TOP }]) {
    const dx = b.x - post.x, dy = b.y - post.y, dist = Math.hypot(dx, dy), minDist = b.r + POST_R;
    if (dist < minDist && dist > 0.0001) {
      const nx = dx / dist, ny = dy / dist;
      b.x = post.x + nx * (minDist + 3);
      b.y = post.y + ny * (minDist + 3);
      const dot = b.vx * nx + b.vy * ny;
      if (dot < 0) {
        b.vx = (b.vx - 2 * dot * nx) * 0.86;
        b.vy = (b.vy - 2 * dot * ny) * 0.86;
        b.fire = false;
        hitCrossbarThisTick = true;
        io.to(room.code).emit('sfx', { type: 'crossbar', x: post.x, y: post.y });
      }
    }
  }

  if (b.x - b.r < 8) { b.x = 8 + b.r; b.vx = Math.abs(b.vx) * 0.55; }
  if (b.x + b.r > WORLD.w - 8) { b.x = WORLD.w - 8 - b.r; b.vx = -Math.abs(b.vx) * 0.55; }

  for (const [side, p] of [['p1', p1], ['p2', p2]]) {
    if (now < p.buffs.frozenUntil) continue;
    const headCenterY = p.y - WORLD.playerR * (0.95 + (p.scaleY - 1) * 0.65);
    const reachBonus = (p.scaleY - 1) * 14;
    const dir = p.facing || (side === 'p1' ? 1 : -1);
    const kickReach = 34 + (p.kickAnim > 0.15 ? 24 : 0);
    const footX = p.x + dir * kickReach;
    const footY = WORLD.groundY - 12 - (p.kickAnim > 0.15 ? 10 : 0);

    let hit = false, nx = 0, ny = 0;
    const dxH = b.x - p.x, dyH = b.y - headCenterY, distH = Math.hypot(dxH, dyH), hitRH = b.r + WORLD.playerR + reachBonus;
    if (distH < hitRH && distH > 0.001) {
      nx = dxH / distH; ny = dyH / distH; b.x = p.x + nx * hitRH; b.y = headCenterY + ny * hitRH; hit = true;
    }

    const dxF = b.x - footX, dyF = b.y - footY, distF = Math.hypot(dxF, dyF), hitRF = b.r + 18;
    if (!hit && (p.input.kick || p.kickAnim > 0.15) && distF < hitRF && distF > 0.001) {
      nx = (dxF / distF) * 0.75 + dir * 0.25; ny = (dyF / distF) * 0.75 - 0.25;
      const len = Math.hypot(nx, ny) || 1; nx /= len; ny /= len;
      b.x = footX + nx * hitRF; b.y = footY + ny * hitRF; hit = true;
    }

    if (hit) {
      const isKick = Boolean(p.input.kick || p.kickAnim > 0.15);
      const isSuper = p.buffs.powerArmed && isKick;
      const mult = isSuper ? 1.92 : isKick ? 1.48 : 1.05;
      const speed = Math.max(430, Math.hypot(p.vx, p.vy) * 1.15 + (isKick ? 340 : 120));
      b.vx = nx * speed * mult + p.vx * 0.35; b.vy = Math.min(-210, ny * speed * mult * 0.94 + p.vy * 0.25);
      if (isSuper) { b.fire = true; p.buffs.powerArmed = false; p.kickAnim = 1; io.to(room.code).emit('sfx', { type: 'super_shot', by: side, x: b.x, y: b.y }); }
      else { b.fire = false; if (isKick) p.kickAnim = Math.max(p.kickAnim, 0.85); io.to(room.code).emit('sfx', { type: 'kick', by: side, x: b.x, y: b.y }); }
      b.lastTouch = side;
    }
  }

  const belowCrossbar = b.y > GOAL_TOP + b.r * 0.75;
  const crossedLeftLine = b.x + b.r < WORLD.goalW - POST_R;
  const crossedRightLine = b.x - b.r > WORLD.w - WORLD.goalW + POST_R;

  if (!hitCrossbarThisTick && belowCrossbar && (crossedLeftLine || crossedRightLine)) {
    const scorer = crossedLeftLine ? 'p2' : 'p1';
    room.score[scorer === 'p1' ? 0 : 1] += 1;
    room.goalFreezeUntil = now + 1800;
    io.to(room.code).emit('goal', { scorer, score: room.score });
    setTimeout(() => {
      if (!rooms.has(room.code)) return;
      resetPositions(room);
      broadcastRoom(room);
    }, 1700);
  }
}

io.on('connection', (socket) => {
  const ip = getClientIp(socket);
  socket.data = { code: null, side: null, authToken: null, adminToken: null, isAdmin: false };
  socket.emit('rooms_list', getPublicRoomsList());
  emitQueueStatus(socket);

  // Kayıt / Giriş / Profil
  socket.on('auth_register', (payload = {}) => {
    const username = normalizeName(payload.username);
    const password = String(payload.password || '');
    if (username.length < 2) { socket.emit('auth_result', { ok: false, message: 'Kullanıcı adı en az 2 karakter olmalı.' }); return; }
    if (password.length < 4) { socket.emit('auth_result', { ok: false, message: 'Şifre en az 4 karakter olmalı.' }); return; }
    const key = username.toLowerCase();
    if (usersDb[key]) { socket.emit('auth_result', { ok: false, message: 'Bu kullanıcı adı zaten kayıtlı.' }); return; }

    usersDb[key] = {
      username,
      passwordHash: hashPassword(password),
      createdAt: new Date().toISOString(),
      stats: { played: 0, wins: 0, draws: 0, losses: 0, goalsFor: 0, goalsAgainst: 0 },
      matches: []
    };
    saveUsers();

    const token = crypto.randomBytes(24).toString('hex');
    sessionTokens.set(token, key);
    socket.data.authToken = token;
    socket.emit('auth_result', { ok: true, token, message: 'Kayıt tamamlandı ve giriş yapıldı.', profile: buildProfilePayload(key) });
  });

  socket.on('auth_login', (payload = {}) => {
    const username = normalizeName(payload.username);
    const password = String(payload.password || '');
    const key = username.toLowerCase();
    const u = usersDb[key];
    if (!u || !verifyPassword(password, u.passwordHash)) {
      socket.emit('auth_result', { ok: false, message: 'Kullanıcı adı veya şifre hatalı.' });
      return;
    }
    const token = crypto.randomBytes(24).toString('hex');
    sessionTokens.set(token, key);
    socket.data.authToken = token;
    socket.emit('auth_result', { ok: true, token, message: 'Giriş başarılı.', profile: buildProfilePayload(key) });
  });

  socket.on('auth_resume', (payload = {}) => {
    const token = String(payload.token || '');
    const key = sessionTokens.get(token);
    if (!key || !usersDb[key]) { socket.emit('auth_result', { ok: false, silent: true }); return; }
    socket.data.authToken = token;
    socket.emit('auth_result', { ok: true, token, silent: true, profile: buildProfilePayload(key) });
  });

  socket.on('auth_logout', () => {
    const token = socket.data.authToken;
    if (token) sessionTokens.delete(token);
    socket.data.authToken = null;
    socket.emit('auth_result', { ok: false, message: 'Çıkış yapıldı.' });
  });

  socket.on('get_profile', () => {
    const auth = getAuthenticatedUser(socket);
    if (!auth) { socket.emit('profile_data', null); return; }
    socket.emit('profile_data', buildProfilePayload(auth.key));
  });

  // Rastgele Online Eşleşme
  socket.on('queue_join', (payload = {}) => {
    const auth = getAuthenticatedUser(socket);
    const playerName = auth ? auth.user.username : (normalizeName(payload.name) || 'Oyuncu');
    const ban = isPlayerBanned(playerName, ip);
    if (ban) { socket.emit('room_error', { message: `Engellendin: ${ban.reason}` }); return; }
    if (socket.data.code) { socket.emit('room_error', { message: 'Önce mevcut odadan ayrıl.' }); return; }

    removeFromQueue(socket.id);
    matchQueue.push({ socketId: socket.id, username: playerName, lowerName: playerName.toLowerCase(), ip, joinedAt: Date.now() });
    emitQueueStatus(socket);
    emitAdminSnapshot();
    tryPairMatchmaking();
  });

  socket.on('queue_leave', () => {
    removeFromQueue(socket.id);
    emitQueueStatus(socket);
    emitAdminSnapshot();
  });

  // Admin
  socket.on('admin_login', (payload = {}) => {
    if (!verifyAdminCredentials(payload.username, payload.password)) {
      socket.emit('admin_auth', { ok: false, message: 'Admin kullanıcı adı veya şifre hatalı.' });
      return;
    }
    const token = crypto.randomBytes(24).toString('hex');
    adminTokens.add(token);
    socket.data.adminToken = token; socket.data.isAdmin = true;
    socket.emit('admin_auth', { ok: true, username: ADMIN_USER, token, message: 'Admin oturumu açıldı.' });
    emitAdminSnapshot(socket);
  });

  socket.on('admin_logout', () => {
    const token = socket.data?.adminToken;
    if (token) adminTokens.delete(token);
    socket.data.adminToken = null; socket.data.isAdmin = false;
    socket.emit('admin_auth', { ok: false, message: 'Admin çıkışı yapıldı.' });
  });

  socket.on('admin_get_snapshot', () => { if (isAdminSocket(socket)) emitAdminSnapshot(socket); });

  socket.on('admin_update_room', (payload = {}) => {
    if (!isAdminSocket(socket)) { socket.emit('admin_error', { message: 'Yetkisiz işlem.' }); return; }
    const code = normalizeCode(payload.code);
    const room = rooms.get(code);
    if (!room) { socket.emit('admin_error', { message: 'Oda bulunamadı.' }); return; }
    if (typeof payload.title === 'string' && payload.title.trim()) room.title = payload.title.trim().slice(0, 28);
    if (payload.visibility === 'public' || payload.visibility === 'private') room.visibility = payload.visibility;
    if (typeof payload.password === 'string') room.passwordHash = payload.password.trim() ? hashPassword(payload.password.trim()) : null;
    if (payload.matchSeconds !== undefined) {
      const sec = clampFinite(Number(payload.matchSeconds), 20, 300, room.matchSeconds);
      room.matchSeconds = sec; if (!room.matchStarted) room.timeLeft = sec;
    }
    if (payload.resetScore) { room.score = [0, 0]; room.historyRecorded = false; resetPositions(room); }
    broadcastRoom(room); emitRoomsList(); emitAdminSnapshot();
    socket.emit('admin_notice', { message: `${code} odası güncellendi.` });
  });

  socket.on('admin_delete_room', (payload = {}) => {
    if (!isAdminSocket(socket)) { socket.emit('admin_error', { message: 'Yetkisiz işlem.' }); return; }
    const code = normalizeCode(typeof payload === 'string' ? payload : payload.code);
    const room = rooms.get(code);
    if (!room) { socket.emit('admin_error', { message: 'Oda bulunamadı.' }); return; }
    const socketsInRoom = io.sockets.adapter.rooms.get(code);
    if (socketsInRoom) {
      for (const socketId of socketsInRoom) {
        const member = io.sockets.sockets.get(socketId);
        if (!member) continue;
        member.leave(code); member.data.code = null; member.data.side = null;
        member.emit('room_closed', { code, message: 'Oda admin tarafından silindi.' });
      }
    }
    rooms.delete(code); emitRoomsList(); emitAdminSnapshot();
    socket.emit('admin_notice', { message: `${code} odası silindi.` });
  });

  socket.on('admin_kick_player', (payload = {}) => {
    if (!isAdminSocket(socket)) { socket.emit('admin_error', { message: 'Yetkisiz işlem.' }); return; }
    const code = normalizeCode(payload.code);
    const side = payload.side === 'p2' ? 'p2' : 'p1';
    const room = rooms.get(code);
    if (!room || !room.players[side]) { socket.emit('admin_error', { message: 'Oyuncu bulunamadı.' }); return; }
    removePlayerFromRoom(room, side, 'Admin tarafından oyundan atıldın.', 'room_kicked');
    if (Object.keys(room.players).length === 0) rooms.delete(code);
    else broadcastRoom(room);
    emitRoomsList(); emitAdminSnapshot();
    socket.emit('admin_notice', { message: `${code} odasından ${side.toUpperCase()} atıldı.` });
  });

  socket.on('admin_ban_player', (payload = {}) => {
    if (!isAdminSocket(socket)) { socket.emit('admin_error', { message: 'Yetkisiz işlem.' }); return; }
    const rawName = normalizeName(payload.name);
    if (!rawName) { socket.emit('admin_error', { message: 'Engellenecek oyuncu adı gerekli.' }); return; }
    let targetIp = payload.ip || 'local';
    const code = normalizeCode(payload.code);
    const side = payload.side === 'p2' ? 'p2' : 'p1';
    if (code && rooms.get(code)?.players?.[side]) targetIp = rooms.get(code).players[side].ip || targetIp;
    bannedPlayers.set(rawName.toLowerCase(), { name: rawName, reason: String(payload.reason || 'Admin engeli').trim().slice(0, 60) || 'Admin engeli', ip: targetIp, bannedAt: new Date().toISOString() });
    for (let i = matchQueue.length - 1; i >= 0; i--) {
      if (matchQueue[i].lowerName === rawName.toLowerCase() || (targetIp !== 'local' && matchQueue[i].ip === targetIp)) matchQueue.splice(i, 1);
    }
    for (const [rCode, room] of rooms.entries()) {
      for (const s of ['p1', 'p2']) {
        const entry = room.players[s];
        if (!entry) continue;
        if (normalizeName(room.names[s]).toLowerCase() === rawName.toLowerCase() || (targetIp !== 'local' && entry.ip === targetIp)) {
          removePlayerFromRoom(room, s, 'Admin tarafından engellendin (BAN).', 'room_banned');
        }
      }
      if (Object.keys(room.players).length === 0) rooms.delete(rCode);
      else broadcastRoom(room);
    }
    emitRoomsList(); emitAdminSnapshot();
    socket.emit('admin_notice', { message: `${rawName} engellendi.` });
  });

  socket.on('admin_unban_player', (payload = {}) => {
    if (!isAdminSocket(socket)) { socket.emit('admin_error', { message: 'Yetkisiz işlem.' }); return; }
    const key = normalizeName(payload.name || payload.key).toLowerCase();
    bannedPlayers.delete(key); emitAdminSnapshot();
    socket.emit('admin_notice', { message: `${key} engeli kaldırıldı.` });
  });

  socket.on('get_rooms', () => socket.emit('rooms_list', getPublicRoomsList()));

  socket.on('create_room', (payload = {}) => {
    removeFromQueue(socket.id);
    const auth = getAuthenticatedUser(socket);
    const playerName = auth ? auth.user.username : (normalizeName(payload.name) || 'Kurucu');
    const ban = isPlayerBanned(playerName, ip);
    if (ban) { socket.emit('room_error', { message: `Engellendin: ${ban.reason}` }); return; }
    const code = normalizeCode(payload.code) || `ODA-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
    const visibility = payload.visibility === 'private' ? 'private' : 'public';
    const password = String(payload.password || '').trim();
    let room = rooms.get(code);
    if (room) {
      if (Object.keys(room.players).length >= 2) { socket.emit('room_error', { message: 'Bu oda şu an dolu (2/2).' }); return; }
      if (!verifyPassword(password, room.passwordHash)) { socket.emit('room_error', { message: 'Oda şifresi hatalı.' }); return; }
    } else {
      room = createRoom(code, { title: payload.title, visibility, password, matchSeconds: payload.matchSeconds });
      rooms.set(code, room);
    }
    const side = room.players.p1 ? 'p2' : 'p1';
    room.names[side] = playerName; room.accounts[side] = auth ? auth.key : null;
    room.ready[side] = false; room.rematch[side] = false;
    room.players[side] = { id: socket.id, ip, state: createPlayer(side) };
    socket.join(code); socket.data.code = code; socket.data.side = side;
    socket.emit('room_joined', { code, title: room.title, side, visibility: room.visibility, locked: Boolean(room.passwordHash), chatHistory: room.chatHistory.slice(-10), world: WORLD });
    broadcastRoom(room); emitRoomsList(); emitAdminSnapshot();
  });

  socket.on('join_room', (payload = {}) => {
    removeFromQueue(socket.id);
    const auth = getAuthenticatedUser(socket);
    const playerName = auth ? auth.user.username : (normalizeName(payload.name) || 'Misafir');
    const ban = isPlayerBanned(playerName, ip);
    if (ban) { socket.emit('room_error', { message: `Engellendin: ${ban.reason}` }); return; }
    const code = normalizeCode(typeof payload === 'string' ? payload : payload.code);
    if (!code) { socket.emit('room_error', { message: 'Geçerli bir oda kodu gir (3-12 karakter).' }); return; }
    const room = rooms.get(code);
    if (!room) { socket.emit('room_error', { message: 'Oda bulunamadı.' }); return; }
    if (Object.keys(room.players).length >= 2) { socket.emit('room_error', { message: 'Oda dolu (2/2).' }); return; }
    if (!verifyPassword(payload.password, room.passwordHash)) { socket.emit('room_error', { message: room.passwordHash ? 'Şifre yanlış veya eksik.' : 'Oda şifresi hatalı.' }); return; }
    const side = room.players.p1 ? 'p2' : 'p1';
    room.names[side] = playerName; room.accounts[side] = auth ? auth.key : null;
    room.ready[side] = false; room.rematch[side] = false;
    room.players[side] = { id: socket.id, ip, state: createPlayer(side) };
    socket.join(code); socket.data.code = code; socket.data.side = side;
    socket.emit('room_joined', { code, title: room.title, side, visibility: room.visibility, locked: Boolean(room.passwordHash), chatHistory: room.chatHistory.slice(-10), world: WORLD });
    broadcastRoom(room); emitRoomsList(); emitAdminSnapshot();
  });

  socket.on('set_ready', (isReady) => {
    const { code, side } = socket.data || {};
    const room = rooms.get(code);
    if (!room || !room.players[side]) return;
    room.ready[side] = Boolean(isReady);
    if (room.players.p1 && room.players.p2 && room.ready.p1 && room.ready.p2) {
      room.rematch = { p1: false, p2: false }; room.score = [0, 0]; room.timeLeft = room.matchSeconds;
      room.matchOver = false; room.historyRecorded = false; room.matchStarted = true; room.goalFreezeUntil = 0;
      resetPositions(room);
      io.to(code).emit('match_start', { timeLeft: room.matchSeconds });
    }
    broadcastRoom(room); emitRoomsList(); emitAdminSnapshot();
  });

  socket.on('request_rematch', () => {
    const { code, side } = socket.data || {};
    const room = rooms.get(code);
    if (!room || !room.matchOver || !room.players[side]) return;
    room.rematch[side] = true;
    io.to(code).emit('rematch_state', { rematch: { ...room.rematch } });
    if (room.players.p1 && room.players.p2 && room.rematch.p1 && room.rematch.p2) {
      room.rematch = { p1: false, p2: false }; room.ready = { p1: true, p2: true };
      room.score = [0, 0]; room.timeLeft = room.matchSeconds; room.matchOver = false; room.historyRecorded = false; room.matchStarted = true; room.goalFreezeUntil = 0;
      resetPositions(room);
      io.to(code).emit('match_start', { timeLeft: room.matchSeconds });
      broadcastRoom(room); emitRoomsList();
    }
  });

  socket.on('chat_message', (rawText) => {
    const { code, side } = socket.data || {};
    const room = rooms.get(code);
    if (!room || !side) return;
    const text = String(rawText || '').trim().replace(/\s+/g, ' ').slice(0, 140);
    if (!text) return;
    const msg = { id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, side, name: room.names[side] || side.toUpperCase(), text, ts: Date.now() };
    room.chatHistory.push(msg);
    if (room.chatHistory.length > 20) room.chatHistory.shift();
    io.to(code).emit('chat_message', msg);
  });

  socket.on('kick_guest', () => {
    const { code, side } = socket.data || {};
    const room = rooms.get(code);
    if (!room || side !== 'p1' || !room.players.p2) return;
    removePlayerFromRoom(room, 'p2', 'Oda kurucusu seni odadan çıkardı.', 'room_kicked');
    io.to(code).emit('guest_kicked', { side: 'p2' });
    broadcastRoom(room); emitRoomsList(); emitAdminSnapshot();
  });

  socket.on('close_room', () => {
    const { code, side } = socket.data || {};
    const room = rooms.get(code);
    if (!room || side !== 'p1') return;
    const socketsInRoom = io.sockets.adapter.rooms.get(code);
    if (socketsInRoom) {
      for (const socketId of socketsInRoom) {
        const member = io.sockets.sockets.get(socketId);
        if (!member) continue;
        member.leave(code); member.data.code = null; member.data.side = null;
        member.emit('room_closed', { code, message: 'Oda kurucusu odayı kapattı.' });
      }
    }
    rooms.delete(code); emitRoomsList(); emitAdminSnapshot();
  });

  socket.on('input', (input = {}) => {
    const { code, side } = socket.data || {};
    const entry = rooms.get(code)?.players?.[side];
    if (!entry) return;
    entry.state.input = { left: Boolean(input.left), right: Boolean(input.right), jump: Boolean(input.jump), kick: Boolean(input.kick) };
  });

  socket.on('use_ability', (ability) => {
    const { code, side } = socket.data || {};
    const room = rooms.get(code);
    const p = room?.players?.[side]?.state;
    if (!p) return;
    const now = Date.now();
    if (ability === 'power' && p.bars.power >= 100) { p.bars.power = 0; p.buffs.powerArmed = true; io.to(code).emit('ability_triggered', { by: side, ability }); }
    else if (ability === 'freeze' && p.bars.freeze >= 100) {
      const opp = room.players[side === 'p1' ? 'p2' : 'p1']?.state;
      if (opp) { p.bars.freeze = 0; opp.buffs.frozenUntil = now + 3500; io.to(code).emit('ability_triggered', { by: side, ability }); }
    } else if (ability === 'giant' && p.bars.giant >= 100) { p.bars.giant = 0; p.buffs.giantUntil = now + 6500; io.to(code).emit('ability_triggered', { by: side, ability }); }
  });

  function cleanupSocket(reason) {
    removeFromQueue(socket.id);
    const { code, side, adminToken } = socket.data || {};
    if (reason === 'disconnect' && adminToken) adminTokens.delete(adminToken);
    const room = rooms.get(code);
    if (!room || !side) return;
    if (reason === 'leave') socket.leave(code);
    delete room.players[side]; room.accounts[side] = null; room.ready[side] = false; room.rematch[side] = false; room.matchStarted = false;
    socket.data.code = null; socket.data.side = null;
    if (Object.keys(room.players).length === 0) rooms.delete(code);
    else { io.to(code).emit('opponent_left', { side }); broadcastRoom(room); }
    emitRoomsList(); emitAdminSnapshot();
  }

  socket.on('leave_room', () => cleanupSocket('leave'));
  socket.on('disconnect', () => cleanupSocket('disconnect'));
});

setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values()) {
    const dt = Math.min((now - room.lastTick) / 1000, 0.05);
    room.lastTick = now;
    if (!room.matchStarted || !room.players.p1 || !room.players.p2) continue;
    stepPhysics(room, dt, now);
    io.to(room.code).emit('state', { now, score: room.score, timeLeft: Math.ceil(room.timeLeft), ball: room.ball, players: { p1: room.players.p1.state, p2: room.players.p2.state } });
  }
}, 1000 / WORLD.tickRate);

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Kafa Topu Online aktif: http://localhost:${PORT}`));