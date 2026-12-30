const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');

const PORT = Number(process.env.PORT) || 3000;
const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

const DATA_DIR = path.join(__dirname, 'data');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
fs.mkdirSync(DATA_DIR, { recursive: true });

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

let users = [];
if (fs.existsSync(USERS_FILE)) {
  try {
    users = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
    if (!Array.isArray(users)) users = [];
  } catch (_) {
    users = [];
  }
}

const sessions = new Map();

function saveUsers() {
  fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2));
}

function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}

function toProfile(user) {
  return {
    username: user.username,
    role: user.role || 'user',
    stats: user.stats || { played: 0, wins: 0, draws: 0, losses: 0, points: 0, goalsFor: 0, goalsAgainst: 0 },
    matches: user.matches || []
  };
}

function registerUser(rawUser, rawPass) {
  const username = String(rawUser || '').trim();
  const password = String(rawPass || '');
  if (username.length < 2) return { ok: false, message: 'Kullanıcı adı en az 2 karakter olmalı.' };
  if (password.length < 4) return { ok: false, message: 'Şifre en az 4 karakter olmalı.' };
  if (users.some((u) => u.username.toLowerCase() === username.toLowerCase())) {
    return { ok: false, message: 'Bu kullanıcı adı zaten kayıtlı.' };
  }

  const salt = crypto.randomBytes(16).toString('hex');
  const user = {
    username,
    role: users.length === 0 ? 'admin' : 'user',
    salt,
    passwordHash: hashPassword(password, salt),
    stats: { played: 0, wins: 0, draws: 0, losses: 0, points: 0, goalsFor: 0, goalsAgainst: 0 },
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
  const user = users.find((u) => u.username.toLowerCase() === username.toLowerCase());
  if (!user) return { ok: false, message: 'Kullanıcı bulunamadı.' };

  const computed = hashPassword(password, user.salt);
  const ok = crypto.timingSafeEqual(Buffer.from(computed, 'hex'), Buffer.from(user.passwordHash, 'hex'));
  if (!ok) return { ok: false, message: 'Şifre hatalı.' };

  const token = crypto.randomBytes(24).toString('hex');
  sessions.set(token, user.username);
  return { ok: true, token, profile: toProfile(user), message: 'Giriş başarılı.' };
}

app.post('/api/auth/register', (req, res) => {
  const result = registerUser(req.body?.username, req.body?.password);
  res.status(result.ok ? 200 : 400).json(result);
});

app.post('/api/auth/login', (req, res) => {
  const result = loginUser(req.body?.username, req.body?.password);
  res.status(result.ok ? 200 : 401).json(result);
});

app.get('/api/admin/audit/export', (_req, res) => {
  res.json({ exportedAt: new Date().toISOString(), usersCount: users.length });
});

app.get('*', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

io.on('connection', (socket) => {
  socket.on('auth_register', ({ username, password } = {}) => {
    socket.emit('auth_result', registerUser(username, password));
  });
  socket.on('auth_login', ({ username, password } = {}) => {
    socket.emit('auth_result', loginUser(username, password));
  });
  socket.on('auth_resume', ({ token } = {}) => {
    const username = sessions.get(token);
    const user = users.find((u) => u.username === username);
    if (!user) return socket.emit('auth_result', { ok: false, silent: true });
    socket.emit('auth_result', { ok: true, token, profile: toProfile(user) });
  });
  socket.on('get_leaderboard', () => {
    const sorted = [...users].sort((a, b) => (b.stats?.points || 0) - (a.stats?.points || 0));
    const rows = sorted.slice(0, 10).map((u, idx) => ({
      rank: idx + 1,
      username: u.username,
      points: u.stats?.points || 0,
      wins: u.stats?.wins || 0,
      draws: u.stats?.draws || 0,
      losses: u.stats?.losses || 0,
      goalDiff: (u.stats?.goalsFor || 0) - (u.stats?.goalsAgainst || 0)
    }));
    socket.emit('leaderboard_data', { rows, allUsers: rows, totalPlayers: users.length });
  });
});

server.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
