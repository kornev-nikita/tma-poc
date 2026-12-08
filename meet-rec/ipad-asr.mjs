import { readModelFiles } from './model-storage.mjs';

export async function openAsr({ fromWorker = false, onPhase } = {}) {
  const urls = {};
  try {
    onPhase?.('cache');
    for (const [key, file] of Object.entries(await readModelFiles({ fromWorker }))) {
      urls[key] = URL.createObjectURL(file);
    }
    onPhase?.('initialize');
    const { loadParakeet } = await import('./vendor/asr.mjs');
    return await loadParakeet(urls);
  } finally {
    Object.values(urls).forEach(url => URL.revokeObjectURL(url));
  }
}
