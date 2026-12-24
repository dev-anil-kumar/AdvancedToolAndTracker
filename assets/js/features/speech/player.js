/**
 * Reading aloud: what is being read, how far it has got, and in what voice.
 *
 * Text is cut into sentences and spoken one at a time, whichever kind of voice
 * is doing it. That is what makes skipping, highlighting and changing the voice
 * half way through all the same small operation: stop, and start again from a
 * known place.
 *
 * Each sentence chooses its own voice (see voiceFor), so one document can
 * switch languages. Emits SPEECH whenever anything here changes; ui/speech-view.js
 * draws it.
 */
import { emit, EVENTS } from '../../core/bus.js';
import {
  KOKORO_DEVICES, SPEECH_AHEAD, SPEECH_CHUNK, SPEECH_DEFAULTS, SPEECH_RATE
} from '../../core/config.js';
import { dbAll, dbPut, persist } from '../../core/db.js';
import { clamp } from '../../core/dom.js';
import { toast } from '../../core/toast.js';
import * as kokoro from './kokoro.js';
import * as system from './system.js';
import { chunkText, guessLang, rangeAt } from './text.js';
import { hasNaturalVoices, langName, voiceById, voiceFor } from './voices.js';

/* ---------- Settings ---------- */

export const settings = { ...SPEECH_DEFAULTS };

const deviceOr = (key) => (KOKORO_DEVICES.some(d => d.key === key) ? key : (navigator.gpu ? 'webgpu' : 'wasm'));
const number = (v, lo, hi, fallback) => (Number.isFinite(v) ? clamp(v, lo, hi) : fallback);

export async function loadSpeech() {
  let row = null;
  try { row = (await dbAll('prefs')).find(r => r.id === 'speech'); } catch (err) { /* defaults are fine */ }
  row = row || {};
  settings.voice = typeof row.voice === 'string' ? row.voice : '';
  settings.rate = number(row.rate, SPEECH_RATE.min, SPEECH_RATE.max, 1);
  settings.pitch = number(row.pitch, 0, 2, 1);
  settings.volume = number(row.volume, 0, 1, 1);
  settings.highlight = row.highlight !== false;
  settings.skipCode = row.skipCode !== false;
  settings.agreed = row.agreed === true;
  settings.device = deviceOr(row.device);
  emit(EVENTS.SPEECH);
}

let retune;
/** Change settings, and carry on in the new voice from the same place. */
export function setSpeech(changes) {
  Object.assign(settings, changes);
  persist(dbPut('prefs', { id: 'speech', ...settings }));
  emit(EVENTS.SPEECH);

  const keys = Object.keys(changes);
  if (keys.includes('volume')) kokoro.setVolume(settings.volume);
  const spoken = keys.some(k => ['voice', 'rate', 'pitch', 'device'].includes(k)) ||
    (keys.includes('volume') && engine === 'system');
  if (!spoken || state.status === 'idle') return;
  if (state.status === 'paused') { held = false; return; }
  /* A slider being dragged sends dozens of these. */
  clearTimeout(retune);
  retune = setTimeout(() => { if (state.status !== 'idle' && state.status !== 'paused') restart(); }, 200);
}

/* ---------- State ---------- */

export const state = {
  status: 'idle',                     // idle | loading | playing | paused
  sentence: '',                       // what is being said now
  index: 0, count: 0,
  voice: null,                        // the voice saying it
  progress: null                      // { loaded, total } while a model downloads
};

let source = null;                    // { text, segments }
let queue = [];                       // [{ text, start, end }]
let offset = 0;                       // how far into the sentence a system voice has got
let word = null;                      // [start, end) in source.text, when the voice says
let run = 0;                          // outdated callbacks carry an older number
let engine = '';
let held = false;                     // paused in the middle of a sound that can simply be resumed
let warned = '';

const set = (changes) => { Object.assign(state, changes); emit(EVENTS.SPEECH); };

/** The words to light up: { sentence, word }, each a Range or null. */
export function spokenRanges() {
  const now = queue[state.index];
  if (state.status === 'idle' || !now || !source) return { sentence: null, word: null };
  return {
    sentence: rangeAt(source.segments, now.start, now.end),
    word: word && rangeAt(source.segments, word[0], word[1])
  };
}

/* Slow online voices need shorter sentences, or they are cut off. */
function chunkSize() {
  const voice = voiceById(settings.voice);
  return voice && voice.online ? Math.round(clamp(SPEECH_CHUNK * settings.rate, 60, SPEECH_CHUNK)) : SPEECH_CHUNK;
}

/* ---------- Transport ---------- */

/** Read this text from the start. Call it from inside a click. */
export function read(next) {
  const chunks = next ? chunkText(next.text, chunkSize()) : [];
  if (!chunks.length) return false;
  halt();
  wake();
  source = next;
  queue = chunks;
  warned = '';
  Object.assign(state, { index: 0, count: chunks.length });
  offset = 0;
  say();
  return true;
}

/* Sound has to be switched on from inside a click, and the first natural
   sentence may come later than that, after some in a system voice. */
function wake() {
  const voice = voiceById(settings.voice);
  if (voice && voice.engine === 'kokoro') kokoro.unlock();
}

function halt() {
  run++;
  clearTimeout(retune);
  held = false;
  system.halt();
  kokoro.halt();
}

function say() {
  const mine = ++run;
  const now = queue[state.index];
  const script = guessLang(now.text);
  const voice = voiceFor(settings.voice, script);
  if (script && !voice && warned !== script) {
    warned = script;
    toast('No ' + langName(script) + ' voice is installed, so this may not be read properly.');
  }
  word = null;
  engine = voice ? voice.engine : 'system';
  const natural = engine === 'kokoro';
  set({ status: 'loading', sentence: now.text, voice, progress: null });

  const { rate, pitch, volume, device } = settings;
  const onStart = () => { if (mine === run) set({ status: 'playing', progress: null }); };
  const from = natural ? 0 : offset;
  const speaking = natural
    ? kokoro.speak(now.text, {
      voice, rate, volume, device, onStart,
      onProgress: p => { if (mine === run) set({ progress: p }); },
      next: queue.slice(state.index + 1, state.index + 1 + SPEECH_AHEAD)
        .map(c => c.text).filter(t => { const v = voiceFor(settings.voice, guessLang(t)); return v && v.engine === 'kokoro'; })
    })
    : system.speak(now.text.slice(from), {
      voice, lang: script, rate, pitch, volume, onStart,
      onWord: (a, b) => {
        if (mine !== run) return;
        offset = from + a;
        word = [now.start + from + a, now.start + from + b];
        emit(EVENTS.SPEECH);
      }
    });

  speaking.then(() => {
    if (mine !== run) return;
    offset = 0;
    if (state.index + 1 >= queue.length) { stop(); return; }
    state.index++;
    say();
  }, err => {
    if (mine !== run) return;
    stop();
    toast(err.message || 'That could not be read aloud.');
  });
}

/** Start this sentence again, or from the word it had reached. The text is cut
    afresh, since a different voice may want shorter pieces. */
function restart() {
  const at = queue[state.index].start + offset;
  halt();
  kokoro.drop();
  queue = chunkText(source.text, chunkSize());
  state.index = Math.max(0, queue.findIndex(c => c.end > at));
  state.count = queue.length;
  offset = Math.max(0, at - queue[state.index].start);
  say();
}

export function pause() {
  if (state.status !== 'playing' && state.status !== 'loading') return;
  if (state.status === 'playing' && engine === 'kokoro' && kokoro.pause()) held = true;
  else halt();
  set({ status: 'paused', progress: null });
}

export function resume() {
  if (state.status !== 'paused') return;
  wake();
  if (held) { held = false; kokoro.resume(); set({ status: 'playing' }); return; }
  restart();
}

/** Forward or back a sentence. Works while paused, without starting to speak. */
export function skip(by) {
  if (state.status === 'idle') return;
  const to = clamp(state.index + by, 0, queue.length - 1);
  if (to === state.index && by > 0) return;
  const paused = state.status === 'paused';
  halt();
  state.index = to;
  offset = 0;
  word = null;
  if (paused) set({ sentence: queue[to].text });
  else say();
}

export function stop() {
  halt();
  kokoro.rest();
  offset = 0;
  word = null;
  set({ status: 'idle', progress: null });
}

/** Read the last thing again. */
export const again = () => !!source && read(source);

/** Delete the natural voices from this browser. Returns how many files went. */
export async function removeNaturalVoices() {
  if (state.status !== 'idle' && engine === 'kokoro') stop();
  setSpeech({ agreed: false, voice: /^kokoro:/.test(settings.voice) ? '' : settings.voice });
  return hasNaturalVoices() ? kokoro.removeDownload() : 0;
}

/* Speech belongs to the browser, not the page: without this it carries on
   talking after the tab has gone. */
addEventListener('pagehide', () => { if (state.status !== 'idle') stop(); });
