/**
 * Natural voices: the page's side of kokoro-worker.js.
 *
 * Sentences are asked for a little ahead of the one being played, because a
 * sentence can take a moment to make. A model that is loading or thinking
 * cannot be interrupted, only ignored — so work that is no longer wanted is
 * dropped by number, and really stopping means ending the worker.
 */
import { KOKORO_RATE_MAX, SPEECH_IDLE_MS } from '../../core/config.js';

let worker = null, workerDevice = '', ready = false;
let context = null, gain = null, playing = null;
let cut = null;                    // ends the sentence being played with an error
let turn = 0, nextId = 0;
let idleTimer;
let onProgress = () => {};
const waiting = new Map();         // id -> { key, resolve, reject }
const made = new Map();            // what was asked for -> a promise of its audio

/** Browsers only allow sound that starts from a click, so this is called in one. */
export function unlock() {
  if (!context) {
    context = new self.AudioContext();
    gain = context.createGain();
    gain.connect(context.destination);
  }
  if (context.state !== 'running') context.resume().catch(() => {});
}

export function setVolume(volume) { if (gain) gain.gain.value = volume; }
export const isReady = () => ready;

/** End the worker: cancels a download, and gives the model's memory back. */
export function release() {
  halt();
  clearTimeout(idleTimer);
  if (worker) worker.terminate();
  worker = null;
  ready = false;
  waiting.clear();
  made.clear();
}

function failAll(message) {
  const jobs = [...waiting.values()];
  const stopNow = playing && cut;
  release();
  jobs.forEach(job => job.reject(new Error(message)));
  if (stopNow) stopNow(new Error(message));
}

function start(device) {
  if (worker && workerDevice === device) return;
  release();
  workerDevice = device;
  const mine = worker = new Worker(new URL('./kokoro-worker.js', import.meta.url), { type: 'module' });
  mine.onmessage = ({ data }) => {
    if (mine !== worker) return;
    if (data.type === 'ready') { ready = true; onProgress(null); return; }
    if (data.type === 'progress') { onProgress(data); return; }
    const job = waiting.get(data.id);
    if (!job) return;
    if (data.type === 'error') {
      console.warn('Folio: natural voice failed', data.message);
      /* One made in advance: let this sentence finish. It is asked for again
         when its turn comes, and speaks up if it fails a second time. */
      if (playing) { waiting.delete(data.id); job.reject(new Error(data.message)); return; }
      failAll(ready
        ? 'The natural voice failed on that passage. Try running it on the processor, or use a system voice.'
        : 'The natural voices could not be loaded. Check your connection, or use a system voice.');
      return;
    }
    waiting.delete(data.id);
    const buffer = context.createBuffer(1, data.audio.length, data.rate);
    buffer.copyToChannel(data.audio, 0);
    job.resolve(buffer);
  };
  mine.onerror = () => { if (mine === worker) failAll('The natural voices could not be started in this browser.'); };
}

const speedOf = (rate) => Math.min(rate, KOKORO_RATE_MAX);
const keyOf = (text, { voice, rate }) => [voice.raw, speedOf(rate), text].join('|');

function make(text, opts) {
  const { voice, rate, device } = opts;
  start(device);
  const speed = speedOf(rate);
  const key = keyOf(text, opts);
  if (!made.has(key)) {
    const id = ++nextId;
    const audio = new Promise((resolve, reject) => waiting.set(id, { key, resolve, reject }));
    audio.catch(() => made.delete(key));
    made.set(key, audio);
    worker.postMessage({ type: 'say', id, device, text, voice: voice.raw, speed });
    /* Keep a few either side of here; a sentence is a megabyte or so. */
    if (made.size > 8) made.delete(made.keys().next().value);
  }
  return made.get(key);
}

/** Quiet, without giving up a model that is loaded or on its way. */
export function halt() {
  turn++;
  if (playing) { playing.onended = null; try { playing.stop(); } catch (e) { /* not started */ } playing = null; }
}

/** Forget sentences asked for but not yet made, except these: the reader has
    gone elsewhere, and the model would otherwise work through them all first. */
export function drop(keep = []) {
  if (!worker) return;
  const before = waiting.size;
  waiting.forEach((job, id) => {
    if (keep.includes(job.key)) return;
    waiting.delete(id);
    made.delete(job.key);
  });
  if (waiting.size !== before) worker.postMessage({ type: 'keep', ids: [...waiting.keys()], upTo: nextId });
}

/** Say one sentence, and get the next few ready while it plays. */
export async function speak(text, opts) {
  clearTimeout(idleTimer);
  onProgress = opts.onProgress;
  unlock();
  setVolume(opts.volume);
  const wanted = make(text, opts);
  /* Counted only now: starting the worker clears away the old one, which counts too. */
  const mine = ++turn;
  opts.next.forEach(t => make(t, opts).catch(() => {}));
  drop([text, ...opts.next].map(t => keyOf(t, opts)));
  const buffer = await wanted;
  if (mine !== turn) return new Promise(() => {});    // overtaken, so never "finished"
  opts.onStart();
  await new Promise((resolve, reject) => {
    cut = reject;
    playing = context.createBufferSource();
    playing.buffer = buffer;
    playing.connect(gain);
    playing.onended = resolve;
    playing.start();
  });
  if (mine === turn) playing = null;
  return undefined;
}

/** Called when reading ends: abandon a download, keep a loaded model for a while. */
export function rest() {
  halt();
  if (!worker) return;
  if (!ready) { release(); return; }
  drop();
  clearTimeout(idleTimer);
  idleTimer = setTimeout(release, SPEECH_IDLE_MS);
}

/** Take the downloaded model back out of the browser's storage. Other apps on
    this address may share the cache, so only Kokoro's own files go. */
export async function removeDownload() {
  release();
  if (!self.caches) return 0;
  let gone = 0;
  for (const name of ['transformers-cache', 'kokoro-voices']) {
    if (!await caches.has(name)) continue;
    const cache = await caches.open(name);
    for (const req of await cache.keys()) {
      if (/kokoro/i.test(req.url) && await cache.delete(req)) gone++;
    }
  }
  return gone;
}

/** Hold the sentence being played where it is. False if there is none to hold. */
export function pause() {
  if (!playing) return false;
  context.suspend().catch(() => {});
  return true;
}
export function resume() { if (context) context.resume().catch(() => {}); }
