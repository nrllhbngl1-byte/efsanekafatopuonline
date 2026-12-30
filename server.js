const DATA_DIR = path.join(__dirname, 'data');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const AUDIT_FILE = path.join(DATA_DIR, 'admin_audit.json');
const IP_BAN_FILE = path.join(DATA_DIR, 'ip_bans.json');

fs.mkdirSync(PUBLIC_DIR, { recursive: true });
fs.mkdirSync(DATA_DIR, { recursive: true });

app.use(express.json({ limit: '64kb' }));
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
const MAX_AUDIT_ENTRIES = 500;

const rooms = new Map();
const matchQueue = [];
const sessionTokens = new Map(); // token -> { key, createdAt, lastSeenAt, socketId, ip }
const registerLocks = new Set();

function loadJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return raw ?? fallback;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed ?? fallback;
  } catch (_) {
    return fallback;
  }
}

function saveJsonSafe(filePath, data) {
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
  try {
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
  } catch (err) {
    console.error(`Dosya yazılamadı (${filePath}):`, err.message);
  }
}

let usersDb = loadJsonSafe(USERS_FILE, {});
if (!usersDb || typeof usersDb !== 'object') usersDb = {};

let auditLogs = loadJsonSafe(AUDIT_FILE, []);
if (!Array.isArray(auditLogs)) auditLogs = [];

const sessionTokens = new Map(); // token -> { key, createdAt, lastSeenAt, socketId, ip }
const registerLocks = new Set();
let ipBansDb = loadJsonSafe(IP_BAN_FILE, {});
if (!ipBansDb || typeof ipBansDb !== 'object') ipBansDb = {};

function saveUsers() { saveJsonSafe(USERS_FILE, usersDb); }
function saveAudit() { saveJsonSafe(AUDIT_FILE, auditLogs); }
function saveIpBans() { saveJsonSafe(IP_BAN_FILE, ipBansDb); }

function normalizeUsername(raw) {
  return String(raw || '').trim().replace(/\s+/g, ' ').slice(0, 16);
@@ -64,17 +92,43 @@ function hasAnyAdmin() {
  return Object.values(usersDb).some((u) => u && u.role === 'admin');
}

function getClientIpFromHeaders(headers = {}, remoteAddress = '') {
  const fwd = headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) return fwd.split(',')[0].trim();
  return String(remoteAddress || 'unknown').replace(/^::ffff:/, '');
}

function getActiveBan(user) {
  if (!user || !user.ban) return null;
  if (user.ban.permanent) {
    return { permanent: true, until: null, reason: user.ban.reason || 'Kalıcı engellendi.' };
    return { permanent: true, until: null, reason: user.ban.reason || 'Kalıcı banlandı.' };
  }
  const until = Number(user.ban.until || 0);
  if (!until || Date.now() >= until) {
    delete user.ban;
    return null;
  }
  return { permanent: false, until, reason: user.ban.reason || 'Süreli engellendi.' };
  return { permanent: false, until, reason: user.ban.reason || 'Süreli banlandı.' };
}

function getActiveIpBan(ip) {
  if (!ip || !ipBansDb[ip]) return null;
  const b = ipBansDb[ip];
  if (b.permanent) return { permanent: true, until: null, reason: b.reason || 'IP banlandı.' };
  const until = Number(b.until || 0);
  if (!until || Date.now() >= until) {
    delete ipBansDb[ip];
    return null;
  }
  return { permanent: false, until, reason: b.reason || 'Süreli IP ban.' };
}

function formatBanMessage(ban, prefix = 'Hesabın') {
  if (!ban) return '';
  const reason = ban.reason ? ` Sebep: ${ban.reason}` : '';
  if (ban.permanent) return `${prefix} kalıcı olarak engellendi.${reason}`;
  const mins = Math.max(1, Math.ceil((ban.until - Date.now()) / 60000));
  return `${prefix} engellendi (${mins} dk kaldı, bitiş: ${new Date(ban.until).toLocaleString('tr-TR')}).${reason}`;
}

function appendAudit(action, actorKey, target, details = {}) {
@@ -84,18 +138,12 @@ function appendAudit(action, actorKey, target, details = {}) {
    timestamp: new Date().toISOString(),
    action,
    actor,
    actorKey,
    target,
    actorKey: actorKey || null,
    target: target || null,
    details
  });
  auditLogs = auditLogs.slice(0, 400);
  saveJsonSafe(AUDIT_FILE, auditLogs);
}

function getClientIp(req) {
  const fwd = req.headers?.['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) return fwd.split(',')[0].trim();
  return req.socket?.remoteAddress || 'unknown';
  auditLogs = auditLogs.slice(0, MAX_AUDIT_ENTRIES);
  saveAudit();
}

function buildProfile(key) {
@@ -107,22 +155,60 @@ function buildProfile(key) {
    username: u.username,
    role: u.role === 'admin' ? 'admin' : 'user',
    createdAt: u.createdAt,
    stats: { ...s, points: s.wins * 3 + s.draws }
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
  const sess = sessionTokens.get(token);
  if (!sess || !usersDb[sess.key]) return null;
  return { key: sess.key, user: usersDb[sess.key], sess, token };
}

function isAdminSocket(socket) {
  const auth = getAuthedUser(socket);
  return auth && auth.user.role === 'admin' ? auth : null;
}

function requireAuth(req, res, next) {
  const authHeader = String(req.headers.authorization || '');
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const sess = sessionTokens.get(token);
  if (!sess || !usersDb[sess.key]) {
    return res.status(401).json({ ok: false, message: 'Oturum geçersiz veya süresi dolmuş.' });
    return res.status(401).json({ ok: false, message: 'Oturum geçersiz.' });
  }
  const ban = getActiveBan(usersDb[sess.key]);
  if (ban) {
    sessionTokens.delete(token);
    saveJsonSafe(USERS_FILE, usersDb);
    return res.status(403).json({ ok: false, message: 'Hesabınız engellenmiş.' });
    saveUsers();
    return res.status(403).json({ ok: false, message: formatBanMessage(ban) });
  }
  sess.lastSeenAt = Date.now();
  req.token = token;
@@ -133,27 +219,148 @@ function requireAuth(req, res, next) {

function requireAdmin(req, res, next) {
  if (req.authUser?.role !== 'admin') {
    return res.status(403).json({ ok: false, message: 'Bu alan yalnızca admin kullanıcı içindir.' });
    return res.status(403).json({ ok: false, message: 'Admin yetkisi gerekli.' });
  }
  next();
}

function buildAdminPayload() {
  const now = Date.now();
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

function buildAdminSnapshot() {
  const activeSocketIds = new Set(io.sockets.sockets.keys());
  const activeSessions = [];
  for (const [token, s] of sessionTokens.entries()) {
    const u = usersDb[s.key];
    if (!u) continue;
    activeSessions.push({
      tokenPreview: `${token.slice(0, 6)}...${token.slice(-4)}`,
      token,
      tokenPreview: `${token.slice(0, 6)}...${token.slice(-4)}`,
      key: s.key,
      username: u.username,
      role: u.role === 'admin' ? 'admin' : 'user',
      ip: s.ip,
      createdAt: s.createdAt,
      lastSeenAt: s.lastSeenAt,
      socketConnected: Boolean(s.socketId && io.sockets.sockets.get(s.socketId))
      socketConnected: Boolean(s.socketId && activeSocketIds.has(s.socketId))
    });
  }

@@ -165,247 +372,536 @@ function buildAdminPayload() {
      key,
      username: u.username,
      role: u.role === 'admin' ? 'admin' : 'user',
      banned: ban,
      online: onlineKeys.has(key),
      ban,
      createdAt: u.createdAt,
      stats: { ...st, points: st.wins * 3 + st.draws }
      stats: { ...st, points: (st.wins || 0) * 3 + (st.draws || 0) }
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

  const ipBans = Object.entries(ipBansDb)
    .map(([ip, b]) => ({ ip, active: getActiveIpBan(ip), ...b }))
    .filter((x) => Boolean(x.active));

  return {
    metrics: {
      activeSessions: activeSessions.length,
      connectedSockets: io.sockets.sockets.size,
      totalUsers: users.length,
      bannedUsers: users.filter((u) => Boolean(u.banned)).length,
      adminCount: users.filter((u) => u.role === 'admin').length
    },
    liveUsers: io.sockets.sockets.size,
    instantUsers: io.sockets.sockets.size,
    activeSessionsCount: activeSessions.length,
    queueSize: matchQueue.length,
    roomCount: rooms.size,
    registeredCount: users.length,
    bannedUsersCount: users.filter((u) => Boolean(u.ban)).length,
    activeSessions,
    rooms: roomList,
    queue: matchQueue.map((q, i) => ({ position: i + 1, ...q })),
    users,
    ipBans,
    auditLogs: auditLogs.slice(0, 60)
  };
}

function emitAdminLive() {
  const payload = buildAdminPayload();
  for (const sock of io.sockets.sockets.values()) {
    if (sock.data?.role === 'admin') {
      sock.emit('admin_live_update', payload);
    }
function emitAdminSnapshot(target = null) {
  const snap = buildAdminSnapshot();
  if (target) {
    target.emit('admin_snapshot', snap);
    return;
  }
  for (const s of io.sockets.sockets.values()) {
    if (isAdminSocket(s)) s.emit('admin_snapshot', snap);
  }
}

// --- AUTH API ---
app.post('/api/auth/register', (req, res) => {
  const clean = normalizeUsername(req.body?.username);
  const password = String(req.body?.password || '');
  if (clean.length < 2) return res.status(400).json({ ok: false, message: 'Kullanıcı adı en az 2 karakter olmalı.' });
  if (password.length < 4) return res.status(400).json({ ok: false, message: 'Şifre en az 4 karakter olmalı.' });

  const key = clean.toLowerCase();
  if (registerLocks.has(key)) return res.status(409).json({ ok: false, message: 'Kayıt işlemi sürüyor.' });
  if (usersDb[key]) return res.status(409).json({ ok: false, message: 'Bu kullanıcı adı zaten kayıtlı.' });

  registerLocks.add(key);
  try {
    const isFirstAdmin = Object.keys(usersDb).length === 0 || !hasAnyAdmin();
    usersDb[key] = {
      username: clean,
      role: isFirstAdmin ? 'admin' : 'user',
      passwordHash: hashPassword(password),
      createdAt: new Date().toISOString(),
      stats: { played: 0, wins: 0, draws: 0, losses: 0, goalsFor: 0, goalsAgainst: 0 }
    };
    saveJsonSafe(USERS_FILE, usersDb);
    if (isFirstAdmin) appendAudit('first_user_admin', key, key, { username: clean });

    const token = crypto.randomBytes(24).toString('hex');
    sessionTokens.set(token, { key, createdAt: Date.now(), lastSeenAt: Date.now(), socketId: null, ip: getClientIp(req) });
    emitAdminLive();
    return res.json({
      ok: true,
      token,
      profile: buildProfile(key),
      message: isFirstAdmin ? 'İlk kayıt! Admin yetkisi tanımlandı.' : 'Kayıt başarılı.'
    });
  } finally {
    registerLocks.delete(key);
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
});
  emitAdminSnapshot();
}

app.post('/api/auth/login', (req, res) => {
  const key = normalizeUsername(req.body?.username).toLowerCase();
  const password = String(req.body?.password || '');
  const u = usersDb[key];
  if (!u || !verifyPassword(password, u.passwordHash)) {
    return res.status(401).json({ ok: false, message: 'Kullanıcı adı veya şifre hatalı.' });
  }
  const ban = getActiveBan(u);
  if (ban) {
    saveJsonSafe(USERS_FILE, usersDb);
    return res.status(403).json({
      ok: false,
      message: ban.permanent
        ? `Hesabınız kalıcı engellendi. Sebep: ${ban.reason}`
        : `Hesabınız ${new Date(ban.until).toLocaleString('tr-TR')} tarihine kadar engellendi.`
    });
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

  const token = crypto.randomBytes(24).toString('hex');
  sessionTokens.set(token, { key, createdAt: Date.now(), lastSeenAt: Date.now(), socketId: null, ip: getClientIp(req) });
  emitAdminLive();
  return res.json({ ok: true, token, profile: buildProfile(key) });
// --- REST ADMIN ENDPOINTS ---
app.get('/api/admin/overview', requireAuth, requireAdmin, (req, res) => {
  res.json({ ok: true, ...buildAdminSnapshot() });
});

app.get('/api/auth/me', requireAuth, (req, res) => {
  return res.json({ ok: true, profile: buildProfile(req.authKey) });
app.get('/api/admin/audit/export', requireAuth, requireAdmin, (req, res) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="admin_audit.json"');
  res.send(JSON.stringify(auditLogs, null, 2));
});

app.post('/api/auth/logout', requireAuth, (req, res) => {
  sessionTokens.delete(req.token);
  emitAdminLive();
  return res.json({ ok: true });
});
// --- SOCKET.IO ---
io.on('connection', (socket) => {
  const ip = getClientIpFromHeaders(socket.handshake?.headers, socket.handshake?.address);
  socket.data = { roomCode: null, side: null, authToken: null, ip };

// --- ADMIN API ---
app.get('/api/admin/overview', requireAuth, requireAdmin, (req, res) => {
  return res.json({ ok: true, ...buildAdminPayload() });
});
  const ipBan = getActiveIpBan(ip);
  if (ipBan) {
    socket.emit('auth_result', { ok: false, message: formatBanMessage(ipBan, 'Bu IP adresi') });
  }

app.patch('/api/admin/users/:key', requireAuth, requireAdmin, (req, res) => {
  const targetKey = String(req.params.key || '').trim().toLowerCase();
  const target = usersDb[targetKey];
  if (!target) return res.status(404).json({ ok: false, message: 'Kullanıcı bulunamadı.' });
  emitQueueStatus(socket);
  emitLeaderboard(socket);
  emitAdminSnapshot();

  const cleanName = normalizeUsername(req.body?.username);
  if (cleanName.length >= 2) target.username = cleanName;
  socket.on('auth_register', ({ username, password } = {}) => {
    const activeIpBan = getActiveIpBan(ip);
    if (activeIpBan) {
      return socket.emit('auth_result', { ok: false, message: formatBanMessage(activeIpBan, 'Bu IP adresi') });
    }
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
      if (isFirstAdmin) appendAudit('first_user_admin', key, key, { username: clean, ip });
      emitLeaderboard(io);
      const token = crypto.randomBytes(24).toString('hex');
      sessionTokens.set(token, { key, createdAt: Date.now(), lastSeenAt: Date.now(), socketId: socket.id, ip });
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

  if (req.body?.role === 'admin' || req.body?.role === 'user') {
    if (targetKey === req.authKey && req.body.role !== 'admin') {
      return res.status(400).json({ ok: false, message: 'Kendi admin rolünüzü kaldıramazsınız.' });
  socket.on('auth_login', ({ username, password } = {}) => {
    const activeIpBan = getActiveIpBan(ip);
    if (activeIpBan) {
      return socket.emit('auth_result', { ok: false, message: formatBanMessage(activeIpBan, 'Bu IP adresi') });
    }
    target.role = req.body.role;
  }
    const key = normalizeUsername(username).toLowerCase(), u = usersDb[key];
    if (!u || !verifyPassword(password, u.passwordHash)) {
      return socket.emit('auth_result', { ok: false, message: 'Kullanıcı adı veya şifre hatalı.' });
    }
    const ban = getActiveBan(u);
    if (ban) {
      saveUsers();
      return socket.emit('auth_result', { ok: false, message: formatBanMessage(ban) });
    }
    const token = crypto.randomBytes(24).toString('hex');
    sessionTokens.set(token, { key, createdAt: Date.now(), lastSeenAt: Date.now(), socketId: socket.id, ip });
    socket.data.authToken = token;
    socket.emit('auth_result', { ok: true, token, message: 'Giriş başarılı.', profile: buildProfile(key) });
    emitAdminSnapshot();
  });

  if (req.body?.stats && typeof req.body.stats === 'object') {
    const s = req.body.stats;
    target.stats = {
      played: Math.max(0, Number.parseInt(s.played, 10) || 0),
      wins: Math.max(0, Number.parseInt(s.wins, 10) || 0),
      draws: Math.max(0, Number.parseInt(s.draws, 10) || 0),
      losses: Math.max(0, Number.parseInt(s.losses, 10) || 0),
      goalsFor: Math.max(0, Number.parseInt(s.goalsFor, 10) || 0),
      goalsAgainst: Math.max(0, Number.parseInt(s.goalsAgainst, 10) || 0)
    };
  }
  socket.on('auth_resume', ({ token } = {}) => {
    const tok = String(token || '');
    const sess = sessionTokens.get(tok);
    if (!sess || !usersDb[sess.key]) return socket.emit('auth_result', { ok: false, silent: true });
    const ban = getActiveBan(usersDb[sess.key]);
    if (ban) {
      sessionTokens.delete(tok);
      saveUsers();
      return socket.emit('auth_result', { ok: false, silent: false, message: formatBanMessage(ban) });
    }
    sess.socketId = socket.id;
    sess.lastSeenAt = Date.now();
    socket.data.authToken = tok;
    socket.emit('auth_result', { ok: true, token: tok, silent: true, profile: buildProfile(sess.key) });
    emitAdminSnapshot();
  });

  saveJsonSafe(USERS_FILE, usersDb);
  appendAudit('update_user', req.authKey, targetKey, { username: target.username, role: target.role });
  emitAdminLive();
  return res.json({ ok: true, user: buildProfile(targetKey) });
});
  socket.on('auth_logout', () => {
    if (socket.data.authToken) sessionTokens.delete(socket.data.authToken);
    socket.data.authToken = null;
    socket.emit('auth_result', { ok: false, message: 'Çıkış yapıldı.' });
    emitAdminSnapshot();
  });

app.post('/api/admin/users/:key/ban', requireAuth, requireAdmin, (req, res) => {
  const targetKey = String(req.params.key || '').trim().toLowerCase();
  const target = usersDb[targetKey];
  if (!target) return res.status(404).json({ ok: false, message: 'Kullanıcı bulunamadı.' });
  if (targetKey === req.authKey) return res.status(400).json({ ok: false, message: 'Kendi hesabınızı engelleyemezsiniz.' });

  const presets = { '15m': 9e5, '1h': 36e5, '24h': 864e5, '7d': 6048e5 };
  const dur = String(req.body?.duration || 'permanent');
  const permanent = dur === 'permanent' || !presets[dur];
  target.ban = {
    permanent,
    until: permanent ? null : Date.now() + presets[dur],
    reason: String(req.body?.reason || '').trim().slice(0, 120) || (permanent ? 'Kalıcı engel' : 'Süreli engel'),
    bannedAt: new Date().toISOString()
  };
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
    matchQueue.push({ socketId: socket.id, name, accountKey: auth ? auth.key : null, ip });
    emitQueueStatus(socket);
    tryPairMatchmaking();
    emitAdminSnapshot();
  });

  for (const [tok, sess] of sessionTokens.entries()) {
    if (sess.key === targetKey) {
      const sock = sess.socketId ? io.sockets.sockets.get(sess.socketId) : null;
      if (sock) sock.emit('force_logout', { message: 'Hesabınız engellendi.' });
      sessionTokens.delete(tok);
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
  socket.on('disconnect', () => {
    cleanupRoomMembership(socket);
    for (const sess of sessionTokens.values()) {
      if (sess.socketId === socket.id) sess.socketId = null;
    }
  }
    emitAdminSnapshot();
  });

  saveJsonSafe(USERS_FILE, usersDb);
  appendAudit('ban_user', req.authKey, targetKey, { permanent, reason: target.ban.reason });
  emitAdminLive();
  return res.json({ ok: true });
});
  // --- ADMIN OLAYLARI ---
  socket.on('admin_get_snapshot', () => {
    if (!isAdminSocket(socket)) return socket.emit('admin_error', { message: 'Admin yetkisi gerekli.' });
    emitAdminSnapshot(socket);
  });

app.post('/api/admin/users/:key/unban', requireAuth, requireAdmin, (req, res) => {
  const targetKey = String(req.params.key || '').trim().toLowerCase();
  const target = usersDb[targetKey];
  if (!target) return res.status(404).json({ ok: false, message: 'Kullanıcı bulunamadı.' });
  socket.on('admin_set_score', ({ code, p1, p2 } = {}) => {
    const auth = isAdminSocket(socket);
    if (!auth) return socket.emit('admin_error', { message: 'Admin yetkisi gerekli.' });
    const room = rooms.get(String(code || '').trim());
    if (!room) return socket.emit('admin_error', { message: 'Oda bulunamadı.' });
    const prev = [...room.score];
    room.score = [
      Math.max(0, Math.min(99, Number.parseInt(p1, 10) || 0)),
      Math.max(0, Math.min(99, Number.parseInt(p2, 10) || 0))
    ];
    appendAudit('set_score', auth.key, room.code, { from: prev, to: [...room.score] });
    io.to(room.code).emit('goal_sync', { score: room.score, scorer: 'admin' });
    broadcastRoom(room);
    emitAdminSnapshot();
  });

  delete target.ban;
  saveJsonSafe(USERS_FILE, usersDb);
  appendAudit('unban_user', req.authKey, targetKey, { username: target.username });
  emitAdminLive();
  return res.json({ ok: true });
});
  socket.on('admin_end_match', ({ code } = {}) => {
    const auth = isAdminSocket(socket);
    if (!auth) return socket.emit('admin_error', { message: 'Admin yetkisi gerekli.' });
    const room = rooms.get(String(code || '').trim());
    if (!room) return socket.emit('admin_error', { message: 'Oda bulunamadı.' });
    const players = ['p1', 'p2'].map((s) => room.players[s]?.name).filter(Boolean);
    room.started = false; room.finished = true; room.timeLeft = 0;
    saveMatchResult(room);
    appendAudit('end_match', auth.key, room.code, { score: [...room.score], players });
    io.to(room.code).emit('match_over', { score: room.score });
    broadcastRoom(room);
    emitAdminSnapshot();
  });

app.delete('/api/admin/users/:key', requireAuth, requireAdmin, (req, res) => {
  const targetKey = String(req.params.key || '').trim().toLowerCase();
  const target = usersDb[targetKey];
  if (!target) return res.status(404).json({ ok: false, message: 'Kullanıcı bulunamadı.' });
  if (targetKey === req.authKey) return res.status(400).json({ ok: false, message: 'Kendi hesabınızı silemezsiniz.' });

  const deletedName = target.username;
  for (const [tok, sess] of sessionTokens.entries()) {
    if (sess.key === targetKey) {
      const sock = sess.socketId ? io.sockets.sockets.get(sess.socketId) : null;
      if (sock) sock.emit('force_logout', { message: 'Hesabınız silindi.' });
      sessionTokens.delete(tok);
  socket.on('admin_close_room', ({ code } = {}) => {
    const auth = isAdminSocket(socket);
    if (!auth) return socket.emit('admin_error', { message: 'Admin yetkisi gerekli.' });
    const roomCode = String(code || '').trim();
    const room = rooms.get(roomCode);
    if (!room) return socket.emit('admin_error', { message: 'Oda bulunamadı.' });
    const players = ['p1', 'p2'].map((s) => room.players[s]?.name).filter(Boolean);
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
  }
  delete usersDb[targetKey];
  saveJsonSafe(USERS_FILE, usersDb);
  appendAudit('delete_user', req.authKey, targetKey, { username: deletedName });
  emitAdminLive();
  return res.json({ ok: true });
});
    rooms.delete(roomCode);
    appendAudit('close_room', auth.key, roomCode, { score: [...room.score], players });
    emitAdminSnapshot();
  });

app.post('/api/admin/sessions/revoke', requireAuth, requireAdmin, (req, res) => {
  const token = String(req.body?.token || '').trim();
  const sess = sessionTokens.get(token);
  if (!sess) return res.status(404).json({ ok: false, message: 'Oturum bulunamadı.' });
  if (token === req.token) return res.status(400).json({ ok: false, message: 'Kendi aktif oturumunuzu sonlandıramazsınız.' });

  const sock = sess.socketId ? io.sockets.sockets.get(sess.socketId) : null;
  if (sock) sock.emit('force_logout', { message: 'Oturumunuz admin tarafından kapatıldı.' });
  sessionTokens.delete(token);
  appendAudit('revoke_session', req.authKey, sess.key, {});
  emitAdminLive();
  return res.json({ ok: true });
});
  socket.on('admin_kick_player', ({ socketId, targetKey } = {}) => {
    const auth = isAdminSocket(socket);
    if (!auth) return socket.emit('admin_error', { message: 'Admin yetkisi gerekli.' });
    let targetSock = socketId ? io.sockets.sockets.get(String(socketId)) : null;
    if (!targetSock && targetKey) {
      const k = String(targetKey).trim().toLowerCase();
      targetSock = Array.from(io.sockets.sockets.values()).find((s) => s.data?.authToken && sessionTokens.get(s.data.authToken)?.key === k);
    }
    if (!targetSock) {
      removeFromQueue(String(socketId || ''));
      emitAdminSnapshot();
      return socket.emit('admin_error', { message: 'Oyuncu aktif oturumda bulunamadı.' });
    }
    const prevRoom = targetSock.data?.roomCode || null;
    const tok = targetSock.data?.authToken;
    const kickedKey = tok ? sessionTokens.get(tok)?.key || null : null;
    kickSocketFromGame(targetSock, 'Admin tarafından oyundan atıldın.');
    appendAudit('kick_player', auth.key, kickedKey || targetSock.id, {
      username: kickedKey ? usersDb[kickedKey]?.username : null,
      roomCode: prevRoom
    });
    emitAdminSnapshot();
  });

// --- SOCKET.IO ---
io.on('connection', (socket) => {
  socket.data = { role: 'guest', key: null };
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
    appendAudit('update_user', auth.key, key, { username: target.username, role: target.role, stats: { ...target.stats } });
    for (const s of io.sockets.sockets.values()) {
      const tok = s.data?.authToken;
      if (tok && sessionTokens.get(tok)?.key === key) s.emit('profile_data', buildProfile(key));
    }
    emitAdminSnapshot();
  });

  socket.on('bind_session', ({ token } = {}) => {
    const sess = sessionTokens.get(String(token || ''));
    if (!sess || !usersDb[sess.key]) return;
    sess.socketId = socket.id;
    sess.lastSeenAt = Date.now();
    socket.data.key = sess.key;
    socket.data.role = usersDb[sess.key].role === 'admin' ? 'admin' : 'user';
    if (socket.data.role === 'admin') {
      socket.emit('admin_live_update', buildAdminPayload());
  socket.on('admin_ban_user', ({ targetKey, duration, reason, banIp } = {}) => {
    const auth = isAdminSocket(socket);
    if (!auth) return socket.emit('admin_error', { message: 'Admin yetkisi gerekli.' });
    const key = String(targetKey || '').trim().toLowerCase();
    const target = usersDb[key];
    if (!target) return socket.emit('admin_error', { message: 'Kullanıcı bulunamadı.' });
    if (key === auth.key) return socket.emit('admin_error', { message: 'Kendi hesabını banlayamazsın.' });

    const presets = { '15m': 9e5, '1h': 36e5, '24h': 864e5, '7d': 6048e5 };
    const permanent = duration === 'permanent' || !presets[duration];
    const until = permanent ? null : Date.now() + presets[duration];
    const cleanReason = String(reason || '').trim().slice(0, 120) || (permanent ? 'Kalıcı ban' : 'Süreli ban');
    target.ban = { permanent, until, reason: cleanReason, bannedAt: new Date().toISOString() };

    const targetIps = new Set();
    for (const [tok, sess] of sessionTokens.entries()) {
      if (sess.key === key) {
        if (sess.ip) targetIps.add(sess.ip);
        const sock = sess.socketId ? io.sockets.sockets.get(sess.socketId) : null;
        if (sock) {
          sock.data.authToken = null;
          kickSocketFromGame(sock, formatBanMessage(target.ban));
          sock.emit('auth_result', { ok: false, message: formatBanMessage(target.ban) });
        }
        sessionTokens.delete(tok);
      }
    }
    emitAdminLive();
    if (banIp) {
      for (const tip of targetIps) {
        ipBansDb[tip] = { permanent, until, reason: cleanReason, bannedAt: new Date().toISOString() };
      }
      saveIpBans();
    }

    saveUsers();
    appendAudit('ban_user', auth.key, key, { username: target.username, permanent, until, reason: cleanReason, banIp: Boolean(banIp) });
    emitAdminSnapshot();
  });

  socket.on('disconnect', () => {
    for (const sess of sessionTokens.values()) {
      if (sess.socketId === socket.id) sess.socketId = null;
  socket.on('admin_unban_user', ({ targetKey } = {}) => {
    const auth = isAdminSocket(socket);
    if (!auth) return socket.emit('admin_error', { message: 'Admin yetkisi gerekli.' });
    const key = String(targetKey || '').trim().toLowerCase();
    const target = usersDb[key];
    if (!target) return socket.emit('admin_error', { message: 'Kullanıcı bulunamadı.' });
    delete target.ban;
    saveUsers();
    appendAudit('unban_user', auth.key, key, { username: target.username });
    emitAdminSnapshot();
  });

  socket.on('admin_unban_ip', ({ ip: targetIp } = {}) => {
    const auth = isAdminSocket(socket);
    if (!auth) return socket.emit('admin_error', { message: 'Admin yetkisi gerekli.' });
    const cleanIp = String(targetIp || '').trim();
    if (!cleanIp || !ipBansDb[cleanIp]) return socket.emit('admin_error', { message: 'IP kaydı bulunamadı.' });
    delete ipBansDb[cleanIp];
    saveIpBans();
    appendAudit('unban_ip', auth.key, cleanIp, {});
    emitAdminSnapshot();
  });

  socket.on('admin_revoke_session', ({ token } = {}) => {
    const auth = isAdminSocket(socket);
    if (!auth) return socket.emit('admin_error', { message: 'Admin yetkisi gerekli.' });
    const tok = String(token || '').trim();
    if (tok === socket.data?.authToken) return socket.emit('admin_error', { message: 'Kendi oturumunu kapatamazsın.' });
    const sess = sessionTokens.get(tok);
    if (!sess) return socket.emit('admin_error', { message: 'Oturum bulunamadı.' });
    const sock = sess.socketId ? io.sockets.sockets.get(sess.socketId) : null;
    if (sock) {
      sock.data.authToken = null;
      kickSocketFromGame(sock, 'Oturumun admin tarafından kapatıldı.');
      sock.emit('auth_result', { ok: false, message: 'Oturumun kapatıldı.' });
    }
    sessionTokens.delete(tok);
    appendAudit('revoke_session', auth.key, sess.key, {});
    emitAdminSnapshot();
  });

  socket.on('admin_delete_user', ({ targetKey } = {}) => {
    const auth = isAdminSocket(socket);
    if (!auth) return socket.emit('admin_error', { message: 'Admin yetkisi gerekli.' });
    const key = String(targetKey || '').trim().toLowerCase();
    const target = usersDb[key];
    if (!target) return socket.emit('admin_error', { message: 'Kullanıcı bulunamadı.' });
    if (key === auth.key) return socket.emit('admin_error', { message: 'Kendi admin hesabını silemezsin.' });

    const deletedUsername = target.username;
    const deletedRole = target.role;
    for (const [tok, sess] of sessionTokens.entries()) {
      if (sess.key === key) {
        const sock = sess.socketId ? io.sockets.sockets.get(sess.socketId) : null;
        if (sock) {
          sock.data.authToken = null;
          kickSocketFromGame(sock, 'Hesabın admin tarafından silindi.');
          sock.emit('auth_result', { ok: false, message: 'Hesabın silindi.' });
        }
        sessionTokens.delete(tok);
      }
    }
    emitAdminLive();
    delete usersDb[key];
    saveUsers();
    emitLeaderboard(io);
    appendAudit('delete_user', auth.key, key, { username: deletedUsername, role: deletedRole });
    emitAdminSnapshot();
  });

  socket.on('admin_clear_audit', () => {
    const auth = isAdminSocket(socket);
    if (!auth) return socket.emit('admin_error', { message: 'Admin yetkisi gerekli.' });
    auditLogs = [{
      id: `${Date.now()}-clr`,
      timestamp: new Date().toISOString(),
      action: 'clear_audit',
      actor: auth.user.username,
      actorKey: auth.key,
      target: 'admin_audit.json',
      details: {}
    }];
    saveAudit();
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
server.listen(PORT, () => console.log(`Admin Paneli aktif: http://localhost:${PORT}`));
server.listen(PORT, () => console.log(`Efsane Kafa Topu V3 aktif: http://localhost:${PORT}`));
