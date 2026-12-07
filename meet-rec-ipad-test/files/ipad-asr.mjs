import { readModelFiles } from './model-storage.mjs';

// Workers don't expose the iPad's screen or touch capabilities. The page
// checks them before it creates this worker or opens the import database.
let asr;
let processing = false;
self.onmessage = async ({ data: pcm }) => {
  if (processing) {
    self.postMessage({ error: 'iPad уже обрабатывает предыдущий фрагмент' });
    return;
  }
  processing = true;
  try {
    asr ??= await openAsr();
    self.postMessage({ phase: 'inference' });
    const result = await asr.transcribe(pcm, 16_000, { returnTimestamps: true });
    self.postMessage({ text: speechText(result) });
  } catch {
    self.postMessage({ error: 'Не удалось расшифровать фрагмент на iPad' });
  } finally {
    processing = false;
  }
};

async function openAsr() {
  const urls = {};
  try {
    self.postMessage({ phase: 'cache' });
    for (const [key, file] of Object.entries(await readModelFiles({ fromWorker: true }))) {
      urls[key] = URL.createObjectURL(file);
    }
    self.postMessage({ phase: 'initialize' });
    const { loadParakeet } = await import('./vendor/asr.mjs');
    return await loadParakeet(urls);
  } finally {
    Object.values(urls).forEach(url => URL.revokeObjectURL(url));
  }
}

function speechText(result) {
  return result.tokens?.length
    ? result.tokens.map(token => token.raw_token).join('').replace(/▁/gu, ' ')
      .replace(/\s+([.,!?;:%)»])/gu, '$1').trim()
    : result.utterance_text?.trim() ?? '';
}
