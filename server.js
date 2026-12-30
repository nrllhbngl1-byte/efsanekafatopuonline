(() => {
  const GUEST_NAME_KEY = 'kt_v3_guest_name';

  function getOrCreateGuestName() {
    try {
      const existing = localStorage.getItem(GUEST_NAME_KEY);
      if (existing && existing.trim()) return existing.trim().slice(0, 16);
      const created = `Oyuncu_${Math.floor(1000 + Math.random() * 9000)}`;
      localStorage.setItem(GUEST_NAME_KEY, created);
      return created;
    } catch (_) {
      return 'Oyuncu';
    }
  }

  function createSocketClient() {
    if (typeof window.io !== 'function') {
      console.warn('[KT_SOCKET] window.io bulunamadı; /socket.io/socket.io.js yüklenmemiş olabilir.');
      return null;
    }

    const socketUrl = window.SOCKET_URL || window.location.origin;
    return window.io(socketUrl, {
      path: '/socket.io/',
      transports: ['websocket', 'polling'],
      reconnection: true,
      reconnectionAttempts: 15,
      reconnectionDelay: 800,
      reconnectionDelayMax: 4000,
      timeout: 8000,
      withCredentials: true
    });
  }

  const socket = createSocketClient();
  window.ktSocket = socket;

  let guestName = getOrCreateGuestName();
  let onlineRoom = null;
  let mySide = 'p1';
  let isReady = false;
  let rematchSent = false;
  let lastSyncSentAt = 0;

  function setText(id, val) {
    const el = document.getElementById(id);
    if (el) el.textContent = String(val);
  }

  function registerSocketHandlers() {
    if (!socket) {
      setText('statusText', 'Çevrimdışı mod (Socket.IO yüklenmedi). AI maçı oynayabilirsin.');
      return;
    }

    socket.on('connect', () => {
      socket.emit('guest_join', { username: guestName });
      socket.emit('get_leaderboard');
      setText('statusText', `Sunucuya bağlandı (${socket.id.slice(0, 6)}).`);
    });

    socket.on('reconnect', (attempt) => {
      socket.emit('guest_join', { username: guestName });
      socket.emit('get_leaderboard');
      setText('statusText', `Yeniden bağlandı (${attempt}. deneme).`);
    });

    socket.on('disconnect', (reason) => {
      setText('statusText', `Bağlantı koptu (${reason}), yeniden bağlanıyor...`);
    });

    socket.on('connect_error', (err) => {
      setText(
        'statusText',
        `Socket.IO bağlantısı kurulamadı (${err?.message || 'bağlantı hatası'}). AI modu aktif.`
      );
    });

    socket.on('queue_status', (st = {}) => {
      const jBtn = document.getElementById('queueJoinBtn');
      const lBtn = document.getElementById('queueLeaveBtn');
      if (jBtn) jBtn.disabled = Boolean(st.queued);
      if (lBtn) lBtn.disabled = !st.queued;
      setText(
        'queueText',
        st.matched
          ? `Eşleşildi! Rakip: ${st.opponent} (${st.code})`
          : st.queued
            ? `Rakip aranıyor... (${st.position || 1}/${st.queueSize || 1})`
            : (st.message || 'Rakip aramak için Rakip Bul butonuna bas.')
      );
    });

    socket.on('room_joined', ({ code, side, opponent, chatHistory } = {}) => {
      onlineRoom = code || null;
      mySide = side === 'p2' ? 'p2' : 'p1';
      isReady = false;
      rematchSent = false;

      const rBtn = document.getElementById('readyBtn');
      const lBtn = document.getElementById('leaveRoomBtn');
      if (rBtn) { rBtn.disabled = false; rBtn.textContent = 'Hazırım'; }
      if (lBtn) lBtn.disabled = false;

      setText('p1Name', mySide === 'p1' ? guestName : (opponent || 'Rakip'));
      setText('p2Name', mySide === 'p2' ? guestName : (opponent || 'Rakip'));

      const log = document.getElementById('chatLog');
      if (log) log.innerHTML = '';
      if (Array.isArray(chatHistory)) {
        chatHistory.forEach((m) => {
          if (typeof window.appendChatMessage === 'function') window.appendChatMessage(m);
        });
      }
      setText('statusText', `Oda ${code} hazır.`);
    });

    socket.on('room_left', () => {
      onlineRoom = null;
      isReady = false;
      const rBtn = document.getElementById('readyBtn');
      const lBtn = document.getElementById('leaveRoomBtn');
      if (rBtn) { rBtn.disabled = true; rBtn.textContent = 'Hazırım'; }
      if (lBtn) lBtn.disabled = true;
    });

    socket.on('player_sync', (payload) => {
      if (!payload || payload.side === mySide) return;
      window.dispatchEvent(new CustomEvent('kt:player_sync', { detail: payload }));
    });

    socket.on('timer_sync', (payload) => {
      window.dispatchEvent(new CustomEvent('kt:timer_sync', { detail: payload || {} }));
    });

    socket.on('match_start', () => {
      rematchSent = false;
      document.getElementById('overlay')?.classList.add('hidden');
      window.dispatchEvent(new CustomEvent('kt:match_start'));
    });

    socket.on('goal_sync', (payload) => {
      window.dispatchEvent(new CustomEvent('kt:goal_sync', { detail: payload || {} }));
    });

    socket.on('rematch_state', (payload) => {
      window.dispatchEvent(new CustomEvent('kt:rematch_state', { detail: payload || {} }));
    });

    socket.on('match_over', (payload) => {
      isReady = false;
      rematchSent = false;
      const rBtn = document.getElementById('readyBtn');
      if (rBtn) rBtn.textContent = 'Hazırım';
      window.dispatchEvent(new CustomEvent('kt:match_over', { detail: payload || {} }));
    });

    socket.on('chat_message', (msg) => {
      if (typeof window.appendChatMessage === 'function') window.appendChatMessage(msg);
    });

    socket.on('leaderboard_data', (payload) => {
      window.dispatchEvent(new CustomEvent('kt:leaderboard_data', { detail: payload || {} }));
    });

    socket.on('opponent_left', () => {
      onlineRoom = null;
      isReady = false;
      document.getElementById('overlay')?.classList.remove('hidden');
      setText('statusText', 'Rakip odadan ayrıldı.');
    });
  }

  window.ktSocketApi = {
    getSocket: () => socket,
    getRoom: () => onlineRoom,
    getSide: () => mySide,
    setGuestName(name) {
      const clean = String(name || '').trim().slice(0, 16);
      if (!clean) return;
      guestName = clean;
      try { localStorage.setItem(GUEST_NAME_KEY, clean); } catch (_) {}
      setText('p1Name', clean);
      if (socket?.connected) socket.emit('guest_join', { username: clean });
    },
    joinQueue() {
      if (!socket?.connected) {
        setText('queueText', 'Sunucu bağlantısı bekleniyor...');
        return;
      }
      socket.emit('guest_join', { username: guestName });
      socket.emit('queue_join');
    },
    leaveQueue() {
      if (socket?.connected) socket.emit('queue_leave');
    },
    toggleReady() {
      isReady = !isReady;
      setText('readyBtn', isReady ? 'Hazır (İptal)' : 'Hazırım');
      if (socket?.connected) socket.emit('set_ready', isReady);
    },
    leaveRoom() {
      if (socket?.connected) socket.emit('leave_room');
    },
    sendChat(text) {
      const clean = String(text || '').trim();
      if (!clean || !onlineRoom || !socket?.connected) return false;
      socket.emit('chat_message', clean);
      return true;
    },
    reportGoal(scorer) {
      if (!onlineRoom || !socket?.connected || mySide !== 'p1') return;
      socket.emit('report_goal', { scorer });
    },
    requestRematch() {
      if (rematchSent || !onlineRoom || !socket?.connected) return;
      rematchSent = true;
      socket.emit('request_rematch');
    },
    syncPlayer(data) {
      if (!socket?.connected || !onlineRoom || !data) return;
      const now = performance.now();
      if (now - lastSyncSentAt < 65) return;
      lastSyncSentAt = now;
      socket.emit('player_sync', { ...data, side: mySide });
    }
  };

  // Mevcut butonları bu API'ye bağla
  document.getElementById('queueJoinBtn')?.addEventListener('click', () => window.ktSocketApi.joinQueue());
  document.getElementById('queueLeaveBtn')?.addEventListener('click', () => window.ktSocketApi.leaveQueue());
  document.getElementById('readyBtn')?.addEventListener('click', () => window.ktSocketApi.toggleReady());
  document.getElementById('leaveRoomBtn')?.addEventListener('click', () => window.ktSocketApi.leaveRoom());
  document.getElementById('lbRefreshBtn')?.addEventListener('click', () => {
    if (socket?.connected) socket.emit('get_leaderboard');
  });

  registerSocketHandlers();
})();
