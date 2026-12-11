import { modelStorageLock } from './model-storage.mjs?v=20261211-archive';
import { actionLock, openStore } from './ipad-import.mjs?v=20261211-archive';

async function readableFileSize(file) {
  if (!file?.size) return 0;
  if (!(file instanceof File)) return file.size;
  // Old Safari picker entries can outlive their backing file.
  try { return (await file.slice(-1).arrayBuffer()).byteLength === 1 ? file.size : 0; }
  catch { return 0; }
}
const partBytes = row => (row.audioData?.byteLength || 0) + (row.blob?.size || 0);
const receipt = id => Number.isSafeInteger(id) && id > 0;
const formatSize = bytes => {
  if (bytes < 1024) return bytes + ' Б';
  const unit = bytes < 1024 ** 2 ? 1 : bytes < 1024 ** 3 ? 2 : 3;
  return (bytes / 1024 ** unit).toLocaleString('ru-RU', { maximumFractionDigits: 1 }) +
    ' ' + ['Б', 'КБ', 'МБ', 'ГБ'][unit];
};

// Keep only sizes and receipts in memory. An open archive reads an individual
// changed row on notification instead of repeatedly loading the audio library.
function metadata(store, row) {
  if (store === 'outbox') {
    const part = Number.isInteger(row.part);
    if (!part && row.wire?.kind !== 'stop') return null;
    return {
      id: row.id, meeting: row.wire?.meta?.meeting_id || row.meeting_id, number: row.part,
      size: part ? partBytes(row) : 0, count: row.wire?.meta?.total,
      confirmed: row.state === 'confirmed' && receipt(row.telegram_message_id),
      chat: row.chat, bot: row.botId, cleared: row.audioCleared
    };
  }
  return {
    id: row.id, capture: row.captureId, size: row.audioBytes?.byteLength || 0, legacy: row.audio,
    complete: Boolean(row.transcript) && receipt(row.transcriptId) && !row.uncertain && !row.catalogUnconfirmed,
    audioSent: receipt(row.audioId)
  };
}

function readRows(db, storeName, keysOnly = false) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const store = tx.objectStore(storeName);
    const rows = new Map();
    const req = keysOnly ? store.openKeyCursor() : store.openCursor();
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) return;
      const row = keysOnly ? true : metadata(storeName, cursor.value);
      if (row) rows.set(cursor.key, row);
      cursor.continue();
    };
    tx.oncomplete = () => resolve(rows);
    tx.onabort = () => reject(tx.error || new Error('Чтение хранилища прервано'));
  });
}

async function readArchive(outbox, imports) {
  const [parts, files, checkpoints] = await Promise.all([
    readRows(outbox, 'outbox'), readRows(imports, 'imports'), readRows(imports, 'checkpoints', true)
  ]);
  for (const row of files.values()) await checkLegacySize(row);
  return { outbox: parts, imports: files, checkpoints };
}

async function checkLegacySize(row) {
  if (row?.legacy) {
    row.size += await readableFileSize(row.legacy);
    delete row.legacy;
  }
  return row;
}

function inventory(records) {
  const protectedCaptures = new Set(), meetings = new Map();
  const files = new Map(), chunks = new Map();
  let total = 0;
  for (const row of records.imports.values()) {
    total += row.size;
    if (row.capture && !row.complete) protectedCaptures.add(row.capture);
    if (row.size && row.complete && row.audioSent) files.set(row.id, row.size);
  }
  for (const key of records.checkpoints.keys()) {
    // Cleanup of a checkpoint may have failed after the final transcript was
    // saved and delivered. Its recording has no remaining processing work.
    if (records.imports.get(key)?.complete) continue;
    if (typeof key === 'string' && key.startsWith('capture:')) protectedCaptures.add(key.slice(8));
  }
  for (const row of records.outbox.values()) {
    total += row.size;
    if (!row.meeting) continue;
    if (!meetings.has(row.meeting)) meetings.set(row.meeting, { stops: [], parts: [] });
    const group = meetings.get(row.meeting);
    if (Number.isInteger(row.number)) group.parts.push(row);
    else group.stops.push(row);
  }
  for (const [id, group] of meetings) {
    if (protectedCaptures.has(id) || group.stops.length !== 1) continue;
    const stop = group.stops[0];
    if (!stop.confirmed || !stop.chat || stop.count !== group.parts.length) continue;
    group.parts.sort((a, b) => a.number - b.number);
    if (!group.parts.every((p, index) => p.number === index + 1 && p.confirmed &&
        p.chat === stop.chat && p.bot === stop.bot && (p.size || p.cleared))) continue;
    for (const part of group.parts) if (part.size) chunks.set(part.id, part.size);
  }
  const available = [...chunks.values(), ...files.values()].reduce((sum, size) => sum + size, 0);
  return { total, available, files, chunks };
}

function readChange(db, store, id) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store);
    const req = tx.objectStore(store).get(id);
    tx.oncomplete = () => resolve(req.result && metadata(store, req.result));
    tx.onabort = () => reject(tx.error);
  });
}

// Preserve the original wire size for catalogue publication. The local size
// comes only from audio payloads and is zero for this receipt after commit.
function stripAudio(db, storeName, eligible, approved) {
  const ids = [...eligible.keys()].filter(id => approved.get(id) === eligible.get(id));
  if (!ids.length) return Promise.resolve({ ids: [], bytes: 0 });
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    const store = tx.objectStore(storeName);
    const changed = [];
    let bytes = 0, index = 0;
    function next() {
      if (index >= ids.length) return;
      const request = store.get(ids[index++]);
      request.onsuccess = () => {
        const row = request.result;
        if (!row) return next();
        let size, saved;
        if (storeName === 'outbox') {
          size = partBytes(row);
          if (!size || row.state !== 'confirmed' || !receipt(row.telegram_message_id)) return next();
          const { audioData, blob, ...meta } = row;
          saved = { ...meta, bytes: blob?.size || audioData?.byteLength, audioCleared: true };
        } else {
          size = eligible.get(row.id);
          if (!size || !receipt(row.audioId) || !receipt(row.transcriptId) || row.uncertain || row.catalogUnconfirmed) return next();
          const { audio, audioBytes, ...meta } = row;
          saved = meta;
        }
        changed.push(row.id);
        bytes += size;
        store.put(saved).onsuccess = next;
      };
    }
    next();
    tx.oncomplete = () => resolve({ ids: changed, bytes });
    tx.onabort = () => reject(tx.error || new Error('Не удалось сохранить результат очистки'));
  });
}

export function mountAudioArchive(outbox, onClear) {
  const archive = document.querySelector('#audioArchive');
  const usage = document.querySelector('#audioUsage');
  const status = document.querySelector('#audioCleanupStatus');
  const button = document.querySelector('#clearSavedAudio');
  let snapshot, records, busy = false, tail = Promise.resolve();
  function update(read) {
    if (!archive.open || busy) return;
    tail = tail.then(async () => {
      if (!archive.open || busy) return;
      await read();
      if (busy) return;
      snapshot = inventory(records);
      usage.textContent = 'Аудио на устройстве: ' + formatSize(snapshot.total) + ' · Можно освободить: ' + formatSize(snapshot.available);
      button.disabled = !snapshot.available || !navigator.locks;
      if (!navigator.locks && snapshot.available) status.textContent = 'Для очистки нужен браузер с поддержкой блокировки вкладок';
    }).catch(() => {
      records = snapshot = null;
      button.disabled = true;
      usage.textContent = 'Не удалось прочитать объём аудио. Открой раздел ещё раз';
    });
    return tail;
  }
  const refresh = () => update(async () => { records = await readArchive(outbox, await openStore()); });
  window.addEventListener('meetrec:archive-delta', ({ detail }) => {
    if (!records || detail.cleared) { refresh(); return; }
    const { store, id } = detail;
    if (store !== 'imports' && store !== 'outbox') return;
    update(async () => {
      if (!records) { records = await readArchive(outbox, await openStore()); return; }
      const row = await readChange(store === 'imports' ? await openStore() : outbox, store, id);
      if (row) records[store].set(id, await checkLegacySize(row));
      else records[store].delete(id);
    });
  });
  button.onclick = async () => {
    const approved = snapshot;
    if (busy || !approved?.available || !navigator.locks) return;
    if (!window.confirm('Очистить до ' + formatSize(approved.available) + ' доставленного аудио на этом устройстве? Копии останутся в Telegram. Для новой расшифровки понадобится снова открыть запись.')) return;
    busy = button.disabled = true;
    let freed = 0;
    try {
      await navigator.locks.request(actionLock, { ifAvailable: true }, async lock => {
        if (!lock) throw new Error('Идёт обработка в другой вкладке. Повтори очистку после её завершения');
        return navigator.locks.request(modelStorageLock, { ifAvailable: true }, async modelLock => {
          if (!modelLock) throw new Error('Загружается модель. Повтори очистку после завершения обработки');
          const imports = await openStore();
          const current = inventory(await readArchive(outbox, imports));
          const parts = await stripAudio(outbox, 'outbox', current.chunks, approved.chunks);
          freed += parts.bytes;
          if (parts.ids.length) onClear(parts.ids);
          const files = await stripAudio(imports, 'imports', current.files, approved.files);
          freed += files.bytes;
          if (files.ids.length) onClear([]);
          status.textContent = 'Освобождено: ' + formatSize(freed);
        });
      });
    } catch (error) {
      status.textContent = (freed ? 'Освобождено: ' + formatSize(freed) + '. ' : '') +
        (error.message || 'Очистка прервана. Можно повторить');
    } finally {
      busy = false;
      await refresh();
    }
  };
  return { refresh };
}
