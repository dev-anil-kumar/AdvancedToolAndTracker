/**
 * Reading aloud, on screen: the Listen button that appears beside a selection,
 * the bar that shows what is being said, and the voice settings above it.
 *
 * Reading panes and the Write sheet already have a popover of their own, which
 * gained a Listen button. Everywhere else — notes, JSON and HTML source, the
 * HTML preview, comparisons, the canvas and note editors — gets the small one
 * from here. All of them end in listen().
 */
import { emit, on, EVENTS } from '../core/bus.js';
import { KOKORO_DEVICES, KOKORO_RATE_MAX, SPEECH_DEFAULTS, SPEECH_RATE } from '../core/config.js';
import { $, $$, el, prefers } from '../core/dom.js';
import { formatBytes } from '../core/format.js';
import { currentView } from '../core/router.js';
import { toast } from '../core/toast.js';
import { hideSelPop } from '../features/notes.js';
import {
  again, pause, read, removeNaturalVoices, resume, setSpeech, settings, skip, spokenRanges, state, stop
} from '../features/speech/player.js';
import { canSay, fieldSelection, plainMarkdown, rangeOf, rangeSelection, textOfRange } from '../features/speech/text.js';
import {
  hasNaturalVoices, hasSystemVoices, langName, naturalVoices, onVoices, pickVoice, systemVoices, voiceById, voiceFor
} from '../features/speech/voices.js';

const bar = $('#speech');
const panel = $('#speechPanel');
const pop = $('#speakPop');
const frame = $('#hvFrame');

/* ---------- What to read ---------- */

/** The previewed page's document, when it is on screen and lets us in. */
function frameDoc() {
  if (currentView() !== 'html' || frame.hidden) return null;
  try { return frame.contentDocument; } catch (e) { return null; }
}

/** Where the selection is, anywhere: { range } or { field, text, … }, or null. */
function selection() {
  for (const doc of [document, frameDoc()]) {
    if (!doc) continue;
    const field = fieldSelection(doc.activeElement);
    if (field) return field;
    const range = rangeSelection(doc);
    /* Select All takes in the tabs and toolbars too. That means the document. */
    if (range && !(doc === document && range.intersectsNode($('header.app')))) return { range };
  }
  return null;
}

/** What it says: { text, segments } or null. */
function selected() {
  const what = selection();
  if (!what) return null;
  if (what.range) return textOfRange(what.range, settings);
  return what.field.id === 'noteBody' ? { ...what, text: plainMarkdown(what.text) } : what;
}

/** With nothing selected, the document on screen — where there plainly is one. */
function wholeView() {
  const dialogBody = $('#noteDlg').open && $('#noteBody').value;
  if (dialogBody) return { text: plainMarkdown(dialogBody), segments: [] };
  const inFrame = frameDoc();
  const node = {
    read: () => {
      const shown = $$('.pane .md').filter(n => !n.closest('[hidden]'));
      return shown.find(n => n.closest('.pane.focused')) || shown[0];
    },
    notes: () => $('#notesBody'),
    write: () => $('#writeSheet'),
    html: () => inFrame && inFrame.body
  }[currentView()];
  const target = node && node();
  return target ? textOfRange(rangeOf(target), settings) : null;
}

let lastText = '';

/** Read an element, or else the selection, or else the document. */
function listen(node) {
  if (!hasSystemVoices() && !hasNaturalVoices()) { toast('This browser cannot read aloud.'); return; }
  const what = node ? textOfRange(rangeOf(node), settings) : selected() || wholeView();
  hideSelPop();
  hidePop();
  const started = !!what && read(what);
  if (started) { followed = true; lastText = what.text; }
  else toast('Select some text to hear it.');
  show();
}

/* ---------- The Listen button beside a selection ---------- */

let pointer = null;            // where the mouse was let go; a textarea cannot say where its selection is

/** Selections that already have a popover, or that are not really content. */
const COVERED = '.pane-body .md, #writeSheet, #speech, .selpop, header, [role="toolbar"]';

function hidePop() { pop.hidden = true; }

function offer() {
  const what = selection();
  const at = what && (what.range ? what.range.startContainer : what.field);
  const node = at && (at.nodeType === 1 ? at : at.parentElement);
  const ours = node && node.ownerDocument === document;
  if (!node || (ours && node.closest(COVERED)) || !canSay(what.range ? String(what.range) : what.text)) { hidePop(); return; }

  let box;
  if (what.range) {
    const rects = what.range.getClientRects();
    box = rects.length ? rects[rects.length - 1] : what.range.getBoundingClientRect();
    if (!box.width && !box.height) { hidePop(); return; }
  } else {
    const f = what.field.getBoundingClientRect();
    const here = pointer && pointer.y >= f.top && pointer.y <= f.bottom && pointer.x >= f.left && pointer.x <= f.right;
    box = here ? { top: pointer.y - 10, bottom: pointer.y + 10, left: pointer.x, width: 0 }
      : { top: f.top + 44, bottom: f.top + 44, left: f.right - 60, width: 0 };
  }
  let dx = 0, dy = 0;
  if (!ours) { const r = frame.getBoundingClientRect(); dx = r.left; dy = r.top; }

  host(pop);
  pop.hidden = false;
  const w = pop.offsetWidth || 84, h = pop.offsetHeight || 34;
  let top = box.top + dy - h - 8;
  if (top < 8) top = Math.min(box.bottom + dy + 8, innerHeight - h - 8);
  const left = Math.max(8, Math.min(innerWidth - w - 8, box.left + dx + box.width / 2 - w / 2));
  pop.style.top = Math.round(top) + 'px';
  pop.style.left = Math.round(left) + 'px';
}

let offerTimer;
function offerSoon() { clearTimeout(offerTimer); offerTimer = setTimeout(offer, 110); }

/** Watch one document for selections — ours, and each page the preview loads. */
function watch(doc) {
  doc.addEventListener('selectionchange', offerSoon);
  doc.addEventListener('scroll', () => {
    hidePop();
    if (Date.now() > scrollingUntil) followed = false;
  }, true);
  doc.addEventListener('keydown', onKey);
  /* Not every browser reports a textarea's selection as a selectionchange. */
  doc.addEventListener('select', offerSoon, true);
  ['wheel', 'touchmove'].forEach(type => {
    doc.addEventListener(type, e => { if (!bar.contains(e.target)) followed = false; }, { passive: true, capture: true });
  });
}
document.addEventListener('pointerup', e => {
  pointer = { x: e.clientX, y: e.clientY };
  if (e.target && e.target.tagName === 'TEXTAREA') offerSoon();
});
addEventListener('resize', hidePop);

function onKey(e) {
  if (e.key === 'Escape') hidePop();
  if ((e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && (e.key === 'U' || e.key === 'u')) {
    e.preventDefault();
    /* The selection stays while it is read, so the same one again means pause. */
    const what = selected();
    if (state.status === 'idle' || (what && what.text !== lastText)) listen();
    else toggle();
  }
}
watch(document);
frame.addEventListener('load', () => {
  try { if (frame.contentDocument) watch(frame.contentDocument); } catch (e) { /* the page moved to another site */ }
});

/* Leaving the preview for its source takes the selection with it. */
new self.MutationObserver(hidePop).observe(frame, { attributes: true, attributeFilter: ['hidden'] });

/* A modal dialog makes everything outside it unclickable, so while one is open
   these controls live inside it. */
function host(node) {
  const home = $$('dialog[open]').pop() || document.body;
  if (node.parentNode !== home) home.appendChild(node);
}
document.addEventListener('close', () => { [bar, pop].forEach(host); hidePop(); }, true);
document.addEventListener('focusin', () => { if (!bar.hidden) host(bar); });

/* Clicking these must not collapse the selection they are about. */
[pop, $('#speakBtn'), $('#spPlay')].forEach(n => {
  n.addEventListener('mousedown', e => e.preventDefault());
});

/* ---------- Following along ---------- */

const NAMES = ['folio-speech', 'folio-speech-word'];
let lit = null;                // the window whose highlights are ours
let scrollingUntil = 0;        // scrolling before this moment is our own
let followed = true;           // false once the reader has scrolled away from the voice
let lastIndex = -1;

function clearLight() {
  if (!lit) return;
  try { NAMES.forEach(n => lit.CSS.highlights.delete(n)); } catch (e) { /* that page is gone */ }
  lit = null;
}

/** Paint over the words without touching the document they are in. */
function light() {
  const { sentence, word } = settings.highlight ? spokenRanges() : {};
  if (!sentence) { clearLight(); return; }
  const doc = sentence.startContainer.ownerDocument, view = doc.defaultView;
  if (lit && lit !== view) clearLight();
  if (view && view.CSS && view.CSS.highlights && view.Highlight) {
    if (doc !== document) styleFrame(doc, view);
    lit = view;
    view.CSS.highlights.set(NAMES[0], new view.Highlight(sentence));
    if (word) view.CSS.highlights.set(NAMES[1], new view.Highlight(word));
    else view.CSS.highlights.delete(NAMES[1]);
  }
  if (state.index !== lastIndex) { lastIndex = state.index; follow(sentence, view); }
}

/* The previewed page has its own styles; ours do not reach into it. */
function styleFrame(doc, view) {
  if (doc.folioSpeech) return;
  doc.folioSpeech = true;
  const sheet = new view.CSSStyleSheet();
  sheet.replaceSync('::highlight(folio-speech){background-color:rgba(255,213,79,.38)}' +
    '::highlight(folio-speech-word){background-color:rgba(255,167,38,.75)}');
  doc.adoptedStyleSheets = [...doc.adoptedStyleSheets, sheet];
}

/** Keep the sentence on screen, unless the reader has gone to look elsewhere. */
function follow(range, view) {
  let box = range.startContainer.parentElement;
  while (box && !(box.scrollHeight > box.clientHeight + 4 && /auto|scroll/.test(view.getComputedStyle(box).overflowY))) {
    box = box.parentElement;
  }
  box = box || range.startContainer.ownerDocument.scrollingElement;
  if (!box) return;
  const page = box === box.ownerDocument.scrollingElement;
  const edge = page ? { top: 0, bottom: view.innerHeight } : box.getBoundingClientRect();
  const at = range.getBoundingClientRect();
  if (!at.height || (at.top >= edge.top + 8 && at.bottom <= edge.bottom - 90)) { followed = true; return; }
  if (!followed) return;
  scrollingUntil = Date.now() + 1000;
  box.scrollBy({
    top: at.top - edge.top - (edge.bottom - edge.top) * 0.25,
    behavior: prefers('(prefers-reduced-motion: reduce)') ? 'auto' : 'smooth'
  });
}

/* ---------- The bar ---------- */

const PLAY = 'M8 5v14l11-7z', PAUSE = 'M7 5h4v14H7zM13 5h4v14h-4z';
const active = () => state.status === 'playing' || state.status === 'loading';

function show() {
  bar.hidden = false;
  host(bar);
  render();
}
function hide() {
  openPanel(false);
  bar.hidden = true;
  stop();
}

function toggle() {
  if (active()) pause();
  else if (state.status === 'paused') resume();
  else if (selected() || !again()) listen();
}

function subline() {
  if (state.status === 'idle') return 'Select text, or press play';
  const bits = [];
  if (state.progress) {
    const { loaded, total } = state.progress;
    bits.push('Downloading the voice' + (total ? ' — ' + formatBytes(loaded) + ' of ' + formatBytes(total) : '…'));
  } else if (state.status === 'loading' && state.voice && state.voice.engine === 'kokoro') bits.push('Preparing…');
  else if (state.status === 'paused') bits.push('Paused');
  bits.push((state.index + 1) + ' of ' + state.count);
  if (state.voice) bits.push(state.voice.name);
  return bits.join(' · ');
}

function render() {
  document.body.classList.toggle('speech-open', !bar.hidden);
  $('#speakBtn').setAttribute('aria-pressed', String(state.status !== 'idle'));
  light();
  if (state.status === 'idle') lastIndex = -1;
  if (bar.hidden) return;
  const on = active();
  $('#spPlayIcon').setAttribute('d', on ? PAUSE : PLAY);
  $('#spPlay').setAttribute('aria-label', on ? 'Pause' : 'Play');
  $('#spPlay').title = on ? 'Pause' : 'Play';
  $('#spPrev').disabled = state.status === 'idle';
  $('#spNext').disabled = state.status === 'idle' || state.index + 1 >= state.count;
  $('#spText').textContent = state.status === 'idle' ? 'Read aloud' : state.sentence;
  $('#spSub').textContent = subline();
  if (!panel.hidden) syncPanel();
}

/* ---------- Settings ---------- */

const chosen = () => voiceById(settings.voice);

function openPanel(open) {
  panel.hidden = !open;
  $('#spSettings').setAttribute('aria-expanded', String(open));
  if (open) { fillVoices(); syncPanel(); }
}

/** One <optgroup> of voices. */
function group(label, voices, text) {
  const g = el('optgroup');
  g.label = label;
  voices.forEach(v => { const o = el('option', null, text(v)); o.value = v.id; g.appendChild(o); });
  return g;
}

function fillVoices() {
  const pick = $('#spVoice');
  pick.innerHTML = '';
  const best = pickVoice(navigator.language || 'en');
  const auto = el('option', null, 'Automatic' + (best ? ' — ' + best.name : ''));
  auto.value = '';
  pick.appendChild(auto);

  const accents = [...new Set(naturalVoices().map(v => v.accent))];
  accents.forEach(accent => pick.appendChild(group(
    'Natural · ' + accent + ' English', naturalVoices().filter(v => v.accent === accent), v => v.name + ' (' + v.gender + ')')));

  /* Your own languages first, then the rest by name. */
  const mine = (navigator.languages || []).map(l => l.split('-')[0]);
  const place = (lang) => { const i = mine.indexOf(lang.split('-')[0]); return i < 0 ? 99 : i; };
  [...new Set(systemVoices().map(v => v.lang))]
    .sort((a, b) => place(a) - place(b) || langName(a).localeCompare(langName(b)))
    .forEach(lang => pick.appendChild(group(langName(lang),
      systemVoices().filter(v => v.lang === lang).sort((a, b) => a.poor - b.poor),
      v => v.name + (v.online ? ' · online' : ''))));
  pick.value = settings.voice;
  if (pick.selectedIndex < 0) pick.value = '';
}

function syncPanel() {
  const voice = chosen();
  const natural = !!voice && voice.engine === 'kokoro';
  const device = KOKORO_DEVICES.find(d => d.key === settings.device) || KOKORO_DEVICES[1];

  const note = $('#spVoiceNote');
  note.textContent = natural
    ? 'Kokoro, an open voice model. It downloads once (' + device.size + '), if the browser has room to keep it, and runs right here, so nothing you read is sent anywhere. English only — other languages use a system voice.'
    : voice && voice.online ? 'An online voice: the text you play is sent to its provider, such as Google or Microsoft.' : '';
  note.hidden = !note.textContent;

  $('#spDeviceRow').hidden = !natural;
  $('#spDevice').value = settings.device;

  const rate = $('#spRate');
  rate.max = natural ? KOKORO_RATE_MAX : SPEECH_RATE.max;
  rate.value = settings.rate;
  $('#spRateOut').textContent = Number(rate.value).toFixed(1) + '×';
  $('#spPitch').value = settings.pitch;
  $('#spPitch').disabled = natural;
  $('#spPitch').title = natural ? 'Natural voices keep their own pitch' : '';
  $('#spPitchOut').textContent = natural ? '—' : settings.pitch.toFixed(1);
  $('#spVolume').value = settings.volume;
  $('#spVolumeOut').textContent = Math.round(settings.volume * 100) + '%';
  $('#spHighlight').checked = settings.highlight;
  $('#spSkipCode').checked = settings.skipCode;
}

/** Choosing a natural voice means a large download, so it is agreed to once. */
function agree(device) {
  if (settings.agreed) return true;
  const size = KOKORO_DEVICES.find(d => d.key === device).size;
  return confirm('Natural voices are a one-time download of ' + size +
    ', kept in this browser. It starts the first time you play something. Use them?');
}

function wirePanel() {
  KOKORO_DEVICES.forEach(d => {
    const o = el('option', null, d.label + ' (' + d.size + ')');
    o.value = d.key;
    $('#spDevice').appendChild(o);
  });
  Object.assign($('#spRate'), { min: SPEECH_RATE.min, step: SPEECH_RATE.step });

  $('#spVoice').addEventListener('change', e => {
    const id = e.target.value;
    const natural = /^kokoro:/.test(id);
    if (natural && !agree(settings.device)) { e.target.value = settings.voice; return; }
    setSpeech(natural ? { voice: id, agreed: true } : { voice: id });
  });
  $('#spDevice').addEventListener('change', e => setSpeech({ device: e.target.value }));
  $('#spRemove').addEventListener('click', async () => {
    const n = await removeNaturalVoices();
    fillVoices();
    toast(n ? 'Natural voices deleted from this browser.' : 'Nothing had been downloaded.');
  });

  [['#spRate', 'rate'], ['#spPitch', 'pitch'], ['#spVolume', 'volume']].forEach(([id, key]) => {
    $(id).addEventListener('input', e => setSpeech({ [key]: Number(e.target.value) }));
  });
  $('#spHighlight').addEventListener('change', e => setSpeech({ highlight: e.target.checked }));
  $('#spSkipCode').addEventListener('change', e => setSpeech({ skipCode: e.target.checked }));
  $('#spReset').addEventListener('click', () => {
    const { rate, pitch, volume, highlight, skipCode, voice } = SPEECH_DEFAULTS;
    setSpeech({ rate, pitch, volume, highlight, skipCode, voice });
    fillVoices();
  });
  $('#spTry').addEventListener('click', () => {
    const voice = voiceFor(settings.voice, '');
    read({ text: SAMPLES[voice ? voice.lang.split('-')[0] : 'en'] || SAMPLES.en, segments: [] });
  });
}
const SAMPLES = {
  en: 'This is how your documents will sound. Change the speed until it feels right.',
  hi: 'आपके दस्तावेज़ कुछ इस तरह सुनाई देंगे।',
  es: 'Así sonarán tus documentos.',
  fr: 'Voici comment vos documents seront lus.',
  de: 'So werden Ihre Dokumente klingen.',
  it: 'Ecco come suoneranno i tuoi documenti.',
  pt: 'É assim que os seus documentos vão soar.',
  ja: '文書はこのように読み上げられます。',
  zh: '您的文档听起来是这样的。'
};

/* ---------- Wiring ---------- */

wirePanel();
$('#speakBtn').addEventListener('click', () => { if (state.status === 'idle') listen(); else toggle(); });
$('#selSpeak').addEventListener('click', () => listen());
$('#speakPopBtn').addEventListener('click', () => listen());
$('#homeSpeech').addEventListener('click', () => { show(); openPanel(true); $('#spVoice').focus(); });
$('#spPlay').addEventListener('click', toggle);
$('#spPrev').addEventListener('click', () => { followed = true; skip(-1); });
$('#spNext').addEventListener('click', () => { followed = true; skip(1); });
$('#spSettings').addEventListener('click', () => openPanel(panel.hidden));
$('#spClose').addEventListener('click', hide);

on(EVENTS.LISTEN, listen);
on(EVENTS.SPEECH, render);
on(EVENTS.VIEW, hidePop);
onVoices(() => { if (!panel.hidden) { fillVoices(); syncPanel(); } });
emit(EVENTS.SPEECH);
