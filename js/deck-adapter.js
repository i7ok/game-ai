/*
 * Адаптер: связывает навигацию этой презентации (window.deck из deck.js) с модулем пульта.
 * Навигация не дублируется — адаптер только вызывает существующие методы deck.
 * Для другой презентации достаточно переписать этот файл (см. docs/remote.md).
 */
(function () {
  'use strict';
  const deck = window.deck;
  if (!deck || deck.isPreview || !window.PresentationRemote) return;   // превью внутри пульта не регистрируется

  const adapter = {
    getSlides: () => deck.slides(),
    getIndex: () => deck.index,
    getStep: () => deck.step,      // шаг внутри слайда: «Далее» сначала открывает шаги
    getSteps: () => deck.steps,
    getNotes: () => deck.notes,    // заметки к текущему шагу (fallback — общие заметки слайда)
    isBlack: () => deck.black,
    goTo: i => deck.go(i, 0),
    next: () => deck.next(),            // «Далее»/«Назад»: шаги внутри слайда
    prev: () => deck.prev(),
    nextSlide: () => deck.nextSlide(),  // «След./Пред. слайд»: мимо шагов, слайд с начала
    prevSlide: () => deck.prevSlide(),
    first: () => deck.first(),
    last: () => deck.last(),
    setBlack: on => deck.setBlack(on),
    onChange: cb => deck.onChange(cb)
  };

  try {
    window.presentationRemote = window.PresentationRemote.attach({
      adapter,
      title: 'Современный игровой ИИ',
      presentationUrl: location.href,
      onStatus: (state, text) => deck.setRemoteStatus(state, text)
    });
  } catch (e) {
    console.warn('Remote control disabled:', e);   // презентация продолжает работать
  }
})();
