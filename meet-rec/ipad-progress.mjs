const stages = {
  file: 0, audio: 0, decode: 0,
  model: 1, speech: 2, text: 2,
  telegram: 3, markdown: 3, done: 3
};
const fragmentPlural = new Intl.PluralRules('ru');
const fragmentForms = { one: 'фрагмент', few: 'фрагмента', many: 'фрагментов', other: 'фрагмента' };

function elapsed(seconds) {
  return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
}

export function attachProcessingPanel(section) {
  const panel = document.querySelector('#processingPanel');
  const title = panel.querySelector('#processingTitle');
  const phase = panel.querySelector('#processingPhase');
  const detail = panel.querySelector('#processingDetail');
  const fragments = panel.querySelector('#processingFragments');
  const time = panel.querySelector('#processingTime');
  const steps = [...panel.querySelectorAll('li')];
  let step = 0;
  let timer;
  let started;

  function tick() {
    time.textContent = elapsed(Math.floor((performance.now() - started) / 1000));
  }

  return {
    start(name, newRecord) {
      title.textContent = name;
      if (newRecord || panel.hidden) {
        step = 0;
        fragments.hidden = true;
        fragments.textContent = '';
        started = performance.now();
      }
      panel.hidden = false;
      section.dataset.processing = '';
      clearInterval(timer);
      tick();
      timer = setInterval(tick, 1000);
    },
    update(message, input = {}) {
      if (panel.hidden) return;
      const { state = 'working', detail: description = '', count, step: phaseStep } = input;
      if (phaseStep in stages) step = stages[phaseStep];
      const done = phaseStep === 'done';
      panel.dataset.state = done ? 'done' : state;
      phase.textContent = message;
      detail.textContent = description;
      if (Number.isInteger(count)) {
        fragments.hidden = false;
        fragments.textContent = 'Готово ' + count + ' ' + fragmentForms[fragmentPlural.select(count)];
        fragments.setAttribute('aria-label', 'Обработано фрагментов: ' + count);
      }
      steps.forEach((item, index) => {
        item.dataset.state = done || index < step ? 'complete' : 'pending';
        if (!done && index === step) item.setAttribute('aria-current', 'step');
        else item.removeAttribute('aria-current');
      });
    },
    finish() { clearInterval(timer); }
  };
}
