(() => {
  window.__KT_V4_BOUND__ = true;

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
  const NAME_KEY = 'kt_v4_guest_name';

  const canvas = document.getElementById('c');
  const ctx = canvas ? canvas.getContext('2d') : null;
  const overlay = document.getElementById('overlay');
  const toast = document.getElementById('toast');
  const statusEl = document.getElementById('statusText');

  let audioCtx = null;
  let soundEnabled = true;

  function playTone(freq = 440, duration = 0.09, type = 'triangle', gainVal = 0.06) {
    if (!soundEnabled) return;
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      if (!audioCtx) audioCtx = new AC();
      if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = type;
      osc.frequency.value = freq;
      gain.gain.value = gainVal;
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start();
      osc.stop(audioCtx.currentTime + duration);
    } catch (_) {}
  }

  function loadName() {
    try {
      const saved = localStorage.getItem(NAME_KEY);
      if (saved && saved.trim()) return saved.trim().slice(0, 16);
      const created = `Oyuncu_${Math.floor(1000 + Math.random() * 9000)}`;
      localStorage.setItem(NAME_KEY, created);
      return created;
    } catch (_) {
      return 'Oyuncu';
    }
  }

  function resolveSocketUrl() {
    if (typeof window.SOCKET_URL === 'string' && window.SOCKET_URL.trim()) {
      return window.SOCKET_URL.trim();
    }
    if (window.location.protocol === 'file:') {
      return 'http://localhost:3000';
    }
    return window.location.origin;
  }

  const socket = typeof window.io === 'function'
    ? window.io(resolveSocketUrl(), {
        path: '/socket.io/',
        transports: ['websocket', 'polling'],
        reconnection: true,
        reconnectionAttempts: Infinity,
        reconnectionDelay: 800,
        reconnectionDelayMax: 4000,
        timeout: 8000
      })
    : null;

  const keys = { left: false, right: false, jump: false, kick: false };
  const bubbles = { p1: null, p2: null };
  const stats = { post: 0, superShot: 0 };

  let playerName = loadName();
  let mode = 'match';
  let roomCode = null;
  let mySide = 'p1';
  let isReady = false;
  let rematchSent = false;
  let rematchState = { p1: false, p2: false };
  let running = false;
  let goalPauseUntil = 0;
  let lastSyncAt = 0;
  let acc = 0;
  let lastTs = performance.now();
  let trail = [];
  let goalBadgeTimer = null;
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
      bootKick: 0,
      bootFire: false,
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

  function setText(id, v) {
    const el = document.getElementById(id);
    if (el) el.textContent = String(v);
  }

  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, (m) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;'
    }[m]));
  }

  function setConnStatus(text, cls) {
    if (!statusEl) return;
    statusEl.textContent = text;
    statusEl.classList.remove('online', 'offline');
    if (cls) statusEl.classList.add(cls);
  }

  function showToast(text) {
    if (!toast) return;
    toast.textContent = text;
    toast.classList.add('show');
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => toast.classList.remove('show'), 1300);
  }

  function setBubble(side, text) {
    const clean = String(text || '').trim().slice(0, 26);
    if (clean) {
      bubbles[side === 'p2' ? 'p2' : 'p1'] = {
        text: clean,
        expiresAt: performance.now() + 2000
      };
    }
  }

  function updateRematchUI() {
    setText('rematchSummary', `Özet — 🧱 Direk: ${stats.post} • 🔥 Süper Şut: ${stats.superShot}`);
    const p1N = document.getElementById('p1Name')?.textContent || 'P1';
    const p2N = document.getElementById('p2Name')?.textContent || 'P2';
    const b1 = document.getElementById('rematchP1');
    const b2 = document.getElementById('rematchP2');
    if (b1) {
      b1.textContent = `${p1N}: ${rematchState.p1 ? '✅ Kabul' : '⏳ Bekleniyor'}`;
      b1.classList.toggle('accepted', Boolean(rematchState.p1));
    }
    if (b2) {
      b2.textContent = `${p2N}: ${rematchState.p2 ? '✅ Kabul' : '⏳ Bekleniyor'}`;
      b2.classList.toggle('accepted', Boolean(rematchState.p2));
    }
  }

  function resetPositions() {
    state.p1 = {
      ...state.p1,
      x: 250,
      y: GROUND,
      vx: 0,
      vy: 0,
      facing: 1,
      kickAnim: 0,
      bootKick: 0,
      armedPower: false,
      bootFire: false
    };
    state.p2 = {
      ...state.p2,
      x: W - 250,
      y: GROUND,
      vx: 0,
      vy: 0,
      facing: -1,
      kickAnim: 0,
      bootKick: 0,
      armedPower: false,
      bootFire: false
    };
    state.ball = { x: W / 2, y: GROUND - 170, vx: 0, vy: 0, spin: 0, fire: false };
    trail = [];
  }

  function triggerGoalHud(scorerSide) {
    const box = document.getElementById('scoreBox');
    const badge = document.getElementById('goalBadge');
    const side = scorerSide === 'p2' ? 'p2' : 'p1';
    const name =
      (side === 'p1'
        ? document.getElementById('p1Name')?.textContent
        : document.getElementById('p2Name')?.textContent) || 'Oyuncu';

    if (badge) {
      badge.textContent = `⚽ GOL: ${name}`;
      badge.classList.add('show');
    }
    if (box) {
      box.classList.remove('goal-flash');
      void box.offsetWidth;
      box.classList.add('goal-flash');
    }
    playTone(660, 0.16, 'triangle', 0.08);
    clearTimeout(goalBadgeTimer);
    goalBadgeTimer = setTimeout(() => {
      badge?.classList.remove('show');
      box?.classList.remove('goal-flash');
    }, 1700);
  }

  function startAiMatch() {
    if (roomCode && socket?.connected) socket.emit('leave_room');
    roomCode = null;
    mode = 'ai';
    mySide = 'p1';
    state.diff = document.getElementById('diff')?.value || 'medium';
    state.timeLeft = Number(document.getElementById('duration')?.value) || 60;
    state.score = [0, 0];
    state.p1 = makePlayer('p1');
    state.p2 = makePlayer('p2');
    rematchState = { p1: false, p2: false };
    stats.post = 0;
    stats.superShot = 0;
    setText('statPost', 0);
    setText('statSuper', 0);
    updateRematchUI();
    resetPositions();
    running = true;
    setText('p1Name', playerName);
    setText('p2Name', 'AI Rakip');
    document.getElementById('rematchBox')?.classList.add('hidden-panel');
    overlay?.classList.add('hidden');
    playTone(520, 0.12, 'sine', 0.07);
    showToast('BAŞLA!');
  }

  function emitSync(force = false, extra = {}) {
    if (!roomCode || !socket?.connected || !running) return;
    const nowMs = performance.now();
    if (!force && nowMs - lastSyncAt < 60) return;
    lastSyncAt = nowMs;

    const mine = state[mySide] || state.p1;
    const opp = mySide === 'p1' ? state.p2 : state.p1;
    socket.emit('player_sync', {
      side: mySide,
      x: mine.x,
      y: mine.y,
      vx: mine.vx,
      vy: mine.vy,
      facing: mine.facing,
      scaleY: mine.scaleY,
      kickAnim: mine.kickAnim,
      bootKick: mine.kickAnim,
      armedPower: mine.armedPower,
      bootFire: mine.armedPower,
      frozen: state.simTime < opp.frozenUntil,
      giant: state.simTime < mine.giantUntil,
      ball: mySide === 'p1' ? state.ball : undefined,
      ...extra
    });
  }

  function useSkill(name) {
    if (!running) return;
    const mine = state[mySide] || state.p1;
    const opp = mySide === 'p1' ? state.p2 : state.p1;

    if (name === 'power' && mine.bars.power >= 100) {
      mine.bars.power = 0;
      mine.armedPower = true;
      mine.bootFire = true;
      playTone(740, 0.14, 'sawtooth', 0.06);
      showToast('🔥 SÜPER ŞUT KURULDU');
      emitSync(true, { skill: 'power' });
    } else if (name === 'freeze' && mine.bars.freeze >= 100) {
      mine.bars.freeze = 0;
      opp.frozenUntil = state.simTime + 3.2;
      playTone(320, 0.22, 'sine', 0.07);
      showToast('❄️ RAKİP DONDURULDU');
      emitSync(true, { skill: 'freeze' });
    } else if (name === 'giant' && mine.bars.giant >= 100) {
      mine.bars.giant = 0;
      mine.giantUntil = state.simTime + 6.0;
      playTone(210, 0.24, 'triangle', 0.08);
      showToast('📏 UZAYAN BOY AKTİF');
      emitSync(true, { skill: 'giant' });
    }
  }

  function aiControl(p2, ball, now) {
    if (now < p2.frozenUntil) return { move: 0, jump: false, kick: false, speed: 300 };
    const cfg = {
      easy: { speed: 235, jumpRange: 85, kickRange: 66 },
      medium: { speed: 315, jumpRange: 118, kickRange: 78 },
      hard: { speed: 385, jumpRange: 150, kickRange: 90 }
    }[state.diff] || { speed: 315, jumpRange: 118, kickRange: 78 };

    const targetX = ball.x > W * 0.52 ? ball.x + 18 : W - 135;
    const move = p2.x < targetX - 12 ? 1 : p2.x > targetX + 12 ? -1 : 0;
    const dist = Math.hypot(ball.x - p2.x, ball.y - (p2.y - 24));
    const kick = dist < cfg.kickRange;

    if (p2.bars.power >= 100 && kick) {
      p2.bars.power = 0;
      p2.armedPower = true;
      p2.bootFire = true;
    }
    if (p2.bars.giant >= 100 && ball.y < GROUND - 130) {
      p2.bars.giant = 0;
      p2.giantUntil = now + 5.0;
    }
    return {
      move,
      jump: dist < cfg.jumpRange && ball.y < GROUND - 55 && p2.y >= GROUND - 1,
      kick,
      speed: cfg.speed
    };
  }

  function stepPlayer(p, ctrl, now) {
    const isGiant = now < p.giantUntil;
    const isFrozen = now < p.frozenUntil;
    p.scaleY += ((isGiant ? 1.65 : 1) - p.scaleY) * 0.22;
    p.bars.power = Math.min(100, p.bars.power + FIXED_DT * 11);
    p.bars.freeze = Math.min(100, p.bars.freeze + FIXED_DT * 7.8);
    p.bars.giant = Math.min(100, p.bars.giant + FIXED_DT * 8.6);
    p.kickAnim = Math.max(0, p.kickAnim - FIXED_DT * 5.4);
    p.bootKick = p.kickAnim;
    p.bootFire = p.armedPower;

    if (now >= goalPauseUntil && !isFrozen) {
      p.vx = ctrl.move * (ctrl.speed || 355);
      if (ctrl.move !== 0) p.facing = ctrl.move;
      if (ctrl.jump && p.y >= GROUND - 0.5) {
        p.vy = isGiant ? -670 : -615;
        playTone(280, 0.07, 'sine', 0.04);
      }
      if (ctrl.kick) p.kickAnim = Math.max(p.kickAnim, 0.88);
    } else {
      p.vx *= isFrozen ? 0.5 : 0.82;
    }

    p.vy += 1480 * FIXED_DT;
    p.x = Math.max(PLAYER_R + 10, Math.min(W - PLAYER_R - 10, p.x + p.vx * FIXED_DT));
    p.y += p.vy * FIXED_DT;
    if (p.y > GROUND) {
      p.y = GROUND;
      p.vy = 0;
    }
  }

  function getBootTip(p) {
    const headY = p.y - PLAYER_R * (0.95 + (p.scaleY - 1) * 0.72);
    const footBaseY = headY + PLAYER_R * (0.92 + (p.scaleY - 1) * 0.25);
    const swing = Math.sin(Math.min(1, p.kickAnim) * Math.PI);
    const reachX = 34 + swing * 24;
    const liftY = -4 - swing * 18;
    return {
      x: p.x + p.facing * reachX,
      y: Math.min(GROUND - BALL_R * 0.4, footBaseY + liftY),
      swing,
      radius: 16
    };
  }

  function collideBootWithBall(p, kicking, now) {
    if (now < p.frozenUntil) return false;
    const boot = getBootTip(p);
    const b = state.ball;
    const dx = b.x - boot.x;
    const dy = b.y - boot.y;
    const dist = Math.hypot(dx, dy);
    const minD = BALL_R + boot.radius;
    if (dist >= minD || dist < 0.001) return false;

    const activeKick = kicking || p.kickAnim > 0.14;
    if (!activeKick && !p.armedPower) return false;

    const nx = dx / dist;
    const ny = dy / dist;
    b.x = boot.x + nx * (minD + 1.5);
    b.y = boot.y + ny * (minD + 1.5);

    const isSuper = Boolean(p.armedPower);
    const powerMult = isSuper ? 2.05 : kicking ? 1.55 : 1.18;
    const shotSpeed = Math.max(460, (360 + boot.swing * 440) * powerMult);

    b.vx = (nx * 0.65 + p.facing * 0.75) * shotSpeed + p.vx * 0.25;
    b.vy = Math.min(-240, (ny * 0.6 - 0.52) * shotSpeed * 0.72 + p.vy * 0.2);
    b.spin += p.facing * (isSuper ? 0.55 : 0.32);
    b.fire = isSuper;

    if (isSuper) {
      p.armedPower = false;
      p.bootFire = false;
      p.kickAnim = 1;
      stats.superShot += 1;
      setText('statSuper', stats.superShot);
      updateRematchUI();
      playTone(880, 0.15, 'sawtooth', 0.075);
      showToast('🔥 KRAMPONLA SÜPER ŞUT!');
    } else {
      p.kickAnim = Math.max(p.kickAnim, 0.9);
      playTone(210, 0.07, 'triangle', 0.05);
    }

    emitSync(true, { ball: b });
    return true;
  }

  function collideBall(p, kicking) {
    const b = state.ball;
    const extraReach = Math.max(0, p.scaleY - 1) * 24;
    const headY = p.y - (PLAYER_R + extraReach * 0.7);
    const dx = b.x - p.x;
    const dy = b.y - headY;
    const dist = Math.hypot(dx, dy);
    const minD = BALL_R + PLAYER_R + extraReach * 0.45;
    if (dist >= minD || dist < 0.001) return;

    const nx = dx / dist;
    const ny = dy / dist;
    b.x = p.x + nx * minD;
    b.y = headY + ny * minD;

    const isFrozen = state.simTime < p.frozenUntil;
    const superHit = p.armedPower && (kicking || !isFrozen);
    const mult = superHit ? 1.95 : kicking ? 1.48 : 1.08;
    const speed = Math.max(430, Math.hypot(p.vx, p.vy) * 1.15 + (kicking ? 340 : 130));

    b.vx = nx * speed * mult + p.vx * 0.32;
    b.vy = Math.min(-220, ny * speed * mult * 0.94 + p.vy * 0.25);
    b.fire = superHit;

    if (superHit) {
      p.armedPower = false;
      p.bootFire = false;
      p.kickAnim = 1;
      stats.superShot += 1;
      setText('statSuper', stats.superShot);
      updateRematchUI();
      playTone(880, 0.14, 'sawtooth', 0.07);
      showToast('🔥 SÜPER ŞUT!');
    } else if (kicking) {
      playTone(190, 0.06, 'triangle', 0.04);
    }
  }

  function stepPhysics() {
    state.simTime += FIXED_DT;
    const now = state.simTime;
    const isOnline = mode === 'match' && Boolean(roomCode);

    if (mode === 'ai' && running) {
      state.timeLeft = Math.max(0, state.timeLeft - FIXED_DT);
      if (state.timeLeft <= 0) {
        running = false;
        const [a, b] = state.score;
        setText(
          'rematchText',
          a === b ? `Berabere (${a}-${b})` : a > b ? `Kazandın! (${a}-${b})` : `AI Kazandı (${a}-${b})`
        );
        updateRematchUI();
        document.getElementById('rematchBox')?.classList.remove('hidden-panel');
        overlay?.classList.remove('hidden');
      }
    }

    const localCtrl = {
      move: (keys.right ? 1 : 0) - (keys.left ? 1 : 0),
      jump: keys.jump,
      kick: keys.kick,
      speed: 355
    };
    const p1Ctrl = isOnline ? (mySide === 'p1' ? localCtrl : { move: 0, jump: false, kick: false }) : localCtrl;
    const p2Ctrl = isOnline
      ? (mySide === 'p2' ? localCtrl : { move: 0, jump: false, kick: false })
      : aiControl(state.p2, state.ball, now);

    stepPlayer(state.p1, p1Ctrl, now);
    stepPlayer(state.p2, p2Ctrl, now);
    emitSync(false);

    if (now < goalPauseUntil) return;
    if (isOnline && mySide === 'p2') {
      trail.push({ x: state.ball.x, y: state.ball.y, fire: state.ball.fire });
      if (trail.length > 16) trail.shift();
      return;
    }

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
          stats.post += 1;
          setText('statPost', stats.post);
          updateRematchUI();
          playTone(540, 0.08, 'square', 0.03);
        }
      }
    }

    const p1Kick = keys.kick || state.p1.kickAnim > 0.15;
    const p2Kick = p2Ctrl.kick || state.p2.kickAnim > 0.15;
    const bootHitP1 = collideBootWithBall(state.p1, p1Kick, now);
    const bootHitP2 = collideBootWithBall(state.p2, p2Kick, now);
    if (!bootHitP1) collideBall(state.p1, p1Kick);
    if (!bootHitP2) collideBall(state.p2, p2Kick);

    const leftGoal = b.x + BALL_R < GOAL_W - POST_R;
    const rightGoal = b.x - BALL_R > W - GOAL_W + POST_R;
    if (!postHit && running && b.y > GOAL_TOP + BALL_R * 0.75 && (leftGoal || rightGoal)) {
      const scorer = leftGoal ? 'p2' : 'p1';
      goalPauseUntil = now + 1.5;
      if (isOnline) {
        if (mySide === 'p1' && socket?.connected) socket.emit('report_goal', { scorer });
      } else {
        state.score[scorer === 'p1' ? 0 : 1] += 1;
        triggerGoalHud(scorer);
        showToast(scorer === 'p1' ? 'GOL! ⚽' : 'RAKİP GOLÜ');
      }
      setTimeout(resetPositions, 1450);
    }

    trail.push({ x: b.x, y: b.y, fire: b.fire });
    if (trail.length > 16) trail.shift();
  }

  function drawBoot(p, accentColor, now) {
    if (!ctx) return;
    const isFrozen = now < p.frozenUntil;
    const headY = p.y - PLAYER_R * (0.95 + (p.scaleY - 1) * 0.72);
    const footBaseY = headY + PLAYER_R * (0.92 + (p.scaleY - 1) * 0.25);
    const swing = Math.sin(Math.min(1, p.kickAnim) * Math.PI);
    const angle = -0.18 - swing * 1.05;

    ctx.save();
    ctx.translate(p.x + p.facing * 6, footBaseY);
    ctx.scale(p.facing, 1);
    ctx.rotate(angle);

    if (swing > 0.15) {
      ctx.strokeStyle = p.armedPower ? 'rgba(251, 146, 60, 0.85)' : 'rgba(255, 255, 255, 0.45)';
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.arc(14, 2, 24, -0.9, 0.35);
      ctx.stroke();
    }

    ctx.fillStyle = '#0f172a';
    ctx.beginPath();
    ctx.roundRect(-8, -14, 15, 16, 4);
    ctx.fill();

    ctx.fillStyle = p.armedPower ? '#fb923c' : accentColor;
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(-12, -4);
    ctx.lineTo(8, -6);
    ctx.quadraticCurveTo(28, -5, 34, 4);
    ctx.quadraticCurveTo(35, 10, 24, 11);
    ctx.lineTo(-14, 11);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    ctx.strokeStyle = '#f8fafc';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(4, -5);
    ctx.lineTo(12, 9);
    ctx.moveTo(10, -5);
    ctx.lineTo(18, 9);
    ctx.stroke();

    ctx.fillStyle = '#e2e8f0';
    for (const sx of [-10, -2, 8, 18, 27]) ctx.fillRect(sx, 11, 4, 5);

    if (isFrozen) {
      ctx.fillStyle = 'rgba(125, 211, 252, 0.6)';
      ctx.fillRect(-16, -15, 52, 32);
    }
    ctx.restore();
  }

  function drawPlayer(p, color, now) {
    if (!ctx) return;
    drawBoot(p, color, now);

    const isFrozen = now < p.frozenUntil;
    const isGiant = p.scaleY > 1.12;
    const headY = p.y - PLAYER_R * (0.95 + (p.scaleY - 1) * 0.72);

    ctx.save();
    ctx.translate(p.x, headY);
    ctx.scale(p.facing, p.scaleY);

    if (p.armedPower) {
      ctx.strokeStyle = 'rgba(251, 146, 60, 0.9)';
      ctx.lineWidth = 5;
      ctx.beginPath();
      ctx.arc(0, 0, PLAYER_R + 7, 0, Math.PI * 2);
      ctx.stroke();
    }

    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(0, 0, PLAYER_R, 0, Math.PI * 2);
    ctx.fill();

    ctx.lineWidth = 3;
    ctx.strokeStyle = isGiant ? '#fde047' : '#ffffff';
    ctx.stroke();

    ctx.fillStyle = '#fff';
    ctx.beginPath();
    ctx.arc(10, -4, 5, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#0f172a';
    ctx.beginPath();
    ctx.arc(11.5, -4, 2.3, 0, Math.PI * 2);
    ctx.fill();

    if (isFrozen) {
      ctx.fillStyle = 'rgba(125, 211, 252, 0.55)';
      ctx.strokeStyle = '#e0f2fe';
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.roundRect(-PLAYER_R - 6, -PLAYER_R - 6, (PLAYER_R + 6) * 2, (PLAYER_R + 6) * 2, 12);
      ctx.fill();
      ctx.stroke();
    }
    ctx.restore();

    const b = bubbles[p.side];
    if (b && performance.now() < b.expiresAt) {
      ctx.save();
      ctx.font = '800 13px Poppins, sans-serif';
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
    if (!ctx) return;
    ctx.clearRect(0, 0, W, H);
    const sky = ctx.createLinearGradient(0, 0, 0, GROUND);
    sky.addColorStop(0, '#0f172a');
    sky.addColorStop(1, '#1e293b');
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, W, GROUND);
    ctx.fillStyle = '#15803d';
    ctx.fillRect(0, GROUND, W, H - GROUND);
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(0, GROUND);
    ctx.lineTo(W, GROUND);
    ctx.stroke();

    ctx.lineWidth = 6;
    ctx.beginPath();
    ctx.moveTo(GOAL_W, GROUND);
    ctx.lineTo(GOAL_W, GOAL_TOP);
    ctx.lineTo(8, GOAL_TOP);
    ctx.moveTo(W - GOAL_W, GROUND);
    ctx.lineTo(W - GOAL_W, GOAL_TOP);
    ctx.lineTo(W - 8, GOAL_TOP);
    ctx.stroke();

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
    ctx.fillStyle = b.fire ? '#fb923c' : '#fff';
    ctx.beginPath();
    ctx.arc(0, 0, BALL_R, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '#0f172a';
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.restore();
  }

  function syncHud() {
    setText('s1', state.score[0]);
    setText('s2', state.score[1]);
    setText('clock', `${Math.ceil(state.timeLeft)}s`);
    const mine = state[mySide] || state.p1;
    for (const [k, bId, pId, btnId] of [
      ['power', 'barPower', 'pctPower', 'btnPower'],
      ['freeze', 'barFreeze', 'pctFreeze', 'btnFreeze'],
      ['giant', 'barGiant', 'pctGiant', 'btnGiant']
    ]) {
      const pct = Math.floor(mine.bars[k] || 0);
      const bar = document.getElementById(bId);
      if (bar) bar.style.width = `${pct}%`;
      setText(pId, `${pct}%`);
      document.getElementById(btnId)?.classList.toggle('ready', pct >= 100);
    }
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

  function appendChat({ name, side, text }) {
    const log = document.getElementById('chatLog');
    if (!log) return;
    const div = document.createElement('div');
    div.className = 'chat-row';
    div.innerHTML = `<strong class="${side === 'p2' ? 'p2' : 'p1'}">${esc(name || 'Oyuncu')}:</strong> ${esc(text || '')}`;
    log.appendChild(div);
    log.scrollTop = log.scrollHeight;
    if (side !== 'system') setBubble(side, text);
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
    const body = document.getElementById('lbBody');
    if (!body) return;
    body.innerHTML = list.length
      ? list
          .map(
            (r) =>
              `<tr><td>#${r.rank}</td><td>${esc(r.username)}</td><td><strong>${r.points}</strong></td><td>${r.wins}/${r.draws}/${r.losses}</td><td>${r.goalDiff > 0 ? `+${r.goalDiff}` : r.goalDiff}</td></tr>`
          )
          .join('')
      : '<tr><td colspan="5" class="status">Henüz oyuncu yok.</td></tr>';
  }

  function setTab(next) {
    if (next === 'ai') mode = 'ai';
    else if (next === 'match') mode = 'match';
    document.getElementById('modeMatchBtn')?.classList.toggle('ghost', next !== 'match');
    document.getElementById('modeAiBtn')?.classList.toggle('ghost', next !== 'ai');
    document.getElementById('modeInfoBtn')?.classList.toggle('ghost', next !== 'info');
    document.getElementById('matchPanel')?.classList.toggle('hidden-panel', next !== 'match');
    document.getElementById('aiPanel')?.classList.toggle('hidden-panel', next !== 'ai');
    document.getElementById('infoPanel')?.classList.toggle('hidden-panel', next !== 'info');
  }

  document.getElementById('modeMatchBtn')?.addEventListener('click', () => setTab('match'));
  document.getElementById('modeAiBtn')?.addEventListener('click', () => setTab('ai'));
  document.getElementById('modeInfoBtn')?.addEventListener('click', () => setTab('info'));
  document.getElementById('openLobbyBtn')?.addEventListener('click', () => overlay?.classList.remove('hidden'));
  document.getElementById('closeLobbyBtn')?.addEventListener('click', () => overlay?.classList.add('hidden'));
  document.getElementById('startAiBtn')?.addEventListener('click', startAiMatch);

  const soundBtn = document.getElementById('soundBtn');
  soundBtn?.addEventListener('click', () => {
    soundEnabled = !soundEnabled;
    soundBtn.textContent = soundEnabled ? '🔊 Ses' : '🔇 Sessiz';
  });

  const nickModal = document.getElementById('profileModal');
  document.getElementById('openProfileBtn')?.addEventListener('click', () => {
    setText('userTitle', playerName);
    const inp = document.getElementById('nickInput');
    if (inp) inp.value = playerName;
    nickModal?.classList.add('show');
  });
  document.getElementById('closeModalBtn')?.addEventListener('click', () => nickModal?.classList.remove('show'));
  document.getElementById('nickForm')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const clean = String(document.getElementById('nickInput')?.value || '').trim().slice(0, 16);
    if (!clean) return;
    playerName = clean;
    try { localStorage.setItem(NAME_KEY, clean); } catch (_) {}
    setText('p1Name', playerName);
    setText('userTitle', playerName);
    const pBtn = document.getElementById('openProfileBtn');
    if (pBtn) pBtn.textContent = `👤 ${playerName}`;
    if (socket?.connected) socket.emit('guest_join', { username: playerName });
    nickModal?.classList.remove('show');
    showToast('Takma ad güncellendi');
  });

  document.getElementById('queueJoinBtn')?.addEventListener('click', () => {
    setTab('match');
    if (!socket?.connected) {
      return setText('queueText', 'Sunucu kapalı; AI Rakip sekmesinden hemen oynayabilirsin.');
    }
    socket.emit('guest_join', { username: playerName });
    socket.emit('queue_join');
  });
  document.getElementById('queueLeaveBtn')?.addEventListener('click', () => socket?.connected && socket.emit('queue_leave'));
  document.getElementById('readyBtn')?.addEventListener('click', () => {
    isReady = !isReady;
    const rBtn = document.getElementById('readyBtn');
    if (rBtn) {
      rBtn.textContent = isReady ? 'İptal' : 'Hazırım';
      rBtn.classList.toggle('ready', isReady);
    }
    if (socket?.connected) socket.emit('set_ready', isReady);
  });
  document.getElementById('leaveRoomBtn')?.addEventListener('click', () => socket?.connected && socket.emit('leave_room'));
  document.getElementById('rematchBtn')?.addEventListener('click', () => {
    if (mode === 'ai') return startAiMatch();
    if (!rematchSent && socket?.connected) {
      rematchSent = true;
      socket.emit('request_rematch');
    }
  });

  document.getElementById('lbRefreshBtn')?.addEventListener('click', () => socket?.connected && socket.emit('get_leaderboard'));
  document.getElementById('lbSearch')?.addEventListener('input', () => renderLeaderboard(lbData));
  document.getElementById('lbClearBtn')?.addEventListener('click', () => {
    const i = document.getElementById('lbSearch');
    if (i) i.value = '';
    renderLeaderboard(lbData);
  });

  document.getElementById('chatForm')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const inp = document.getElementById('chatInput');
    const txt = inp?.value.trim();
    if (!txt) return;
    inp.value = '';
    if (roomCode && socket?.connected) socket.emit('chat_message', txt);
    else appendChat({ name: playerName, side: mySide, text: txt });
  });
  document.getElementById('quickChips')?.addEventListener('click', (e) => {
    const btn = e.target.closest('.chip');
    if (!btn) return;
    const txt = btn.dataset.msg;
    if (roomCode && socket?.connected) socket.emit('chat_message', txt);
    else appendChat({ name: playerName, side: mySide, text: txt });
  });

  document.getElementById('btnPower')?.addEventListener('click', () => useSkill('power'));
  document.getElementById('btnFreeze')?.addEventListener('click', () => useSkill('freeze'));
  document.getElementById('btnGiant')?.addEventListener('click', () => useSkill('giant'));

  function bindTouch(id, key) {
    const btn = document.getElementById(id);
    if (!btn) return;
    const down = (e) => {
      e.preventDefault();
      btn.setPointerCapture?.(e.pointerId);
      keys[key] = true;
      btn.classList.add('pressed');
    };
    const up = (e) => {
      e.preventDefault();
      keys[key] = false;
      btn.classList.remove('pressed');
    };
    btn.addEventListener('pointerdown', down);
    btn.addEventListener('pointerup', up);
    btn.addEventListener('pointercancel', up);
    btn.addEventListener('lostpointercapture', up);
  }
  bindTouch('btnLeft', 'left');
  bindTouch('btnRight', 'right');
  bindTouch('btnJump', 'jump');
  bindTouch('btnKick', 'kick');

  if (socket) {
    socket.on('connect', () => {
      socket.emit('guest_join', { username: playerName });
      socket.emit('get_leaderboard');
      setConnStatus('Online sunucu bağlı.', 'online');
    });
    socket.on('disconnect', () => setConnStatus('Bağlantı koptu, yeniden bağlanıyor...', 'offline'));
    socket.on('connect_error', () => setConnStatus('Sunucuya bağlanılamadı; AI modu aktif.', 'offline'));
    socket.on('leaderboard_data', renderLeaderboard);
    socket.on('queue_status', (st = {}) => {
      const jBtn = document.getElementById('queueJoinBtn');
      const lBtn = document.getElementById('queueLeaveBtn');
      if (jBtn) jBtn.disabled = Boolean(st.queued);
      if (lBtn) lBtn.disabled = !st.queued;
      setText(
        'queueText',
        st.matched
          ? `Eşleşildi: ${st.opponent} (${st.code})`
          : st.queued
          ? `Rakip aranıyor... (${st.position || 1}/${st.queueSize || 1})`
          : (st.message || 'Hazır.')
      );
    });
    socket.on('room_joined', ({ code, side, opponent, chatHistory = [] }) => {
      roomCode = code;
      mySide = side;
      isReady = false;
      rematchSent = false;
      mode = 'match';
      setTab('match');
      const rBtn = document.getElementById('readyBtn');
      const lBtn = document.getElementById('leaveRoomBtn');
      if (rBtn) {
        rBtn.disabled = false;
        rBtn.textContent = 'Hazırım';
        rBtn.classList.remove('ready');
      }
      if (lBtn) lBtn.disabled = false;
      setText('p1Name', side === 'p1' ? playerName : opponent);
      setText('p2Name', side === 'p2' ? playerName : opponent);
      const log = document.getElementById('chatLog');
      if (log) log.innerHTML = '';
      chatHistory.forEach(appendChat);
      setConnStatus(`Oda ${code} hazır.`, 'online');
    });
    socket.on('room_state', (st = {}) => {
      state.score = st.score || [0, 0];
      state.timeLeft = st.timeLeft ?? 60;
      const p1 = st.players?.find((p) => p.side === 'p1');
      const p2 = st.players?.find((p) => p.side === 'p2');
      if (p1) setText('p1Name', p1.name);
      if (p2) setText('p2Name', p2.name);
    });
    socket.on('timer_sync', ({ timeLeft, score }) => {
      if (typeof timeLeft === 'number') state.timeLeft = timeLeft;
      if (Array.isArray(score)) state.score = score;
    });
    socket.on('match_start', () => {
      running = true;
      rematchSent = false;
      rematchState = { p1: false, p2: false };
      stats.post = 0;
      stats.superShot = 0;
      setText('statPost', 0);
      setText('statSuper', 0);
      updateRematchUI();
      resetPositions();
      document.getElementById('rematchBox')?.classList.add('hidden-panel');
      overlay?.classList.add('hidden');
      showToast('BAŞLA!');
    });
    socket.on('player_sync', (p) => {
      if (!p || p.side === mySide) return;
      const target = p.side === 'p2' ? state.p2 : state.p1;
      const mine = mySide === 'p1' ? state.p1 : state.p2;
      Object.assign(target, {
        x: Number(p.x ?? target.x),
        y: Number(p.y ?? target.y),
        vx: Number(p.vx ?? target.vx),
        vy: Number(p.vy ?? target.vy),
        facing: p.facing === -1 ? -1 : 1,
        scaleY: Number(p.scaleY ?? target.scaleY),
        kickAnim: Number(p.kickAnim ?? p.bootKick ?? target.kickAnim),
        armedPower: Boolean(p.armedPower ?? p.bootFire ?? target.armedPower)
      });
      if (p.giant) target.giantUntil = Math.max(target.giantUntil, state.simTime + 6.0);
      if (p.frozen) mine.frozenUntil = Math.max(mine.frozenUntil, state.simTime + 3.2);
      if (p.ball && mySide === 'p2') state.ball = p.ball;
    });
    socket.on('goal_sync', ({ score, scorer }) => {
      if (Array.isArray(score)) state.score = score;
      goalPauseUntil = state.simTime + 1.5;
      triggerGoalHud(scorer);
      showToast(scorer === mySide ? 'GOL! ⚽' : 'RAKİP GOLÜ');
      setTimeout(resetPositions, 1450);
    });
    socket.on('rematch_state', ({ ready = {} }) => {
      rematchState = { p1: Boolean(ready.p1), p2: Boolean(ready.p2) };
      updateRematchUI();
    });
    socket.on('chat_message', appendChat);
    socket.on('opponent_left', () => {
      running = false;
      overlay?.classList.remove('hidden');
      appendChat({ name: 'Sistem', side: 'system', text: 'Rakip ayrıldı.' });
    });
    socket.on('room_left', () => {
      roomCode = null;
      isReady = false;
      running = false;
      const rBtn = document.getElementById('readyBtn');
      const lBtn = document.getElementById('leaveRoomBtn');
      if (rBtn) {
        rBtn.disabled = true;
        rBtn.textContent = 'Hazırım';
        rBtn.classList.remove('ready');
      }
      if (lBtn) lBtn.disabled = true;
    });
    socket.on('match_over', ({ score }) => {
      running = false;
      isReady = false;
      rematchSent = false;
      if (Array.isArray(score)) state.score = score;
      const rBtn = document.getElementById('readyBtn');
      if (rBtn) {
        rBtn.textContent = 'Hazırım';
        rBtn.classList.remove('ready');
      }
      setText('rematchText', `Maç Bitti (${state.score[0]}-${state.score[1]})`);
      updateRematchUI();
      document.getElementById('rematchBox')?.classList.remove('hidden-panel');
      overlay?.classList.remove('hidden');
    });
  } else {
    setConnStatus('Socket.IO istemcisi yok; AI Rakip modunu kullanabilirsin.', 'offline');
  }

  window.addEventListener('keydown', (e) => {
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'SELECT') return;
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
    document.querySelectorAll('.touch-btn.pressed').forEach((b) => b.classList.remove('pressed'));
  });

  setText('p1Name', playerName);
  const profileBtn = document.getElementById('openProfileBtn');
  if (profileBtn) profileBtn.textContent = `👤 ${playerName}`;
  updateRematchUI();
  requestAnimationFrame(loop);
})();
