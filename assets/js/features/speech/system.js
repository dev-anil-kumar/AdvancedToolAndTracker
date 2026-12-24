/**
 * The browser's own voices, through the Web Speech API.
 *
 * The API is small and its implementations disagree about nearly all of it.
 * What is done about that here was learned from easy-speech and Read Aloud
 * (both MIT) and Readium Speech (BSD-3-Clause):
 *
 *   - one short utterance at a time, because Chrome's online voices fall silent
 *     after about fifteen seconds without saying so
 *   - its own pause() is never used. On Android it stops for good, and on
 *     online voices it does not report back; the player stops and says the rest
 *     of the sentence again instead
 *   - every callback is checked against `turn`. After a cancel, Chrome reports
 *     late, Safari reports from inside cancel(), and Firefox reports a normal end
 *   - two timers, since a muted tab or a dropped connection produces no event
 */
import { SPEECH_START_MS } from '../../core/config.js';

const ERRORS = {
  'not-allowed': 'The browser wants a click before it will speak — press play again.',
  network: 'That voice needs a connection. Pick one that is not marked online.',
  'language-unavailable': 'No voice on this device speaks that language.',
  'voice-unavailable': 'That voice is not available any more. Pick another.',
  'audio-busy': 'Something else is using the speakers.'
};

let turn = 0;
let _live = null;             // held on to: an utterance with no reference can lose its end event
let startTimer, endTimer, waitTimer;
let cancelledAt = -1e9;
/* Every browser on an iPhone is Safari underneath. */
const isSafari = () => /Version\/[\d.]+.* Safari|(Cr|Fx|Edg)iOS/.test(navigator.userAgent) && !/Chrome|Android/.test(navigator.userAgent);

/** Stop now. The promise from speak() is left unsettled, on purpose. */
export function halt() {
  turn++;
  _live = null;
  [startTimer, endTimer, waitTimer].forEach(clearTimeout);
  const synth = self.speechSynthesis;
  if (synth && (synth.speaking || synth.pending || synth.paused)) {
    cancelledAt = Date.now();
    synth.cancel();
  }
}

/**
 * Say one piece of text. Resolves when it has been said. The first call has to
 * reach the browser inside the click that asked for it, so nothing here waits
 * unless Safari needs a moment after a cancel.
 */
export function speak(text, { voice, lang, rate, pitch, volume, onStart, onWord }) {
  const mine = ++turn;
  const synth = self.speechSynthesis;
  return new Promise((resolve, reject) => {
    if (!synth) { reject(new Error('This browser has no voices of its own.')); return; }
    /* Angle brackets are read as markup by some voices. Same length, so the
       word positions still line up. */
    const u = _live = new self.SpeechSynthesisUtterance(text.replace(/[<>]/g, ' '));
    if (voice) { u.voice = voice.raw; u.lang = voice.lang; }
    else if (lang) u.lang = lang;
    u.rate = rate;
    u.pitch = pitch;
    u.volume = volume;

    const settle = (fn, arg) => {
      if (mine !== turn) return;
      clearTimeout(startTimer);
      clearTimeout(endTimer);
      _live = null;
      fn(arg);
    };
    const begun = () => {
      if (mine !== turn) return;
      clearTimeout(startTimer);
      if (onStart) onStart();
    };
    u.onstart = begun;
    u.onboundary = e => {
      if (mine !== turn || e.name === 'sentence') return;
      const at = e.charIndex;
      const word = e.charLength || (/^\S+/.exec(text.slice(at)) || [''])[0].length;
      if (word && onWord) onWord(at, at + word);
    };
    u.onend = () => settle(resolve);
    u.onerror = e => settle(reject, new Error(ERRORS[e.error] || 'The voice stopped unexpectedly.'));

    const go = () => {
      if (mine !== turn) return;
      startTimer = setTimeout(() => {
        if (mine !== turn) return;
        halt();
        reject(new Error('Nothing was spoken. Check that this tab is not muted, or try another voice.'));
      }, SPEECH_START_MS);
      /* Far longer than it could take to say. Past that it is stuck, so move on. */
      const slowest = voice && voice.online ? 3000 + text.length * 90 / rate : 12000 + text.length * 250 / rate;
      endTimer = setTimeout(() => {
        if (mine !== turn) return;
        halt();
        resolve();
      }, SPEECH_START_MS + slowest);
      synth.speak(u);
    };
    const wait = isSafari() ? cancelledAt + 250 - Date.now() : 0;
    if (wait > 0) waitTimer = setTimeout(go, wait); else go();
  });
}
