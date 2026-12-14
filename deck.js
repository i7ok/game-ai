/* Навигация презентации. Публичный API — window.deck (его использует адаптер пульта).
 * Шаги: элементы с data-step="k" появляются по «Далее» (→, пробел, пульт); когда шаги
 * слайда закончились, «Далее» переключает слайд. data-fx — вид появления, --d — задержка.
 * data-type — текст печатается при появлении (data-think — «думает…», data-delay — пауза). */
(() => {
  'use strict';

  const W = 1920, H = 1080;
  const params = new URLSearchParams(location.search);
  const isPreview = params.has('preview');           // режим превью внутри пульта
  if (isPreview) document.documentElement.classList.add('preview');
  document.documentElement.classList.add('js');
  const reduced = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;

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
  let step = 0;
  let black = false;
  let remoteLine = '';

  // Данные слайдов: id, заголовок, заметки (только текст).
  // <p data-note-step="k"> — заметка к шагу k (0 — открытие слайда); остальные <p> — общие заметки,
  // они показываются, если для шага отдельной заметки нет.
  const clean = el => el.textContent.replace(/\s+/g, ' ').trim();
  const info = slides.map((s, i) => {
    const aside = s.querySelector('aside.notes');
    let notes = [];
    const stepNotes = [];
    if (aside) {
      const ps = Array.from(aside.querySelectorAll('p'));
      ps.filter(p => p.hasAttribute('data-note-step')).forEach(p => {
        const k = parseInt(p.getAttribute('data-note-step'), 10);
        if (k >= 0) stepNotes[k] = (stepNotes[k] || []).concat(clean(p));
      });
      const general = ps.filter(p => !p.hasAttribute('data-note-step'));
      notes = (general.length ? general : ps.length ? [] : [aside]).map(clean).filter(Boolean);
    }
    const h = s.querySelector('h1, h2');
    const steps = Array.from(s.querySelectorAll('[data-step]')).reduce((m, el) => Math.max(m, parseInt(el.dataset.step, 10) || 0), 0);
    return {
      steps,
      id: s.id || s.dataset.id || 'slide-' + (i + 1),
      title: s.dataset.title || (h ? h.textContent.replace(/\s+/g, ' ').trim() : 'Слайд ' + (i + 1)),
      notes,
      stepNotes
    };
  });

  // Заметки к слайду i на шаге k: заметка шага, а если её нет — общие заметки слайда
  function notesFor(i, k) {
    const sl = info[i];
    if (!sl) return [];
    const own = sl.stepNotes[k];
    return own && own.length ? own.slice() : sl.notes.slice();
  }

  function emit(reason) {
    const detail = { index: current, step, steps: info[current].steps, black, reason };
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

  let notesShown = '';
  function renderNotes() {
    if (!notesPanel || notesPanel.hidden) return;
    const key = current + ':' + step;
    const keepScroll = key === notesShown ? notesPanel.scrollTop : 0;   // новый шаг — к началу заметок
    notesShown = key;
    notesPanel.textContent = '';
    const h = document.createElement('h4');
    h.textContent = 'Заметки · слайд ' + (current + 1) + (info[current].steps ? ' · шаг ' + step + '/' + info[current].steps : '');
    notesPanel.appendChild(h);
    const list = notesFor(current, step);
    (list.length ? list : ['Нет заметок.']).forEach(t => { const p = document.createElement('p'); p.textContent = t; notesPanel.appendChild(p); });
    if (remoteLine) {
      const r = document.createElement('div');
      r.className = 'remote-status';
      r.textContent = remoteLine;
      notesPanel.appendChild(r);
    }
    notesPanel.scrollTop = keepScroll;
  }

  // ---------- Печать текста ----------
  const typing = new Map();
  function stopTyping(el) { clearTimeout(typing.get(el)); typing.delete(el); el.classList.remove('typing', 'thinking'); }
  function typeIn(el) {
    if (el.dataset.text === undefined) el.dataset.text = el.textContent;
    const full = el.dataset.text;
    stopTyping(el);
    if (isPreview || reduced) { el.textContent = full; return; }
    el.textContent = '';
    const think = Number(el.dataset.think || 0);
    const speed = Number(el.dataset.speed || 26);
    let i = 0;
    el.classList.add('typing');
    if (think) typing.set(el, setTimeout(() => el.classList.add('thinking'), Number(el.dataset.delay || 0)));
    const tick = () => {
      el.classList.remove('thinking');
      i = Math.min(full.length, i + (full.charAt(i) === ' ' ? 2 : 1));
      el.textContent = full.slice(0, i);
      if (i < full.length) typing.set(el, setTimeout(tick, speed + Math.random() * speed * .6));
      else { el.classList.remove('typing'); typing.delete(el); }
    };
    typing.set(el, setTimeout(tick, Number(el.dataset.delay || 0) + think + 200));
  }
  function resetTyping(root) {
    root.querySelectorAll('[data-type]').forEach(el => { stopTyping(el); if (el.dataset.text !== undefined) el.textContent = el.dataset.text; });
  }
  const typeTargets = el => el.matches('[data-type]') ? [el, ...el.querySelectorAll('[data-type]')] : Array.from(el.querySelectorAll('[data-type]'));

  // ---------- Шаги ----------
  function applySteps(slide, s, fresh) {
    slide.style.setProperty('--now', s);
    slide.dataset.now = String(s);
    slide.querySelectorAll('[data-step]').forEach(el => {
      const k = parseInt(el.dataset.step, 10) || 0;
      const on = k <= s, was = el.classList.contains('on');
      el.classList.toggle('on', on);
      el.classList.toggle('now', k === s);
      if (on && (!was || fresh)) typeTargets(el).forEach(t => { if (!t.parentElement.closest('[data-step]:not(.on)')) typeIn(t); });
    });
    if (fresh) slide.querySelectorAll('[data-type]').forEach(t => { if (!t.closest('[data-step]')) typeIn(t); });
  }

  const leaving = new Map();
  function go(n, s) {
    n = Math.min(Math.max(Number(n) || 0, 0), slides.length - 1);
    s = Math.min(Math.max(Number(s) || 0, 0), info[n].steps);
    if (n === current) {
      if (s === step) return false;
      step = s;
      applySteps(slides[current], step, false);
      afterChange('step');
      return true;
    }
    const back = n < current;
    if (current >= 0) {
      const old = slides[current];
      old.classList.remove('active');
      old.setAttribute('aria-hidden', 'true');
      old.querySelectorAll('video').forEach(v => v.pause());
      resetTyping(old);
      if (!isPreview && !reduced) {
        old.classList.add('leaving');
        clearTimeout(leaving.get(old));
        leaving.set(old, setTimeout(() => old.classList.remove('leaving'), 650));
      }
    }
    current = n;
    step = s;
    const sl = slides[current];
    stage.classList.toggle('back', back);
    clearTimeout(leaving.get(sl));
    sl.classList.remove('leaving');
    sl.classList.add('active');
    sl.removeAttribute('aria-hidden');
    applySteps(sl, step, true);
    if (!isPreview) sl.querySelectorAll('video[data-autoplay]').forEach(v => {   // видео без звука стартует само
      v.muted = true;
      try { const p = v.play(); if (p && p.catch) p.catch(() => {}); } catch (e) { /* остаётся постер */ }
    });
    counter.textContent = (current + 1) + '/' + slides.length;
    bar.style.width = ((current + 1) / slides.length * 100) + '%';
    const hash = '#' + (current + 1);
    if (location.hash !== hash) history.replaceState(null, '', location.pathname + location.search + hash);
    document.title = info[current].title + ' · ' + baseTitle;
    afterChange('slide');
    return true;
  }

  function afterChange(reason) {
    if (prevBtn) prevBtn.disabled = current === 0 && step === 0;
    if (nextBtn) nextBtn.disabled = current === slides.length - 1 && step === info[current].steps;
    renderNotes();
    emit(reason);
  }

  function setBlack(on) {
    on = !!on;
    if (on === black || !blackout) return;
    black = on;
    blackout.classList.toggle('on', black);
    emit('black');
  }

  // «Далее»: следующий шаг, а после последнего — следующий слайд. «Назад» — наоборот;
  // на предыдущий слайд возвращаемся сразу в собранном виде.
  const next = () => step < info[current].steps ? go(current, step + 1) : go(current + 1, 0);
  const prev = () => step > 0 ? go(current, step - 1) : (current > 0 ? go(current - 1, info[current - 1].steps) : false);
  const nextSlide = () => go(current + 1, 0);
  const prevSlide = () => go(current - 1, 0);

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
    get step() { return step; },
    get steps() { return info[current].steps; },
    get notes() { return notesFor(current, step); },     // заметки текущего шага
    notesFor,
    get black() { return black; },
    slides: () => info.map(s => ({ id: s.id, title: s.title, notes: s.notes.slice(), steps: s.steps })),
    go, next, prev, nextSlide, prevSlide,
    first: () => go(0, 0),
    last: () => go(slides.length - 1, 0),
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
          e.preventDefault(); e.shiftKey ? nextSlide() : next(); break;
        case ' ':
          e.preventDefault(); e.shiftKey ? prev() : next(); break;
        case 'ArrowLeft': case 'ArrowUp': case 'PageUp': case 'Backspace':
          e.preventDefault(); e.shiftKey ? prevSlide() : prev(); break;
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

  // Видео на слайде играет по кругу: если браузер его остановил (вкладка была скрыта), запускаем снова
  const resumeVideo = () => {
    if (isPreview || current < 0 || document.visibilityState !== 'visible') return;
    slides[current].querySelectorAll('video[data-autoplay]').forEach(v => { if (v.paused) { v.muted = true; const p = v.play(); if (p && p.catch) p.catch(() => {}); } });
  };
  document.addEventListener('visibilitychange', resumeVideo);
  document.querySelectorAll('video[data-autoplay]').forEach(v => v.addEventListener('pause', () => setTimeout(() => { if (v.closest('.slide.active')) resumeVideo(); }, 300)));

  window.addEventListener('resize', fit);
  window.addEventListener('hashchange', () => { const n = indexFromHash(); if (n !== current) go(n, 0); });
  slides.forEach(s => s.setAttribute('aria-hidden', 'true'));

  // Порядок появления элементов при входе на слайд
  const ENTRY = '.role, h2, .lead, .cover .eyebrow, .cover h1, .cover .sub, .cover .meta, .thanks .role-strip, .collage figure, .shot, .diagram, .arch, .statement, .biblio > div, .credits, .src';
  slides.forEach(sl => {
    let i = 0;
    sl.querySelectorAll(ENTRY).forEach(el => {
      if (el.closest('[data-step]') || el.parentElement.closest('[data-in]')) return;
      el.setAttribute('data-in', '');
      el.style.setProperty('--i', i++);
    });
  });
  fit();
  go(indexFromHash(), 0);
})();
