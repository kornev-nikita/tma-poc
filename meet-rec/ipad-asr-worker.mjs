import { openAsr } from './ipad-asr.mjs?asr=20261208-1';

let asr;
let processing = false;
self.onmessage = async ({ data: pcm }) => {
  if (processing) {
    self.postMessage({ error: 'iPad уже обрабатывает предыдущий фрагмент' });
    return;
  }
  processing = true;
  try {
    asr ??= await openAsr({ fromWorker: true, onPhase: phase => self.postMessage({ phase }) });
    self.postMessage({ phase: 'inference' });
    const result = await asr.transcribe(pcm, 16_000, { returnTimestamps: true });
    self.postMessage({ text: speechText(result) });
  } catch {
    self.postMessage({ error: 'Не удалось расшифровать фрагмент на iPad' });
  } finally {
    processing = false;
  }
};

function speechText(result) {
  return result.tokens?.length
    ? result.tokens.map(token => token.raw_token).join('').replace(/▁/gu, ' ')
      .replace(/\s+([.,!?;:%)»])/gu, '$1').trim()
    : result.utterance_text?.trim() ?? '';
}

self.postMessage({ phase: 'ready' });
