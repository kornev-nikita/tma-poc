import { AudioBufferSink, BlobSource, Input, MP4, MP3, WAVE, OGG, WEBM, FLAC } from './vendor/mediabunny-1.66.5.mjs';

const outputRate = 16000;
const secondsPerWindow = 24;

async function resample(mono, frames, rate) {
  if (rate === outputRate) return mono.slice(0, frames);
  const output = new OfflineAudioContext(1, Math.round(frames * outputRate / rate), outputRate);
  const buffer = output.createBuffer(1, frames, rate);
  buffer.copyToChannel(mono.subarray(0, frames), 0);
  const node = output.createBufferSource();
  node.buffer = buffer;
  node.connect(output.destination);
  node.start();
  return (await output.startRendering()).getChannelData(0).slice();
}

export async function* audioWindows(file, reportFormat = () => {}, includeTotal = false) {
  const input = new Input({ formats: [MP4, MP3, WAVE, OGG, WEBM, FLAC], source: new BlobSource(file) });
  try {
    const track = await input.getPrimaryAudioTrack();
    if (!track || !await track.canDecode()) throw new Error('Safari не смог декодировать аудиодорожку');
    const duration = includeTotal ? await track.computeDuration().catch(() => 0) : 0;
    const total = Number.isFinite(duration) && duration > 0 ? Math.ceil(duration / secondsPerWindow) : undefined;
    let framesPerWindow;
    let window;
    let rate;
    let filled = 0;
    let offset = 0;
    for await (const { buffer } of new AudioBufferSink(track).buffers()) {
      if (!rate) {
        rate = buffer.sampleRate;
        reportFormat({ rate, channels: buffer.numberOfChannels, total });
        framesPerWindow = secondsPerWindow * rate;
        window = new Float32Array(framesPerWindow);
      }
      if (buffer.sampleRate !== rate) throw new Error('Частота записи изменилась');
      const channels = Array.from({ length: buffer.numberOfChannels }, (_, i) => buffer.getChannelData(i));
      for (let first = 0; first < buffer.length;) {
        const frames = Math.min(buffer.length - first, framesPerWindow - filled);
        for (let i = 0; i < frames; i++) {
          let sum = 0;
          for (const channel of channels) sum += channel[first + i];
          window[filled + i] = sum / channels.length;
        }
        filled += frames;
        first += frames;
        if (filled === framesPerWindow) {
          yield { offset, pcm: await resample(window, filled, rate) };
          offset += secondsPerWindow;
          filled = 0;
        }
      }
    }
    if (filled) yield { offset, pcm: await resample(window, filled, rate) };
  } finally {
    input.dispose();
  }
}
