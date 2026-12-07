const panel = document.querySelector('#localModel');
const progress = document.querySelector('#importProgress');
const elapsed = document.querySelector('#importElapsed');
const list = document.querySelector('#importSteps');
const labels = {
  file: 'Файл из Files',
  decode: 'Декодирование',
  model: 'Подготовка модели',
  speech: 'Распознавание речи',
  text: 'Сохранение расшифровки',
  telegram: 'Проверка чата',
  audio: 'Отправка аудио',
  markdown: 'Отправка Markdown ответом'
};
const rows = new Map();
let active;
let started;
let timer;

const seconds = ms => (ms / 1000).toLocaleString('ru-RU', { maximumFractionDigits: 1 }) + ' с';

function tick() {
  if (started === undefined) return;
  const total = 'Всего · ' + seconds(performance.now() - started);
  elapsed.textContent = active
    ? total + ' · текущий этап ' + seconds(performance.now() - active.started)
    : total;
}

function reset() {
  rows.clear();
  list.replaceChildren();
  for (const [id, label] of Object.entries(labels)) {
    const row = document.createElement('li');
    const line = document.createElement('div');
    line.className = 'step-line';
    const title = document.createElement('span');
    title.className = 'step-label';
    title.textContent = label;
    const state = document.createElement('span');
    state.className = 'step-state';
    state.textContent = 'Ожидает';
    const details = document.createElement('span');
    details.className = 'step-detail';
    details.hidden = true;
    line.append(title, state);
    row.append(line, details);
    list.append(row);
    rows.set(id, { row, state, details });
  }
}

function finishActive(state, detail) {
  if (!active) return;
  active.state.textContent = state + ' · ' + seconds(performance.now() - active.started);
  active.row.removeAttribute('aria-current');
  if (detail) {
    active.details.textContent = detail;
    active.details.hidden = false;
  }
  active = undefined;
}

panel.addEventListener('meetrec:stage', ({ detail: event }) => {
  if (event.state === 'start') {
    reset();
    started = performance.now();
    progress.hidden = false;
    clearInterval(timer);
    timer = setInterval(tick, 500);
    tick();
    return;
  }
  if (event.step === 'done') {
    finishActive('Готово', event.detail);
  } else if (event.state === 'error' || event.state === 'uncertain') {
    finishActive(event.state === 'error' ? 'Сбой' : 'Нужна сверка', event.detail);
  } else if (event.step && rows.has(event.step)) {
    if (event.step === 'text' && event.reused) {
      for (const id of ['file', 'decode', 'model', 'speech']) {
        const row = rows.get(id);
        if (row.state.textContent === 'Ожидает') row.state.textContent = 'Пройден ранее';
      }
    }
    const next = rows.get(event.step);
    if (active !== next) {
      finishActive('Готово');
      active = next;
      active.started = performance.now();
      active.row.setAttribute('aria-current', 'step');
      active.state.textContent = 'Идёт';
    }
    if (event.detail) {
      next.details.hidden = false;
      next.details.textContent = event.detail;
    }
  }
  if (event.state === 'stop') {
    finishActive('Остановлено');
    clearInterval(timer);
  }
  tick();
});
