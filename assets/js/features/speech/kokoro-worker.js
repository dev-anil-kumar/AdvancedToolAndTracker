/**
 * The natural voices' model, off the main thread.
 *
 * Kokoro (github.com/hexgrad/kokoro, Apache-2.0) through its own kokoro-js
 * build. Text goes in and samples come out; nothing that is read leaves the
 * browser. The library keeps the model in the browser's cache after the first
 * download.
 *
 * Only generate() is used. The library's streaming call never finishes in this
 * version, and can hang outright on text with links in it.
 */
import { KOKORO_DEVICES, KOKORO_LIB, KOKORO_MODEL } from '../../core/config.js';

let model = null;
let line = Promise.resolve();      // the model does one thing at a time
let keep = null, upTo = 0;         // of everything asked for so far, the only ones still wanted

async function load(asked) {
  let device = asked;
  if (device === 'webgpu' && !(navigator.gpu && await navigator.gpu.requestAdapter().catch(() => null))) device = 'wasm';
  const { KokoroTTS } = await import(KOKORO_LIB);
  const tts = await KokoroTTS.from_pretrained(KOKORO_MODEL, {
    device,
    dtype: KOKORO_DEVICES.find(d => d.key === device).dtype,
    progress_callback: p => {
      if (p.status === 'progress' && /\.onnx$/.test(p.file || '')) {
        postMessage({ type: 'progress', loaded: p.loaded, total: p.total });
      }
    }
  });
  postMessage({ type: 'ready', device });
  return tts;
}

const wanted = (job) => job.id > upTo || !keep || keep.has(job.id);

async function generate(job) {
  /* A message that arrived while the model was busy gets to be heard first. */
  await new Promise(done => setTimeout(done, 4));
  if (!wanted(job)) return;
  try {
    if (!model) model = load(job.device);
    const tts = await model;
    if (!wanted(job)) return;
    const { audio, sampling_rate: rate } = await tts.generate(job.text, { voice: job.voice, speed: job.speed });
    postMessage({ type: 'audio', id: job.id, audio, rate }, [audio.buffer]);
  } catch (err) {
    postMessage({ type: 'error', id: job.id, message: String((err && err.message) || err) });
  }
}

self.onmessage = ({ data }) => {
  if (data.type === 'keep') { keep = new Set(data.ids); upTo = data.upTo; }
  if (data.type === 'say') line = line.then(() => generate(data));
};
