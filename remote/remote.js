/*
 * Client пульта. Адрес презентации — родительская папка этой страницы (remote/ → ../),
 * поэтому ID хоста вычисляется так же, как в самой презентации, без QR, PIN и ручного ввода.
 * Презентация по умолчанию — ../presentation.html; другой файл: remote/?deck=presentation-2.html
 * Основной канал — WebRTC (PeerJS). Если он не соединился (разные сети, изоляция Wi-Fi, нет TURN),
 * команды и состояние идут через публичный MQTT-брокер (js/relay.js). Без серверов, ключей и регистрации.
 */
(function () {
  'use strict';

  const P = window.RemoteProtocol;
  const R = window.RemoteRelay;
  const $ = id => document.getElementById(id);
  const app = $('app');

  const PING_EVERY = 4000;
  const DEAD_AFTER = 12000;          // нет сообщений от презентации — соединение зависло
  const OPEN_TIMEOUT = 8000;         // DataChannel не открылся (PeerJS не всегда сообщает peer-unavailable)
  const RETRY = { base: 1000, factor: 1.7, max: 8000 };
  const RELAY_AFTER = 4000;          // WebRTC не открылся за это время — включаем запасной канал

  // ---------- Адрес презентации и ID хоста ----------
  const deckParam = new URLSearchParams(location.search).get('deck');
  const deckDir = new URL('../', location.href);
  let deckUrl = new URL('presentation.html', deckDir);                 // стартовая страница index.html — только выбор
  if (deckParam) {
    const candidate = new URL(deckParam, deckDir);
    if (candidate.origin === location.origin) deckUrl = candidate;     // только тот же сайт
  }
  deckUrl.search = ''; deckUrl.hash = '';
  const hostId = P ? P.hostIdFor(deckUrl.href) : null;

  // ---------- Состояние ----------
  let peer = null, conn = null, connState = 'connecting', p2pState = 'connecting';
  let attempt = 0, retryTimer = 0, openTimer = 0, pingTimer = 0;
  let lastHeard = 0, everConnected = false;
  let st = null, lastSession = null, lastSeq = -1;
  let myLastCmd = null;
  let shownIndex = -1;

  // ---------- Интерфейс ----------
  const LABELS = {
    waiting: 'Ожидание презентации',
    connecting: 'Подключение…',
    connected: 'Подключено',
    reconnecting: 'Переподключение…',
    lost: 'Соединение потеряно',
    error: 'Ошибка подключения'
  };

  function setConn(s) {
    p2pState = s;
    if (s !== 'connected' && relayHealthy()) s = 'connected';     // запасной канал работает — связь есть
    connState = s;
    app.dataset.via = s === 'connected' && !(conn && conn.open) ? 'relay' : 'p2p';
    $('conn').title = app.dataset.via === 'relay' ? 'Связь через запасной канал (MQTT-брокер)' : 'Прямая связь WebRTC';
    app.dataset.conn = s;
    $('connText').textContent = LABELS[s] || s;
    const enabled = s === 'connected' && !!st;
    document.querySelectorAll('[data-cmd]').forEach(b => { b.disabled = !enabled; });
    if (!st) renderHint();
  }

  function renderHint() {
    const box = $('notes');
    box.textContent = '';
    const p1 = document.createElement('p'); p1.className = 'hint';
    p1.textContent = connState === 'error'
      ? 'Не удаётся связаться с сервером сигнализации PeerJS. Проверьте интернет — пульт продолжит попытки сам.'
      : 'Откройте презентацию на компьютере — пульт подключится автоматически:';
    box.appendChild(p1);
    const p2 = document.createElement('p');
    const code = document.createElement('code'); code.textContent = deckUrl.href;
    p2.appendChild(code); box.appendChild(p2);
    const p3 = document.createElement('p'); p3.className = 'hint';
    p3.textContent = 'Некоторые сети блокируют WebRTC; тогда попробуйте другую сеть или мобильный интернет.';
    box.appendChild(p3);
  }

  let toastTimer = 0;
  function toast(text) {
    const t = $('toast');
    t.textContent = text; t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, 1800);
  }

  // Превью: сама презентация в iframe в режиме ?preview (без пульта и кнопок)
  const frames = {};
  function previewUrl(i) { const u = new URL(deckUrl.href); u.search = '?preview'; u.hash = '#' + (i + 1); return u.href; }
  function showPreview(slot, containerId, i, s) {
    s = s || 0;
    const box = $(containerId);
    if (i === null) { if (frames[slot]) frames[slot].style.visibility = 'hidden'; return; }
    let f = frames[slot];
    if (!f) {
      f = document.createElement('iframe');
      f.title = slot === 'cur' ? 'Превью текущего слайда' : 'Превью следующего слайда';
      f.setAttribute('aria-hidden', 'true');
      f.tabIndex = -1;
      f.loading = 'eager';
      f.addEventListener('load', () => { const w = f.dataset.want.split(':').map(Number); goFrame(f, w[0], w[1]); });
      f.dataset.want = i + ':' + s;
      f.src = previewUrl(i);
      box.appendChild(f);
      frames[slot] = f;
      if (slot === 'cur') $('curEmpty').remove();
    }
    f.style.visibility = 'visible';
    f.dataset.want = i + ':' + s;
    goFrame(f, i, s);
  }
  function goFrame(f, i, s) {
    try {
      const d = f.contentWindow && f.contentWindow.deck;
      if (d && typeof d.go === 'function') d.go(i, s);
    } catch (e) { /* превью — не критично */ }
  }

  function render() {
    if (!st) return;
    document.title = 'Пульт · ' + (st.deckTitle || 'презентация');
    $('deckTitle').textContent = st.deckTitle || 'Презентация';
    $('counter').textContent = (st.index + 1) + '/' + st.total;
    $('progress').style.width = ((st.index + 1) / st.total * 100) + '%';
    $('curTitle').textContent = st.title;
    $('nextTitle').textContent = st.nextTitle || 'Конец презентации';
    app.dataset.black = String(st.black);
    const box = $('notes');
    box.textContent = '';
    (st.notes.length ? st.notes : ['Нет заметок к этому слайду.']).forEach(t => {
      const p = document.createElement('p'); p.textContent = t; box.appendChild(p);   // только текст, без HTML
    });
    if (st.index !== shownIndex) box.scrollTop = 0;       // смена шага не сбрасывает прокрутку заметок
    shownIndex = st.index;
    const dots = $('curSteps');
    dots.textContent = '';
    for (let k = 1; k <= st.steps; k++) { const d = document.createElement('i'); if (k <= st.step) d.className = 'on'; dots.appendChild(d); }
    dots.setAttribute('aria-label', st.steps ? 'Шаг ' + st.step + ' из ' + st.steps : '');
    showPreview('cur', 'curPreview', st.index, st.step);
    if (st.step < st.steps) {                                    // «Далее» откроет следующий шаг этого слайда
      $('nextTitle').textContent = 'Шаг ' + (st.step + 1) + ' из ' + st.steps + ' · ' + st.title;
      showPreview('next', 'nextPreview', st.index, st.step + 1);
    } else {
      showPreview('next', 'nextPreview', st.index + 1 < st.total ? st.index + 1 : null, 0);
    }
  }

  // ---------- Сеть ----------
  function backoff() {
    const d = Math.min(RETRY.max, RETRY.base * Math.pow(RETRY.factor, attempt++));
    return Math.round(d * (0.8 + Math.random() * 0.4));
  }
  function schedule(fn, delay) {
    clearTimeout(retryTimer);
    retryTimer = setTimeout(fn, delay === undefined ? backoff() : delay);
  }

  function closeConn() {
    clearTimeout(openTimer); clearInterval(pingTimer);
    if (conn) { const c = conn; conn = null; try { c.close(); } catch (e) { /* */ } }
  }
  function destroyPeer() {
    closeConn();
    if (peer) { const p = peer; peer = null; try { p.destroy(); } catch (e) { /* */ } }
  }

  function connectionDropped() {
    closeConn();
    activateRelay();
    if (!navigator.onLine) { setConn('lost'); return; }          // ждём события online
    setConn(everConnected ? 'lost' : 'waiting');
    schedule(() => { setConn(everConnected ? 'reconnecting' : 'waiting'); connectToHost(); });
  }

  function ensurePeer() {
    if (peer && !peer.destroyed && !peer.disconnected && peer.open) return true;
    if (peer && peer.disconnected && !peer.destroyed) { try { peer.reconnect(); return false; } catch (e) { /* создадим заново */ } }
    destroyPeer();
    let p;
    try { p = new window.Peer({ debug: 0 }); } catch (e) { setConn('error'); schedule(start); return false; }
    peer = p;
    p.on('open', () => { if (p === peer) connectToHost(); });
    p.on('disconnected', () => {
      if (p !== peer) return;
      if (!conn || !conn.open) schedule(() => { if (p === peer && !p.destroyed) { try { p.reconnect(); } catch (e) { start(); } } });
    });
    p.on('error', err => {
      if (p !== peer) return;
      const type = err && err.type;
      if (type === 'peer-unavailable') { connectionDropped(); return; }      // презентация ещё не открыта
      if (type === 'browser-incompatible') { destroyPeer(); setConn('error'); toast('Браузер не поддерживает WebRTC'); return; }
      destroyPeer();
      setConn(navigator.onLine ? 'error' : 'lost');
      if (navigator.onLine) schedule(start);
    });
    return false;
  }

  function connectToHost() {
    if (!ensurePeer()) return;                                      // продолжится в peer 'open'
    closeConn();
    if (connState !== 'reconnecting' && connState !== 'waiting') setConn(everConnected ? 'reconnecting' : 'connecting');
    const c = peer.connect(hostId, { reliable: true, serialization: 'json' });
    conn = c;
    openTimer = setTimeout(() => { if (conn === c && !c.open) connectionDropped(); }, OPEN_TIMEOUT);
    setTimeout(() => { if (conn === c && !c.open) activateRelay(); }, RELAY_AFTER);   // прямой канал не открылся — брокер
    c.on('open', () => {
      if (conn !== c) return;
      clearTimeout(openTimer);
      attempt = 0; everConnected = true; lastHeard = Date.now();
      relayActive = false;                                          // прямой канал есть — брокер не нужен
      setConn('connected');
      rawSend(P.command('REQUEST_STATE'));                          // полное состояние сразу
      rawSend(P.ping());
      pingTimer = setInterval(() => {
        if (conn !== c) return;
        if (Date.now() - lastHeard > DEAD_AFTER) { connectionDropped(); return; }   // heartbeat
        rawSend(P.ping());
      }, PING_EVERY);
    });
    c.on('data', raw => { if (conn === c) onMessage(raw); });
    c.on('close', () => { if (conn === c) connectionDropped(); });
    c.on('error', () => { if (conn === c) connectionDropped(); });
  }

  function onMessage(raw, viaRelay) {
    const m = P.validateHostMessage(raw);
    if (!m) return;                                                 // некорректные данные игнорируются
    if (viaRelay) { relayHeard = Date.now(); everConnected = true; } else lastHeard = Date.now();
    if (m.type === 'pong') return;                                  // ответ на heartbeat
    if (m.type === 'error') { console.warn('Presentation rejected message:', m.code); return; }
    // state: принимаем только более новое состояние той же сессии или любое новой сессии
    if (m.session === lastSession && m.seq <= lastSeq) return;
    const changedSlide = !st || st.index !== m.index || st.step !== m.step || st.black !== m.black;
    lastSession = m.session; lastSeq = m.seq;
    st = m;
    setConn(conn && conn.open ? 'connected' : p2pState);
    render();
    if (m.cause && m.cause === myLastCmd && changedSlide && navigator.vibrate && (!navigator.userActivation || navigator.userActivation.hasBeenActive)) { try { navigator.vibrate(15); } catch (e) { /* */ } }
  }

  function rawSend(msg) {
    try { if (conn && conn.open) { conn.send(msg); return true; } } catch (e) { /* */ }
    return relayActive ? relaySend(msg) : false;
  }

  // ---------- Запасной канал: MQTT-брокер ----------
  const myId = P ? P.makeId(12) : 'x';
  const topics = R && hostId ? R.topics(hostId) : null;
  let relay = null, relayIndex = 0, relayActive = false, relayHeard = 0, relayTimer = 0;
  function relayHealthy() { return relayActive && !!relay && relay.open && Date.now() - relayHeard < DEAD_AFTER; }
  function relaySend(msg) { return !!relay && relay.open && relay.publish(topics.up, JSON.stringify(Object.assign({ from: myId }, msg))); }
  function relayHello() { if (relayActive) { relaySend(P.command('REQUEST_STATE')); relaySend(P.ping()); } }
  function openRelay() {
    if (!topics) return;
    clearTimeout(relayTimer);
    const url = R.BROKERS[relayIndex % R.BROKERS.length];
    const link = R.connect(url, {
      onOpen: () => { if (link === relay) relayHello(); },
      onMessage: (t, text) => {
        if (link !== relay || text.length > P.LIMITS.hostBytes) return;
        let o; try { o = JSON.parse(text); } catch (e) { return; }
        if (o && o.to !== undefined && o.to !== myId) return;      // ответ другому пульту
        onMessage(o, true);
      },
      onClose: () => {
        if (link !== relay) return;
        relay = null; relayIndex++;                                 // следующий брокер из списка
        relayTimer = setTimeout(openRelay, 1500);
        setConn(p2pState);
      }
    });
    relay = link;
    link.subscribe(topics.down);
    setTimeout(() => { if (link === relay && !link.open) link.close(); }, 6000);   // брокер не ответил — следующий
  }
  function activateRelay() {
    if (!topics || relayActive) return;
    relayActive = true;
    relayHello();
  }
  if (topics) {
    openRelay();
    setTimeout(() => { if (!(conn && conn.open)) activateRelay(); }, RELAY_AFTER);
    setInterval(() => {                                             // heartbeat запасного канала
      if (!relayActive || (conn && conn.open)) return;
      if (relay && relay.open) relaySend(P.ping());
      if (connState === 'connected' && !relayHealthy() && !(conn && conn.open)) setConn(p2pState);
    }, PING_EVERY);
  }

  // Команды не копятся: без соединения просто не отправляются
  function send(cmd, extra) {
    const viaP2p = conn && conn.open, viaRelay = relayHealthy();
    if (connState !== 'connected' || !(viaP2p || viaRelay) || !st) { toast('Нет связи с презентацией'); return false; }
    const msg = P.command(cmd, extra);
    myLastCmd = msg.id;
    return rawSend(msg);
  }

  function start() {
    attempt = Math.min(attempt, 6);
    setConn(everConnected ? 'reconnecting' : 'connecting');
    if (ensurePeer()) connectToHost();
  }

  // ---------- Управление ----------
  document.querySelectorAll('[data-cmd]').forEach(b => b.addEventListener('click', () => send(b.dataset.cmd)));

  // Свайп по области слайда/заметок: влево — далее, вправо — назад
  let sx = null, sy = null;
  const area = $('swipeArea');
  area.addEventListener('touchstart', e => { if (e.touches.length === 1) { sx = e.touches[0].clientX; sy = e.touches[0].clientY; } else sx = null; }, { passive: true });
  area.addEventListener('touchend', e => {
    if (sx === null) return;
    const dx = e.changedTouches[0].clientX - sx, dy = e.changedTouches[0].clientY - sy;
    sx = null;
    if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5) send(dx < 0 ? 'NEXT_STEP' : 'PREV_STEP');
  }, { passive: true });

  // Клавиатура (удобно при отладке на компьютере)
  document.addEventListener('keydown', e => {
    if (e.key === 'ArrowRight' || e.key === ' ') { e.preventDefault(); send(e.shiftKey ? 'NEXT_SLIDE' : 'NEXT_STEP'); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); send(e.shiftKey ? 'PREV_SLIDE' : 'PREV_STEP'); }
  });

  // ---------- Экран не гаснет ----------
  let wakeLock = null;
  async function keepAwake() {
    if (!('wakeLock' in navigator) || document.visibilityState !== 'visible' || (wakeLock && !wakeLock.released)) return;
    try { wakeLock = await navigator.wakeLock.request('screen'); } catch (e) { /* не поддерживается или запрещено */ }
  }
  document.addEventListener('pointerdown', keepAwake, { passive: true });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    keepAwake();
    if (connState !== 'connected') { attempt = 0; schedule(start, 0); }
    else rawSend(P.command('REQUEST_STATE'));
  });

  window.addEventListener('offline', () => { setConn('lost'); });
  window.addEventListener('online', () => { attempt = 0; schedule(start, 0); });
  window.addEventListener('pagehide', () => destroyPeer());
  window.addEventListener('pageshow', e => { if (e.persisted) { attempt = 0; start(); } });

  // ---------- Запуск ----------
  if (!P || (typeof window.Peer !== 'function' && !R)) { setConn('error'); toast('Не удалось загрузить модуль пульта'); return; }
  setConn('connecting');
  keepAwake();
  const onlyRelay = new URLSearchParams(location.search).get('via') === 'relay';   // проверка запасного канала
  if (typeof window.Peer === 'function' && !onlyRelay) start(); else activateRelay();   // без PeerJS — только брокер

  // Для отладки и тестов
  window.remoteClient = { get state() { return st; }, get conn() { return connState; }, get via() { return app.dataset.via; }, get relay() { return relay && relay.url; }, hostId, deckUrl: deckUrl.href };
})();
