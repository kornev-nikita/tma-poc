import { openAsr } from './model-cache.mjs';

function transcript(result) {
  return result.tokens?.length
    ? result.tokens.map(token => token.raw_token).join('').replace(/▁/gu, ' ')
      .replace(/\s+([.,!?;:%)»])/gu, '$1').trim()
    : result.utterance_text?.trim() ?? '';
}

self.onmessage = async ({ data: pcm }) => {
  try {
    let start = performance.now();
    const asr = await openAsr();
    const initializationMs = performance.now() - start;
    const runs = [];
    for (let index = 0; index < 4; index++) {
      self.postMessage({ progress: index });
      start = performance.now();
      const result = await asr.transcribe(pcm, 16_000, { returnTimestamps: true });
      runs.push({ ms: performance.now() - start, text: transcript(result) });
    }
    self.postMessage({ initializationMs, runs });
  } catch {
    self.postMessage({ error: 'Не удалось открыть модель или обработать пример' });
  }
};
