/*
 * Host пульта: регистрирует презентацию в PeerJS Cloud под ID, вычисленным из её адреса,
 * принимает команды пультов по WebRTC DataChannel и рассылает им актуальное состояние.
 *
 * Модуль не знает о вёрстке слайдов: всё через адаптер (см. docs/remote.md):
 *   adapter = { getSlides(), getIndex(), isBlack(), goTo(i), next(), prev(), first(), last(),
 *               setBlack(bool), onChange(cb) }
 *
 * Запасной канал — публичные MQTT-брокеры (js/relay.js): если WebRTC не соединяет устройства
 * (разные сети, изоляция Wi-Fi, нет TURN), пульт шлёт те же команды через брокер.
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
    const R = window.RemoteRelay;
    if (typeof window.Peer !== 'function' && !R) { onStatus('unavailable', 'Пульт недоступен: скрипты связи не загрузились'); return noop; }

    const hostId = P.hostIdFor(opts.presentationUrl || location.href);
    const session = P.makeId(10);
    const conns = new Map();                 // DataConnection или канал через брокер → { lastSeen }
    const seen = new Set(), seenOrder = [];  // защита от повторного исполнения команды
    let peer = null, attempt = 0, retryTimer = 0, stopped = false;
    let seq = 0, executing = false, status = 'starting';
    let slides = adapter.getSlides();

    function setStatus(s) {
      status = s;
      const n = conns.size;
      const text = {
        starting: 'Пульт: подключение к серверу сигнализации…',
        ready: n ? 'Пульт: подключено устройств — ' + n : 'Пульт: ожидает телефон (откройте remote/)',
        offline: n ? 'Пульт: подключено устройств — ' + n + ' (через брокер)' : 'Пульт: нет связи с сервером PeerJS, работает запасной канал',
        standby: 'Пульт: управляет другой открытой копией этой презентации',
        unsupported: 'Пульт: браузер не поддерживает WebRTC',
        stopped: 'Пульт выключен'
      }[s] || '';
      onStatus(n && (s === 'ready' || s === 'offline') ? 'connected' : s, text, n);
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
        deckTitle,
        index: i, total: slides.length,
        slideId: s.id, title: s.title,
        nextTitle: slides[i + 1] ? slides[i + 1].title : null,
        notes: adapter.getNotes ? adapter.getNotes() : (s.notes || []),   // заметки текущего шага, если адаптер их даёт
        black: !!adapter.isBlack(),
        step: adapter.getStep ? adapter.getStep() : 0,
        steps: adapter.getSteps ? adapter.getSteps() : 0,
        slides: slides.map(x => ({ id: x.id, title: x.title }))
      };
    }

    function send(conn, msg) {
      try { if (conn.open) conn.send(msg); } catch (e) { /* соединение закрывается */ }
    }

    // ---------- Запасной канал через MQTT-брокеры ----------
    const relayTopics = R ? R.topics(hostId) : null;
    const relays = [];                       // по одному подключению к каждому брокеру: пульт выбирает доступный
    const relayClients = new Map();          // id пульта → виртуальное соединение
    const RELAY_ID = /^[a-z0-9]{6,32}$/;
    function relayPublish(text) { relays.forEach(r => { if (r.link && r.link.open) r.link.publish(relayTopics.down, text); }); }
    function relayConn(id) {
      let c = relayClients.get(id);
      if (c) return c;
      if (conns.size >= MAX_CLIENTS) return null;
      c = { relay: true, open: true, send: msg => relayPublish(JSON.stringify(Object.assign({ to: id }, msg))), close() { this.open = false; relayClients.delete(id); } };
      relayClients.set(id, c);
      conns.set(c, { lastSeen: Date.now() });
      setStatus(status);
      return c;
    }
    function onRelay(topic, text) {
      if (stopped || status === 'standby' || text.length > P.LIMITS.clientBytes + 100) return;   // копия в режиме ожидания молчит
      let o; try { o = JSON.parse(text); } catch (e) { return; }
      if (!o || typeof o.from !== 'string' || !RELAY_ID.test(o.from)) return;
      const fresh = !relayClients.has(o.from);
      const c = relayConn(o.from);
      if (!c) return;
      delete o.from;
      onData(c, o);
      if (fresh && o.type === 'ping') send(c, state(null));       // новый пульт (или презентацию перезагрузили) — сразу полное состояние
    }
    function startRelay(url) {
      const r = { url, link: null, attempt: 0, timer: 0 };
      const open = () => {
        if (stopped) return;
        r.link = R.connect(url, {
          onOpen: () => { r.attempt = 0; },
          onMessage: onRelay,
          onClose: () => { if (stopped) return; clearTimeout(r.timer); r.timer = setTimeout(open, Math.min(30000, 2000 * Math.pow(2, r.attempt++))); }
        });
        r.link.subscribe(relayTopics.up);
      };
      open();
      relays.push(r);
    }
    function stopRelays() { relays.forEach(r => { clearTimeout(r.timer); if (r.link) r.link.close(); }); relays.length = 0; }
    function broadcast(cause) {
      if (!conns.size) return;
      const msg = state(cause);
      conns.forEach((_, c) => send(c, msg));
    }

    function execute(m) {
      switch (m.cmd) {
        case 'NEXT_STEP': adapter.next(); break;                 // шаг (анимация) внутри слайда, затем слайд
        case 'PREV_STEP': adapter.prev(); break;
        case 'NEXT_SLIDE': (adapter.nextSlide || adapter.next)(); break;   // сразу слайд, мимо шагов
        case 'PREV_SLIDE': (adapter.prevSlide || adapter.prev)(); break;
        case 'FIRST_SLIDE': adapter.first(); break;
        case 'LAST_SLIDE': adapter.last(); break;
        case 'GOTO_SLIDE': if (m.index < slides.length) adapter.goTo(m.index); break;
        case 'TOGGLE_BLACK_SCREEN': adapter.setBlack(!adapter.isBlack()); break;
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
      conns.forEach((_, c) => { if (!c.relay) conns.delete(c); });   // пульты через брокер не трогаем
    }

    function createPeer() {
      if (stopped || typeof window.Peer !== 'function') { if (!stopped) setStatus('offline'); return; }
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
      if (!executing) broadcast(null);                            // команду рассылает onData
    });

    const sweep = setInterval(() => {
      const now = Date.now();
      conns.forEach((e, c) => { if (now - e.lastSeen > HEARTBEAT_TIMEOUT) { conns.delete(c); try { c.close(); } catch (x) { /* */ } } });
      if (status === 'ready' || status === 'offline') setStatus(status);
    }, SWEEP_EVERY);

    const onOnline = () => { if (!peer || peer.disconnected) { attempt = 0; scheduleRetry(createPeer, 0); } };
    const onLeave = () => { destroyPeer(); stopRelays(); };       // освободить ID сразу при закрытии/перезагрузке
    const onShow = e => { if (e.persisted) { attempt = 0; createPeer(); if (R && !relays.length) R.BROKERS.forEach(startRelay); } };   // возврат из bfcache
    window.addEventListener('online', onOnline);
    window.addEventListener('pagehide', onLeave);
    window.addEventListener('pageshow', onShow);

    createPeer();
    if (R) { try { R.BROKERS.forEach(startRelay); } catch (e) { console.warn('Relay disabled:', e); } }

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
        destroyPeer(); stopRelays(); conns.clear(); setStatus('stopped');
      }
    };
  }

  window.PresentationRemote = Object.freeze({ attach });
})();
