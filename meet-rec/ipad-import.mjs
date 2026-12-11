import { modelIsReady, supportsLocalModel } from './model-storage.mjs';
import { MAX_AUDIO_BYTES, messageLink, sendDocument, telegramConnection, TelegramRejection,
  verifyDestination } from './transcript-delivery.mjs?v=20261208-live';
import { catalogAvailable, CatalogError, deliverTranscript, downloadPart, getRecording, listRecordings } from './catalog.mjs';
import { attachProcessingPanel } from './ipad-progress.mjs?v=20261210';

export const actionLock = 'meetrec-ipad-import';
let store;

export function openStore() {
  store ??= new Promise((resolve, reject) => {
    const request = indexedDB.open('meetrec-ipad-import', 3);
    request.onupgradeneeded = event => {
      const records = event.oldVersion === 0
        ? request.result.createObjectStore('imports', { keyPath: 'id' })
        : request.transaction.objectStore('imports');
      if (event.oldVersion < 2) records.createIndex('byCreated', 'created');
      if (event.oldVersion < 3) request.result.createObjectStore('checkpoints');
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => { db.close(); store = undefined; };
      db.onclose = () => { store = undefined; };
      resolve(db);
    };
    request.onerror = () => reject(new Error('Safari не открыл хранилище записей'));
    request.onblocked = () => reject(new Error('Закрой старую вкладку MeetRec и обнови страницу'));
  }).catch(error => {
    store = undefined;
    throw error;
  });
  return store;
}

async function transaction(mode, action, storeName = 'imports') {
  const database = await openStore();
  return new Promise((resolve, reject) => {
    const tx = database.transaction(storeName, mode);
    const request = action(tx.objectStore(storeName));
    tx.oncomplete = () => resolve(request.result);
    tx.onabort = () => reject(new Error('Не удалось сохранить состояние в Safari'));
  });
}

const read = id => transaction('readonly', records => records.get(id));
const save = async record => {
  const db = await openStore();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(['imports', 'checkpoints'], 'readwrite');
    tx.objectStore('imports').put(record);
    const markers = tx.objectStore('checkpoints');
    const key = ['delivered', record.id];
    if (record.transcriptId) markers.put(true, key);
    else markers.delete(key);
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error || new Error('Не удалось сохранить состояние в Safari'));
  });
  window.dispatchEvent(new CustomEvent('meetrec:import-saved', {detail:record.id}));
  return record;
};

async function latestPending() {
  const db = await openStore();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['imports','checkpoints'], 'readonly');
    const imports = tx.objectStore('imports'), markers = tx.objectStore('checkpoints');
    const request = imports.index('byCreated').openKeyCursor(null, 'prev');
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) { resolve(); return; }
      // Completed imports can retain a large audio file until manual cleanup.
      // Skip their payloads. Older records have no marker and use the original check.
      const marker = markers.getKey(['delivered', cursor.primaryKey]);
      marker.onsuccess = () => {
        if (marker.result) { cursor.continue(); return; }
        const item = imports.get(cursor.primaryKey);
        item.onsuccess = () => {
          if (item.result?.transcriptId) cursor.continue();
          else resolve(item.result);
        };
      };
    };
    tx.onabort = () => reject(new Error('Safari не открыл сохранённые записи'));
  });
}

async function withImportLock(action) {
  if (!supportsLocalModel() || !navigator.locks) throw new Error('Импорт доступен в Safari на iPad');
  return navigator.locks.request(actionLock, { ifAvailable: true }, lock => {
    if (!lock) throw new Error('Запись уже обрабатывается в другой вкладке MeetRec');
    return action();
  });
}

function cleanName(name) {
  return name.replace(/[\u0000-\u001f\u007f/\\]/gu, ' ').trim().slice(0, 100) || 'Запись из Files';
}

async function fileId(bytes) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return 'file:' + Array.from(hash, value => value.toString(16).padStart(2, '0')).join('');
}

async function localAudio(record) {
  if (record.audioBytes instanceof ArrayBuffer && record.audioBytes.byteLength > 0) {
    return new File([record.audioBytes], record.name, { type: record.audioType });
  }
  try {
    const bytes = await record.audio?.arrayBuffer();
    if (bytes?.byteLength && bytes.byteLength === record.audio.size) {
      return new File([bytes], record.name, { type: record.audio.type || 'audio/mp4' });
    }
  } catch {
    // Older versions saved a File backed by the system picker. Safari can
    // reopen the record after its backing file has become unavailable.
  }
  throw new Error(record.transcript
    ? 'Выбери исходный файл ещё раз. Сохранённая расшифровка будет использована'
    : 'Safari потерял доступ к аудио. Выбери исходный файл ещё раз');
}

function timestamp(seconds) {
  const total = Math.floor(seconds);
  const minutes = Math.floor(total / 60) % 60;
  return [Math.floor(total / 3600), minutes, total % 60]
    .map(value => String(value).padStart(2, '0')).join(':');
}

async function* captureWindows(record, audioWindows, format, progress, reportParts) {
  const capture = window.meetrecRecording;
  let next = 1;
  while (true) {
    const snapshot = capture.snapshot(record.captureId);
    const part = snapshot?.parts.find(item => item.part === next);
    const total = snapshot?.total;
    const coverage = reportParts(next - 1, total);
    if (total && next > total) {
      progress('Фрагменты обработаны', { step: 'speech', coverage });
      return;
    }
    if (part) {
      progress('Читаю аудио с iPad', { step: 'audio', coverage });
      const audio = part.bytes && await capture.readPart(part.id);
      if (!audio?.size) throw new Error('В локальной записи отсутствует часть ' + next);
      for await (const { offset, pcm } of audioWindows(audio, format)) {
        yield { offset: part.wire.meta.start_ms / 1000 + offset, pcm };
      }
      next++;
      continue;
    }
    if (!snapshot?.pending) throw new Error('В локальной записи отсутствует часть ' + next);
    progress(next === 1 ? 'Жду первый фрагмент' : 'Жду следующий фрагмент', {
      step: next === 1 ? 'audio' : 'speech', state: 'waiting',
      detail: snapshot.recording ? '' : 'Сохраняю последнюю часть записи', coverage
    });
    await new Promise(resolve => window.addEventListener('meetrec:capture-changed', resolve, { once: true }));
  }
}

async function* recordingWindows(record, audioWindows, format, progress, reportParts) {
  if (record.captureId) {
    yield* captureWindows(record, audioWindows, format, progress, reportParts);
    return;
  }
  if (!record.remote) {
    yield* audioWindows(await localAudio(record), format, true);
    return;
  }
  for (const part of record.remote.parts) {
    const coverage = reportParts(part.number - 1, record.remote.total);
    progress('Загружаю аудио', { step: 'audio', detail: 'Часть ' + part.number, coverage });
    const audio = await downloadPart(record.remote.id, part);
    for await (const { offset, pcm } of audioWindows(audio)) {
      yield { offset: part.startMs / 1000 + offset, pcm };
    }
  }
  const coverage = reportParts(record.remote.total, record.remote.total);
  progress('Фрагменты обработаны', { step: 'speech', coverage });
}

async function recognize(record, progress) {
  progress('Проверяю готовность распознавания', { step: 'decode' });
  if (!await modelIsReady()) throw new Error('Сначала загрузи модель на iPad');
  const { audioWindows } = await import('./audio-windows.mjs?v=20261210');
  let worker;
  let processed = 0;
  let coverage;
  let fileTotal;
  function reportParts(completed, total) {
    coverage = { completed, total, unit: 'part' };
    return coverage;
  }
  const checkpoint = await transaction('readonly', store => store.get(record.id), 'checkpoints');
  const continuation = checkpoint?.version === 1 ? checkpoint : null;
  const segments = continuation?.segments ?? [];
  progress('Декодирую аудио', { step: 'decode' });
  const format = ({ rate, channels, total }) => {
    if (!record.captureId && !record.remote && total) {
      fileTotal = total;
      coverage = { completed: Math.min(continuation?.processed ?? 0, total - 1), total, unit: 'fragment' };
    }
    progress('Декодирую аудио', {
      step: 'decode', detail: (rate / 1000).toLocaleString('ru-RU') + ' кГц · каналов ' + channels, coverage
    });
  };
  try {
    for await (const { offset, pcm } of recordingWindows(record, audioWindows, format, progress, reportParts)) {
      processed++;
      if (processed <= (continuation?.processed ?? 0)) continue;
      if (pcm.some(sample => sample !== 0)) {
        const duration = (pcm.length / 16_000).toLocaleString('ru-RU', { maximumFractionDigits: 2 });
        const windowDetail = 'Фрагмент ' + processed + ' · начало ' + timestamp(offset) + ' · ' + duration + ' с';
        if (!worker) {
          progress('Запускаю распознавание', { step: 'model', count: processed - 1 });
          worker = new Worker(new URL('./ipad-asr-worker.mjs?asr=20261208-1', import.meta.url), { type: 'module' });
        }
        progress('Распознаю речь на iPad', { step: 'speech', detail: windowDetail, count: processed - 1 });
        const text = await transcribeWindow(worker, pcm, phase => {
          if (phase === 'cache') progress('Читаю модель из кэша', { step: 'model', count: processed - 1 });
          if (phase === 'initialize') progress('Инициализирую модель', { step: 'model', count: processed - 1 });
          if (phase === 'inference') progress('Распознаю речь на iPad', { step: 'speech', detail: windowDetail, count: processed - 1 });
        });
        if (text) segments.push('[' + timestamp(offset) + '] ' + text);
      }
      await transaction('readwrite', store => store.put({ version: 1, processed, segments }, record.id), 'checkpoints');
      if (fileTotal) {
        coverage = { completed: Math.min(processed, fileTotal - 1), total: fileTotal, unit: 'fragment' };
      }
      progress('Фрагмент обработан', { step: 'speech', count: processed, coverage });
    }
  } finally {
    worker?.terminate();
  }
  if (!segments.length) throw new Error('В записи не удалось распознать речь. Проверь исходный файл');
  if (!record.captureId && !record.remote) coverage = { completed: processed, total: processed, unit: 'fragment' };
  return { transcript: '# ' + record.name + '\n\n' + segments.join('\n\n') + '\n', coverage };
}

function transcribeWindow(worker, pcm, phase) {
  return new Promise((resolve, reject) => {
    const failed = () => {
      clearTimeout(timeout);
      reject(new Error('Распознавание прервалось. Аудио сохранено на iPad'));
    };
    let currentPhase = 'startup';
    const names = {
      startup: 'запуск обработчика',
      ready: 'передача аудио обработчику',
      cache: 'чтение модели из кэша',
      initialize: 'инициализация модели',
      inference: 'распознавание речи'
    };
    const timeout = setTimeout(() => {
      reject(new Error('Распознавание не ответило за 90 с (' + names[currentPhase] + '). Запись доступна для повтора'));
    }, 90_000);
    worker.onerror = worker.onmessageerror = failed;
    worker.onmessage = ({ data }) => {
      if (Object.hasOwn(names, data.phase)) {
        currentPhase = data.phase;
        phase(data.phase);
        return;
      }
      clearTimeout(timeout);
      if (data.error) reject(new Error(data.error));
      else resolve(data.text);
    };
    try { worker.postMessage(pcm, [pcm.buffer]); }
    catch { failed(); }
  });
}

function transcriptFile(record) {
  const base = record.name.replace(/\.[^.]{1,6}$/u, '');
  return new File([record.transcript], base + '.md', { type: 'text/markdown' });
}

async function sendStage(record, connection, stage, file, parent) {
  const inFlight = await save({ ...record, uncertain: stage });
  let messageId;
  try {
    messageId = await sendDocument(connection, file,
      stage === 'audio' ? 'MeetRec · запись из Files' : 'MeetRec · расшифровка на iPad', parent);
  } catch (error) {
    if (error instanceof TelegramRejection) {
      await save(record);
      throw error;
    }
    return inFlight;
  }
  return save({ ...record, [stage + 'Id']: messageId });
}

function captureDestination(record) {
  const capture = window.meetrecRecording.snapshot(record.captureId);
  const parent = capture?.parts.find(part => part.part === 1 && part.state === 'confirmed')?.telegram_message_id;
  const viaCatalog = catalogAvailable(true) && catalogAvailable();
  return { parent, viaCatalog, ready: Boolean(parent && navigator.onLine && (!viaCatalog || capture.catalogPublished)) };
}

async function deliver(record, progress) {
  if (record.transcriptId || record.uncertain) return record;
  const connection = telegramConnection();
  if (record.chat && record.chat !== connection.chat) {
    throw new Error('Настройки чата изменились. Восстанови чат исходной отправки');
  }
  const target = record.captureId && captureDestination(record);
  if (target && !target.ready) {
    const message = !navigator.onLine ? 'Жду подключения' :
      !target.parent ? 'Жду доставки аудио' : 'Жду подтверждения каталога';
    progress(message, { step: 'telegram', state: 'waiting', detail: 'Текст сохранён на iPad' });
    return record;
  }
  if (record.remote || target?.viaCatalog) {
    progress('Отправляю расшифровку ответом на аудио', { step: 'markdown' });
    try {
      const transcriptId = await deliverTranscript(record.remote?.id ?? record.captureId, transcriptFile(record));
      return save({ ...record, transcriptId, catalogUnconfirmed: false });
    } catch (error) {
      if (error instanceof CatalogError && error.code === 'delivery_unconfirmed') {
        return save({ ...record, catalogUnconfirmed: true });
      }
      throw error;
    }
  }
  if (record.captureId) {
    progress('Отправляю расшифровку ответом на аудио', { step: 'markdown', detail: 'Ответ на аудио №' + target.parent });
    return sendStage(record, connection, 'transcript', transcriptFile(record), target.parent);
  }
  progress('Проверяю чат cld: meet', { step: 'telegram' });
  await verifyDestination(connection);
  record = await save({ ...record, chat: connection.chat });
  if (!record.audioId) {
    progress('Готовлю сохранённое аудио к отправке', { step: 'audio' });
    const audio = await localAudio(record);
    progress('Отправляю аудио в cld: meet', { step: 'audio', detail: audio.size.toLocaleString('ru-RU') + ' байт' });
    record = await sendStage(record, connection, 'audio', audio);
    if (record.uncertain) return record;
  }
  progress('Отправляю расшифровку ответом на аудио', { step: 'markdown', detail: 'Ответ на аудио №' + record.audioId });
  return sendStage(record, connection, 'transcript', transcriptFile(record), record.audioId);
}

export async function importFile(file, progress, onRecord) {
  if (!file?.size) throw new Error('Выбери непустой аудиофайл');
  if (file.size > MAX_AUDIO_BYTES) {
    throw new Error('Telegram принимает аудиофайлы до 50 МБ. Выбери файл меньшего размера');
  }
  return withImportLock(async () => {
    progress('Читаю файл из Files', { step: 'file', detail: cleanName(file.name) + ' · ' + file.size.toLocaleString('ru-RU') + ' байт' });
    const audioBytes = await file.arrayBuffer();
    if (!audioBytes.byteLength || audioBytes.byteLength !== file.size) {
      throw new Error('Safari не прочитал файл целиком. Выбери его ещё раз в Files');
    }
    const id = await fileId(audioBytes);
    let record = await read(id);
    record ??= { id, name: cleanName(file.name), created: Date.now() };
    if (!record.transcriptId && !record.audioId && !record.audioBytes) {
      const { audio: legacyAudio, ...metadata } = record;
      record = await save({ ...metadata, audioBytes, audioType: file.type || 'audio/mp4' });
    }
    return processRecord(record, progress, onRecord);
  });
}

function importRecording(recordingId, progress, onRecord) {
  return withImportLock(async () => {
    const id = 'catalog:' + recordingId;
    let record = await read(id);
    if (!record) {
      const remote = await getRecording(recordingId);
      if (telegramConnection().chat !== remote.chat) {
        throw new Error('В MeetRec и каталоге выбраны разные чаты Telegram');
      }
      record = await save({ id, name: cleanName(remote.title), remote, chat: remote.chat, created: Date.now() });
    }
    return processRecord(record, progress, onRecord);
  });
}

function importCapture(capture, progress, onRecord, ensureModel) {
  return withImportLock(async () => {
    const id = 'capture:' + capture.id;
    if (await window.meetrecRecording.hasClearedPart(capture.id)) {
      throw new Error('Локальное аудио очищено. Запись можно открыть в Telegram');
    }
    const record = await read(id) ?? await save({
      id, captureId: capture.id, name: cleanName(capture.title), chat: capture.chat, created: Date.now()
    });
    progress('Проверяю модель', { step: 'model', detail: 'Распознавание выполняется на iPad' });
    await ensureModel((index, count) => progress('Загружаю модель', {
      step: 'model', detail: 'Файл ' + index + ' из ' + count
    }));
    return processRecord(record, progress, onRecord);
  });
}

async function processRecord(record, progress, onRecord) {
  onRecord(record);
  const reused = Boolean(record.transcript);
  if (!record.transcript) {
    const result = await recognize(record, progress);
    record = await save({ ...record, ...result });
    await transaction('readwrite', store => store.delete(record.id), 'checkpoints').catch(() => {});
    onRecord(record);
  }
  progress('Расшифровка сохранена на iPad', {
    step: 'text', reused, coverage: record.coverage, detail: record.transcript.length.toLocaleString('ru-RU') + ' знаков'
  });
  record = await deliver(record, progress);
  onRecord(record);
  return record;
}

export function mountImport(section, ensureModel) {
  const fileInput = section.querySelector('#localAudioFile');
  const pick = section.querySelector('#localAudioPick');
  const catalog = section.querySelector('#catalogPick');
  const listings = section.querySelector('#catalogRecordings');
  const resume = document.querySelector('#localAudioResume');
  const status = section.querySelector('#localAudioStatus');
  const link = document.querySelector('#localAudioLink');
  const captureButton = document.querySelector('#captureTranscribe');
  const capture = window.meetrecRecording;
  const panel = attachProcessingPanel(section);
  let latestRecord;
  let waitingCapture;
  let panelName;
  let busy = false;
  let markdownUrl;

  const progress = (message, detail) => {
    status.textContent = message;
    if (detail) {
      panel.update(message, detail);
      section.dispatchEvent(new CustomEvent('meetrec:stage', { detail: { ...detail, message } }));
    }
  };
  function show(record) {
    latestRecord = record;
    if (!busy) {
      panel.start(record.name, panelName !== record.name);
      panel.finish();
      panelName = record.name;
    }
    resume.hidden = busy || Boolean(record.transcriptId || record.uncertain);
    resume.textContent = record.catalogUnconfirmed ? 'Проверить отправку' :
      record.transcript ? 'Повторить отправку' : 'Продолжить обработку';
    link.hidden = true;
    if (markdownUrl) URL.revokeObjectURL(markdownUrl);
    markdownUrl = undefined;
    if (record.transcriptId) {
      link.href = messageLink(record.chat, record.transcriptId);
      link.removeAttribute('download');
      link.textContent = 'Открыть в Telegram';
      link.hidden = false;
      progress('Расшифровка доставлена в cld: meet', { step: 'done', coverage: record.coverage, detail: 'Markdown №' + record.transcriptId });
    } else {
      if (record.transcript) {
        const document = transcriptFile(record);
        markdownUrl = URL.createObjectURL(document);
        link.href = markdownUrl;
        link.download = document.name;
        link.textContent = 'Скачать расшифровку';
        link.hidden = false;
      }
      if (record.catalogUnconfirmed) {
        progress('Жду подтверждения Telegram', { step: 'telegram', state: 'waiting', detail: 'Можно проверить статус отправки' });
      } else if (record.uncertain) {
        progress('Доставка требует сверки', { step: 'telegram', state: 'error', detail: 'Проверь cld: meet перед повтором' });
      } else if (!busy) {
        progress(record.transcript ? 'Текст сохранён на iPad' : 'Запись готова к обработке', {
          step: record.transcript ? 'text' : 'audio', state: 'waiting', coverage: record.coverage
        });
      }
    }
  }

  async function run(action, name, resetPanel = true) {
    if (busy) return;
    busy = pick.disabled = resume.disabled = catalog.disabled = true;
    if (name) {
      panel.start(name, resetPanel);
      panelName = name;
      resume.hidden = true;
    }
    captureChanged();
    section.dispatchEvent(new CustomEvent('meetrec:stage', { detail: { state: 'start', keepScreenOn: Boolean(name) } }));
    try { await action(); }
    catch (error) {
      const detail = error instanceof TelegramRejection
        ? ['Код Telegram ' + error.code, error.reason, error.retryAfter > 0 ? 'подожди ' + error.retryAfter + ' с' : '']
          .filter(Boolean).join(' · ')
        : '';
      progress(error.message || 'Обработка прервалась', {
        state: 'error', detail: detail || 'Сохранённую запись можно обработать повторно'
      });
    } finally {
      section.dispatchEvent(new CustomEvent('meetrec:stage', { detail: { state: 'stop', keepScreenOn: Boolean(name) } }));
      busy = pick.disabled = resume.disabled = catalog.disabled = false;
      panel.finish();
      resume.hidden = !latestRecord || Boolean(latestRecord.transcriptId || latestRecord.uncertain);
      captureChanged();
    }
  }

  function captureChanged() {
    const current = capture.snapshot();
    const sameRecording = current && latestRecord?.captureId === current.id;
    const delivered = sameRecording && latestRecord.transcriptId;
    const uncertain = sameRecording && latestRecord.uncertain;
    captureButton.hidden = !current || current.parts.some(row => row.audioCleared) || !(current.recording || current.pending || current.total);
    captureButton.disabled = busy || Boolean(delivered || uncertain);
    captureButton.textContent = delivered ? 'Транскрипция готова' :
      uncertain ? 'Проверь доставку в Telegram' :
      busy && sameRecording ? 'Транскрипция включена' : 'Транскрибировать локально';
    if (!busy && waitingCapture && captureDestination(waitingCapture).ready) {
      const record = waitingCapture;
      waitingCapture = undefined;
      void run(() => withImportLock(async () => {
        const saved = await read(record.id);
        if (saved) await processRecord(saved, progress, showCapture);
      }), record.name, false);
    }
  }
  function showCapture(record) {
    show(record);
    waitingCapture = record.transcript && !record.transcriptId && !record.uncertain && !record.catalogUnconfirmed
      && !captureDestination(record).ready ? record : undefined;
    captureChanged();
  }
  captureButton.onclick = () => {
    const current = capture.snapshot();
    if (!current) return;
    void run(async () => {
      await importCapture(current, progress, showCapture, ensureModel);
    }, current.title);
  };
  window.addEventListener('meetrec:capture-changed', captureChanged);
  window.addEventListener('online', captureChanged);
  captureChanged();

  catalog.onclick = () => void run(async () => {
    delete section.dataset.processing;
    listings.hidden = true;
    listings.replaceChildren();
    progress('Проверяю записи с Mac и iPhone');
    const records = await listRecordings();
    for (const record of records) {
      const li = document.createElement('li');
      const button = document.createElement('button');
      button.className = 'small';
      button.type = 'button';
      const date = new Date(record.created).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' });
      button.textContent = record.title + ' · ' + (record.source === 'mac' ? 'Mac' : 'iPhone') + ' · ' + date;
      button.onclick = () => void run(async () => {
        listings.hidden = true;
        await importRecording(record.id, progress, show);
      }, record.title);
      li.append(button);
      listings.append(li);
    }
    listings.hidden = !records.length;
    progress(records.length ? 'Выбери запись для расшифровки' : 'Нет записей, ожидающих расшифровки');
  });
  pick.onclick = () => fileInput.click();
  fileInput.onchange = () => {
    const file = fileInput.files[0];
    fileInput.value = '';
    if (file) void run(() => importFile(file, progress, show), cleanName(file.name));
  };
  resume.onclick = () => void run(() => withImportLock(async () => {
    if (!latestRecord) return;
    const record = await read(latestRecord.id);
    if (record) await processRecord(record, progress, record.captureId ? showCapture : show);
  }), latestRecord?.name, false);
  void latestPending().then(pending => {
    if (!busy && pending) {
      if (pending.captureId) showCapture(pending);
      else show(pending);
      captureChanged();
    }
  }).catch(() => progress('Safari не открыл хранилище записей'));
}
