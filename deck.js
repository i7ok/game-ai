/* Навигация презентации. Публичный API — window.deck (его использует адаптер пульта). */
(() => {
  'use strict';

  const W = 1920, H = 1080;
  const params = new URLSearchParams(location.search);
  const isPreview = params.has('preview');           // режим превью внутри пульта
  if (isPreview) document.documentElement.classList.add('preview');

  const stage = document.querySelector('.stage');
  const viewport = document.querySelector('.viewport');
  const slides = Array.from(document.querySelectorAll('.slide'));
  const counter = document.querySelector('.counter');
  const bar = document.querySelector('.progress i');
  const prevBtn = document.getElementById('prev');
  const nextBtn = document.getElementById('next');
  const notesBtn = document.getElementById('notes');
  const fsBtn = document.getElementById('fullscreen');
  const notesPanel = document.querySelector('.notes-panel');
  const blackout = document.querySelector('.blackout');
  const baseTitle = document.title;
  const listeners = new Set();
  let current = -1;
  let black = false;
  let remoteLine = '';

  // Данные слайдов: id, заголовок, заметки (только текст)
  const info = slides.map((s, i) => {
    const aside = s.querySelector('aside.notes');
    let notes = [];
    if (aside) {
      const ps = aside.querySelectorAll('p');
      notes = (ps.length ? Array.from(ps) : [aside]).map(p => p.textContent.replace(/\s+/g, ' ').trim()).filter(Boolean);
    }
    const h = s.querySelector('h1, h2');
    return {
      id: s.id || s.dataset.id || 'slide-' + (i + 1),
      title: s.dataset.title || (h ? h.textContent.replace(/\s+/g, ' ').trim() : 'Слайд ' + (i + 1)),
      notes
    };
  });

  function emit(reason) {
    const detail = { index: current, black, reason };
    listeners.forEach(cb => { try { cb(detail); } catch (e) { console.error(e); } });
  }

  function fit() {
    const s = Math.min(viewport.clientWidth / W, viewport.clientHeight / H);
    stage.style.setProperty('--s', s);
  }

  function indexFromHash() {
    const m = location.hash.match(/(\d+)/);
    const n = m ? parseInt(m[1], 10) - 1 : 0;
    return Math.min(Math.max(n, 0), slides.length - 1);
  }

  function renderNotes() {
    if (!notesPanel || notesPanel.hidden) return;
    notesPanel.textContent = '';
    const h = document.createElement('h4');
    h.textContent = 'Заметки · слайд ' + (current + 1);
    notesPanel.appendChild(h);
    const list = info[current].notes.length ? info[current].notes : ['Нет заметок.'];
    list.forEach(t => { const p = document.createElement('p'); p.textContent = t; notesPanel.appendChild(p); });
    if (remoteLine) {
      const r = document.createElement('div');
      r.className = 'remote-status';
      r.textContent = remoteLine;
      notesPanel.appendChild(r);
    }
  }

  function go(n) {
    n = Math.min(Math.max(Number(n) || 0, 0), slides.length - 1);
    if (n === current) return false;
    if (current >= 0) {
      slides[current].classList.remove('active');
      slides[current].setAttribute('aria-hidden', 'true');
      slides[current].querySelectorAll('video').forEach(v => v.pause());
    }
    current = n;
    const s = slides[current];
    s.classList.add('active');
    s.removeAttribute('aria-hidden');
    counter.textContent = (current + 1) + '/' + slides.length;
    bar.style.width = ((current + 1) / slides.length * 100) + '%';
    if (prevBtn) prevBtn.disabled = current === 0;
    if (nextBtn) nextBtn.disabled = current === slides.length - 1;
    const hash = '#' + (current + 1);
    if (location.hash !== hash) history.replaceState(null, '', location.pathname + location.search + hash);
    document.title = info[current].title + ' · ' + baseTitle;
    renderNotes();
    emit('slide');
    return true;
  }

  function setBlack(on) {
    on = !!on;
    if (on === black || !blackout) return;
    black = on;
    blackout.classList.toggle('on', black);
    emit('black');
  }

  const next = () => go(current + 1);
  const prev = () => go(current - 1);

  function toggleNotes() {
    notesPanel.hidden = !notesPanel.hidden;
    notesBtn.setAttribute('aria-pressed', String(!notesPanel.hidden));
    renderNotes();
  }

  function toggleFullscreen() {
    if (document.fullscreenElement) document.exitFullscreen();
    else if (document.documentElement.requestFullscreen) document.documentElement.requestFullscreen();
  }

  window.deck = Object.freeze({
    get count() { return slides.length; },
    get index() { return current; },
    get black() { return black; },
    slides: () => info.map(s => ({ id: s.id, title: s.title, notes: s.notes.slice() })),
    go, next, prev,
    first: () => go(0),
    last: () => go(slides.length - 1),
    setBlack,
    toggleBlack: () => setBlack(!black),
    onChange(cb) { listeners.add(cb); return () => listeners.delete(cb); },
    setRemoteStatus(state, text) {                     // индикатор пульта — только в хроме, не поверх слайда
      const dot = document.querySelector('.remote-dot');
      if (dot) { dot.dataset.state = state; dot.title = text; }
      remoteLine = text;
      renderNotes();
    },
    isPreview
  });

  if (!isPreview) {
    document.addEventListener('keydown', e => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.target.closest && e.target.closest('video, input, textarea')) return;
      switch (e.key) {
        case 'ArrowRight': case 'ArrowDown': case 'PageDown': case 'Enter':
          e.preventDefault(); next(); break;
        case ' ':
          e.preventDefault(); e.shiftKey ? prev() : next(); break;
        case 'ArrowLeft': case 'ArrowUp': case 'PageUp': case 'Backspace':
          e.preventDefault(); prev(); break;
        case 'Home': e.preventDefault(); go(0); break;
        case 'End': e.preventDefault(); go(slides.length - 1); break;
        case 'f': case 'F': case 'а': case 'А': toggleFullscreen(); break;
        case 'n': case 'N': case 'т': case 'Т': toggleNotes(); break;
        case 'b': case 'B': case 'и': case 'И': case '.': setBlack(!black); break;
        case 'Escape': if (black) setBlack(false); break;
      }
    });

    // Свайп на тачскринах
    let tx = null, ty = null;
    document.addEventListener('touchstart', e => {
      if (e.touches.length !== 1) { tx = null; return; }
      tx = e.touches[0].clientX; ty = e.touches[0].clientY;
    }, { passive: true });
    document.addEventListener('touchend', e => {
      if (tx === null) return;
      const dx = e.changedTouches[0].clientX - tx;
      const dy = e.changedTouches[0].clientY - ty;
      tx = null;
      if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.3) dx < 0 ? next() : prev();
    }, { passive: true });

    const clickThen = fn => e => { fn(); e.currentTarget.blur(); };
    prevBtn.addEventListener('click', clickThen(prev));
    nextBtn.addEventListener('click', clickThen(next));
    notesBtn.addEventListener('click', clickThen(toggleNotes));
    fsBtn.addEventListener('click', clickThen(toggleFullscreen));
    document.addEventListener('fullscreenchange', () => {
      fsBtn.setAttribute('aria-pressed', String(!!document.fullscreenElement));
    });
    if (blackout) blackout.addEventListener('click', () => setBlack(false));
  }

  // Видео по клику, без автоматического звука
  document.querySelectorAll('.play-video').forEach(btn => {
    btn.addEventListener('click', () => {
      const fig = btn.closest('.shot');
      const img = fig.querySelector('img');
      const v = document.createElement('video');
      v.src = btn.dataset.src;
      v.poster = img.getAttribute('src');
      v.controls = true;
      v.muted = true;
      v.playsInline = true;
      v.autoplay = true;
      v.setAttribute('aria-label', img.alt);
      v.addEventListener('error', () => { v.replaceWith(img); fig.appendChild(btn); btn.textContent = 'Видео недоступно — откройте источник'; btn.disabled = true; });
      img.replaceWith(v);
      btn.remove();
    });
  });

  // Пометить незагрузившиеся изображения
  document.querySelectorAll('.stage img').forEach(img => {
    const mark = () => {
      const fig = img.closest('.shot');
      if (fig) fig.classList.add('broken');
      console.warn('Image failed to load:', img.getAttribute('src'));
    };
    if (img.complete && img.naturalWidth === 0) mark();
    else img.addEventListener('error', mark);
  });

  window.addEventListener('resize', fit);
  window.addEventListener('hashchange', () => go(indexFromHash()));
  slides.forEach(s => s.setAttribute('aria-hidden', 'true'));
  fit();
  go(indexFromHash());
})();
