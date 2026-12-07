const modelBase = new URL(
  'https://huggingface.co/efederici/parakeet-tdt-0.6b-v3-onnx-int4/resolve/9828da0021d81df726b3d5ddb2d6d04354942749/'
);
const files = [
  ['encoder', new URL('encoder-model.int4.onnx', modelBase).href, 390929172],
  ['decoder', new URL('decoder_joint-model.int8.onnx', modelBase).href, 18202004],
  ['tokenizer', new URL('vocab.txt', modelBase).href, 93939],
  ['wasm', 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.24.1/dist/ort-wasm-simd-threaded.wasm', 12297086]
];
let database;

function openModelStore() {
  database ??= new Promise((resolve, reject) => {
    const request = indexedDB.open('meetrec-ipad-parakeet-9828da0-ort1.24.1', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('model');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  }).catch(error => {
    database = undefined;
    throw error;
  });
  return database;
}

async function transaction(mode, operation) {
  const db = await openModelStore();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('model', mode);
    const request = operation(tx.objectStore('model'));
    tx.oncomplete = () => resolve(request.result);
    tx.onabort = () => reject(tx.error);
  });
}

export async function modelIsReady() {
  const keys = await transaction('readonly', store => store.getAllKeys());
  return files.every(([key]) => keys.includes(key));
}

export async function prepareModel(showProgress) {
  const existing = await transaction('readonly', store => store.getAllKeys());
  for (const [index, [key, url, bytes]] of files.entries()) {
    if (existing.includes(key)) continue;
    showProgress(index + 1, files.length);
    const file = await fetch(url, { credentials: 'omit', signal: AbortSignal.timeout(600000) })
      .then(response => {
        if (!response.ok) throw new Error('HTTP ' + response.status);
        return response.blob();
      })
      .catch(() => { throw new Error('Не удалось загрузить модель. Можно повторить'); });
    if (file.size !== bytes) throw new Error('Размер файла модели отличается. Можно повторить');
    await transaction('readwrite', store => store.put(file, key));
  }
}

export async function openAsr() {
  const urls = {};
  try {
    for (const [key, , bytes] of files) {
      const file = await transaction('readonly', store => store.get(key));
      if (file?.size !== bytes) throw new Error('В Safari отсутствует файл модели');
      urls[key] = URL.createObjectURL(file);
    }
    const { loadParakeet } = await import('./vendor/asr.mjs?v=cache1');
    return await loadParakeet(urls);
  } finally {
    Object.values(urls).forEach(url => URL.revokeObjectURL(url));
  }
}
