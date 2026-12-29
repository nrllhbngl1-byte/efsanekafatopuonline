(() => {
  const W = 960;
  const H = 520;
  const GROUND = 446;
  const GOAL_W = 84;
  const GOAL_H = 156;
  const GOAL_TOP = GROUND - GOAL_H;
  const BALL_R = 17;
  const PLAYER_R = 28;
  const POST_R = 8;
  const FIXED_DT = 1 / 60;

  const canvas = document.getElementById('c');
  const ctx = canvas.getContext('2d');
  const overlay = document.getElementById('overlay');
  const toast = document.getElementById('toast');
  const socket = typeof window.io === 'function' ? window.io() : null;

  const keys = { left: false, right: false, jump: false, kick: false };
  const bubbles = { p1: null, p2: null };
  const matchStats = { post: 0, superShot: 0 };

  let mode = 'match';
  let onlineRoom = null;
  let mySide = 'p1';
  let isReady = false;
  let rematchSent = false;
  let rematchState = { p1: false, p2: false };
  let running = false;
  let goalPauseUntil = 0;
  let goalBadgeTimer = null;
  let acc = 0;
  let lastTs = performance.now();
  let trail = [];
  let currentProfile = null;
  let lbData = { rows: [], allUsers: [], totalPlayers: 0 };

  function makePlayer(side) {
    const left = side === 'p1';
    return {
      side,
      x: left ? 250 : W - 250,
      y: GROUND,
      vx: 0,
      vy: 0,
      facing: left ? 1 : -1,
      scaleY: 1,
      kickAnim: 0,
      bars: { power: 0, freeze: 0, giant: 0 },
      armedPower: false,
      frozenUntil: 0,
      giantUntil: 0
    };
  }

  const state = {
    timeLeft: 60,
    score: [0, 0],
    simTime: 0,
    diff: 'medium',
    ball: { x: W / 2, y: GROUND - 170, vx: 0, vy: 0, spin: 0, fire: false },
    p1: makePlayer('p1'),
    p2: makePlayer('p2')
  };

  function showToast(text) {
    toast.textContent = text;
    toast.classList.add('show');
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => toast.classList.remove('show'), 1200);
  }

  function setOverheadBubble(side, text) {
    const clean = String(text || '').trim().slice(0, 26);
    if (!clean) return;
    bubbles[side === 'p2' ? 'p2' : 'p1'] = { text: clean, expiresAt: performance.now() + 2000 };
  }

  function updateRematchUI() {
    document.getElementById('rematchSummary').textContent =
      `Özet — 🧱 Direk: ${matchStats.post} • 🔥 Süper Şut: ${matchStats.superShot}`;
    const p1Name = document.getElementById('p1Name').textContent || 'P1';
    const p2Name = document.getElementById('p2Name').textContent || 'P2';
    const b1 = document.getElementById('rematchP1');
    const b2 = document.getElementById('rematchP2');
    b1.textContent = `${p1Name}: ${rematchState.p1 ? '✅ Kabul Edildi' : '⏳ Bekleniyor'}`;
    b2.textContent = `${p2Name}: ${rematchState.p2 ? '✅ Kabul Edildi' : '⏳ Bekleniyor'}`;
    b1.classList.toggle('accepted', Boolean(rematchState.p1));
    b2.classList.toggle('accepted', Boolean(rematchState.p2));
  }

  function resetStats() {
    matchStats.post = 0;
    matchStats.superShot = 0;
    document.getElementById('statPost').textContent = '0';
    document.getElementById('statSuper').textContent = '0';
    updateRematchUI();
  }

  function triggerGoalHud(scorerSide) {
    const box = document.getElementById('scoreBox');
    const badge = document.getElementById('goalBadge');
    const side = scorerSide === 'p2' ? 'p2' : 'p1';
    const name = side === 'p1' ? document.getElementById('p1Name').textContent : document.getElementById('p2Name').textContent;
    badge.textContent = `⚽ GOL: ${name} (${side.toUpperCase()})`;
    badge.classList.add('show');
    box.classList.remove('goal-flash');
    void box.offsetWidth;
    box.classList.add('goal-flash');
    clearTimeout(goalBadgeTimer);
    goalBadgeTimer = setTimeout(() => {
      badge.classList.remove('show');
      box.classList.remove('goal-flash');
    }, 1800);
  }

  function resetPositions() {
    state.p1.x = 250; state.p1.y = GROUND; state.p1.vx = 0; state.p1.vy = 0; state.p1.facing = 1; state.p1.armedPower = false;
    state.p2.x = W - 250; state.p2.y = GROUND; state.p2.vx = 0; state.p2.vy = 0; state.p2.facing = -1; state.p2.armedPower = false;
    state.ball = { x: W / 2, y: GROUND - 170, vx: 0, vy: 0, spin: 0, fire: false };
    trail = [];
  }

  function startAiMatch() {
    if (onlineRoom && socket) socket.emit('leave_room');
    mode = 'ai';
    mySide = 'p1';
    state.diff = document.getElementById('diff').value || 'medium';
    state.timeLeft = Number(document.getElementById('duration').value) || 60;
    state.score = [0, 0];
    state.p1 = makePlayer('p1');
    state.p2 = makePlayer('p2');
    rematchState = { p1: false, p2: false };
    resetStats();
    resetPositions();
    running = true;
    document.getElementById('p1Name').textContent = currentProfile?.username || 'Sen';
    document.getElementById('p2Name').textContent = 'AI Rakip';
    document.getElementById('rematchBox').classList.add('hidden-panel');
    overlay.classList.add('hidden');
    showToast('BAŞLA!');
  }

  function useSkill(name) {
    if (!running) return;
    const p = state[mySide] || state.p1;
    if (name === 'power' && p.bars.power >= 100) {
      p.bars.power = 0;
      p.armedPower = true;
      showToast('🔥 SÜPER ŞUT KURULDU');
    } else if (name === 'freeze' && p.bars.freeze >= 100) {
      p.bars.freeze = 0;
      state.p2.frozenUntil = state.simTime + 3.2;
      showToast('❄️ RAKİP DONDURULDU');
    } else if (name === 'giant' && p.bars.giant >= 100) {
      p.bars.giant = 0;
      p.giantUntil = state.simTime + 6.0;
      showToast('📏 DEV MOD');
    }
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
    if (p2.bars.power >= 100 && kick) {
      p2.bars.power = 0;
      p2.armedPower = true;
    }
    return { move, jump, kick, speed: cfg.speed };
  }

  function stepPlayer(p, ctrl, now) {
    const frozen = now < p.frozenUntil;
    const giant = now < p.giantUntil;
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
    } else {
      p.vx *= 0.8;
    }
    p.vy += 1480 * FIXED_DT;
    p.x = Math.max(PLAYER_R + 10, Math.min(W - PLAYER_R - 10, p.x + p.vx * FIXED_DT));
    p.y += p.vy * FIXED_DT;
    if (p.y > GROUND) { p.y = GROUND; p.vy = 0; }
  }

  function collideBallWithPlayer(p, kicking) {
    const b = state.ball;
    const headY = p.y - PLAYER_R * (0.95 + (p.scaleY - 1) * 0.65);
    const dx = b.x - p.x;
    const dy = b.y - headY;
    const dist = Math.hypot(dx, dy);
    const minD = BALL_R + PLAYER_R + (p.scaleY - 1) * 12;
    if (dist >= minD || dist < 0.001) return;
    const nx = dx / dist;
    const ny = dy / dist;
    b.x = p.x + nx * minD;
    b.y = headY + ny * minD;
    const isSuper = p.armedPower && kicking;
    const mult = isSuper ? 1.9 : kicking ? 1.45 : 1.05;
    const speed = Math.max(420, Math.hypot(p.vx, p.vy) * 1.15 + (kicking ? 320 : 120));
    b.vx = nx * speed * mult + p.vx * 0.3;
    b.vy = Math.min(-210, ny * speed * mult * 0.92 + p.vy * 0.25);
    b.fire = isSuper;
    if (isSuper) {
      p.armedPower = false;
      p.kickAnim = 1;
      matchStats.superShot += 1;
      document.getElementById('statSuper').textContent = String(matchStats.superShot);
      updateRematchUI();
      showToast('🔥 SÜPER ŞUT!');
    }
  }

  function stepPhysics() {
    state.simTime += FIXED_DT;
    const now = state.simTime;

    if (mode === 'ai' && running) {
      state.timeLeft = Math.max(0, state.timeLeft - FIXED_DT);
      if (state.timeLeft <= 0) {
        running = false;
        const [a, b] = state.score;
        document.getElementById('rematchText').textContent =
          a === b ? `Berabere (${a}-${b})` : a > b ? `Kazandın! (${a}-${b})` : `AI Kazandı (${a}-${b})`;
        updateRematchUI();
        document.getElementById('rematchBox').classList.remove('hidden-panel');
        overlay.classList.remove('hidden');
      }
    }

    const p1Ctrl = { move: (keys.right ? 1 : 0) - (keys.left ? 1 : 0), jump: keys.jump, kick: keys.kick, speed: 355 };
    const p2Ctrl = mode === 'ai' ? aiDecision(state.p2, state.ball, now) : { move: 0, jump: false, kick: false, speed: 355 };
    stepPlayer(state.p1, p1Ctrl, now);
    stepPlayer(state.p2, p2Ctrl, now);

    if (now < goalPauseUntil) return;

    const b = state.ball;
    b.vy += 980 * FIXED_DT;
    b.vx *= 0.994;
    b.x += b.vx * FIXED_DT;
    b.y += b.vy * FIXED_DT;
    b.spin += b.vx * FIXED_DT * 0.04;

    if (b.y - BALL_R < 10) { b.y = 10 + BALL_R; b.vy = Math.abs(b.vy) * 0.78; }
    if (b.y + BALL_R > GROUND) { b.y = GROUND - BALL_R; b.vy = -Math.abs(b.vy) * 0.72; b.vx *= 0.88; }
    if (b.x - BALL_R < 8) { b.x = 8 + BALL_R; b.vx = Math.abs(b.vx) * 0.6; }
    if (b.x + BALL_R > W - 8) { b.x = W - 8 - BALL_R; b.vx = -Math.abs(b.vx) * 0.6; }

    let postHit = false;
    for (const post of [{ x: GOAL_W, y: GOAL_TOP }, { x: W - GOAL_W, y: GOAL_TOP }]) {
      const dx = b.x - post.x;
      const dy = b.y - post.y;
      const dist = Math.hypot(dx, dy);
      const minD = BALL_R + POST_R;
      if (dist < minD && dist > 0.001) {
        const nx = dx / dist;
        const ny = dy / dist;
        b.x = post.x + nx * (minD + 2);
        b.y = post.y + ny * (minD + 2);
        const dot = b.vx * nx + b.vy * ny;
        if (dot < 0) {
          b.vx = (b.vx - 2 * dot * nx) * 0.86;
          b.vy = (b.vy - 2 * dot * ny) * 0.86;
          b.fire = false;
          postHit = true;
          matchStats.post += 1;
          document.getElementById('statPost').textContent = String(matchStats.post);
          updateRematchUI();
        }
      }
    }

    collideBallWithPlayer(state.p1, keys.kick || state.p1.kickAnim > 0.15);
    collideBallWithPlayer(state.p2, p2Ctrl.kick || state.p2.kickAnim > 0.15);

    const inGoalHeight = b.y > GOAL_TOP + BALL_R * 0.75;
    const leftGoal = b.x + BALL_R < GOAL_W - POST_R;
    const rightGoal = b.x - BALL_R > W - GOAL_W + POST_R;
    if (!postHit && running && inGoalHeight && (leftGoal || rightGoal)) {
      const scorerSide = leftGoal ? 'p2' : 'p1';
      state.score[scorerSide === 'p1' ? 0 : 1] += 1;
      goalPauseUntil = now + 1.5;
      triggerGoalHud(scorerSide);
      showToast(scorerSide === 'p1' ? 'GOL! ⚽' : 'RAKİP GOLÜ');
      if (mode === 'match' && socket && mySide === scorerSide) {
        socket.emit('report_goal', { scorer: scorerSide });
      }
      setTimeout(resetPositions, 1450);
    }

    trail.push({ x: b.x, y: b.y, fire: b.fire });
    if (trail.length > 16) trail.shift();
  }

  function syncHud() {
    document.getElementById('s1').textContent = String(state.score[0]);
    document.getElementById('s2').textContent = String(state.score[1]);
    document.getElementById('clock').textContent = `${Math.ceil(state.timeLeft)}s`;
    const mine = state[mySide] || state.p1;
    const setBar = (idB, idP, idBtn, val) => {
      const pct = Math.floor(val || 0);
      document.getElementById(idB).style.width = `${pct}%`;
      document.getElementById(idP).textContent = `${pct}%`;
      document.getElementById(idBtn).classList.toggle('ready', pct >= 100);
    };
    setBar('barPower', 'pctPower', 'btnPower', mine.bars.power);
    setBar('barFreeze', 'pctFreeze', 'btnFreeze', mine.bars.freeze);
    setBar('barGiant', 'pctGiant', 'btnGiant', mine.bars.giant);
  }

  function drawGoal(x, isLeft) {
    ctx.save();
    ctx.strokeStyle = '#f8fafc';
    ctx.lineWidth = 6;
    ctx.beginPath();
    ctx.moveTo(x, GROUND);
    ctx.lineTo(x, GOAL_TOP);
    ctx.lineTo(isLeft ? 8 : W - 8, GOAL_TOP);
    ctx.stroke();
    ctx.restore();
  }

  function drawPlayer(p, color, now) {
    const headY = p.y - PLAYER_R * (0.95 + (p.scaleY - 1) * 0.65);
    ctx.save();
    ctx.translate(p.x, headY);
    ctx.scale(p.facing, p.scaleY);
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(0, 0, PLAYER_R, 0, Math.PI * 2);
    ctx.fill();
    ctx.lineWidth = 3;
    ctx.strokeStyle = p.armedPower ? '#fb923c' : '#ffffff';
    ctx.stroke();
    ctx.fillStyle = '#fff';
    ctx.beginPath();
    ctx.arc(10, -4, 5, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#0f172a';
    ctx.beginPath();
    ctx.arc(11.5, -4, 2.3, 0, Math.PI * 2);
    ctx.fill();
    if (now < p.frozenUntil) {
      ctx.fillStyle = 'rgba(125, 211, 252, 0.45)';
      ctx.fillRect(-32, -32, 64, 64);
    }
    ctx.restore();

    const b = bubbles[p.side];
    if (b && performance.now() < b.expiresAt) {
      ctx.save();
      ctx.font = '800 13px system-ui, sans-serif';
      const bw = ctx.measureText(b.text).width + 22;
      ctx.fillStyle = p.side === 'p1' ? 'rgba(220, 38, 38, 0.94)' : 'rgba(2, 132, 199, 0.94)';
      ctx.beginPath();
      ctx.roundRect(p.x - bw / 2, headY - PLAYER_R - 36, bw, 26, 10);
      ctx.fill();
      ctx.fillStyle = '#fff';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(b.text, p.x, headY - PLAYER_R - 23);
      ctx.restore();
    }
  }

  function draw() {
    ctx.clearRect(0, 0, W, H);
    const sky = ctx.createLinearGradient(0, 0, 0, GROUND);
    sky.addColorStop(0, '#0f172a');
    sky.addColorStop(1, '#1e293b');
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, W, GROUND);
    ctx.fillStyle = '#15803d';
    ctx.fillRect(0, GROUND, W, H - GROUND);
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(0, GROUND);
    ctx.lineTo(W, GROUND);
    ctx.stroke();

    drawGoal(GOAL_W, true);
    drawGoal(W - GOAL_W, false);

    for (let i = 0; i < trail.length; i += 1) {
      const t = trail[i];
      ctx.fillStyle = t.fire ? `rgba(251,146,60,${(i + 1) / 42})` : `rgba(255,255,255,${(i + 1) / 60})`;
      ctx.beginPath();
      ctx.arc(t.x, t.y, BALL_R * 0.65, 0, Math.PI * 2);
      ctx.fill();
    }

    drawPlayer(state.p1, '#dc2626', state.simTime);
    drawPlayer(state.p2, '#0284c7', state.simTime);

    const b = state.ball;
    ctx.save();
    ctx.translate(b.x, b.y);
    ctx.rotate(b.spin);
    ctx.fillStyle = b.fire ? '#fb923c' : '#ffffff';
    ctx.beginPath();
    ctx.arc(0, 0, BALL_R, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '#0f172a';
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.restore();
  }

  function loop(ts) {
    acc += Math.min((ts - lastTs) / 1000, 0.05);
    lastTs = ts;
    while (acc >= FIXED_DT) {
      stepPhysics();
      acc -= FIXED_DT;
    }
    draw();
    syncHud();
    requestAnimationFrame(loop);
  }

  function setModeTab(next) {
    mode = next === 'ai' ? 'ai' : 'match';
    document.getElementById('modeMatchBtn').classList.toggle('ghost', mode !== 'match');
    document.getElementById('modeAiBtn').classList.toggle('ghost', mode !== 'ai');
    document.getElementById('matchPanel').classList.toggle('hidden-panel', mode !== 'match');
    document.getElementById('aiPanel').classList.toggle('hidden-panel', mode !== 'ai');
    document.getElementById('infoPanel').classList.add('hidden-panel');
  }

  function renderProfile(profile) {
    currentProfile = profile;
    const btn = document.getElementById('openProfileBtn');
    const authBox = document.getElementById('authBox');
    const userCard = document.getElementById('userCard');
    if (!profile) {
      btn.textContent = '👤 Profil';
      btn.classList.remove('active');
      authBox.classList.remove('hidden-panel');
      userCard.classList.add('hidden-panel');
      renderLeaderboard(lbData);
      return;
    }
    btn.textContent = `👤 ${profile.username}`;
    btn.classList.add('active');
    authBox.classList.add('hidden-panel');
    userCard.classList.remove('hidden-panel');
    document.getElementById('userTitle').textContent = profile.username;
    document.getElementById('kPlayed').textContent = String(profile.stats.played);
    document.getElementById('kWins').textContent = String(profile.stats.wins);
    document.getElementById('kPoints').textContent = String(profile.stats.points);
    document.getElementById('kGoals').textContent = `${profile.stats.goalsFor}-${profile.stats.goalsAgainst}`;
    const hb = document.getElementById('historyBody');
    hb.innerHTML = profile.matches?.length
      ? profile.matches.map((m) => {
          const cls = m.result === 'win' ? 'pill-win' : m.result === 'loss' ? 'pill-loss' : 'pill-draw';
          const txt = m.result === 'win' ? 'Galibiyet' : m.result === 'loss' ? 'Mağlubiyet' : 'Berabere';
          return `<tr><td>${m.opponent}</td><td><strong>${m.score}</strong></td><td class="${cls}">${txt}</td></tr>`;
        }).join('')
      : '<tr><td colspan="3" class="status">Henüz maç yok.</td></tr>';
    renderLeaderboard(lbData);
  }

  function renderLeaderboard(payload) {
    if (payload && typeof payload === 'object') {
      lbData = {
        rows: Array.isArray(payload.rows) ? payload.rows : [],
        allUsers: Array.isArray(payload.allUsers) ? payload.allUsers : [],
        totalPlayers: Number(payload.totalPlayers || 0)
      };
    }
    const q = document.getElementById('lbSearch').value.trim().toLowerCase();
    const meLower = (currentProfile?.username || '').toLowerCase();
    const myEntry = meLower ? lbData.allUsers.find((u) => u.username.toLowerCase() === meLower) : null;
    const list = q ? lbData.allUsers.filter((u) => u.username.toLowerCase().includes(q)) : lbData.rows;

    document.getElementById('lbTotalBadge').textContent = q
      ? `Kayıtlı: ${lbData.totalPlayers} • Eşleşen: ${list.length}`
      : `Kayıtlı: ${lbData.totalPlayers}`;
    document.getElementById('lbMyRankBadge').textContent = !meLower
      ? 'Sıran: Giriş yap'
      : myEntry ? `Sıran: #${myEntry.rank} (${myEntry.points}p)` : 'Sıran: —';

    const body = document.getElementById('lbBody');
    if (!list.length) {
      body.innerHTML = `<tr><td colspan="5" class="status">${q ? 'Eşleşme bulunamadı.' : 'Henüz oyuncu yok.'}</td></tr>`;
      return;
    }
    const medals = { 1: '🥇', 2: '🥈', 3: '🥉' };
    body.innerHTML = list.map((r) => {
      const cls = meLower && r.username.toLowerCase() === meLower ? ' class="me-row"' : '';
      const rank = medals[r.rank] ? `${medals[r.rank]} ${r.rank}` : `#${r.rank}`;
      const av = r.goalDiff > 0 ? `+${r.goalDiff}` : String(r.goalDiff);
      return `<tr${cls}><td><strong>${rank}</strong></td><td>${r.username}</td><td><strong>${r.points}</strong></td><td>${r.wins}/${r.draws}/${r.losses}</td><td>${av}</td></tr>`;
    }).join('');
  }

  function appendChat(msg) {
    const log = document.getElementById('chatLog');
    const row = document.createElement('div');
    row.className = 'chat-row';
    const cls = msg.side === 'p2' ? 'p2' : 'p1';
    row.innerHTML = `<strong class="${cls}">${msg.name}:</strong> ${msg.text}`;
    log.appendChild(row);
    log.scrollTop = log.scrollHeight;
    if (msg.side !== 'system') setOverheadBubble(msg.side, msg.text);
  }

  document.getElementById('modeMatchBtn').onclick = () => setModeTab('match');
  document.getElementById('modeAiBtn').onclick = () => setModeTab('ai');
  document.getElementById('modeInfoBtn').onclick = () => document.getElementById('infoPanel').classList.toggle('hidden-panel');
  document.getElementById('openLobbyBtn').onclick = () => overlay.classList.remove('hidden');

  const profileModal = document.getElementById('profileModal');
  function switchModalTab(tab) {
    const isLb = tab === 'lb';
    document.getElementById('tabProfileBtn').classList.toggle('ghost', isLb);
    document.getElementById('tabLbBtn').classList.toggle('ghost', !isLb);
    document.getElementById('profilePanel').classList.toggle('hidden-panel', isLb);
    document.getElementById('lbPanel').classList.toggle('hidden-panel', !isLb);
    if (isLb) socket?.emit('get_leaderboard');
  }
  document.getElementById('openProfileBtn').onclick = () => {
    profileModal.classList.add('show');
    socket?.emit('get_profile');
    socket?.emit('get_leaderboard');
  };
  document.getElementById('closeModalBtn').onclick = () => profileModal.classList.remove('show');
  document.getElementById('tabProfileBtn').onclick = () => switchModalTab('profile');
  document.getElementById('tabLbBtn').onclick = () => switchModalTab('lb');
  document.getElementById('lbRefreshBtn').onclick = () => socket?.emit('get_leaderboard');
  document.getElementById('lbSearch').addEventListener('input', () => renderLeaderboard(lbData));
  document.getElementById('lbClearBtn').onclick = () => {
    document.getElementById('lbSearch').value = '';
    renderLeaderboard(lbData);
  };

  document.getElementById('registerBtn').onclick = () => socket?.emit('auth_register', {
    username: document.getElementById('authUser').value,
    password: document.getElementById('authPass').value
  });
  document.getElementById('loginBtn').onclick = () => socket?.emit('auth_login', {
    username: document.getElementById('authUser').value,
    password: document.getElementById('authPass').value
  });
  document.getElementById('logoutBtn').onclick = () => {
    localStorage.removeItem('kt_v2_token');
    socket?.emit('auth_logout');
  };
  document.getElementById('queueJoinBtn').onclick = () => {
    mode = 'match';
    socket?.emit('queue_join', { guestName: currentProfile?.username || 'Misafir' });
  };
  document.getElementById('queueLeaveBtn').onclick = () => socket?.emit('queue_leave');
  document.getElementById('readyBtn').onclick = () => {
    isReady = !isReady;
    document.getElementById('readyBtn').textContent = isReady ? 'Hazır (İptal)' : 'Hazırım';
    socket?.emit('set_ready', isReady);
  };
  document.getElementById('leaveRoomBtn').onclick = () => socket?.emit('leave_room');
  document.getElementById('startAiBtn').onclick = startAiMatch;

  document.getElementById('rematchBtn').onclick = () => {
    if (mode === 'ai') { startAiMatch(); return; }
    if (rematchSent) return;
    rematchSent = true;
    rematchState[mySide] = true;
    updateRematchUI();
    socket?.emit('request_rematch');
  };

  document.getElementById('chatForm').onsubmit = (e) => {
    e.preventDefault();
    const inp = document.getElementById('chatInput');
    const txt = inp.value.trim();
    if (!txt) return;
    inp.value = '';
    if (onlineRoom && socket) socket.emit('chat_message', txt);
    else appendChat({ side: mySide, name: currentProfile?.username || 'Sen', text: txt });
  };

  document.getElementById('quickChips').addEventListener('click', (e) => {
    const btn = e.target.closest('.chip');
    if (!btn) return;
    const txt = btn.dataset.msg;
    if (onlineRoom && socket) socket.emit('chat_message', txt);
    else appendChat({ side: mySide, name: currentProfile?.username || 'Sen', text: txt });
  });

  document.getElementById('btnPower').onclick = () => useSkill('power');
  document.getElementById('btnFreeze').onclick = () => useSkill('freeze');
  document.getElementById('btnGiant').onclick = () => useSkill('giant');

  if (socket) {
    socket.on('connect', () => {
      const saved = localStorage.getItem('kt_v2_token');
      if (saved) socket.emit('auth_resume', { token: saved });
      document.getElementById('statusText').textContent = 'Sunucuya bağlandı. Eşleşmeye veya AI moda geçebilirsin.';
    });
    socket.on('connect_error', () => {
      document.getElementById('statusText').textContent = 'Socket bağlantısı yok; AI Modu yine oynanabilir.';
    });
    socket.on('auth_result', (res) => {
      if (res.ok && res.token) localStorage.setItem('kt_v2_token', res.token);
      else if (!res.ok && !res.silent) localStorage.removeItem('kt_v2_token');
      if (res.message) document.getElementById('authStatus').textContent = res.message;
      renderProfile(res.ok ? res.profile : null);
    });
    socket.on('profile_data', renderProfile);
    socket.on('leaderboard_data', renderLeaderboard);
    socket.on('queue_status', (st) => {
      document.getElementById('queueJoinBtn').disabled = Boolean(st.queued);
      document.getElementById('queueLeaveBtn').disabled = !st.queued;
      if (st.matched) document.getElementById('queueText').textContent = `Eşleşildi! Rakip: ${st.opponent} (${st.code})`;
      else if (st.queued) document.getElementById('queueText').textContent = `Rakip aranıyor... (${st.position}/${st.queueSize})`;
      else document.getElementById('queueText').textContent = 'Rastgele online rakip ile eşleşmeye hazır.';
    });
    socket.on('room_joined', ({ code, side, opponent, chatHistory }) => {
      mode = 'match';
      onlineRoom = code;
      mySide = side;
      isReady = false;
      rematchSent = false;
      rematchState = { p1: false, p2: false };
      updateRematchUI();
      document.getElementById('readyBtn').disabled = false;
      document.getElementById('leaveRoomBtn').disabled = false;
      document.getElementById('readyBtn').textContent = 'Hazırım';
      document.getElementById('p1Name').textContent = side === 'p1' ? (currentProfile?.username || 'Sen') : opponent;
      document.getElementById('p2Name').textContent = side === 'p2' ? (currentProfile?.username || 'Sen') : opponent;
      document.getElementById('chatLog').innerHTML = '';
      (chatHistory || []).forEach(appendChat);
      document.getElementById('statusText').textContent = `Eşleşme odası ${code} hazır.`;
    });
    socket.on('room_state', (st) => {
      state.score = st.score || [0, 0];
      state.timeLeft = st.timeLeft ?? 60;
      const p1 = st.players?.find((p) => p.side === 'p1');
      const p2 = st.players?.find((p) => p.side === 'p2');
      if (p1) document.getElementById('p1Name').textContent = p1.name;
      if (p2) document.getElementById('p2Name').textContent = p2.name;
    });
    socket.on('timer_sync', ({ timeLeft, score }) => {
      state.timeLeft = timeLeft;
      if (Array.isArray(score)) state.score = score;
    });
    socket.on('rematch_state', ({ ready }) => {
      rematchState = { p1: Boolean(ready?.p1), p2: Boolean(ready?.p2) };
      updateRematchUI();
    });
    socket.on('match_start', () => {
      running = true;
      rematchSent = false;
      rematchState = { p1: false, p2: false };
      resetStats();
      resetPositions();
      document.getElementById('rematchBox').classList.add('hidden-panel');
      overlay.classList.add('hidden');
      showToast('BAŞLA!');
    });
    socket.on('goal_sync', ({ score, scorer }) => {
      state.score = score || state.score;
      triggerGoalHud(scorer);
    });
    socket.on('chat_message', appendChat);
    socket.on('opponent_left', () => {
      running = false;
      overlay.classList.remove('hidden');
      appendChat({ name: 'Sistem', side: 'system', text: 'Rakip odadan ayrıldı.' });
    });
    socket.on('room_left', () => {
      onlineRoom = null;
      isReady = false;
      document.getElementById('readyBtn').disabled = true;
      document.getElementById('leaveRoomBtn').disabled = true;
    });
    socket.on('match_over', ({ score }) => {
      running = false;
      isReady = false;
      rematchSent = false;
      state.score = score || state.score;
      document.getElementById('readyBtn').textContent = 'Hazırım';
      document.getElementById('rematchText').textContent = `Maç bitti (${state.score[0]}-${state.score[1]})!`;
      updateRematchUI();
      document.getElementById('rematchBox').classList.remove('hidden-panel');
      overlay.classList.remove('hidden');
    });
  } else {
    setModeTab('ai');
    document.getElementById('statusText').textContent = 'Çevrimdışı mod: AI Maçı aktif.';
  }

  window.addEventListener('keydown', (e) => {
    if (document.activeElement?.tagName === 'INPUT') return;
    const k = e.key.toLowerCase();
    if (k === 'a' || e.key === 'ArrowLeft') keys.left = true;
    if (k === 'd' || e.key === 'ArrowRight') keys.right = true;
    if (k === 'w' || e.key === 'ArrowUp') keys.jump = true;
    if (e.code === 'Space') { e.preventDefault(); keys.kick = true; }
    if (k === 'e') useSkill('power');
    if (k === 'q') useSkill('freeze');
    if (k === 'r') useSkill('giant');
  });
  window.addEventListener('keyup', (e) => {
    const k = e.key.toLowerCase();
    if (k === 'a' || e.key === 'ArrowLeft') keys.left = false;
    if (k === 'd' || e.key === 'ArrowRight') keys.right = false;
    if (k === 'w' || e.key === 'ArrowUp') keys.jump = false;
    if (e.code === 'Space') keys.kick = false;
  });
  window.addEventListener('blur', () => {
    keys.left = keys.right = keys.jump = keys.kick = false;
  });

  requestAnimationFrame(loop);
})();
