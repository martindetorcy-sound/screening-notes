// On-device transcription with Whisper (transformers.js). Runs in a module worker.
import { pipeline, env } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/dist/transformers.min.js';

env.allowLocalModels = false;

let asr = null;
let loadedModel = null;

async function load(model) {
  if (asr && loadedModel === model) return asr;
  asr = null;
  const progress = (p) => {
    if (p.status === 'progress_total') {
      self.postMessage({ type: 'download', file: p.file || '', loaded: p.loaded || 0, total: p.total || 0, progress: p.progress || 0 });
    }
  };
  // WASM + 8-bit weights: same download size everywhere (~80 MB base, ~250 MB small)
  // and fast enough for short comments.
  const device = 'wasm';
  asr = await pipeline('automatic-speech-recognition', model, { device, dtype: 'q8', progress_callback: progress });
  loadedModel = model;
  self.postMessage({ type: 'ready', device });
  return asr;
}

self.onmessage = async (ev) => {
  const msg = ev.data;
  try {
    if (msg.type === 'load') {
      await load(msg.model);
    } else if (msg.type === 'transcribe') {
      const run = await load(msg.model);
      const out = await run(msg.audio, {
        language: msg.language || 'french',
        task: 'transcribe',
        chunk_length_s: msg.audio.length > 16000 * 28 ? 30 : 0,
        stride_length_s: msg.audio.length > 16000 * 28 ? 5 : undefined,
      });
      self.postMessage({ type: 'result', id: msg.id, text: (out && out.text) || '' });
    }
  } catch (e) {
    self.postMessage({ type: 'error', id: msg.id, message: String((e && e.message) || e) });
  }
};
