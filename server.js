(() => {
  const W = 960, H = 520, GROUND = 446, GOAL_W = 84, GOAL_H = 156, GOAL_TOP = GROUND - GOAL_H;
  const BALL_R = 17, PLAYER_R = 28, POST_R = 8, FIXED_DT = 1 / 60;
  const GUEST_NAME_KEY = 'kt_v3_guest_name';

  const canvas = document.getElementById('c');
  const ctx = canvas?.getContext('2d');
  const overlay = document.getElementById('overlay');
  const toast = document.getElementById('toast');

  function getOrCreateGuestName() {
    try {
      const saved = localStorage.getItem(GUEST_NAME_KEY);
      if (saved && saved.trim()) return saved.trim().slice(0, 16);
      const name = `Oyuncu_${Math.floor(1000 + Math.random() * 9000)}`;
      localStorage.setItem(GUEST_NAME_KEY, name);
      return name;
    } catch (_) {
      return 'Oyuncu';
    }
  }

  function createSocketClient() {
    if (typeof window.io !== 'function') return null;
    return window.io(window.SOCKET_URL || window.location.origin, {
      path: '/socket.io/',
      transports: ['websocket', 'polling'],
      reconnection: true,
      reconnectionAttempts: 15,
      reconnectionDelay: 800,
      reconnectionDelayMax: 4000,
      timeout: 8000
    });
  }

  const socket = createSocketClient();
  const keys = { left: false, right: false, jump: false, kick: false };
  const bubbles = { p1: null, p2: null };
  const matchStats = { post: 0, superShot: 0 };

  let guestName = getOrCreateGuestName();
  let lastSyncSentAt = 0;
  let mode = 'match', onlineRoom = null, mySide = 'p1', isReady = false, rematchSent = false;
  let rematchState = { p1: false, p2: false }, running = false, goalPauseUntil = 0, goalBadgeTimer = null;
  let acc = 0, lastTs = performance.now(), trail = [];
  let lbData = { rows: [], allUsers: [], totalPlayers: 0 };

  function makePlayer(side) {
    const left = side === 'p1';
    return {
      side, x: left ? 250 : W - 250, y: GROUND, vx: 0, vy: 0, facing: left ? 1 : -1,
      scaleY: 1, kickAnim: 0, bars: { power: 0, freeze: 0, giant: 0 },
      armedPower: false, frozenUntil: 0, giantUntil: 0
    };
  }

  const state = {
    timeLeft: 60, score: [0, 0], simTime: 0, diff: 'medium',
    ball: { x: W / 2, y: GROUND - 170, vx: 0, vy: 0, spin: 0, fire: false },
    p1: makePlayer('p1'), p2: makePlayer('p2')
  };

  function setText(id, val) {
    const el = document.getElementById(id);
    if (el) el.textContent = String(val);
  }

  function escapeHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function showToast(text) {
    if (!toast) return;
    toast.textContent = text;
    toast.classList.add('show');
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => toast.classList.remove('show'), 1200);
  }

  function setOverheadBubble(side, text) {
    const clean = String(text || '').trim().slice(0, 26);
    if (clean) bubbles[side === 'p2' ? 'p2' : 'p1'] = { text: clean, expiresAt: performance.now() + 2000 };
  }

  function appendChat(msg = {}) {
    const log = document.getElementById('chatLog');
    if (!log) return;
    const row = document.createElement('div');
    row.className = 'chat-row';
    const sideClass = msg.side === 'p2' ? 'p2' : 'p1';
    row.innerHTML = `<strong class="${sideClass}">${escapeHtml(msg.name || 'Oyuncu')}:</strong> ${escapeHtml(msg.text || '')}`;
    log.appendChild(row);
    log.scrollTop = log.scrollHeight;
    if (msg.side !== 'system') setOverheadBubble(msg.side, msg.text);
  }

  function updateRematchUI() {
    setText('rematchSummary', `Özet — 🧱 Direk: ${matchStats.post} • 🔥 Süper Şut: ${matchStats.superShot}`);
    const p1N = document.getElementById('p1Name')?.textContent || 'P1';
    const p2N = document.getElementById('p2Name')?.textContent || 'P2';
    const b1 = document.getElementById('rematchP1'), b2 = document.getElementById('rematchP2');
    if (b1) { b1.textContent = `${p1N}: ${rematchState.p1 ? '✅ Kabul Edildi' : '⏳ Bekleniyor'}`; b1.classList.toggle('accepted', Boolean(rematchState.p1)); }
    if (b2) { b2.textContent = `${p2N}: ${rematchState.p2 ? '✅ Kabul Edildi' : '⏳ Bekleniyor'}`; b2.classList.toggle('accepted', Boolean(rematchState.p2)); }
  }

  function resetStats() {
    matchStats.post = 0; matchStats.superShot = 0;
    setText('statPost', '0'); setText('statSuper', '0');
    updateRematchUI();
  }

  function triggerGoalHud(scorerSide) {
    const box = document.getElementById('scoreBox'), badge = document.getElementById('goalBadge');
    const side = scorerSide === 'p2' ? 'p2' : 'p1';
    const name = (side === 'p1' ? document.getElementById('p1Name')?.textContent : document.getElementById('p2Name')?.textContent) || 'Oyuncu';
    if (badge) { badge.textContent = `⚽ GOL: ${name}`; badge.classList.add('show'); }
    if (box) { box.classList.remove('goal-flash'); void box.offsetWidth; box.classList.add('goal-flash'); }
    clearTimeout(goalBadgeTimer);
    goalBadgeTimer = setTimeout(() => { badge?.classList.remove('show'); box?.classList.remove('goal-flash'); }, 1800);
  }

  function resetPositions() {
    state.p1.x = 250; state.p1.y = GROUND; state.p1.vx = 0; state.p1.vy = 0; state.p1.facing = 1; state.p1.armedPower = false;
    state.p2.x = W - 250; state.p2.y = GROUND; state.p2.vx = 0; state.p2.vy = 0; state.p2.facing = -1; state.p2.armedPower = false;
    state.ball = { x: W / 2, y: GROUND - 170, vx: 0, vy: 0, spin: 0, fire: false };
    trail = [];
  }

  function startAiMatch() {
    if (onlineRoom && socket?.connected) socket.emit('leave_room');
    onlineRoom = null; mode = 'ai'; mySide = 'p1';
    state.diff = document.getElementById('diff')?.value || 'medium';
    state.timeLeft = Number(document.getElementById('duration')?.value) || 60;
    state.score = [0, 0]; state.p1 = makePlayer('p1'); state.p2 = makePlayer('p2');
    rematchState = { p1: false, p2: false }; resetStats(); resetPositions(); running = true;
    setText('p1Name', guestName); setText('p2Name', 'AI Rakip');
    document.getElementById('rematchBox')?.classList.add('hidden-panel');
    overlay?.classList.add('hidden');
    showToast('BAŞLA!');
  }

  function useSkill(name) {
    if (!running) return;
    const mine = state[mySide] || state.p1;
    const opp = mySide === 'p1' ? state.p2 : state.p1;
    if (name === 'power' && mine.bars.power >= 100) { mine.bars.power = 0; mine.armedPower = true; showToast('🔥 SÜPER ŞUT KURULDU'); }
    else if (name === 'freeze' && mine.bars.freeze >= 100) { mine.bars.freeze = 0; opp.frozenUntil = state.simTime + 3.2; showToast('❄️ RAKİP DONDURULDU'); }
    else if (name === 'giant' && mine.bars.giant >= 100) { mine.bars.giant = 0; mine.giantUntil = state.simTime + 6.0; showToast('📏 DEV MOD'); }
  }

  function aiDecision(p2, ball, now) {
    if (now < p2.frozenUntil) return { move: 0, jump: false, kick: false, speed: 300 };
    const cfg = {
      easy: { speed: 235, jumpRange: 85, kickRange: 62 },
      medium: { speed: 315, jumpRange: 118, kickRange: 74 },
      hard: { speed: 385, jumpRange: 150, kickRange: 84 }
    }[state.diff] || { speed: 315, jumpRange: 118, kickRange: 74 };
    const targetX = ball.x > W * 0.52 ? ball.x + 16 : W - 135;
    const move = p2.x < targetX - 12 ? 1 : p2.x > targetX + 12 ? -1 : 0;
    const dist = Math.hypot(ball.x - p2.x, ball.y - (p2.y - 46));
    const jump = dist < cfg.jumpRange && ball.y < GROUND - 55 && p2.y >= GROUND - 1;
    const kick = dist < cfg.kickRange;
    if (p2.bars.power >= 100 && kick) { p2.bars.power = 0; p2.armedPower = true; }
    return { move, jump, kick, speed: cfg.speed };
  }

  function stepPlayer(p, ctrl, now) {
    const frozen = now < p.frozenUntil, giant = now < p.giantUntil;
    p.scaleY += ((giant ? 1.52 : 1) - p.scaleY) * 0.22;
    p.bars.power = Math.min(100, p.bars.power + FIXED_DT * 10);
    p.bars.freeze = Math.min(100, p.bars.freeze + FIXED_DT * 7.2);
    p.bars.giant = Math.min(100, p.bars.giant + FIXED_DT * 8);
    p.kickAnim = Math.max(0, p.kickAnim - FIXED_DT * 5.2);
    if (now >= goalPauseUntil && !frozen) {
      p.vx = ctrl.move * (ctrl.speed || 355);
      if (ctrl.move !== 0) p.facing = ctrl.move;
      if (ctrl.jump && p.y >= GROUND - 0.5) p.vy = -615;
      if (ctrl.kick) p.kickAnim = Math.max(p.kickAnim, 0.85);
    } else p.vx *= 0.8;
    p.vy += 1480 * FIXED_DT;
    p.x = Math.max(PLAYER_R + 10, Math.min(W - PLAYER_R - 10, p.x + p.vx * FIXED_DT));
    p.y += p.vy * FIXED_DT;
    if (p.y > GROUND) { p.y = GROUND; p.vy = 0; }
  }

  function collideBallWithPlayer(p, kicking) {
    const b = state.ball, headY = p.y - PLAYER_R * (0.95 + (p.scaleY - 1) * 0.65);
    const dx = b.x - p.x, dy = b.y - headY, dist = Math.hypot(dx, dy), minD = BALL_R + PLAYER_R + (p.scaleY - 1) * 12;
    if (dist >= minD || dist < 0.001) return;
    const nx = dx / dist, ny = dy / dist;
    b.x = p.x + nx * minD; b.y = headY + ny * minD;
    const isSuper = p.armedPower && kicking, mult = isSuper ? 1.9 : kicking ? 1.45 : 1.05;
    const speed = Math.max(420, Math.hypot(p.vx, p.vy) * 1.15 + (kicking ? 320 : 120));
    b.vx = nx * speed * mult + p.vx * 0.3;
    b.vy = Math.min(-210, ny * speed * mult * 0.92 + p.vy * 0.25);
    b.fire = isSuper;
    if (isSuper) {
      p.armedPower = false; p.kickAnim = 1;
      matchStats.superShot += 1; setText('statSuper', matchStats.superShot); updateRematchUI();
      showToast('🔥 SÜPER ŞUT!');
    }
  }

  function emitOnlineSync() {
    if (!socket?.connected || !onlineRoom || !running) return;
    const nowMs = performance.now();
    if (nowMs - lastSyncSentAt < 65) return;
    lastSyncSentAt = nowMs;
    const mine = state[mySide] || state.p1;
    socket.emit('player_sync', {
      side: mySide, x: mine.x, y: mine.y, vx: mine.vx, vy: mine.vy,
      facing: mine.facing, scaleY: mine.scaleY, kickAnim: mine.kickAnim, armedPower: mine.armedPower,
      ball: mySide === 'p1' ? state.ball : undefined
    });
  }

  function stepPhysics() {
    state.simTime += FIXED_DT; const now = state.simTime;
    const isOnlineMatch = mode === 'match' && Boolean(onlineRoom);
    if (mode === 'ai' && running) {
      state.timeLeft = Math.max(0, state.timeLeft - FIXED_DT);
      if (state.timeLeft <= 0) {
        running = false; const [a, b] = state.score;
        setText('rematchText', a === b ? `Berabere (${a}-${b})` : a > b ? `Kazandın! (${a}-${b})` : `AI Kazandı (${a}-${b})`);
        updateRematchUI(); document.getElementById('rematchBox')?.classList.remove('hidden-panel'); overlay?.classList.remove('hidden');
      }
    }
    const localCtrl = { move: (keys.right ? 1 : 0) - (keys.left ? 1 : 0), jump: keys.jump, kick: keys.kick, speed: 355 };
    const p1Ctrl = isOnlineMatch ? (mySide === 'p1' ? localCtrl : { move: 0, jump: false, kick: false, speed: 355 }) : localCtrl;
    const p2Ctrl = isOnlineMatch ? (mySide === 'p2' ? localCtrl : { move: 0, jump: false, kick: false, speed: 355 }) : (mode === 'ai' ? aiDecision(state.p2, state.ball, now) : { move: 0, jump: false, kick: false, speed: 355 });

    stepPlayer(state.p1, p1Ctrl, now);
    stepPlayer(state.p2, p2Ctrl, now);
    emitOnlineSync();

    if (now < goalPauseUntil) return;
    if (isOnlineMatch && mySide === 'p2') {
      trail.push({ x: state.ball.x, y: state.ball.y, fire: state.ball.fire });
      if (trail.length > 16) trail.shift();
      return;
    }

    const b = state.ball;
    b.vy += 980 * FIXED_DT; b.vx *= 0.994; b.x += b.vx * FIXED_DT; b.y += b.vy * FIXED_DT; b.spin += b.vx * FIXED_DT * 0.04;
    if (b.y - BALL_R < 10) { b.y = 10 + BALL_R; b.vy = Math.abs(b.vy) * 0.78; }
    if (b.y + BALL_R > GROUND) { b.y = GROUND - BALL_R; b.vy = -Math.abs(b.vy) * 0.72; b.vx *= 0.88; }
    if (b.x - BALL_R < 8) { b.x = 8 + BALL_R; b.vx = Math.abs(b.vx) * 0.6; }
    if (b.x + BALL_R > W - 8) { b.x = W - 8 - BALL_R; b.vx = -Math.abs(b.vx) * 0.6; }

    let postHit = false;
    for (const post of [{ x: GOAL_W, y: GOAL_TOP }, { x: W - GOAL_W, y: GOAL_TOP }]) {
      const dx = b.x - post.x, dy = b.y - post.y, dist = Math.hypot(dx, dy), minD = BALL_R + POST_R;
      if (dist < minD && dist > 0.001) {
        const nx = dx / dist, ny = dy / dist; b.x = post.x + nx * (minD + 2); b.y = post.y + ny * (minD + 2);
        const dot = b.vx * nx + b.vy * ny;
        if (dot < 0) {
          b.vx = (b.vx - 2 * dot * nx) * 0.86; b.vy = (b.vy - 2 * dot * ny) * 0.86;
          b.fire = false; postHit = true; matchStats.post += 1; setText('statPost', matchStats.post); updateRematchUI();
        }
      }
    }
    collideBallWithPlayer(state.p1, keys.kick || state.p1.kickAnim > 0.15);
    collideBallWithPlayer(state.p2, p2Ctrl.kick || state.p2.kickAnim > 0.15);

    const inGoalHeight = b.y > GOAL_TOP + BALL_R * 0.75;
    const leftGoal = b.x + BALL_R < GOAL_W - POST_R, rightGoal = b.x - BALL_R > W - GOAL_W + POST_R;
    if (!postHit && running && inGoalHeight && (leftGoal || rightGoal)) {
      const scorerSide = leftGoal ? 'p2' : 'p1';
      goalPauseUntil = now + 1.5;
      if (isOnlineMatch) {
        if (mySide === 'p1' && socket?.connected) socket.emit('report_goal', { scorer: scorerSide });
      } else {
        state.score[scorerSide === 'p1' ? 0 : 1] += 1;
        triggerGoalHud(scorerSide);
        showToast(scorerSide === 'p1' ? 'GOL! ⚽' : 'RAKİP GOLÜ');
      }
      setTimeout(resetPositions, 1450);
    }
    trail.push({ x: b.x, y: b.y, fire: b.fire }); if (trail.length > 16) trail.shift();
  }

  function syncHud() {
    setText('s1', state.score[0]); setText('s2', state.score[1]); setText('clock', `${Math.ceil(state.timeLeft)}s`);
    const mine = state[mySide] || state.p1;
    const setBar = (idB, idP, idBtn, val) => {
      const pct = Math.floor(val || 0);
      const bar = document.getElementById(idB); if (bar) bar.style.width = `${pct}%`;
      setText(idP, `${pct}%`);
      document.getElementById(idBtn)?.classList.toggle('ready', pct >= 100);
    };
    setBar('barPower', 'pctPower', 'btnPower', mine.bars.power);
    setBar('barFreeze', 'pctFreeze', 'btnFreeze', mine.bars.freeze);
    setBar('barGiant', 'pctGiant', 'btnGiant', mine.bars.giant);
  }

  function drawGoal(x, isLeft) {
    if (!ctx) return;
    ctx.save(); ctx.strokeStyle = '#f8fafc'; ctx.lineWidth = 6; ctx.beginPath();
    ctx.moveTo(x, GROUND); ctx.lineTo(x, GOAL_TOP); ctx.lineTo(isLeft ? 8 : W - 8, GOAL_TOP); ctx.stroke(); ctx.restore();
  }

  function drawPlayer(p, color, now) {
    if (!ctx) return;
    const headY = p.y - PLAYER_R * (0.95 + (p.scaleY - 1) * 0.65);
    ctx.save(); ctx.translate(p.x, headY); ctx.scale(p.facing, p.scaleY);
    ctx.fillStyle = color; ctx.beginPath(); ctx.arc(0, 0, PLAYER_R, 0, Math.PI * 2); ctx.fill();
    ctx.lineWidth = 3; ctx.strokeStyle = p.armedPower ? '#fb923c' : '#ffffff'; ctx.stroke();
    ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.arc(10, -4, 5, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#0f172a'; ctx.beginPath(); ctx.arc(11.5, -4, 2.3, 0, Math.PI * 2); ctx.fill();
    if (now < p.frozenUntil) { ctx.fillStyle = 'rgba(125, 211, 252, 0.45)'; ctx.fillRect(-32, -32, 64, 64); }
    ctx.restore();
    const b = bubbles[p.side];
    if (b && performance.now() < b.expiresAt) {
      ctx.save(); ctx.font = '800 13px Poppins, sans-serif'; const bw = ctx.measureText(b.text).width + 22;
      ctx.fillStyle = p.side === 'p1' ? 'rgba(220, 38, 38, 0.94)' : 'rgba(2, 132, 199, 0.94)';
      ctx.beginPath(); ctx.roundRect(p.x - bw / 2, headY - PLAYER_R - 36, bw, 26, 10); ctx.fill();
      ctx.fillStyle = '#fff'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(b.text, p.x, headY - PLAYER_R - 23); ctx.restore();
    }
  }

  function draw() {
    if (!ctx) return;
    ctx.clearRect(0, 0, W, H);
    const sky = ctx.createLinearGradient(0, 0, 0, GROUND); sky.addColorStop(0, '#0f172a'); sky.addColorStop(1, '#1e293b');
    ctx.fillStyle = sky; ctx.fillRect(0, 0, W, GROUND);
    ctx.fillStyle = '#15803d'; ctx.fillRect(0, GROUND, W, H - GROUND);
    ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 3; ctx.beginPath(); ctx.moveTo(0, GROUND); ctx.lineTo(W, GROUND); ctx.stroke();
    drawGoal(GOAL_W, true); drawGoal(W - GOAL_W, false);
    for (let i = 0; i < trail.length; i += 1) {
      const t = trail[i];
      ctx.fillStyle = t.fire ? `rgba(251,146,60,${(i + 1) / 42})` : `rgba(255,255,255,${(i + 1) / 60})`;
      ctx.beginPath(); ctx.arc(t.x, t.y, BALL_R * 0.65, 0, Math.PI * 2); ctx.fill();
    }
    drawPlayer(state.p1, '#dc2626', state.simTime); drawPlayer(state.p2, '#0284c7', state.simTime);
    const b = state.ball;
    ctx.save(); ctx.translate(b.x, b.y); ctx.rotate(b.spin); ctx.fillStyle = b.fire ? '#fb923c' : '#ffffff';
    ctx.beginPath(); ctx.arc(0, 0, BALL_R, 0, Math.PI * 2); ctx.fill(); ctx.strokeStyle = '#0f172a'; ctx.lineWidth = 2; ctx.stroke(); ctx.restore();
  }

  function loop(ts) {
    acc += Math.min((ts - lastTs) / 1000, 0.05); lastTs = ts;
    while (acc >= FIXED_DT) { stepPhysics(); acc -= FIXED_DT; }
    draw(); syncHud(); requestAnimationFrame(loop);
  }

  function renderLeaderboard(payload) {
    if (payload && typeof payload === 'object') {
      lbData = {
        rows: Array.isArray(payload.rows) ? payload.rows : [],
        allUsers: Array.isArray(payload.allUsers) ? payload.allUsers : [],
        totalPlayers: Number(payload.totalPlayers || 0)
      };
    }
    const q = (document.getElementById('lbSearch')?.value || '').trim().toLowerCase();
    const list = q ? lbData.allUsers.filter((u) => u.username.toLowerCase().includes(q)) : lbData.rows;
    setText('lbTotalBadge', `Kayıtlı: ${lbData.totalPlayers}`);
    const body = document.getElementById('lbBody'); if (!body) return;
    if (!list.length) { body.innerHTML = '<tr><td colspan="5" class="status">Henüz oyuncu yok.</td></tr>'; return; }
    body.innerHTML = list.map((r) => `<tr><td>#${r.rank}</td><td>${escapeHtml(r.username)}</td><td><strong>${Number(r.points || 0)}</strong></td><td>${Number(r.wins || 0)}/${Number(r.draws || 0)}/${Number(r.losses || 0)}</td><td>${r.goalDiff > 0 ? `+${r.goalDiff}` : r.goalDiff}</td></tr>`).join('');
  }

  function setModeTab(next) {
    mode = next === 'ai' ? 'ai' : 'match';
    document.getElementById('modeMatchBtn')?.classList.toggle('ghost', mode !== 'match');
    document.getElementById('modeAiBtn')?.classList.toggle('ghost', mode !== 'ai');
    document.getElementById('matchPanel')?.classList.toggle('hidden-panel', mode !== 'match');
    document.getElementById('aiPanel')?.classList.toggle('hidden-panel', mode !== 'ai');
    document.getElementById('infoPanel')?.classList.add('hidden-panel');
  }

  document.getElementById('modeMatchBtn')?.addEventListener('click', () => setModeTab('match'));
  document.getElementById('modeAiBtn')?.addEventListener('click', () => setModeTab('ai'));
  document.getElementById('modeInfoBtn')?.addEventListener('click', () => document.getElementById('infoPanel')?.classList.toggle('hidden-panel'));
  document.getElementById('openLobbyBtn')?.addEventListener('click', () => overlay?.classList.remove('hidden'));
  document.getElementById('startAiBtn')?.addEventListener('click', startAiMatch);

  document.getElementById('queueJoinBtn')?.addEventListener('click', () => {
    setModeTab('match');
    if (socket?.connected) {
      socket.emit('guest_join', { username: guestName });
      socket.emit('queue_join');
    } else setText('queueText', 'Sunucu kapalı; AI Rakip sekmesinden hemen oynayabilirsin.');
  });
  document.getElementById('queueLeaveBtn')?.addEventListener('click', () => socket?.connected && socket.emit('queue_leave'));
  document.getElementById('readyBtn')?.addEventListener('click', () => {
    isReady = !isReady; setText('readyBtn', isReady ? 'Hazır (İptal)' : 'Hazırım');
    socket?.connected && socket.emit('set_ready', isReady);
  });
  document.getElementById('leaveRoomBtn')?.addEventListener('click', () => socket?.connected && socket.emit('leave_room'));
  document.getElementById('rematchBtn')?.addEventListener('click', () => {
    if (mode === 'ai') return startAiMatch();
    if (!rematchSent && socket?.connected) { rematchSent = true; socket.emit('request_rematch'); }
  });

  document.getElementById('chatForm')?.addEventListener('submit', (e) => {
    e.preventDefault(); const inp = document.getElementById('chatInput'); const txt = inp?.value.trim();
    if (!txt) return; inp.value = '';
    if (onlineRoom && socket?.connected) socket.emit('chat_message', txt);
    else appendChat({ side: mySide, name: guestName, text: txt });
  });
  document.getElementById('quickChips')?.addEventListener('click', (e) => {
    const btn = e.target.closest('.chip'); if (!btn) return; const txt = btn.dataset.msg;
    if (onlineRoom && socket?.connected) socket.emit('chat_message', txt);
    else appendChat({ side: mySide, name: guestName, text: txt });
  });
  document.getElementById('btnPower')?.addEventListener('click', () => useSkill('power'));
  document.getElementById('btnFreeze')?.addEventListener('click', () => useSkill('freeze'));
  document.getElementById('btnGiant')?.addEventListener('click', () => useSkill('giant'));

  const profileModal = document.getElementById('profileModal');
  document.getElementById('openProfileBtn')?.addEventListener('click', () => {
    setText('userTitle', guestName);
    const inp = document.getElementById('nickInput'); if (inp) inp.value = guestName;
    profileModal?.classList.add('show'); profileModal?.setAttribute('aria-hidden', 'false');
  });
  document.getElementById('closeModalBtn')?.addEventListener('click', () => {
    profileModal?.classList.remove('show'); profileModal?.setAttribute('aria-hidden', 'true');
  });
  document.getElementById('nickForm')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const inp = document.getElementById('nickInput');
    const clean = String(inp?.value || '').trim().slice(0, 16);
    if (!clean) return;
    guestName = clean;
    try { localStorage.setItem(GUEST_NAME_KEY, clean); } catch (_) {}
    setText('p1Name', guestName); setText('userTitle', guestName);
    document.getElementById('openProfileBtn').textContent = `👤 ${guestName}`;
    if (socket?.connected) socket.emit('guest_join', { username: guestName });
    profileModal?.classList.remove('show'); profileModal?.setAttribute('aria-hidden', 'true');
    showToast('Takma ad güncellendi');
  });

  document.getElementById('lbRefreshBtn')?.addEventListener('click', () => socket?.connected && socket.emit('get_leaderboard'));
  document.getElementById('lbSearch')?.addEventListener('input', () => renderLeaderboard(lbData));
  document.getElementById('lbClearBtn')?.addEventListener('click', () => { const i = document.getElementById('lbSearch'); if (i) i.value = ''; renderLeaderboard(lbData); });

  function bindHoldButton(id, keyName) {
    const btn = document.getElementById(id); if (!btn) return;
    const press = (e) => { e.preventDefault(); btn.setPointerCapture?.(e.pointerId); keys[keyName] = true; btn.classList.add('pressed'); };
    const release = (e) => { e.preventDefault(); keys[keyName] = false; btn.classList.remove('pressed'); };
    btn.addEventListener('pointerdown', press); btn.addEventListener('pointerup', release);
    btn.addEventListener('pointercancel', release); btn.addEventListener('lostpointercapture', release);
  }
  bindHoldButton('btnLeft', 'left'); bindHoldButton('btnRight', 'right'); bindHoldButton('btnJump', 'jump'); bindHoldButton('btnKick', 'kick');

  if (socket) {
    socket.on('connect', () => { socket.emit('guest_join', { username: guestName }); socket.emit('get_leaderboard'); setText('statusText', 'Sunucuya bağlandı.'); });
    socket.on('reconnect', () => { socket.emit('guest_join', { username: guestName }); setText('statusText', 'Yeniden bağlandı.'); });
    socket.on('disconnect', () => setText('statusText', 'Bağlantı koptu, yeniden bağlanıyor...'));
    socket.on('connect_error', () => setText('statusText', 'Sunucuya bağlanılamadı; AI modu aktif.'));
    socket.on('leaderboard_data', renderLeaderboard);
    socket.on('queue_status', (st = {}) => {
      const jBtn = document.getElementById('queueJoinBtn'), lBtn = document.getElementById('queueLeaveBtn');
      if (jBtn) jBtn.disabled = Boolean(st.queued); if (lBtn) lBtn.disabled = !st.queued;
      setText('queueText', st.matched ? `Eşleşildi! Rakip: ${st.opponent} (${st.code})` : st.queued ? `Rakip aranıyor... (${st.position || 1}/${st.queueSize || 1})` : (st.message || 'Rakip Bul butonuna bas.'));
    });
    socket.on('room_joined', ({ code, side, opponent, chatHistory } = {}) => {
      onlineRoom = code; mySide = side === 'p2' ? 'p2' : 'p1'; isReady = false; rematchSent = false; setModeTab('match');
      document.getElementById('readyBtn')?.removeAttribute('disabled'); document.getElementById('leaveRoomBtn')?.removeAttribute('disabled');
      setText('p1Name', mySide === 'p1' ? guestName : (opponent || 'Rakip')); setText('p2Name', mySide === 'p2' ? guestName : (opponent || 'Rakip'));
      const log = document.getElementById('chatLog'); if (log) log.innerHTML = '';
      (chatHistory || []).forEach(appendChat);
      setText('statusText', `Oda ${code} hazır.`);
    });
    socket.on('room_left', () => { onlineRoom = null; isReady = false; running = false; document.getElementById('readyBtn')?.setAttribute('disabled', 'true'); document.getElementById('leaveRoomBtn')?.setAttribute('disabled', 'true'); });
    socket.on('player_sync', (payload) => {
      if (!payload || payload.side === mySide) return;
      const t = payload.side === 'p2' ? state.p2 : state.p1;
      t.x = Number(payload.x ?? t.x); t.y = Number(payload.y ?? t.y); t.vx = Number(payload.vx ?? t.vx); t.vy = Number(payload.vy ?? t.vy);
      t.facing = payload.facing === -1 ? -1 : 1; t.scaleY = Number(payload.scaleY ?? t.scaleY); t.kickAnim = Number(payload.kickAnim ?? t.kickAnim); t.armedPower = Boolean(payload.armedPower);
      if (payload.ball && mySide === 'p2') state.ball = { x: Number(payload.ball.x ?? state.ball.x), y: Number(payload.ball.y ?? state.ball.y), vx: Number(payload.ball.vx ?? state.ball.vx), vy: Number(payload.ball.vy ?? state.ball.vy), spin: Number(payload.ball.spin ?? state.ball.spin), fire: Boolean(payload.ball.fire) };
    });
    socket.on('timer_sync', ({ timeLeft, score } = {}) => { if (typeof timeLeft === 'number') state.timeLeft = timeLeft; if (Array.isArray(score)) state.score = score; });
    socket.on('match_start', () => { running = true; rematchSent = false; rematchState = { p1: false, p2: false }; resetStats(); resetPositions(); document.getElementById('rematchBox')?.classList.add('hidden-panel'); overlay?.classList.add('hidden'); showToast('BAŞLA!'); });
    socket.on('goal_sync', ({ score, scorer } = {}) => { if (Array.isArray(score)) state.score = score; goalPauseUntil = state.simTime + 1.5; triggerGoalHud(scorer); showToast(scorer === mySide ? 'GOL! ⚽' : 'RAKİP GOLÜ'); setTimeout(resetPositions, 1450); });
    socket.on('rematch_state', ({ ready } = {}) => { rematchState = { p1: Boolean(ready?.p1), p2: Boolean(ready?.p2) }; updateRematchUI(); });
    socket.on('chat_message', appendChat);
    socket.on('opponent_left', () => { running = false; overlay?.classList.remove('hidden'); appendChat({ name: 'Sistem', side: 'system', text: 'Rakip odadan ayrıldı.' }); });
    socket.on('match_over', ({ score } = {}) => { running = false; isReady = false; rematchSent = false; if (Array.isArray(score)) state.score = score; setText('readyBtn', 'Hazırım'); setText('rematchText', `Maç bitti (${state.score[0]}-${state.score[1]})!`); updateRematchUI(); document.getElementById('rematchBox')?.classList.remove('hidden-panel'); overlay?.classList.remove('hidden'); });
  } else {
    setText('statusText', 'Socket.IO yüklenmedi; AI Rakip modunu kullanabilirsin.');
  }

  window.addEventListener('keydown', (e) => {
    const tag = document.activeElement?.tagName; if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
    const k = e.key.toLowerCase();
    if (k === 'a' || e.key === 'ArrowLeft') keys.left = true; if (k === 'd' || e.key === 'ArrowRight') keys.right = true;
    if (k === 'w' || e.key === 'ArrowUp') keys.jump = true; if (e.code === 'Space') { e.preventDefault(); keys.kick = true; }
    if (k === 'e') useSkill('power'); if (k === 'q') useSkill('freeze'); if (k === 'r') useSkill('giant');
  });
  window.addEventListener('keyup', (e) => {
    const k = e.key.toLowerCase();
    if (k === 'a' || e.key === 'ArrowLeft') keys.left = false; if (k === 'd' || e.key === 'ArrowRight') keys.right = false;
    if (k === 'w' || e.key === 'ArrowUp') keys.jump = false; if (e.code === 'Space') keys.kick = false;
  });
  window.addEventListener('blur', () => { keys.left = keys.right = keys.jump = keys.kick = false; document.querySelectorAll('.touch-btn.pressed').forEach((b) => b.classList.remove('pressed')); });

  setText('p1Name', guestName);
  document.getElementById('openProfileBtn').textContent = `👤 ${guestName}`;
  overlay?.classList.remove('hidden');
  requestAnimationFrame(loop);
})();
