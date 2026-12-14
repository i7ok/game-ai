/*
 * Запасной канал пульта: публичные MQTT-брокеры через WebSocket (MQTT 3.1.1, QoS 0).
 * Нужен, когда WebRTC не может соединить устройства напрямую (разные сети, изоляция Wi-Fi,
 * TURN-серверы PeerJS по умолчанию больше не работают). Без своего сервера, регистрации и ключей.
 * Сообщения — тот же JSON протокола пульта; проверка остаётся в remote-protocol.js.
 * Работает в браузере (window.RemoteRelay) и в Node (module.exports) для тестов.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.RemoteRelay = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const BROKERS = Object.freeze([
    'wss://broker.hivemq.com:8884/mqtt',
    'wss://broker.emqx.io:8084/mqtt'
  ]);
  const KEEPALIVE = 30;                       // секунд
  const enc = new TextEncoder(), dec = new TextDecoder();

  function str(s) { const b = enc.encode(s); return [b.length >> 8, b.length & 255, ...b]; }
  function packet(type, body) {
    const len = []; let n = body.length;
    do { let d = n % 128; n = Math.floor(n / 128); if (n > 0) d |= 128; len.push(d); } while (n > 0);
    return new Uint8Array([type, ...len, ...body]);
  }

  // Одно подключение к одному брокеру
  function connect(url, opts) {
    const o = Object.assign({ clientId: 'pr' + Math.random().toString(36).slice(2, 12), onOpen() {}, onMessage() {}, onClose() {} }, opts);
    let ws, buf = new Uint8Array(0), open = false, closed = false, ping = 0, pid = 1;
    const subs = [];
    try { ws = new WebSocket(url, 'mqtt'); } catch (e) { setTimeout(() => o.onClose(e), 0); return { close() {}, publish() { return false; }, subscribe() {}, get open() { return false; }, url }; }
    ws.binaryType = 'arraybuffer';
    const send = bytes => { try { if (ws.readyState === 1) { ws.send(bytes); return true; } } catch (e) { /* */ } return false; };
    const subscribeNow = t => send(packet(0x82, [pid >> 8, pid++ & 255, ...str(t), 0]));

    ws.onopen = () => {
      // CONNECT: протокол MQTT 3.1.1, clean session, keepalive
      send(packet(0x10, [...str('MQTT'), 4, 0x02, 0, KEEPALIVE, ...str(o.clientId)]));
    };
    ws.onmessage = ev => {
      const chunk = new Uint8Array(ev.data);
      const next = new Uint8Array(buf.length + chunk.length); next.set(buf); next.set(chunk, buf.length); buf = next;
      for (;;) {
        if (buf.length < 2) return;
        let mult = 1, len = 0, i = 1, d;
        do { if (i >= buf.length) return; d = buf[i++]; len += (d & 127) * mult; mult *= 128; } while (d & 128);
        if (buf.length < i + len) return;
        const type = buf[0] >> 4, body = buf.subarray(i, i + len);
        buf = buf.slice(i + len);
        if (type === 2) {                                    // CONNACK
          if (body[1] !== 0) { ws.close(); return; }
          open = true;
          subs.forEach(subscribeNow);
          ping = setInterval(() => send(new Uint8Array([0xc0, 0])), (KEEPALIVE - 5) * 1000);
          o.onOpen();
        } else if (type === 3) {                             // PUBLISH (QoS 0)
          const tl = (body[0] << 8) | body[1];
          const topic = dec.decode(body.subarray(2, 2 + tl));
          o.onMessage(topic, dec.decode(body.subarray(2 + tl)));
        }
      }
    };
    const finish = e => { if (closed) return; closed = true; open = false; clearInterval(ping); o.onClose(e); };
    ws.onclose = finish;
    ws.onerror = finish;

    return {
      url,
      get open() { return open; },
      subscribe(t) { subs.push(t); if (open) subscribeNow(t); },
      publish(t, text) { return open && send(packet(0x30, [...str(t), ...enc.encode(text)])); },
      close() { if (closed) return; try { send(new Uint8Array([0xe0, 0])); ws.close(); } catch (e) { /* */ } finish(); }
    };
  }

  // Темы: up — пульт → презентация, down — презентация → пульты
  const topics = hostId => ({ up: 'pres-remote/v1/' + hostId + '/up', down: 'pres-remote/v1/' + hostId + '/down' });

  return { BROKERS, connect, topics };
});
