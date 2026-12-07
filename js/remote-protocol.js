/*
 * Протокол пульта презентации (общий для Host и Client).
 * Без зависимостей; работает в браузере (window.RemoteProtocol) и в Node (module.exports) для тестов.
 * Никакого eval: сообщения — только JSON-данные, каждое поле проверяется по типу и длине.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.RemoteProtocol = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const VERSION = 1;
  const ID_PREFIX = 'pres-remote-';
  const COMMANDS = Object.freeze([
    'NEXT_STEP', 'PREV_STEP', 'NEXT_SLIDE', 'PREV_SLIDE', 'GOTO_SLIDE', 'FIRST_SLIDE', 'LAST_SLIDE',
    'TOGGLE_BLACK_SCREEN', 'REQUEST_STATE'
  ]);
  const LIMITS = Object.freeze({
    clientBytes: 1024,        // команда/ping от пульта
    hostBytes: 256 * 1024,    // состояние от презентации
    slides: 1000,
    steps: 99,                // шагов внутри одного слайда
    notes: 60,
    noteChars: 6000,
    titleChars: 300,
    idChars: 128
  });
  const TOKEN_RE = /^[A-Za-z0-9_-]{1,64}$/;

  /* ---------- Адрес презентации → ID хоста ---------- */

  // Нормализованный ключ: хост + путь; «index.html» в конце отбрасывается,
  // другие имена файлов остаются (две презентации в одной папке не конфликтуют).
  function presentationKey(url) {
    const u = new URL(String(url));
    let path = u.pathname.replace(/\/index\.html?$/i, '/');
    path = path.replace(/\/{2,}/g, '/');
    try { path = decodeURI(path); } catch (e) { /* оставить как есть */ }
    if (!/\.[a-z0-9]+$/i.test(path) && !path.endsWith('/')) path += '/';
    const host = u.protocol === 'file:' ? 'file' : u.host;
    return (host + path).toLowerCase();
  }

  // 64-битный хеш (две независимые 32-битные половины, cyrb-подобный), hex.
  function hash64(str) {
    let h1 = 0xdeadbeef ^ str.length, h2 = 0x41c6ce57 ^ str.length;
    for (let i = 0; i < str.length; i++) {
      const ch = str.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0');
  }

  // ID для PeerJS Cloud: только [a-z0-9-], детерминирован по адресу презентации.
  // Это адрес для встречи, а не секрет и не авторизация.
  function hostIdFor(url) {
    return ID_PREFIX + hash64(presentationKey(url));
  }

  function makeId(len) {
    len = len || 12;
    const abc = 'abcdefghijklmnopqrstuvwxyz0123456789';
    let out = '';
    const c = (typeof crypto !== 'undefined' && crypto.getRandomValues) ? crypto : null;
    const buf = new Uint8Array(len);
    if (c) c.getRandomValues(buf); else for (let i = 0; i < len; i++) buf[i] = Math.floor(Math.random() * 256);
    for (let i = 0; i < len; i++) out += abc[buf[i] % abc.length];
    return out;
  }

  /* ---------- Разбор и проверка ---------- */

  function parse(raw, maxBytes) {
    try {
      if (typeof raw === 'string') {
        if (raw.length > maxBytes) return null;
        raw = JSON.parse(raw);
      } else if (raw && typeof raw === 'object') {
        if (JSON.stringify(raw).length > maxBytes) return null;
      } else return null;
      return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
    } catch (e) {
      return null;
    }
  }

  const isInt = (n, min, max) => Number.isInteger(n) && n >= min && n <= max;
  const isTime = n => typeof n === 'number' && Number.isFinite(n) && n > 0 && n < 1e14;
  const str = (s, max) => (typeof s === 'string' ? s.slice(0, max) : null);

  // Сообщение пульта → презентации. Возвращает очищенную копию или null.
  function validateClientMessage(raw) {
    const m = parse(raw, LIMITS.clientBytes);
    if (!m || m.v !== VERSION) return null;
    if (m.type === 'ping') {
      return isTime(m.t) ? { v: VERSION, type: 'ping', t: m.t } : null;
    }
    if (m.type === 'cmd') {
      if (typeof m.id !== 'string' || !TOKEN_RE.test(m.id)) return null;
      if (COMMANDS.indexOf(m.cmd) === -1) return null;
      const out = { v: VERSION, type: 'cmd', id: m.id, cmd: m.cmd };
      if (m.cmd === 'GOTO_SLIDE') {
        if (!isInt(m.index, 0, LIMITS.slides - 1)) return null;
        out.index = m.index;
      }
      return out;
    }
    return null;
  }

  // Сообщение презентации → пульту. Возвращает очищенную копию или null.
  function validateHostMessage(raw) {
    const m = parse(raw, LIMITS.hostBytes);
    if (!m || m.v !== VERSION) return null;
    if (m.type === 'pong') {
      return isTime(m.t) ? { v: VERSION, type: 'pong', t: m.t } : null;
    }
    if (m.type === 'error') {
      const code = str(m.code, 64);
      return code ? { v: VERSION, type: 'error', code, ref: str(m.ref, 64) } : null;
    }
    if (m.type !== 'state') return null;
    if (!isInt(m.total, 1, LIMITS.slides) || !isInt(m.index, 0, m.total - 1)) return null;
    if (!isInt(m.seq, 0, Number.MAX_SAFE_INTEGER) || typeof m.session !== 'string' || !TOKEN_RE.test(m.session)) return null;
    if (typeof m.black !== 'boolean') return null;
    const steps = m.steps === undefined ? 0 : m.steps, step = m.step === undefined ? 0 : m.step;
    if (!isInt(steps, 0, LIMITS.steps) || !isInt(step, 0, steps)) return null;
    if (!Array.isArray(m.notes) || !Array.isArray(m.slides) || m.slides.length !== m.total) return null;
    const slides = [];
    for (const s of m.slides) {
      if (!s || typeof s !== 'object') return null;
      const id = str(s.id, LIMITS.idChars), title = str(s.title, LIMITS.titleChars);
      if (id === null || title === null) return null;
      slides.push({ id, title });
    }
    const notes = m.notes.slice(0, LIMITS.notes).map(n => str(n, LIMITS.noteChars)).filter(n => n !== null);
    return {
      v: VERSION,
      type: 'state',
      session: m.session,
      seq: m.seq,
      cause: typeof m.cause === 'string' && TOKEN_RE.test(m.cause) ? m.cause : null,
      deckTitle: str(m.deckTitle, LIMITS.titleChars) || '',
      index: m.index,
      total: m.total,
      slideId: str(m.slideId, LIMITS.idChars) || slides[m.index].id,
      title: str(m.title, LIMITS.titleChars) || slides[m.index].title,
      nextTitle: m.nextTitle === null ? null : (str(m.nextTitle, LIMITS.titleChars) || null),
      notes,
      black: m.black,
      step,
      steps,
      slides
    };
  }

  /* ---------- Конструкторы сообщений ---------- */

  const command = (cmd, extra) => Object.assign({ v: VERSION, type: 'cmd', id: makeId(12), cmd }, extra || {});
  const ping = () => ({ v: VERSION, type: 'ping', t: Date.now() });
  const pong = t => ({ v: VERSION, type: 'pong', t });
  const error = (code, ref) => ({ v: VERSION, type: 'error', code, ref: ref || null });

  return Object.freeze({
    VERSION, COMMANDS, LIMITS, ID_PREFIX,
    presentationKey, hash64, hostIdFor, makeId,
    parse, validateClientMessage, validateHostMessage,
    command, ping, pong, error
  });
});
