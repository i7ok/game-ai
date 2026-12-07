/*
 * Host пульта: регистрирует презентацию в PeerJS Cloud под ID, вычисленным из её адреса,
 * принимает команды пультов по WebRTC DataChannel и рассылает им актуальное состояние.
 *
 * Модуль не знает о вёрстке слайдов: всё через адаптер (см. docs/remote.md):
 *   adapter = { getSlides(), getIndex(), isBlack(), goTo(i), next(), prev(), first(), last(),
 *               setBlack(bool), onChange(cb) }
 *
 * Презентация — единственный источник истины: пульт присылает команды, Host исполняет их через
 * адаптер и рассылает состояние всем пультам. Любая ошибка сети остаётся внутри модуля.
 */
(function () {
  'use strict';

  const HEARTBEAT_TIMEOUT = 15000;   // пульт молчит дольше — соединение считается зависшим
  const SWEEP_EVERY = 5000;
  const MAX_CLIENTS = 8;
  const RETRY = { base: 1000, factor: 1.8, max: 20000 };

  function backoff(attempt) {
    const d = Math.min(RETRY.max, RETRY.base * Math.pow(RETRY.factor, attempt));
    return Math.round(d * (0.8 + Math.random() * 0.4));
  }

  function attach(opts) {
    const P = window.RemoteProtocol;
    const adapter = opts.adapter;
    const onStatus = typeof opts.onStatus === 'function' ? opts.onStatus : function () {};
    const deckTitle = opts.title || document.title;
    const noop = { stop() {}, status: 'unavailable', hostId: null };

    if (!P || !adapter) return noop;
    if (typeof window.Peer !== 'function') { onStatus('unavailable', 'Пульт недоступен: PeerJS не загрузился'); return noop; }

    const hostId = P.hostIdFor(opts.presentationUrl || location.href);
    const session = P.makeId(10);
    const timerKey = 'pres-remote-timer:' + hostId;
    const conns = new Map();                 // DataConnection → { lastSeen }
    const seen = new Set(), seenOrder = [];  // защита от повторного исполнения команды
    let peer = null, attempt = 0, retryTimer = 0, stopped = false;
    let seq = 0, executing = false, status = 'starting';
    let slides = adapter.getSlides();
    let lastIndex = adapter.getIndex();
    let slideChangedAt = Date.now();
    let startedAt = Number(sessionStorage.getItem(timerKey)) || Date.now();
    sessionStorage.setItem(timerKey, String(startedAt));

    function setStatus(s) {
      status = s;
      const n = conns.size;
      const text = {
        starting: 'Пульт: подключение к серверу сигнализации…',
        ready: n ? 'Пульт: подключено устройств — ' + n : 'Пульт: ожидает телефон (откройте remote/)',
        standby: 'Пульт: управляет другой открытой копией этой презентации',
        offline: 'Пульт: нет связи с сервером, повторная попытка…',
        unsupported: 'Пульт: браузер не поддерживает WebRTC',
        stopped: 'Пульт выключен'
      }[s] || '';
      onStatus(s === 'ready' && n ? 'connected' : s, text, n);
    }

    function remember(id) {
      seen.add(id); seenOrder.push(id);
      if (seenOrder.length > 300) seen.delete(seenOrder.shift());
    }

    function state(cause) {
      const i = adapter.getIndex();
      const s = slides[i] || { id: 'slide-' + (i + 1), title: '', notes: [] };
      return {
        v: P.VERSION, type: 'state', session, seq: ++seq, cause: cause || null,
        hostNow: Date.now(), deckTitle,
        index: i, total: slides.length,
        slideId: s.id, title: s.title,
        nextTitle: slides[i + 1] ? slides[i + 1].title : null,
        notes: s.notes || [],
        black: !!adapter.isBlack(),
        startedAt, slideChangedAt,
        slides: slides.map(x => ({ id: x.id, title: x.title }))
      };
    }

    function send(conn, msg) {
      try { if (conn.open) conn.send(msg); } catch (e) { /* соединение закрывается */ }
    }
    function broadcast(cause) {
      if (!conns.size) return;
      const msg = state(cause);
      conns.forEach((_, c) => send(c, msg));
    }

    function execute(m) {
      switch (m.cmd) {
        case 'NEXT_SLIDE': adapter.next(); break;
        case 'PREV_SLIDE': adapter.prev(); break;
        case 'FIRST_SLIDE': adapter.first(); break;
        case 'LAST_SLIDE': adapter.last(); break;
        case 'GOTO_SLIDE': if (m.index < slides.length) adapter.goTo(m.index); break;
        case 'TOGGLE_BLACK_SCREEN': adapter.setBlack(!adapter.isBlack()); break;
        case 'RESET_TIMER':
          startedAt = slideChangedAt = Date.now();
          sessionStorage.setItem(timerKey, String(startedAt));
          break;
        case 'REQUEST_STATE': break;
      }
    }

    function onData(conn, raw) {
      const entry = conns.get(conn);
      if (entry) entry.lastSeen = Date.now();
      const m = P.validateClientMessage(raw);
      if (!m) { send(conn, P.error('invalid-message')); return; }
      if (m.type === 'ping') { send(conn, P.pong(m.t)); return; }
      if (seen.has(m.id)) { send(conn, state(m.id)); return; }   // повтор — только подтверждаем
      remember(m.id);
      if (m.cmd === 'REQUEST_STATE') { send(conn, state(m.id)); return; }
      executing = true;
      try { execute(m); } finally { executing = false; }
      broadcast(m.id);                                            // одно состояние на одну команду
    }

    function setupConn(conn) {
      if (conns.size >= MAX_CLIENTS) { conn.on('open', () => conn.close()); return; }
      conn.on('open', () => {
        conns.set(conn, { lastSeen: Date.now() });
        send(conn, state(null));
        setStatus('ready');
      });
      conn.on('data', raw => onData(conn, raw));
      const drop = () => { if (conns.delete(conn)) setStatus(status); };
      conn.on('close', drop);
      conn.on('error', drop);
    }

    function scheduleRetry(fn, minDelay) {
      clearTimeout(retryTimer);
      if (stopped) return;
      const delay = Math.max(minDelay || 0, backoff(attempt++));
      retryTimer = setTimeout(fn, delay);
    }

    function destroyPeer() {
      if (!peer) return;
      try { peer.destroy(); } catch (e) { /* ignore */ }
      peer = null;
      conns.clear();
    }

    function createPeer() {
      if (stopped) return;
      destroyPeer();
      setStatus(status === 'standby' ? 'standby' : 'starting');
      let p;
      try {
        p = new window.Peer(hostId, Object.assign({ debug: 0 }, opts.peerOptions || {}));
      } catch (e) {
        setStatus('offline'); scheduleRetry(createPeer); return;
      }
      peer = p;
      p.on('open', () => { if (p !== peer) return; attempt = 0; setStatus('ready'); });
      p.on('connection', conn => { if (p === peer) setupConn(conn); });
      p.on('disconnected', () => {
        if (p !== peer || stopped) return;
        setStatus('offline');                                     // DataChannel'ы при этом могут жить
        scheduleRetry(() => { if (p === peer && !p.destroyed) { try { p.reconnect(); } catch (e) { createPeer(); } } else createPeer(); });
      });
      p.on('error', err => {
        if (p !== peer || stopped) return;
        const type = err && err.type;
        if (type === 'peer-unavailable') return;                  // к Host это не относится
        if (type === 'unavailable-id') {                          // ID занят другой вкладкой или ещё не освобождён
          destroyPeer(); setStatus('standby');
          clearTimeout(retryTimer);                               // проверяем часто и без роста задержки,
          retryTimer = setTimeout(createPeer, 3000 + Math.random() * 3000);   // чтобы быстро перехватить управление
          return;
        }
        if (type === 'browser-incompatible') { destroyPeer(); setStatus('unsupported'); return; }
        destroyPeer(); setStatus('offline'); scheduleRetry(createPeer);
      });
    }

    // Любая смена слайда (клавиатура, мышь, адрес, команда) приходит сюда через адаптер
    const unsubscribe = adapter.onChange(() => {
      const i = adapter.getIndex();
      if (i !== lastIndex) { lastIndex = i; slideChangedAt = Date.now(); }
      if (!executing) broadcast(null);                            // команду рассылает onData
    });

    const sweep = setInterval(() => {
      const now = Date.now();
      conns.forEach((e, c) => { if (now - e.lastSeen > HEARTBEAT_TIMEOUT) { conns.delete(c); try { c.close(); } catch (x) { /* */ } } });
      if (status === 'ready') setStatus('ready');
    }, SWEEP_EVERY);

    const onOnline = () => { if (!peer || peer.disconnected) { attempt = 0; scheduleRetry(createPeer, 0); } };
    const onLeave = () => destroyPeer();                          // освободить ID сразу при закрытии/перезагрузке
    const onShow = e => { if (e.persisted) { attempt = 0; createPeer(); } };   // возврат из bfcache
    window.addEventListener('online', onOnline);
    window.addEventListener('pagehide', onLeave);
    window.addEventListener('pageshow', onShow);

    createPeer();

    return {
      hostId,
      get status() { return status; },
      get clients() { return conns.size; },
      stop() {
        stopped = true; clearTimeout(retryTimer); clearInterval(sweep);
        unsubscribe && unsubscribe();
        window.removeEventListener('online', onOnline);
        window.removeEventListener('pagehide', onLeave);
        window.removeEventListener('pageshow', onShow);
        destroyPeer(); setStatus('stopped');
      }
    };
  }

  window.PresentationRemote = Object.freeze({ attach });
})();
