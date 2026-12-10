const stages = {
  file: 0, audio: 0, decode: 0,
  model: 1, speech: 2, text: 2,
  telegram: 3, markdown: 3, done: 3
};
const fragmentPlural = new Intl.PluralRules('ru');
const partForms = { one: 'часть', few: 'части', many: 'частей', other: 'части' };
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
  const overall = panel.querySelector('#processingOverall');
  const overallLabel = panel.querySelector('#processingOverallLabel');
  const bar = panel.querySelector('#processingOverallBar');
  const percent = panel.querySelector('#processingPercent');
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
        overall.hidden = true;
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
      const { state = 'working', detail: description = '', count, step: phaseStep, coverage } = input;
      if (phaseStep in stages) step = stages[phaseStep];
      const done = phaseStep === 'done';
      panel.dataset.state = done ? 'done' : state;
      phase.textContent = message;
      detail.textContent = description;
      if (coverage) {
        const { completed, total, unit } = coverage;
        const determinate = Number.isInteger(total) && total > 0;
        overall.hidden = false;
        const singular = determinate && fragmentPlural.select(total) === 'one';
        const label = unit === 'part' ? (singular ? ' части' : ' частей') : (singular ? ' фрагмента' : ' фрагментов');
        overallLabel.textContent = determinate
          ? 'Обработано ' + completed + ' из ' + total + label
          : 'Готово ' + completed + ' ' + partForms[fragmentPlural.select(completed)] + ' · запись продолжается';
        percent.textContent = determinate ? Math.floor(completed / total * 100) + ' %' : '';
        if (determinate) {
          bar.max = total;
          bar.value = completed;
        }
        bar.hidden = !determinate;
        fragments.hidden = true;
      }
      if (overall.hidden && Number.isInteger(count)) {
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
