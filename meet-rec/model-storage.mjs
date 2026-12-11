const modelBase = new URL(
  'https://huggingface.co/efederici/parakeet-tdt-0.6b-v3-onnx-int4/resolve/9828da0021d81df726b3d5ddb2d6d04354942749/'
);
const files = [
  ['encoder', new URL('encoder-model.int4.onnx', modelBase).href, 390929172],
  ['decoder', new URL('decoder_joint-model.int8.onnx', modelBase).href, 18202004],
  ['tokenizer', new URL('vocab.txt', modelBase).href, 93939],
  ['wasm', 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.24.1/dist/ort-wasm-simd-threaded.wasm', 12297086]
];
const databaseName = 'meetrec-ipad-parakeet-9828da0-ort1.24.1';
export const modelStorageLock = databaseName;
let database;

export function supportsLocalModel() {
  const agent = navigator.userAgent;
  return /iPad|Macintosh/.test(agent) &&
    /Version\/[\d.]+.*Safari\//.test(agent) &&
    !/iPhone|iPod/.test(agent) &&
    navigator.maxTouchPoints > 1 &&
    Math.min(screen.width, screen.height) >= 700;
}

function openModelStore() {
  database ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(databaseName, 1);
    request.onupgradeneeded = () => request.result.createObjectStore('model');
    request.onsuccess = () => {
      const connection = request.result;
      connection.onversionchange = () => {
        connection.close();
        database = undefined;
      };
      connection.onclose = () => { database = undefined; };
      resolve(connection);
    };
    request.onerror = () => reject(request.error);
  }).catch(error => {
    database = undefined;
    throw error;
  });
  return database;
}

async function transaction(mode, operation) {
  const connection = await openModelStore();
  return new Promise((resolve, reject) => {
    const tx = connection.transaction('model', mode);
    const request = operation(tx.objectStore('model'));
    tx.oncomplete = () => resolve(request.result);
    tx.onabort = () => reject(tx.error ?? new Error('Сохранение модели прервалось'));
  });
}

export async function modelIsReady() {
  if (!supportsLocalModel()) return false;
  for (const [key, , bytes] of files) {
    if ((await transaction('readonly', store => store.get(key)))?.size !== bytes) return false;
  }
  return true;
}

export async function prepareModel(showProgress) {
  if (!supportsLocalModel() || !navigator.locks) {
    throw new Error('Локальная загрузка доступна в Safari на iPad');
  }
  await navigator.storage?.persist?.().catch(() => false);
  return navigator.locks.request(databaseName, { ifAvailable: true }, async lock => {
    if (!lock) throw new Error('Модель уже загружается в другой вкладке');
    for (const [index, [key, url, bytes]] of files.entries()) {
      if ((await transaction('readonly', store => store.get(key)))?.size === bytes) continue;
      showProgress(index + 1, files.length);
      let file;
      try {
        const response = await fetch(url, { credentials: 'omit', signal: AbortSignal.timeout(600000) });
        if (!response.ok) throw new Error('HTTP ' + response.status);
        file = await response.blob();
      } catch {
        throw new Error('Не удалось загрузить модель. Можно повторить');
      }
      if (file.size !== bytes) throw new Error('Размер файла модели отличается. Можно повторить');
      await transaction('readwrite', store => store.put(file, key));
    }
  });
}

export async function readModelFiles({ fromWorker = false } = {}) {
  if (!fromWorker && !supportsLocalModel()) throw new Error('Только на iPad');
  const result = {};
  for (const [key, , bytes] of files) {
    const file = await transaction('readonly', store => store.get(key));
    if (file?.size !== bytes) throw new Error('В Safari отсутствует файл модели');
    result[key] = file;
  }
  return result;
}
