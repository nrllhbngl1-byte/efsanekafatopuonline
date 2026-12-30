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
const AUDIT_FILE = path.join(DATA_DIR, 'admin_audit.json');

fs.mkdirSync(PUBLIC_DIR, { recursive: true });
fs.mkdirSync(DATA_DIR, { recursive: true });

app.use(express.json({ limit: '64kb' }));
app.use(express.static(PUBLIC_DIR));

function loadJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return raw ?? fallback;
  } catch (_) {
    return fallback;
  }
}

function saveJsonSafe(filePath, data) {
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
}

let usersDb = loadJsonSafe(USERS_FILE, {});
let auditLogs = loadJsonSafe(AUDIT_FILE, []);
if (!Array.isArray(auditLogs)) auditLogs = [];

const sessionTokens = new Map(); // token -> { key, createdAt, lastSeenAt, socketId, ip }
const registerLocks = new Set();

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

function getActiveBan(user) {
  if (!user || !user.ban) return null;
  if (user.ban.permanent) {
    return { permanent: true, until: null, reason: user.ban.reason || 'Kalıcı engellendi.' };
  }
  const until = Number(user.ban.until || 0);
  if (!until || Date.now() >= until) {
    delete user.ban;
    return null;
  }
  return { permanent: false, until, reason: user.ban.reason || 'Süreli engellendi.' };
}

function appendAudit(action, actorKey, target, details = {}) {
  const actor = usersDb[actorKey]?.username || actorKey || 'system';
  auditLogs.unshift({
    id: `${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
    timestamp: new Date().toISOString(),
    action,
    actor,
    actorKey,
    target,
    details
  });
  auditLogs = auditLogs.slice(0, 400);
  saveJsonSafe(AUDIT_FILE, auditLogs);
}

function getClientIp(req) {
  const fwd = req.headers?.['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) return fwd.split(',')[0].trim();
  return req.socket?.remoteAddress || 'unknown';
}

function buildProfile(key) {
  const u = usersDb[key];
  if (!u) return null;
  const s = u.stats || { played: 0, wins: 0, draws: 0, losses: 0, goalsFor: 0, goalsAgainst: 0 };
  return {
    key,
    username: u.username,
    role: u.role === 'admin' ? 'admin' : 'user',
    createdAt: u.createdAt,
    stats: { ...s, points: s.wins * 3 + s.draws }
  };
}

function requireAuth(req, res, next) {
  const authHeader = String(req.headers.authorization || '');
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const sess = sessionTokens.get(token);
  if (!sess || !usersDb[sess.key]) {
    return res.status(401).json({ ok: false, message: 'Oturum geçersiz veya süresi dolmuş.' });
  }
  const ban = getActiveBan(usersDb[sess.key]);
  if (ban) {
    sessionTokens.delete(token);
    saveJsonSafe(USERS_FILE, usersDb);
    return res.status(403).json({ ok: false, message: 'Hesabınız engellenmiş.' });
  }
  sess.lastSeenAt = Date.now();
  req.token = token;
  req.authKey = sess.key;
  req.authUser = usersDb[sess.key];
  next();
}

function requireAdmin(req, res, next) {
  if (req.authUser?.role !== 'admin') {
    return res.status(403).json({ ok: false, message: 'Bu alan yalnızca admin kullanıcı içindir.' });
  }
  next();
}

function buildAdminPayload() {
  const now = Date.now();
  const activeSessions = [];
  for (const [token, s] of sessionTokens.entries()) {
    const u = usersDb[s.key];
    if (!u) continue;
    activeSessions.push({
      tokenPreview: `${token.slice(0, 6)}...${token.slice(-4)}`,
      token,
      key: s.key,
      username: u.username,
      role: u.role === 'admin' ? 'admin' : 'user',
      ip: s.ip,
      createdAt: s.createdAt,
      lastSeenAt: s.lastSeenAt,
      socketConnected: Boolean(s.socketId && io.sockets.sockets.get(s.socketId))
    });
  }

  const onlineKeys = new Set(activeSessions.map((x) => x.key));
  const users = Object.entries(usersDb).map(([key, u]) => {
    const ban = getActiveBan(u);
    const st = u.stats || { played: 0, wins: 0, draws: 0, losses: 0, goalsFor: 0, goalsAgainst: 0 };
    return {
      key,
      username: u.username,
      role: u.role === 'admin' ? 'admin' : 'user',
      banned: ban,
      online: onlineKeys.has(key),
      createdAt: u.createdAt,
      stats: { ...st, points: st.wins * 3 + st.draws }
    };
  });

  return {
    metrics: {
      activeSessions: activeSessions.length,
      connectedSockets: io.sockets.sockets.size,
      totalUsers: users.length,
      bannedUsers: users.filter((u) => Boolean(u.banned)).length,
      adminCount: users.filter((u) => u.role === 'admin').length
    },
    activeSessions,
    users,
    auditLogs: auditLogs.slice(0, 60)
  };
}

function emitAdminLive() {
  const payload = buildAdminPayload();
  for (const sock of io.sockets.sockets.values()) {
    if (sock.data?.role === 'admin') {
      sock.emit('admin_live_update', payload);
    }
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
  }
});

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
  }

  const token = crypto.randomBytes(24).toString('hex');
  sessionTokens.set(token, { key, createdAt: Date.now(), lastSeenAt: Date.now(), socketId: null, ip: getClientIp(req) });
  emitAdminLive();
  return res.json({ ok: true, token, profile: buildProfile(key) });
});

app.get('/api/auth/me', requireAuth, (req, res) => {
  return res.json({ ok: true, profile: buildProfile(req.authKey) });
});

app.post('/api/auth/logout', requireAuth, (req, res) => {
  sessionTokens.delete(req.token);
  emitAdminLive();
  return res.json({ ok: true });
});

// --- ADMIN API ---
app.get('/api/admin/overview', requireAuth, requireAdmin, (req, res) => {
  return res.json({ ok: true, ...buildAdminPayload() });
});

app.patch('/api/admin/users/:key', requireAuth, requireAdmin, (req, res) => {
  const targetKey = String(req.params.key || '').trim().toLowerCase();
  const target = usersDb[targetKey];
  if (!target) return res.status(404).json({ ok: false, message: 'Kullanıcı bulunamadı.' });

  const cleanName = normalizeUsername(req.body?.username);
  if (cleanName.length >= 2) target.username = cleanName;

  if (req.body?.role === 'admin' || req.body?.role === 'user') {
    if (targetKey === req.authKey && req.body.role !== 'admin') {
      return res.status(400).json({ ok: false, message: 'Kendi admin rolünüzü kaldıramazsınız.' });
    }
    target.role = req.body.role;
  }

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

  saveJsonSafe(USERS_FILE, usersDb);
  appendAudit('update_user', req.authKey, targetKey, { username: target.username, role: target.role });
  emitAdminLive();
  return res.json({ ok: true, user: buildProfile(targetKey) });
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

  for (const [tok, sess] of sessionTokens.entries()) {
    if (sess.key === targetKey) {
      const sock = sess.socketId ? io.sockets.sockets.get(sess.socketId) : null;
      if (sock) sock.emit('force_logout', { message: 'Hesabınız engellendi.' });
      sessionTokens.delete(tok);
    }
  }

  saveJsonSafe(USERS_FILE, usersDb);
  appendAudit('ban_user', req.authKey, targetKey, { permanent, reason: target.ban.reason });
  emitAdminLive();
  return res.json({ ok: true });
});

app.post('/api/admin/users/:key/unban', requireAuth, requireAdmin, (req, res) => {
  const targetKey = String(req.params.key || '').trim().toLowerCase();
  const target = usersDb[targetKey];
  if (!target) return res.status(404).json({ ok: false, message: 'Kullanıcı bulunamadı.' });

  delete target.ban;
  saveJsonSafe(USERS_FILE, usersDb);
  appendAudit('unban_user', req.authKey, targetKey, { username: target.username });
  emitAdminLive();
  return res.json({ ok: true });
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
    }
  }
  delete usersDb[targetKey];
  saveJsonSafe(USERS_FILE, usersDb);
  appendAudit('delete_user', req.authKey, targetKey, { username: deletedName });
  emitAdminLive();
  return res.json({ ok: true });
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

// --- SOCKET.IO ---
io.on('connection', (socket) => {
  socket.data = { role: 'guest', key: null };

  socket.on('bind_session', ({ token } = {}) => {
    const sess = sessionTokens.get(String(token || ''));
    if (!sess || !usersDb[sess.key]) return;
    sess.socketId = socket.id;
    sess.lastSeenAt = Date.now();
    socket.data.key = sess.key;
    socket.data.role = usersDb[sess.key].role === 'admin' ? 'admin' : 'user';
    if (socket.data.role === 'admin') {
      socket.emit('admin_live_update', buildAdminPayload());
    }
    emitAdminLive();
  });

  socket.on('disconnect', () => {
    for (const sess of sessionTokens.values()) {
      if (sess.socketId === socket.id) sess.socketId = null;
    }
    emitAdminLive();
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Admin Paneli aktif: http://localhost:${PORT}`));
