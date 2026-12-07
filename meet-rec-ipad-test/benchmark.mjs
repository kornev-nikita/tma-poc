import { modelIsReady, prepareModel } from './model-cache.mjs';

const reference = 'Проверка записи встречи. Сегодня мы тестируем, как Айпад расшифровывает русскую речь.';
const sampleSha = 'd9bea322011b630e61a37f77500382186243fe6529c145145fc0380b346b5b8d';
const button = document.querySelector('#start');
const status = document.querySelector('#status');
const output = document.querySelector('#output');
const results = document.querySelector('#results');
const lockName = 'meetrec-ipad-import';

const words = text => text.toLowerCase().replace(/ё/gu, 'е').replace(/\bipad\b/gu, 'айпад')
  .match(/[\p{L}\p{N}]+/gu) ?? [];

function wordErrors(expected, actual) {
  let previous = [0, ...actual.map((_, index) => index + 1)];
  for (const [index, word] of expected.entries()) {
    const row = [index + 1];
    for (const [column, hypothesis] of actual.entries()) {
      row.push(Math.min(row[column] + 1, previous[column + 1] + 1,
        previous[column] + Number(word !== hypothesis)));
    }
    previous = row;
  }
  return previous[actual.length];
}

async function loadSample(audioContext) {
  const response = await fetch('./benchmark-sample.m4a', { credentials: 'omit', redirect: 'error' });
  if (!response.ok) throw new Error('Не удалось загрузить тестовый фрагмент');
  const bytes = await response.arrayBuffer();
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  if (Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('') !== sampleSha) {
    throw new Error('Тестовый фрагмент изменился');
  }
  const source = await audioContext.decodeAudioData(bytes);
  if (source.sampleRate !== 16_000 || source.numberOfChannels !== 1 || source.duration < 5 || source.duration > 6) {
    throw new Error('Не удалось декодировать тестовый фрагмент в 16 кГц');
  }
  return source.getChannelData(0).slice();
}

function measure(worker, pcm) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Замер прервался. Открой страницу заново')), 120_000);
    worker.onerror = worker.onmessageerror = () => {
      clearTimeout(timeout);
      reject(new Error('Safari остановил распознавание'));
    };
    worker.onmessage = ({ data }) => {
      if (data.progress !== undefined) {
        status.textContent = data.progress ? 'Повтор ' + data.progress + ' из 3' : 'Первое распознавание';
        return;
      }
      clearTimeout(timeout);
      if (data.error) reject(new Error(data.error));
      else resolve(data);
    };
    worker.postMessage(pcm, [pcm.buffer]);
  });
}

function report(duration, downloadMs, { initializationMs, runs }) {
  const seconds = ms => (ms / 1000).toFixed(2) + ' с';
  const warm = runs.slice(1).map(run => run.ms).sort((a, b) => a - b)[1];
  const expected = words(reference);
  const errors = runs.map(run => wordErrors(expected, words(run.text)));
  const match = new Set(runs.map(run => run.text)).size === 1;
  const device = /iPad|iPhone/u.exec(navigator.userAgent)?.[0]
    ?? (navigator.maxTouchPoints > 1 ? 'iPad · настольный режим Safari' : 'Mac');
  output.textContent = [
    device + ' · Parakeet TDT 0.6B v3',
    'Аудио · ' + duration.toFixed(2) + ' с',
    downloadMs === null ? 'Модель уже была в кэше' : 'Скачивание модели · ' + seconds(downloadMs),
    'Инициализация из кэша · ' + seconds(initializationMs),
    'Первый прогон · ' + seconds(runs[0].ms),
    'Прогоны после прогрева · ' + runs.slice(1).map(run => seconds(run.ms)).join(', '),
    'Медиана · ' + seconds(warm) + ' · ' + (duration * 1000 / warm).toFixed(1) + '× быстрее реального времени',
    'Ошибки по словам · ' + errors.join(', ') + ' на ' + expected.length + ' слов',
    'Эталон · ' + reference,
    ...(match ? ['Распознано · ' + runs[0].text] : runs.map((run, i) => 'Прогон ' + (i + 1) + ' · ' + run.text))
  ].join('\n');
  results.hidden = false;
  status.textContent = 'Замер завершён';
}

button.onclick = async () => {
  button.disabled = true;
  results.hidden = true;
  let audioContext;
  try {
    audioContext = new AudioContext({ sampleRate: 16_000 });
    if (!navigator.locks || !crypto.subtle) throw new Error('Открой эту страницу по HTTPS в Safari');
    await navigator.locks.request(lockName, { ifAvailable: true }, async lock => {
      if (!lock) throw new Error('MeetRec уже расшифровывает аудио в другой вкладке');
      let downloadMs = null;
      if (!await modelIsReady()) {
        const start = performance.now();
        await navigator.locks.request('meetrec-ipad-parakeet-9828da0-ort1.24.1', { ifAvailable: true }, async modelLock => {
          if (!modelLock) throw new Error('Модель уже скачивается в другой вкладке');
          await prepareModel((index, count) => { status.textContent = 'Скачиваю модель · файл ' + index + ' из ' + count; });
        });
        downloadMs = performance.now() - start;
      }
      status.textContent = 'Открываю модель из кэша';
      const pcm = await loadSample(audioContext);
      const duration = pcm.length / 16_000;
      const worker = new Worker(new URL('./benchmark-worker.mjs', import.meta.url), { type: 'module' });
      try { report(duration, downloadMs, await measure(worker, pcm)); }
      finally { worker.terminate(); }
    });
  } catch (error) {
    status.textContent = error.message || 'Не удалось провести замер';
  } finally {
    if (audioContext) await audioContext.close().catch(() => {});
    button.disabled = false;
  }
};

document.querySelector('#copy').onclick = async () => {
  try {
    await navigator.clipboard.writeText(output.textContent);
    status.textContent = 'Результат скопирован';
  } catch {
    status.textContent = 'Выдели текст результата и скопируй его';
  }
};
