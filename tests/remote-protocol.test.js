// Запуск: node --test game-ai/tests/
const test = require('node:test');
const assert = require('node:assert/strict');
const P = require('../js/remote-protocol.js');

const validId = /^[A-Za-z0-9]+(?:[ _-][A-Za-z0-9]+)*$/;   // правило PeerJS util.validateId

test('host ID: пульт находит presentation.html рядом со стартовой страницей', () => {
  const deck = 'https://i7ok.github.io/game-ai/presentation.html?v=1#5';
  const fromRemote = new URL('presentation.html', new URL('../', 'https://i7ok.github.io/game-ai/remote/')).href;
  assert.equal(P.hostIdFor(deck), P.hostIdFor(fromRemote));
  assert.notEqual(P.hostIdFor(deck), P.hostIdFor('https://i7ok.github.io/game-ai/'));   // стартовая страница — не презентация
});

test('host ID: одинаков для презентации и для пульта (remote/ → ../)', () => {
  const deck = 'https://i7ok.github.io/play2learn/game-ai/#5';
  const fromRemote = new URL('../', 'https://i7ok.github.io/play2learn/game-ai/remote/').href;
  assert.equal(P.hostIdFor(deck), P.hostIdFor(fromRemote));
  assert.equal(P.hostIdFor(deck), P.hostIdFor('https://i7ok.github.io/play2learn/game-ai/index.html?x=1'));
  assert.equal(P.hostIdFor(deck), P.hostIdFor('https://i7ok.github.io/play2learn/game-ai'));
  assert.match(P.hostIdFor(deck), validId);
  assert.ok(P.hostIdFor(deck).startsWith(P.ID_PREFIX));
});

test('host ID: разные презентации и сайты не конфликтуют', () => {
  const ids = new Set([
    'https://i7ok.github.io/play2learn/game-ai/',
    'https://i7ok.github.io/game-ai/',
    'https://i7ok.github.io/play2learn/',
    'https://i7ok.github.io/play2learn/presentation-2.html',
    'https://i7ok.github.io/play2learn/presentation-3.html',
    'https://other.github.io/play2learn/game-ai/',
    'http://localhost:8765/game-ai/',
    'http://localhost:8766/game-ai/'
  ].map(P.hostIdFor));
  assert.equal(ids.size, 8);
});

test('команды: допустимые проходят, лишние поля отбрасываются', () => {
  for (const cmd of P.COMMANDS) {
    const extra = cmd === 'GOTO_SLIDE' ? { index: 3 } : {};
    const m = P.validateClientMessage(Object.assign(P.command(cmd, extra), { evil: 'x' }));
    assert.ok(m, cmd);
    assert.equal(m.cmd, cmd);
    assert.equal(m.evil, undefined);
  }
  assert.ok(P.validateClientMessage(JSON.stringify(P.command('NEXT_SLIDE'))));
  assert.ok(P.validateClientMessage(JSON.stringify(P.command('NEXT_STEP'))));
  assert.ok(P.validateClientMessage(JSON.stringify(P.command('PREV_STEP'))));
  assert.ok(P.validateClientMessage(P.ping()));
});

test('команды: некорректные и неизвестные отклоняются', () => {
  const bad = [
    null, 42, 'not json', '[]', [], {},
    { v: 2, type: 'cmd', id: 'abc', cmd: 'NEXT_SLIDE' },
    { v: 1, type: 'cmd', id: 'abc', cmd: 'DELETE_EVERYTHING' },
    { v: 1, type: 'cmd', id: 'abc', cmd: 'eval("alert(1)")' },
    { v: 1, type: 'cmd', id: '../../x', cmd: 'NEXT_SLIDE' },
    { v: 1, type: 'cmd', id: '', cmd: 'NEXT_SLIDE' },
    { v: 1, type: 'cmd', id: 'abc', cmd: 'GOTO_SLIDE' },
    { v: 1, type: 'cmd', id: 'abc', cmd: 'GOTO_SLIDE', index: -1 },
    { v: 1, type: 'cmd', id: 'abc', cmd: 'GOTO_SLIDE', index: 1.5 },
    { v: 1, type: 'cmd', id: 'abc', cmd: 'GOTO_SLIDE', index: '3' },
    { v: 1, type: 'state' },
    { v: 1, type: 'ping', t: 'now' },
    { v: 1, type: 'cmd', id: 'abc', cmd: 'NEXT_SLIDE', pad: 'x'.repeat(2000) }
  ];
  for (const m of bad) assert.equal(P.validateClientMessage(m), null, JSON.stringify(m).slice(0, 60));
});

function sampleState(over) {
  const slides = [{ id: 'slide-1', title: 'Титул' }, { id: 'slide-2', title: 'Второй' }];
  return Object.assign({
    v: 1, type: 'state', session: 'abc123', seq: 1, cause: null,
    deckTitle: 'Deck', index: 0, total: 2, slideId: 'slide-1', title: 'Титул', nextTitle: 'Второй',
    notes: ['Заметка'], black: false, slides
  }, over || {});
}

test('состояние: корректное проходит, HTML остаётся строкой', () => {
  const m = P.validateHostMessage(sampleState({ notes: ['<img src=x onerror=alert(1)>'] }));
  assert.ok(m);
  assert.equal(m.notes[0], '<img src=x onerror=alert(1)>');   // пульт выводит только через textContent
  assert.equal(m.nextTitle, 'Второй');
});

test('состояние: некорректное отклоняется', () => {
  const bad = [
    sampleState({ index: 2 }), sampleState({ total: 0 }), sampleState({ black: 'yes' }),
    sampleState({ slides: [] }), sampleState({ session: 'bad session' }), sampleState({ seq: -1 }),
    sampleState({ notes: 'text' }), sampleState({ black: 'yes' }), sampleState({ v: 0 }),
    { v: 1, type: 'unknown' }
  ];
  for (const m of bad) assert.equal(P.validateHostMessage(m), null);
});

test('ID команд уникальны и допустимы', () => {
  const ids = new Set();
  for (let i = 0; i < 2000; i++) { const id = P.command('NEXT_SLIDE').id; assert.match(id, /^[a-z0-9]{12}$/); ids.add(id); }
  assert.equal(ids.size, 2000);
});

test('шаги внутри слайда: проверяются и по умолчанию равны нулю', () => {
  const ok = P.validateHostMessage(sampleState({ step: 2, steps: 4 }));
  assert.equal(ok.step, 2);
  assert.equal(ok.steps, 4);
  const legacy = P.validateHostMessage(sampleState());
  assert.equal(legacy.step, 0);
  assert.equal(legacy.steps, 0);
  for (const bad of [{ step: 5, steps: 4 }, { step: -1, steps: 4 }, { step: 1.5, steps: 4 }, { step: 0, steps: 500 }, { step: '1', steps: 4 }]) {
    assert.equal(P.validateHostMessage(sampleState(bad)), null, JSON.stringify(bad));
  }
});

test('запасной канал: темы привязаны к ID презентации, брокеры только по wss', () => {
  const R = require('../js/relay.js');
  const id = P.hostIdFor('https://i7ok.github.io/game-ai/presentation.html');
  const t = R.topics(id);
  assert.equal(t.up, 'pres-remote/v1/' + id + '/up');
  assert.equal(t.down, 'pres-remote/v1/' + id + '/down');
  assert.notEqual(R.topics(P.hostIdFor('https://i7ok.github.io/play2learn/')).up, t.up);
  assert.ok(R.BROKERS.length >= 2);
  for (const b of R.BROKERS) assert.match(b, /^wss:\/\//);
});

test('заметки по шагам: на каждый шаг ровно одна заметка, число шагов не изменилось', () => {
  const fs = require('fs'), path = require('path');
  const html = fs.readFileSync(path.join(__dirname, '..', 'presentation.html'), 'utf8');
  const source = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'docs', 'game-ai-step-notes.json'), 'utf8'));
  const unescape = t => t.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  const sections = html.split('<section').slice(1);
  const expectedSteps = [1, 2, 6, 4, 4, 4, 3, 4, 5, 4, 2, 4, 4, 3, 0, 0];
  assert.equal(sections.length, 16);
  let total = 0;
  sections.forEach((sec, i) => {
    const steps = Math.max(0, ...[...sec.matchAll(/data-step="(\d+)"/g)].map(m => +m[1]));
    assert.equal(steps, expectedSteps[i], 'шаги слайда ' + (i + 1));
    const notes = [...sec.matchAll(/<p data-note-step="(\d+)">([^<]*)<\/p>/g)];
    assert.deepEqual(notes.map(m => +m[1]), [...Array(steps + 1).keys()], 'заметки слайда ' + (i + 1));
    assert.deepEqual(notes.map(m => unescape(m[2])), source[i].notes, 'тексты слайда ' + (i + 1));
    total += notes.length;
  });
  assert.equal(total, 66);
});
