import { modelIsReady, openAsr, prepareModel } from './model-cache.mjs?v=cache1';

const storageKey = 'meetrec-ipad-cache-pilot.20261207';
const expectedChat = 'cld: meet';
const name = 'MeetRec-iPad-test';
const controls = document.querySelector('#pilot-controls');
const recorderControls = document.querySelector('#pilot-recorder');
const prepare = document.querySelector('#pilot-prepare');
const send = document.querySelector('#pilot-send');
const sample = document.querySelector('#pilot-sample');
const stop = document.querySelector('#pilot-stop');
const retry = document.querySelector('#pilot-retry');
const save = document.querySelector('#pilot-save');
const status = document.querySelector('#pilot-status');
const output = document.querySelector('#pilot-output');
let model;
let text = '';
let elapsed = 0;
let busy = false;
let recorder;
let openDatabase;

function supportedTablet() {
  const agent = navigator.userAgent;
  return /iPad|Macintosh/.test(agent) &&
    /Version\/[\d.]+.*Safari\//.test(agent) &&
    !/iPhone|iPod/.test(agent) &&
    navigator.maxTouchPoints > 1 &&
    Math.min(screen.width, screen.height) >= 700;
}

function showPreparation(ready) {
  prepare.hidden = ready;
  recorderControls.hidden = !ready;
  sample.disabled = !ready;
  status.textContent = ready ? 'Модель уже на iPad. Можно записывать' :
    'Для первого запуска подготовь локальную модель';
}

async function prepareTablet() {
  if (!supportedTablet() || prepare.disabled) return;
  prepare.disabled = true;
  try {
    await navigator.storage?.persist?.().catch(() => false);
    await navigator.locks.request(storageKey, { ifAvailable: true }, async lock => {
      if (!lock) throw new Error('Подготовка уже идёт в другой вкладке');
      await prepareModel((position, count) => {
        status.textContent = 'Загружаю файл модели ' + position + ' из ' + count;
      });
    });
    showPreparation(await modelIsReady());
  } catch (error) {
    status.textContent = error.name === 'QuotaExceededError' ?
      'Safari не смог сохранить модель. Проверь свободное место' :
      (error.message || 'Подготовка прервалась. Можно повторить');
  } finally {
    prepare.disabled = false;
  }
}

function readState() {
  return JSON.parse(localStorage.getItem(storageKey) ?? '{}');
}

function mark(state) {
  const serialized = JSON.stringify(state);
  localStorage.setItem(storageKey, serialized);
  if (localStorage.getItem(storageKey) !== serialized) {
    throw new Error('Safari не сохранил состояние отправки');
  }
  return state;
}

function audioDatabase() {
  openDatabase ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(storageKey, 1);
    request.onupgradeneeded = () => request.result.createObjectStore('audio');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(new Error('Safari не открыл хранилище записи'));
  }).catch(error => {
    openDatabase = undefined;
    throw error;
  });
  return openDatabase;
}

async function localAudio(recording) {
  const database = await audioDatabase();
  const saved = recording ? { bytes: await recording.arrayBuffer(), type: recording.type } : undefined;
  return new Promise((resolve, reject) => {
    const transaction = database.transaction('audio', saved ? 'readwrite' : 'readonly');
    const store = transaction.objectStore('audio');
    const request = saved ? store.put(saved, name) : store.get(name);
    transaction.oncomplete = () => {
      const { result } = request;
      resolve(!saved && result ? new Blob([result.bytes], { type: result.type }) : undefined);
    };
    transaction.onabort = () => reject(new Error('Safari не сохранил или не прочитал запись'));
  });
}

function readConnection() {
  const token = localStorage.getItem('meetrec.token')?.trim();
  const chat = localStorage.getItem('meetrec.chat')?.trim();
  if (!token || !/^-100\d+$/.test(chat ?? '')) {
    throw new Error('На этой вкладке доступен текст. Для отправки нужны сохранённые в Safari настройки MeetRec');
  }
  return { token, chat };
}

class RejectedByTelegram extends Error {}

async function telegram(connection, method, fields) {
  const form = new FormData();
  form.set('chat_id', connection.chat);
  for (const [field, value] of Object.entries(fields)) form.set(field, value);
  let response;
  let body;
  try {
    response = await fetch('https://api.telegram.org/bot' + connection.token + '/' + method, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(25000)
    });
    body = await response.json();
  } catch {
    throw new Error('Нет подтверждения от Telegram');
  }
  if (body.ok === false) throw new RejectedByTelegram('Telegram отклонил запрос');
  if (!response.ok || body.ok !== true || !body.result) throw new Error('Нет подтверждения от Telegram');
  return body.result;
}

function verifyDocument(result, chat, file, parent) {
  if (String(result.chat?.id) !== chat ||
      !Number.isSafeInteger(result.message_id) ||
      result.message_id < 1 ||
      result.document?.file_size !== file.size ||
      (parent !== undefined && result.reply_to_message?.message_id !== parent)) {
    throw new Error('Квитанция Telegram отличается от отправленного файла');
  }
  return result.message_id;
}

function transcript() {
  return new File([
    '# MeetRec · тест на iPad\n\nWebAssembly · ' +
      elapsed.toFixed(1) + ' с\n\n' + text + '\n'
  ], name + '.md', { type: 'text/markdown' });
}

function resultLink(state) {
  const link = document.createElement('a');
  link.href = 'https://t.me/c/' + state.chat.slice(4) + '/' + state.transcriptId;
  link.textContent = 'Открыть файл в cld: meet';
  status.replaceChildren('Готово. ', link);
}

function showText() {
  output.textContent = text;
  output.hidden = false;
  save.hidden = false;
}

save.onclick = () => {
  const url = URL.createObjectURL(transcript());
  const link = document.createElement('a');
  link.href = url;
  link.download = name + '.md';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
};

async function recordExample() {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  try {
    const options = MediaRecorder.isTypeSupported('audio/mp4') ? { mimeType: 'audio/mp4' } : undefined;
    recorder = new MediaRecorder(stream, options);
    const parts = [];
    return await new Promise((resolve, reject) => {
      let timeout;
      recorder.ondataavailable = event => {
        if (event.data.size) parts.push(event.data);
      };
      recorder.onerror = () => {
        clearTimeout(timeout);
        reject(new Error('Не удалось записать звук'));
      };
      recorder.onstop = () => {
        clearTimeout(timeout);
        const audio = new Blob(parts, { type: recorder.mimeType || parts[0]?.type });
        if (!audio.size) reject(new Error('Запись получилась пустой'));
        else resolve(audio);
      };
      recorder.start();
      stop.hidden = false;
      status.textContent = 'Запись идёт. Останови её после фразы';
      timeout = setTimeout(stopCapture, 12000);
    });
  } finally {
    stop.hidden = true;
    recorder = undefined;
    stream.getTracks().forEach(track => track.stop());
  }
}

function stopCapture() {
  if (recorder?.state === 'recording') recorder.stop();
  stop.hidden = true;
}

async function recognize(audio) {
  if (!supportedTablet()) throw new Error('Только на iPad');
  const decoder = new OfflineAudioContext(1, 1, 16000);
  const buffer = await decoder.decodeAudioData(await audio.arrayBuffer());
  if (buffer.duration < 1 || buffer.duration > 14 || !buffer.length) {
    throw new Error('Для теста нужна запись длиной от 1 до 14 секунд');
  }
  const pcm = new Float32Array(buffer.length);
  for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
    const values = buffer.getChannelData(channel);
    for (let i = 0; i < pcm.length; i++) pcm[i] += values[i] / buffer.numberOfChannels;
  }
  status.textContent = 'Читаю модель с iPad. Оставь вкладку открытой';
  model ??= openAsr().catch(error => {
    model = undefined;
    throw error;
  });
  const asr = await model;
  status.textContent = 'Распознаю речь на устройстве';
  const started = performance.now();
  const result = await asr.transcribe(pcm, 16000, { returnTimestamps: true });
  elapsed = (performance.now() - started) / 1000;
  text = result.tokens?.length
    ? result.tokens.map(token => token.raw_token).join('').replace(/▁/gu, ' ').replace(/\s+([.,!?;:%)»])/gu, '$1').trim()
    : result.utterance_text?.trim() ?? '';
  if (text) showText();
  if (!text) throw new Error('Текст не распознан. Можно записать фразу ещё раз');
}

async function sendDocument(connection, state, file, caption, parent) {
  const stage = parent === undefined ? 'audio' : 'transcript';
  mark({ ...state, uncertain: stage });
  const fields = { document: file, caption, disable_notification: 'true' };
  if (parent !== undefined) fields.reply_parameters = JSON.stringify({ message_id: parent });
  let messageId;
  try {
    const result = await telegram(connection, 'sendDocument', fields);
    messageId = verifyDocument(result, connection.chat, file, parent);
  } catch (error) {
    if (error instanceof RejectedByTelegram) {
      mark(state);
      throw error;
    }
    throw new Error('Telegram мог получить файл. Проверь cld: meet перед повтором');
  }
  return mark({ ...state, [stage + 'Id']: messageId });
}

async function deliver() {
  let state = readState();
  if (state.uncertain) throw new Error('Telegram мог получить файл. Проверь cld: meet перед повтором');
  if (state.transcriptId) {
    resultLink(state);
    return;
  }
  const connection = readConnection();
  if (state.chat && state.chat !== connection.chat) throw new Error('Настройки чата изменились во время теста');
  status.textContent = 'Проверяю чат в Telegram';
  const chat = await telegram(connection, 'getChat', {});
  if (chat.title !== expectedChat || String(chat.id) !== connection.chat) {
    throw new Error('В Safari настроен другой чат. Текст доступен на этой странице');
  }
  state = { ...state, chat: connection.chat, text, elapsed };
  if (!state.audioId) {
    status.textContent = 'Отправляю тестовое аудио';
    const audio = await localAudio();
    if (!audio?.size) throw new Error('Safari не нашёл запись в локальном хранилище');
    const extension = audio.type.startsWith('audio/mp4') ? 'm4a' : 'webm';
    const file = new File([audio], name + '.' + extension, { type: audio.type });
    state = await sendDocument(connection, state, file, 'MeetRec · тестовое аудио с iPad');
  }
  status.textContent = 'Отправляю текст ответом на аудио';
  state = await sendDocument(connection, state, transcript(), 'MeetRec · тестовая расшифровка на iPad', state.audioId);
  resultLink(state);
}

async function runLocalTest(record) {
  const state = readState();
  if (!record && state.text) {
    text = state.text;
    elapsed = state.elapsed;
    showText();
  }
  if (!state.uncertain && !state.transcriptId && !state.audioId) {
    if (record) {
      output.hidden = save.hidden = true;
      const audio = await recordExample();
      await localAudio(audio);
      mark({ savedLocally: true });
    }
    if (record || !state.text) {
      const stored = await localAudio();
      if (!stored?.size) throw new Error('Safari не нашёл запись в локальном хранилище');
      await recognize(stored);
      mark({ savedLocally: true, text, elapsed });
    }
  }
  if (send.checked || state.audioId || !record) {
    await deliver();
  } else {
    status.textContent = 'Готово. Текст распознан на iPad';
  }
}

async function run(record) {
  if (busy || !supportedTablet()) return;
  busy = sample.disabled = retry.disabled = true;
  retry.hidden = true;
  try {
    if (!navigator.locks) throw new Error('Эта версия Safari не поддерживает блокировку повторной отправки');
    await navigator.locks.request(storageKey, { ifAvailable: true }, async lock => {
      if (!lock) throw new Error('Тест уже идёт в другой вкладке');
      if (!await modelIsReady()) {
        showPreparation(false);
        return;
      }
      await runLocalTest(record);
    });
  } catch (error) {
    status.textContent = error.name === 'NotAllowedError' ? 'Safari не получил доступ к микрофону' :
      (error.message || 'Тест остановлен');
  } finally {
    busy = retry.disabled = false;
    try {
      const state = readState();
      sample.disabled = Boolean(state.uncertain || state.transcriptId || state.audioId);
      retry.hidden = Boolean(state.uncertain || state.transcriptId) || !(state.audioId || state.savedLocally);
    } catch { sample.disabled = false; }
  }
}

async function initialize() {
  if (!supportedTablet()) {
    status.textContent = 'Только на iPad';
    return;
  }
  if (!navigator.locks) {
    status.textContent = 'Эта версия Safari не поддерживает тест';
    return;
  }
  controls.hidden = false;
  prepare.onclick = () => void prepareTablet();
  sample.onclick = () => void run(true);
  stop.onclick = stopCapture;
  retry.onclick = () => void run(false);
  showPreparation(await modelIsReady());

  const state = readState();
  if (state.transcriptId) {
    resultLink(state);
    sample.disabled = true;
  } else if (state.uncertain) {
    status.textContent = 'Telegram мог получить файл. Проверь cld: meet перед повтором';
    sample.disabled = true;
  } else if (state.audioId) {
    status.textContent = 'Аудио уже отправлено. Можно отправить текст ответом';
    sample.disabled = true;
    retry.hidden = false;
  }
}

initialize().catch(() => {
  status.textContent = 'Safari ограничил доступ к локальному хранилищу';
});
