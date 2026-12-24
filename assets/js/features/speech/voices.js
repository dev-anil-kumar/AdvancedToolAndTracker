/**
 * Which voices there are, and which one to use.
 *
 * A voice is known here by one id — "kokoro:af_heart" or "system:<uri>" — so
 * the rest of the feature never has to care which kind it is holding.
 *
 * The browser hands over every voice it has, including the joke ones macOS
 * still ships. The names to hide and to rank last follow the lists kept by
 * Readium Speech (BSD-3-Clause, github.com/readium/speech).
 */
import { KOKORO_VOICES } from '../../core/config.js';

const NOVELTY = /^(Albert|Bad News|Bahh|Bells|Boing|Bubbles|Cellos|Good News|Jester|Organ|Superstar|Trinoids|Whisper|Wobble|Zarvox)(?= \(|$)/;
const NOVELTY_URI = /\.speech\.synthesis\.voice\.(Albert|BadNews|Bahh|Bells|Boing|Bubbles|Cellos|GoodNews|Hysterical|Organ|Princess|Trinoids|Whisper|Deranged|Zarvox)$/;
const POOR = /^(Eddy|Flo|Grandma|Grandpa|Jacques|Reed|Rocko|Sandy|Shelley|Fred|Junior|Kathy|Ralph)(?= \(|$)|^eSpeak /;

export const hasSystemVoices = () => !!(self.speechSynthesis && self.SpeechSynthesisUtterance);

/* The model's runtime can take an iPhone's browser down with it, so natural
   voices are not offered there. An iPad says it is a Mac, but has a touchscreen. */
export function hasNaturalVoices() {
  const ua = navigator.userAgent || '';
  const ios = /iP(hone|ad|od)/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  return !ios && typeof Worker !== 'undefined' && !!self.AudioContext;
}

/** Android writes en_US where everyone else writes en-US. */
const tag = (lang) => String(lang || '').replace(/_/g, '-');
const base = (lang) => tag(lang).split('-')[0].toLowerCase();

const naturals = KOKORO_VOICES.map(v => ({
  id: 'kokoro:' + v.id, engine: 'kokoro', name: v.name, lang: v.lang, accent: v.accent, gender: v.gender, online: false, raw: v.id
}));

let system = [];
let read = null;     // the browser's list the cache was built from

export function systemVoices() {
  const list = hasSystemVoices() ? self.speechSynthesis.getVoices() : [];
  if (read && list.length === read.length && list.every((v, i) => v === read[i])) return system;
  read = [...list];
  system = read
    .filter(v => !NOVELTY.test(v.name) && !NOVELTY_URI.test(v.voiceURI))
    .map(v => ({
      /* The address alone is not unique in every browser. */
      id: 'system:' + v.voiceURI + '|' + tag(v.lang),
      engine: 'system', name: v.name, lang: tag(v.lang), online: v.localService === false, poor: POOR.test(v.name), raw: v
    }));
  return system;
}
export const naturalVoices = () => (hasNaturalVoices() ? naturals : []);

export function voiceById(id) {
  return systemVoices().concat(naturalVoices()).find(v => v.id === id) || null;
}

/** Tell someone when the browser's list arrives or grows. Some never announce it, so it is polled for a while too. */
export function onVoices(run) {
  if (!hasSystemVoices()) return;
  const synth = self.speechSynthesis;
  if (synth.addEventListener) synth.addEventListener('voiceschanged', run);
  let tries = 0;
  const poll = setInterval(() => {
    if (synth.getVoices().length) { clearInterval(poll); run(); }
    else if (++tries >= 20) clearInterval(poll);
  }, 250);
  if (poll.unref) poll.unref();
}

function rank(v, wanted) {
  const region = wanted.indexOf(v.lang.toLowerCase());
  let score = region < 0 ? 0 : 20 - Math.min(region, 9);
  if (/premium|enhanced|natural|neural/i.test(v.name)) score += 15;
  if (/^(Samantha|Daniel|Ava|Zoe|Allison|Karen|Serena|Rishi|Lekha)\b/.test(v.name)) score += 5;
  if (v.poor) score -= 60;
  return score;
}

/** The best of the browser's voices for a language. Prefers one that works offline. */
export function pickVoice(lang) {
  const wanted = [...(navigator.languages || [])].map(l => tag(l).toLowerCase());
  const pool = systemVoices().filter(v => base(v.lang) === base(lang));
  const local = pool.filter(v => !v.online);
  return (local.length ? local : pool).sort((a, b) => rank(b, wanted) - rank(a, wanted))[0] || null;
}

/* One script, several languages. The text only shows its script, so a voice for
   any of these is taken to know what it is doing. */
const SHARES = {
  ru: ['uk', 'bg', 'sr', 'mk', 'be', 'kk', 'ky', 'mn', 'tg'], zh: ['ja', 'yue'],
  ar: ['fa', 'ur', 'ps', 'ug'], hi: ['mr', 'ne', 'sa', 'kok'], he: ['yi'], bn: ['as']
};
const reads = (voice, script) => base(voice.lang) === script || (SHARES[script] || []).includes(base(voice.lang));

/**
 * The voice for one piece of text. The one you chose, unless the text is in a
 * script it plainly cannot read — a Hindi paragraph in an English document is
 * handed to a Hindi voice, and the next paragraph goes back to yours.
 */
export function voiceFor(chosenId, script) {
  const chosen = voiceById(chosenId);
  if (chosen && (!script || reads(chosen, script))) return chosen;
  return pickVoice(script || navigator.language || 'en') || (script ? null : systemVoices()[0]) || null;
}

/** "en-IN" as "English (India)", in the reader's own language. */
export function langName(lang) {
  try { return new Intl.DisplayNames(undefined, { type: 'language' }).of(tag(lang)) || lang; }
  catch (e) { return lang; }
}
