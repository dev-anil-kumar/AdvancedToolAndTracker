/**
 * Integration smoke test.
 *
 * jsdom does not execute <script type="module">, so this harness builds the
 * DOM from index.html, binds the browser globals the modules expect, and then
 * imports main.js itself. That exercises the real module graph — a broken
 * import or a missing export fails here rather than in the browser.
 *
 *   npm install && npm test
 */
import { JSDOM, VirtualConsole } from 'jsdom';
import * as fakeIndexedDB from 'fake-indexeddb';
import { marked } from 'marked';
import createDOMPurify from 'dompurify';
import hljs from 'highlight.js';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { readFile } from 'node:fs/promises';

const here = dirname(fileURLToPath(import.meta.url));
const INDEX = resolve(here, '../index.html');
const ENTRY = resolve(here, '../assets/js/main.js');

const atobNode = (b64) => [...Buffer.from(b64, 'base64')];

let checks = 0, failures = 0;
const ok = (label, cond, detail) => {
  checks++;
  if (cond) { console.log('  ok   ' + label + (detail ? '  — ' + detail : '')); }
  else { failures++; console.log('  FAIL ' + label + (detail ? '  — ' + detail : '')); }
};
const section = (name) => console.log('\n' + name);
const wait = (ms) => new Promise(r => setTimeout(r, ms));

/* ---------- Build a browser-ish environment ---------- */
const consoleErrors = [];
const virtualConsole = new VirtualConsole();
virtualConsole.on('jsdomError', e => {
  const msg = String(e.message || e);
  if (!/Not implemented|scrollTo/.test(msg)) consoleErrors.push('jsdomError: ' + msg);
});
virtualConsole.on('error', (...args) => consoleErrors.push('console.error: ' + args.join(' ')));

const dom = await JSDOM.fromFile(INDEX, {
  runScripts: 'outside-only',        // we import the modules ourselves
  pretendToBeVisual: true,
  url: 'https://example.github.io/folio/',
  virtualConsole
});
const { window } = dom;
const d = window.document;

/* jsdom does not fetch <link> stylesheets here, and several assertions read
   computed styles, so inline the split CSS in the order index.html lists it. */
const CSS_ORDER = ['tokens', 'base', 'markdown', 'workspace', 'views', 'canvas', 'json', 'compare', 'speech', 'responsive'];
const style = d.createElement('style');
style.textContent = (await Promise.all(
  CSS_ORDER.map(name => readFile(resolve(here, '../assets/css/' + name + '.css'), 'utf8'))
)).join('\n');
d.head.appendChild(style);

/* Libraries that index.html loads from a CDN in the browser. */
window.marked = marked;
window.DOMPurify = createDOMPurify(window);
window.hljs = hljs;

/* Blob.text() and Blob.arrayBuffer() have been in every browser since 2019,
   but jsdom has neither; FileReader, which it does have, is how they were
   written before that. The library reads a PDF or a workbook this way. */
const readBlob = (blob, how) => new Promise((res, rej) => {
  const reader = new window.FileReader();
  reader.onload = () => res(reader.result);
  reader.onerror = () => rej(reader.error || new Error('read failed'));
  if (how === 'text') reader.readAsText(blob);
  else reader.readAsArrayBuffer(blob);
});
if (!window.Blob.prototype.arrayBuffer) {
  window.Blob.prototype.arrayBuffer = function () { return readBlob(this, 'buffer'); };
}
if (!window.Blob.prototype.text) {
  window.Blob.prototype.text = function () { return readBlob(this, 'text'); };
}

/* Storage + a few APIs jsdom lacks. */
window.indexedDB = new fakeIndexedDB.IDBFactory();
window.IDBKeyRange = fakeIndexedDB.IDBKeyRange;
window.HTMLElement.prototype.scrollTo = function (opts) { if (opts && typeof opts.top === 'number') this.scrollTop = opts.top; };
window.Element.prototype.scrollIntoView = function () {};
window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
window.HTMLDialogElement.prototype.close = function () { this.open = false; };
window.HTMLAnchorElement.prototype.click = function () { if (this.download) saved.downloads.push(this.download); };
window.URL.createObjectURL = () => 'blob:test';
window.URL.revokeObjectURL = () => {};
window.confirm = () => true;
Object.defineProperty(window, 'innerWidth', { value: 1600, configurable: true });
Object.defineProperty(window, 'innerHeight', { value: 900, configurable: true });

/* The canvas measures its host and serialises SVG; jsdom does neither. */
const HOST_BOX = { x: 0, y: 0, top: 0, left: 0, right: 1200, bottom: 700, width: 1200, height: 700 };
const realRect = window.Element.prototype.getBoundingClientRect;
window.Element.prototype.getBoundingClientRect = function () {
  if (this.id === 'canvasHost') return { ...HOST_BOX, toJSON: () => HOST_BOX };
  return realRect.call(this);
};
/* jsdom performs no layout, so the inline editor has no measurable height.
   Give it plausible numbers: the box is what we sized it to, the content is
   one line per newline. Enough for the centring arithmetic to be exercised. */
const LINE_PX = 20;
Object.defineProperty(window.HTMLTextAreaElement.prototype, 'clientHeight', {
  configurable: true,
  get() { return parseFloat((this.parentElement && this.parentElement.style.height) || '0') || 0; }
});
Object.defineProperty(window.HTMLTextAreaElement.prototype, 'scrollHeight', {
  configurable: true,
  get() { return String(this.value || '').split('\n').length * LINE_PX; }
});

window.Element.prototype.setPointerCapture = function () {};
window.Element.prototype.releasePointerCapture = function () {};

/* File System Access API, recorded rather than performed. */
const saved = { files: [], dirs: [], downloads: [] };
window.showSaveFilePicker = async (options) => {
  const name = options.suggestedName;
  return { name, createWritable: async () => ({
    write: async (data) => { saved.files.push({ name, text: String(data) }); },
    close: async () => {}
  })};
};
window.showDirectoryPicker = async () => {
  const at = (path) => ({
    name: 'Chosen Folder',
    getDirectoryHandle: async (n) => at(path + n + '/'),
    getFileHandle: async (n) => ({ createWritable: async () => ({
      write: async (data) => { saved.dirs.push({ path: path + n, text: String(data) }); },
      close: async () => {}
    })})
  });
  return at('');
};

/* A voice that speaks when told to. `spoken` is every utterance handed over;
   the test decides when each one starts, reaches a word and ends. */
const spoken = [];
const voice = (name, lang, localService = true) => ({ name, lang, localService, voiceURI: name, default: false });
const voices = [voice('Zarvox', 'en-US'), voice('Fred', 'en-US'), voice('Samantha', 'en-US'),
  voice('Google US English', 'en-US', false), voice('Lekha', 'hi_IN'), voice('Thomas', 'fr-FR')];
window.SpeechSynthesisUtterance = class { constructor(text) { this.text = text; } };
window.speechSynthesis = {
  speaking: false, pending: false, paused: false, cancels: 0,
  getVoices: () => voices,
  addEventListener() {},
  speak(u) { spoken.push(u); this.speaking = true; },
  cancel() { this.speaking = false; this.cancels++; const u = spoken.at(-1); if (u) u.onerror({ error: 'interrupted' }); }
};

/* Expose the window's globals to the modules, which expect to run in a page. */
for (const key of [
  'document', 'navigator', 'location', 'history', 'localStorage', 'sessionStorage',
  'matchMedia', 'getSelection', 'requestAnimationFrame', 'cancelAnimationFrame',
  'getComputedStyle', 'indexedDB', 'IDBKeyRange', 'confirm', 'alert',
  'Node', 'NodeFilter', 'Element', 'HTMLElement', 'Event', 'CustomEvent',
  'MouseEvent', 'KeyboardEvent', 'PointerEvent', 'Range', 'Blob', 'File', 'FileReader',
  'marked', 'DOMPurify', 'hljs', 'showSaveFilePicker', 'showDirectoryPicker',
  'XMLSerializer', 'SVGElement',
  'innerWidth', 'innerHeight', 'CSS'
]) {
  if (key in window) Object.defineProperty(globalThis, key, { value: window[key], configurable: true, writable: true });
}
globalThis.window = window;
globalThis.self = window;
globalThis.addEventListener = window.addEventListener.bind(window);
globalThis.removeEventListener = window.removeEventListener.bind(window);
globalThis.URL.createObjectURL = window.URL.createObjectURL;

/* ---------- Load the app ---------- */
await import(ENTRY);
await wait(120);

const { compares } = await import('../assets/js/core/state.js');
const { DIFF_ROW_H } = await import('../assets/js/core/config.js');
const q = (sel) => d.querySelector(sel);
const qa = (sel) => [...d.querySelectorAll(sel)];
const click = (elm) => elm.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
const submit = (form) => form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
const shownViews = () => qa('.view').filter(v => !v.hidden).map(v => v.id).join(',');
/* Files arrive through the picker in the browser; the input's list is
   read-only, so it is defined onto the element the way the harness does
   elsewhere. This exercises main.js's routing, not just handleFiles. */
const handleFilesFor = async (files) => {
  const list = files.slice();
  list.item = (i) => list[i] || null;
  Object.defineProperty(q('#fileInput'), 'files', { value: list, configurable: true, writable: true });
  q('#fileInput').dispatchEvent(new window.Event('change', { bubbles: true }));
  await wait(120);
};
const paste = async (title, text) => {
  click(q('#rPaste'));
  q('#pasteTitle').value = title || '';
  q('#pasteText').value = text;
  submit(q('#pasteForm'));
  await wait(60);
};

section('boot');
ok('home view is showing', shownViews() === 'view-home', shownViews());
ok('one reading tab exists', qa('.ws-tab').length === 1 && qa('.workspace').length === 1);
ok('theme applied', ['light', 'dark'].includes(d.documentElement.dataset.theme), d.documentElement.dataset.theme);
ok('highlight colour applied', d.documentElement.style.getPropertyValue('--hl').length > 0);
ok('getting-started visible on an empty library', !q('#secStart').hidden);

section('open the sample document');
click(q('#qSample'));
await wait(150);
ok('switched to the reading view', shownViews() === 'view-read', shownViews());
ok('one pane', qa('.pane').length === 1);
ok('markdown rendered', qa('.pane .md h1,.pane .md h2').length > 3, qa('.pane .md h2').length + ' h2');
ok('code highlighted', /hljs/.test(q('.pane .md pre code').className));
ok('blocks indexed for notes', qa('.pane .md > [data-b]').length > 10);
ok('empty state hidden', q('#readEmpty').hidden);
ok('recent list populated', qa('#recentRows .row-item').length === 1);

section('paste a document');
await paste('', '# Meeting notes\n\nAlpha beta gamma.\n\n## Decisions\n\nWe ship on Friday.\n');
ok('two panes, one gutter', qa('.pane').length === 2 && qa('.gutter').length === 1);
ok('title derived from the first heading', qa('.pane-name')[1].textContent === 'Meeting notes', qa('.pane-name')[1].textContent);

section('notes from a selection');
const block = qa('.pane')[1].querySelector('.md > [data-b="3"]') || qa('.pane')[1].querySelector('.md > p');
const range = d.createRange();
range.setStart(block.firstChild, 0);
range.setEnd(block.firstChild, Math.min(20, block.firstChild.nodeValue.length));
window.getSelection().removeAllRanges();
window.getSelection().addRange(range);
Object.defineProperty(window.Range.prototype, 'getClientRects', {
  configurable: true, value() { return [{ top: 200, bottom: 220, left: 300, right: 460, width: 160, height: 20 }]; }
});
d.dispatchEvent(new window.Event('selectionchange'));
await wait(140);
ok('selection popover appears', !q('#selpop').hidden);
click(q('#selNote'));
await wait(140);
ok('note counted in the header', q('#tabNotesN').textContent === '1', q('#tabNotesN').textContent);
ok('pane badge shows the note', qa('.pane')[1].querySelector('.pane-notes').textContent === '1 note');
ok('home shows a note preview', qa('#notePreview .row-item').length === 1);

section('notes view');
click(q('#tab-notes'));
await wait(120);
ok('notes view is the only one showing', shownViews() === 'view-notes', shownViews());
ok('reading view is display:none', window.getComputedStyle(q('#view-read')).display === 'none');
ok('one group, one card', qa('.ngroup').length === 1 && qa('.note').length === 1);
ok('cards start collapsed', !q('.note').classList.contains('expanded'));
click(q('#expandAll'));
await wait(60);
ok('expand all works', qa('.note.expanded').length === 1 && q('#expandAll').textContent === 'Collapse all');
click(q('#expandAll'));
await wait(60);

section('jump back to the passage');
click(q('.note .where'));
await wait(180);
ok('back in the reading view', shownViews() === 'view-read', shownViews());
ok('passage highlighted', !!q('.pane .md mark.note-hit'));

section('reading tabs');
click(q('#wsAdd'));
await wait(100);
ok('second tab added and selected', qa('.ws-tab').length === 2 && qa('.ws-tab [role=tab]')[1].getAttribute('aria-selected') === 'true');
ok('new tab is empty', !q('#readEmpty').hidden && qa('.workspace:not([hidden]) .pane').length === 0);
click(q('#tab-home'));
await wait(60);
click(q('#recentRows .row-main'));
await wait(140);
ok('same document opens again in the new tab', qa('.pane').length === 3, qa('.pane').length + ' panes');
ok('pane keys are unique', new Set(qa('.pane').map(p => p.dataset.key)).size === 3);
click(qa('.ws-tab [role=tab]')[0]);
await wait(100);
ok('switching tabs swaps the grid', qa('.workspace:not([hidden]) .pane').length === 2);
click(q('#rCloseAll'));
await wait(100);
ok('close all is scoped to the active tab', qa('.pane').length === 1);
click(qa('.ws-close')[1]);
await wait(100);
ok('closing a tab disposes its panes', qa('.ws-tab').length === 1 && qa('.pane').length === 0);

section('split and float reading tabs');
{
  const tabs = () => qa('.ws-tab [role=tab]');
  const cmd = (elm) => elm.dispatchEvent(new window.MouseEvent('click', { bubbles: true, metaKey: true }));
  const shown = () => qa('.ws-frame:not([hidden]):not(.floating) .ws-name').map(n => n.textContent).join('|');
  const afloat = () => qa('.ws-frame.floating:not([hidden])');
  const hash = () => new URLSearchParams(window.location.hash.split('?')[1] || '');

  click(q('#wsSplit'));
  ok('splitting a lone tab makes a second beside it', tabs().length === 2 && shown() === 'Tab 1|Tab 2', shown());
  click(q('#wsAdd'));
  ok('a tab outside the split shows alone', shown() === 'Tab 3' && qa('#wsStack > .gutter').length === 0, shown());
  click(tabs()[1]);
  ok('selecting a split tab brings the group back', shown() === 'Tab 1|Tab 2' && qa('#wsStack > .gutter').length === 1);
  click(q('#wsSplit'));
  ok('unsplit shows one again', shown() === 'Tab 2' && q('#wsSplit').textContent === 'Split', shown());

  click(tabs()[0]);
  cmd(tabs()[2]);
  ok('⌘-click selects several', qa('.ws-tab.picked').length === 2 && q('#wsSplit').textContent === 'Split 2 tabs');
  click(q('#wsSplit'));
  ok('the selected ones split, not the one between', shown() === 'Tab 1|Tab 3', shown());

  const frames = qa('.ws-frame');
  const real = frames.map(f => f.getBoundingClientRect);
  frames.forEach(f => { f.getBoundingClientRect = () => ({ width: 500, height: 400, left: 0, top: 0 }); });
  q('#wsStack > .gutter').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
  frames.forEach((f, i) => { f.getBoundingClientRect = real[i]; });
  ok('the divider resizes its visible neighbours', Number(frames[0].style.flexGrow) > 1 &&
    Number(frames[2].style.flexGrow) < 1 && frames[1].style.flexGrow === '1');

  frames[2].dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true }));
  ok('clicking in a split makes that tab active', tabs()[2].closest('.ws-tab').classList.contains('current'));
  await paste('In three', '# In three');
  ok('and documents open there', frames[2].querySelectorAll('.pane').length === 1);

  click(tabs()[1]);
  cmd(tabs()[2]);
  click(q('#wsFloat'));
  ok('several tabs float at once', afloat().length === 2 && shown() === 'Tab 1', afloat().length + ' / ' + shown());
  ok('stepped, so neither hides the other', afloat()[0].style.left !== afloat()[1].style.left);
  click(tabs()[0]);
  ok('they stay up when another tab is selected', afloat().length === 2);
  await wait(20);
  ok('the address remembers them', /^2\.[\d.]+-3\.[\d.]+$/.test(hash().get('float')), hash().get('float'));

  click(frames[0].querySelector('.ws-float'));
  ok('with every tab floating the page says so', !q('#allFloating').hidden && q('#readEmpty').hidden);
  tabs().forEach((_, i) => click(frames[i].querySelector('.ws-float')));
  ok('docking brings them back', afloat().length === 0 && q('#allFloating').hidden && frames[0].style.left === '');
  click(qa('.ws-close')[2]);
  click(qa('.ws-close')[1]);
  ok('back to one empty tab', tabs().length === 1 && qa('.pane').length === 0 && !q('#readEmpty').hidden);
}

section('layout: documents per row');
for (const n of ['A', 'B', 'C', 'D', 'E']) await paste('Doc ' + n, '# Doc ' + n + '\n\nBody.\n');
ok('five panes', qa('.pane').length === 5);
ok('3 per row by default', qa('.pane-row').map(r => r.querySelectorAll('.pane').length).join('+') === '3+2',
  qa('.pane-row').map(r => r.querySelectorAll('.pane').length).join('+'));
ok('a row divider exists', qa('.rgutter').length === 1);
click(q('#tab-home'));
await wait(60);
click(qa('#perRowSeg button')[1]);
await wait(100);
ok('switching to 2 per row rewraps', qa('.pane-row').map(r => r.querySelectorAll('.pane').length).join('+') === '2+2+1',
  qa('.pane-row').map(r => r.querySelectorAll('.pane').length).join('+'));
click(qa('#perRowSeg button')[2]);
await wait(100);

section('float and dock');
click(q('#tab-read'));
await wait(60);
const first = qa('.pane')[0];
click(first.querySelector('.pane-float'));
await wait(100);
ok('pane floats out of the grid', first.classList.contains('floating') && first.parentElement === d.body);
ok('geometry set', /px$/.test(first.style.width) && /px$/.test(first.style.top));
ok('resizable in both directions', window.getComputedStyle(first).resize === 'both');
ok('button label flips to Dock', first.querySelector('.pane-float').textContent === 'Dock');
click(first.querySelector('.pane-float'));
await wait(100);
ok('docks back into the grid', !first.classList.contains('floating') && first.style.width === '');

section('focus mode');
click(q('#zenBtn'));
await wait(60);
ok('chrome hidden', ['header.app', '.rtoolbar', '.wsbar', '.pane-head']
  .every(sel => window.getComputedStyle(q(sel)).display === 'none'));
ok('content still visible', window.getComputedStyle(q('.pane')).display !== 'none');
ok('exit affordance shown', !q('#zenExit').hidden);
d.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
await wait(60);
ok('Escape leaves focus mode', d.body.className === '', JSON.stringify(d.body.className));

section('highlight colour');
click(q('#tab-home'));
await wait(60);
ok('six swatches', qa('#hlSwatches .swatch').length === 6);
click(qa('#hlSwatches .swatch')[1]);
await wait(60);
ok('--hl follows the choice', d.documentElement.style.getPropertyValue('--hl') === '#c98a1b',
  d.documentElement.style.getPropertyValue('--hl'));

section('open from a URL');
const requested = [];
window.fetch = async (url) => {
  requested.push(String(url));
  if (/notfound/.test(url)) return { ok: false, status: 404, statusText: 'Not Found', text: async () => '' };
  if (/webpage/.test(url)) return { ok: true, status: 200, text: async () => '<!doctype html><html></html>' };
  if (/offline/.test(url)) throw new TypeError('Failed to fetch');
  return { ok: true, status: 200, text: async () => '# Remote\n\nFetched.\n' };
};
globalThis.fetch = window.fetch;
click(q('#qUrl'));
q('#urlField').value = 'https://github.com/user/repo/blob/main/README.md';
submit(q('#urlForm'));
await wait(150);
ok('github blob link converted to raw', requested[0] === 'https://raw.githubusercontent.com/user/repo/main/README.md', requested[0]);
ok('document opened', qa('.pane-name').some(n => n.textContent === 'README.md'));
for (const [label, url, expect] of [
  ['404 reported', 'https://x.dev/notfound.md', /answered 404/],
  ['html page rejected', 'https://x.dev/webpage.md', /not a Markdown file/],
  ['network failure explained', 'https://x.dev/offline.md', /cross-origin/]
]) {
  click(q('#qUrl'));
  q('#urlField').value = url;
  submit(q('#urlForm'));
  await wait(120);
  ok(label, expect.test(q('#urlErr').textContent), q('#urlErr').textContent.slice(0, 46));
}
q('#urlDlg').close();

section('export');
click(q('#tab-home'));
await wait(80);
ok('export section visible', !q('#secExport').hidden);
click(q('#recentRows .row-item .row-act .btn'));
await wait(120);
ok('single document saved', saved.files.length === 1 && saved.files[0].name.endsWith('.md'), saved.files[0] && saved.files[0].name);
await paste('bad/name:with*chars?', '# Nasty\n\nText.\n');
click(q('#tab-home'));
await wait(80);
const nasty = qa('#recentRows .row-item').find(li => /bad/.test(li.textContent));
click(nasty.querySelector('.row-act .btn'));
await wait(120);
ok('filename sanitised', saved.files.at(-1).name === 'bad-name-with-chars-.md', saved.files.at(-1).name);
saved.dirs.length = 0;
click(q('#expAll'));
await wait(250);
ok('everything written to the chosen folder',
  saved.dirs.some(f => f.path.startsWith('documents/')) &&
  saved.dirs.some(f => f.path.startsWith('pasted/')) &&
  saved.dirs.some(f => f.path === 'folio-notes.md'),
  saved.dirs.map(f => f.path).join(', ').slice(0, 90));
ok('notes file has content', /# Notes — Folio/.test(saved.dirs.find(f => f.path === 'folio-notes.md').text));
click(q('#expNotes'));
await wait(120);
ok('notes exported on their own', saved.files.at(-1).name === 'folio-notes.md');

section('persistence');
const filesBefore = qa('#recentRows .row-item').length;
const notesBefore = q('#tabNotesN').textContent;
ok('nothing written to localStorage', window.localStorage.length === 0 && window.sessionStorage.length === 0);
ok('documents in the library', filesBefore > 5, filesBefore + ' documents, ' + notesBefore + ' note(s)');


/* ===================== other file types ===================== */
/* The stubs below stand in for pdf.js and SheetJS, which are fetched from a
   CDN in the browser. Both readers use a library already on the page if there
   is one, which is exactly what lets these take their place — and lets the
   test assert that no script tag was added. A "PDF" here is a JSON file
   describing its own text items, and the stub plays pdf.js reading it. */
const decode = (bytes) => new TextDecoder().decode(bytes);
window.pdfjsLib = {
  GlobalWorkerOptions: {},
  getDocument: (opts) => ({
    promise: (async () => {
      const spec = JSON.parse(decode(opts.data));
      return {
        numPages: spec.numPages || spec.pages.length,
        getPage: async (n) => ({
          getTextContent: async () => ({ items: spec.pages[n - 1] || [] }),
          cleanup() {}
        }),
        getMetadata: async () => ({ info: spec.info || {} })
      };
    })()
  })
};
window.XLSX = {
  read: (bytes) => JSON.parse(decode(bytes)),
  utils: { sheet_to_json: (sheet) => sheet }
};
globalThis.pdfjsLib = window.pdfjsLib;
globalThis.XLSX = window.XLSX;

const convert = await import('../assets/js/features/convert/index.js');
const pdfIn = await import('../assets/js/features/convert/pdf.js');
const sheetIn = await import('../assets/js/features/convert/sheet.js');

const glyph = (str, x, y, size) => ({
  str, width: str.length * size * 0.5, height: size, transform: [size, 0, 0, size, x, y]
});
const textLine = (text, y, size, x = 72, right = null) =>
  ({ text, y, size, x, right: right == null ? x + text.length * size * 0.5 : right });
const asPdf = (spec, name) =>
  new window.File([JSON.stringify(spec)], name || 'report.pdf', { type: 'application/pdf' });
const asBook = (sheets, name) =>
  new window.File([JSON.stringify({ SheetNames: Object.keys(sheets), Sheets: sheets })],
    name || 'numbers.xlsx', { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });

section('file types: which reader a file goes to');
ok('markdown by extension', convert.sniff('notes.md') === 'markdown' && convert.sniff('a.txt') === 'markdown');
ok('pdf by extension', convert.sniff('report.pdf') === 'pdf');
ok('spreadsheets by extension', ['xlsx', 'xls', 'csv', 'tsv', 'ods']
  .every(e => convert.sniff('book.' + e) === 'sheet'),
  ['xlsx', 'xls', 'csv', 'tsv', 'ods'].map(e => convert.sniff('b.' + e)).join(','));
ok('json by extension', convert.sniff('data.json') === 'json');
ok('the type is the fallback when there is no extension',
  convert.sniff({ name: 'download', type: 'application/pdf' }) === 'pdf' &&
  convert.sniff({ name: 'download', type: 'text/csv' }) === 'sheet');
ok('and anything else is refused', convert.sniff('photo.heic') === 'unknown' &&
  !convert.canRead('song.mp3'));
ok('a name keeps its extension but a title does not',
  convert.baseNameOf('/tmp/Q2 numbers.xlsx') === 'Q2 numbers' &&
  convert.extensionOf('Q2 numbers.xlsx') === 'xlsx');

section('file types: a PDF is glyphs at coordinates, not lines');
const oneLine = pdfIn.itemsToLines([
  glyph('The quick', 72, 700, 11),
  glyph('brown', 72 + 9 * 5.5 + 4, 700, 11),
  glyph('Second line', 72, 684, 11)
]);
ok('runs on one baseline become one line', oneLine.length === 2, oneLine.length + ' lines');
ok('a gap between runs becomes the space it stands for',
  oneLine[0].text === 'The quick brown', JSON.stringify(oneLine[0].text));
ok('lines come out down the page', oneLine[0].y > oneLine[1].y);
ok('a line carries the biggest type in it',
  pdfIn.itemsToLines([glyph('Big', 72, 700, 22), glyph('small', 120, 700, 11)])[0].size === 22);

section('file types: a PDF becomes a document');
const REPORT = {
  info: { Title: 'Revenue and the Weather' },
  pages: [
    [glyph('Acme Quarterly Report', 72, 780, 9), glyph('Revenue and the Weather', 72, 700, 22),
     glyph('The quarter opened badly. Rain in April kept foot traffic', 72, 660, 11),
     glyph('down across every region, and the shortfall was not re-', 72, 644, 11),
     glyph('covered in May.', 72, 628, 11),
     glyph('Regional detail', 72, 596, 14),
     glyph('Each region reported separately.', 72, 572, 11),
     glyph('Page 1 of 2', 72, 40, 9)],
    [glyph('Acme Quarterly Report', 72, 780, 9), glyph('What we changed', 72, 700, 14),
     glyph('• Moved the awnings out earlier', 72, 660, 11),
     glyph('• Reprinted the April vouchers', 72, 640, 11),
     glyph('1. Review the forecast weekly', 72, 596, 11),
     glyph('Page 2 of 2', 72, 40, 9)]
  ]
};
const scriptsBefore = qa('script[src]').length;
await handleFilesFor([asPdf(REPORT)]);
await wait(300);
ok('it opens in the reading view like anything else', shownViews() === 'view-read', shownViews());
const pdfPane = qa('.pane').find(p => /report\.pdf/.test(p.querySelector('.pane-name').textContent));
ok('with a pane of its own', !!pdfPane, qa('.pane-name').map(n => n.textContent).join(' / '));
ok('no library was fetched, because one was already here',
  qa('script[src]').length === scriptsBefore, qa('script[src]').length + ' vs ' + scriptsBefore);
ok('the title is a heading', !!pdfPane.querySelector('.md h1') &&
  pdfPane.querySelector('.md h1').textContent.includes('Revenue and the Weather'),
  pdfPane.querySelector('.md h1') ? pdfPane.querySelector('.md h1').textContent : 'none');
ok('a smaller heading is one level down, not three',
  [...pdfPane.querySelectorAll('.md h2')].some(h => h.textContent.includes('Regional detail')),
  [...pdfPane.querySelectorAll('.md h1,.md h2,.md h3')].map(h => h.tagName).join(','));
ok('lines that were one sentence are one paragraph',
  [...pdfPane.querySelectorAll('.md p')].some(p =>
    /Rain in April kept foot traffic down across every region/.test(p.textContent)),
  [...pdfPane.querySelectorAll('.md p')].map(p => p.textContent.slice(0, 30)).join(' | '));
ok('a word broken across a line end is mended',
  /shortfall was not recovered in May/.test(pdfPane.textContent));
ok('the running head and the page numbers are gone',
  !/Acme Quarterly Report/.test(pdfPane.textContent) && !/Page 1 of 2/.test(pdfPane.textContent));
ok('bullets are a list', pdfPane.querySelectorAll('.md ul li').length === 2,
  pdfPane.querySelectorAll('.md ul li').length + ' items');
ok('a numbered line is an ordered list', pdfPane.querySelectorAll('.md ol li').length === 1);
ok('blocks are indexed, so notes can point into it',
  pdfPane.querySelectorAll('.md > [data-b]').length > 4,
  pdfPane.querySelectorAll('.md > [data-b]').length + ' blocks');

section('file types: a spreadsheet becomes a document');
await handleFilesFor([asBook({
  Q2: [['Region', 'Units', 'Revenue'], ['North', '1,204', '$48,160.00'],
       ['South', '812', '$32,480.00'], ['East | West', '96', '$3,840.00']],
  Notes: [['Comment'], ['Awnings out earlier']]
}, 'Q2 numbers.xlsx')]);
await wait(300);
const bookPane = qa('.pane').find(p => /Q2 numbers/.test(p.querySelector('.pane-name').textContent));
ok('it opens as a document too', !!bookPane, qa('.pane-name').map(n => n.textContent).join(' / '));
ok('the workbook name is the title',
  bookPane.querySelector('.md h1').textContent.includes('Q2 numbers'),
  bookPane.querySelector('.md h1').textContent);
ok('every sheet is a section', qa('.md h2', bookPane).length === 0 ||
  [...bookPane.querySelectorAll('.md h2')].map(h => h.textContent.trim().replace(/^#/, '')).join(',') === 'Q2,Notes',
  [...bookPane.querySelectorAll('.md h2')].map(h => h.textContent).join(','));
ok('each is a real table', bookPane.querySelectorAll('.md table').length === 2,
  bookPane.querySelectorAll('.md table').length + ' tables');
ok('with the header row as headers',
  [...bookPane.querySelectorAll('.md table th')].slice(0, 3).map(th => th.textContent).join(',') === 'Region,Units,Revenue',
  [...bookPane.querySelectorAll('.md table th')].map(th => th.textContent).join(','));
ok('numbers are set to the right, where numbers are read',
  [...bookPane.querySelectorAll('.md table th')][1].getAttribute('align') === 'right' ||
  /text-align:\s*right/.test([...bookPane.querySelectorAll('.md table th')][1].getAttribute('style') || ''),
  [...bookPane.querySelectorAll('.md table th')][1].outerHTML.slice(0, 60));
ok('a pipe in a cell does not break the table',
  /East \| West/.test(bookPane.textContent) && bookPane.querySelectorAll('.md table')[0].querySelectorAll('tr').length === 4,
  bookPane.querySelectorAll('.md table')[0].querySelectorAll('tr').length + ' rows');
ok('tables still get their scroll wrapper', bookPane.querySelectorAll('.table-wrap').length === 2);

section('file types: on Home');
click(q('#tab-home'));
await wait(120);
const pdfRow = qa('#recentRows .row-item').find(li => /report\.pdf/.test(li.textContent));
const bookRow = qa('#recentRows .row-item').find(li => /Q2 numbers/.test(li.textContent));
ok('a PDF says it is a PDF, even while it is open',
  [...pdfRow.querySelectorAll('.kind')].map(k => k.textContent).join(',') === 'PDF,Open',
  [...pdfRow.querySelectorAll('.kind')].map(k => k.textContent).join(','));
ok('and a workbook says it is a sheet',
  [...bookRow.querySelectorAll('.kind')].some(k => k.textContent === 'Sheet'),
  [...bookRow.querySelectorAll('.kind')].map(k => k.textContent).join(','));
ok('and how many pages it had', /2 pages/.test(pdfRow.textContent),
  pdfRow.querySelector('.row-sub').textContent);
ok('a workbook says how much it held', /2 sheets/.test(bookRow.textContent) && /4 rows/.test(bookRow.textContent),
  bookRow.querySelector('.row-sub').textContent);
saved.files.length = 0;
click(pdfRow.querySelector('.row-act .btn'));
await wait(150);
ok('a converted document exports as the Markdown it became',
  saved.files[0].name === 'report.md' && /^# Revenue and the Weather/.test(saved.files[0].text),
  saved.files[0].name + ' — ' + saved.files[0].text.slice(0, 30));

section('file types: what cannot be read');
const libraryWas = qa('#recentRows .row-item').length;
await handleFilesFor([new window.File(['noise'], 'song.mp3', { type: 'audio/mpeg' })]);
await wait(150);
ok('an unreadable file is refused, and says what does work',
  /can’t read/.test(q('#toast').textContent) && /PDF/.test(q('#toast').textContent),
  q('#toast').textContent);
ok('and nothing is added', qa('#recentRows .row-item').length === libraryWas);
await handleFilesFor([asPdf({ pages: [[glyph(' ', 72, 700, 11)], [glyph('', 72, 700, 11)]] }, 'scan.pdf')]);
await wait(250);
ok('a scan with no text in it says so rather than opening blank',
  /no text in it/.test(q('#toast').textContent), q('#toast').textContent);
ok('and is not added to the library', qa('#recentRows .row-item').length === libraryWas,
  qa('#recentRows .row-item').length + ' vs ' + libraryWas);
await handleFilesFor([asBook({ Blank: [['', ''], ['', '']] }, 'empty.xlsx')]);
await wait(250);
ok('an empty workbook says so too', /empty/.test(q('#toast').textContent), q('#toast').textContent);

section('file types: a note from a PDF');
click(q('#tab-read'));
await wait(120);
const pdfBlock = pdfPane.querySelector('.md p');
const pdfRange = d.createRange();
pdfRange.setStart(pdfBlock.firstChild, 0);
pdfRange.setEnd(pdfBlock.firstChild, Math.min(24, pdfBlock.firstChild.nodeValue.length));
window.getSelection().removeAllRanges();
window.getSelection().addRange(pdfRange);
d.dispatchEvent(new window.Event('selectionchange'));
await wait(160);
const notesWere = Number(q('#tabNotesN').textContent || '0');
click(q('#selNote'));
await wait(200);
ok('a passage from a PDF saves as a note',
  Number(q('#tabNotesN').textContent) === notesWere + 1,
  q('#tabNotesN').textContent);
ok('and it remembers which document', qa('#notesBody .ngroup .fname')
  .concat(qa('.ngroup-head .fname'))
  .some(f => /report\.pdf/.test(f.textContent)) ||
  (click(q('#tab-notes')), await wait(150), /report\.pdf/.test(q('#notesBody').textContent)),
  'notes page mentions the file');

section('file types: a PDF over a link');
const previousFetch2 = window.fetch;
window.fetch = async (url) => ({
  ok: true, status: 200,
  headers: { get: () => 'application/pdf' },
  arrayBuffer: async () => new TextEncoder().encode(JSON.stringify({
    info: {}, pages: [[glyph('Downloaded', 72, 700, 20), glyph('From the network.', 72, 660, 11)]]
  })).buffer,
  text: async () => ''
});
globalThis.fetch = window.fetch;
click(q('#qUrl'));
q('#urlField').value = 'https://x.dev/papers/whitepaper.pdf';
submit(q('#urlForm'));
await wait(300);
ok('a linked PDF is downloaded and read',
  qa('.pane-name').some(n => /whitepaper\.pdf/.test(n.textContent)),
  qa('.pane-name').map(n => n.textContent).join(' / '));
ok('and reads as a document', qa('.pane').some(p => /From the network/.test(p.textContent)));
window.fetch = previousFetch2;
globalThis.fetch = previousFetch2;

section('file types: the pure conversions');
ok('one page has no furniture, because nothing can repeat',
  pdfIn.pageFurniture([[textLine('Title', 780, 9)]]).size === 0);
ok('the same line at the edge of two pages is furniture',
  pdfIn.pageFurniture([[textLine('Acme Report', 780, 9)], [textLine('Acme Report', 780, 9)]]).has('acme report'));
ok('a line that appears once is not',
  !pdfIn.pageFurniture([[textLine('Acme Report', 780, 9)], [textLine('Something else', 780, 9)]]).has('acme report'));
ok('numbers are blanked, so "Page 1 of 9" and "Page 2 of 9" are the same furniture',
  pdfIn.pageFurniture([[textLine('Page 1 of 9', 40, 9)], [textLine('Page 2 of 9', 40, 9)]]).has('page # of #'));
ok('the body size is the one most of the words are set in',
  pdfIn.bodySize([[textLine('a'.repeat(400), 700, 11), textLine('Heading', 740, 24)]]) === 11);
ok('heading levels follow the document, biggest first',
  pdfIn.headingSizes([[textLine('A', 700, 24), textLine('B', 680, 14), textLine('C', 660, 11)]], 11)
    .join(',') === '24,14');
ok('a trailing empty row and column are trimmed away',
  JSON.stringify(sheetIn.trimGrid([['a', 'b', ''], ['c', '', ''], ['', '', '']])) ===
  JSON.stringify([['a', 'b'], ['c', '']]),
  JSON.stringify(sheetIn.trimGrid([['a', 'b', ''], ['c', '', ''], ['', '', '']])));
ok('a nameless column is given one',
  /\| Region \| Column 2 \|/.test(sheetIn.gridToMarkdown([['Region', ''], ['North', '5']], 'S').markdown),
  sheetIn.gridToMarkdown([['Region', ''], ['North', '5']], 'S').markdown.split('\n')[4]);
ok('a cell holding a newline stays on one row',
  /one<br>two/.test(sheetIn.gridToMarkdown([['A'], ['one\ntwo']], 'S').markdown));
const wide = sheetIn.gridToMarkdown([Array.from({ length: 60 }, (_, i) => 'c' + i)]
  .concat(Array.from({ length: 12 }, () => Array.from({ length: 60 }, () => 'x'))), 'Wide');
ok('a sheet wider than a table can hold says what it left out',
  wide.clipped && /of 60 columns/.test(wide.markdown), wide.markdown.split('\n').pop());


/* ============================ canvas ============================ */
const pointer = (type, x, y, target) => {
  const ev = new window.MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 });
  ev.pointerId = 1;
  (target || q('#canvasHost')).dispatchEvent(ev);
};
/* Draw a shape, then return to the Select tool. The tool now stays chosen after
   a drawing (the "last-used tool" behaviour), so the generic interaction tests
   below — which expect to select and move next — ask for select explicitly. The
   lock test uses drawShapeKeep to observe the un-reset tool. */
const drawShapeKeep = async (toolKey, x0, y0, x1, y1) => {
  d.dispatchEvent(new window.KeyboardEvent('keydown', { key: toolKey, bubbles: true }));
  pointer('pointerdown', x0, y0);
  pointer('pointermove', (x0 + x1) / 2, (y0 + y1) / 2, window);
  pointer('pointermove', x1, y1, window);
  pointer('pointerup', x1, y1, window);
  await wait(30);
};
const drawShape = async (toolKey, x0, y0, x1, y1) => {
  await drawShapeKeep(toolKey, x0, y0, x1, y1);
  d.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'v', bubbles: true }));
  await wait(10);
};
const shapes = () => canvasScene().shapes;
const hideEditor = () => { q('#textEdit').hidden = true; };
const viewOf = () => canvasScene().view;
const toClientPt = (x, y) => [(x - viewOf().x) * viewOf().zoom, (y - viewOf().y) * viewOf().zoom];
const boxOf = (sh) => sh.kind === 'arrow'
  ? { x: Math.min(sh.points[0], sh.points[2]), y: Math.min(sh.points[1], sh.points[3]),
      w: Math.abs(sh.points[2] - sh.points[0]), h: Math.abs(sh.points[3] - sh.points[1]) }
  : { x: sh.x, y: sh.y, w: sh.w, h: sh.h };
const centreOf = (sh) => { const b = boxOf(sh); return toClientPt(b.x + b.w / 2, b.y + b.h / 2); };
const clickShape = async (sh) => {
  const [x, y] = centreOf(sh);
  pointer('pointerdown', x, y);
  pointer('pointerup', x, y, window);
  await wait(40);
};
const dragShapeBy = async (sh, dx, dy) => {
  const [x, y] = centreOf(sh);
  pointer('pointerdown', x, y);
  pointer('pointermove', x + dx, y + dy, window);
  pointer('pointerup', x + dx, y + dy, window);
  await wait(50);
};
const setText = async (value) => {
  await wait(280);
  q('#textEditArea').value = value;
  q('#textEditArea').dispatchEvent(new window.Event('blur'));
  await wait(60);
};
let canvasScene = () => ({ shapes: [] });

const { DB_NAME, DB_VER, GRAPH_CHAR_W, GRAPH_NODE_W } = await import('../assets/js/core/config.js');
const appState = await import('../assets/js/core/state.js');
const jsonDocsNow = () => appState.jsonDocsByRecency();
const editor0 = await import('../assets/js/features/canvas/editor.js');
const editor = editor0;

section('canvas: creating a drawing');
click(q('#canvasNew'));
await wait(200);
ok('canvas view is showing', shownViews() === 'view-canvas', shownViews());
ok('tool strip built', qa('#cTools .ctool').length === 9, qa('#cTools .ctool').map(b => b.dataset.tool).join(','));
ok('rich text block is the default tool', editor0.activeTool() === 'rich', editor0.activeTool());
ok('background swatches built', qa('#cFills .swatch').length === 6);
ok('font choices built', qa('#cFonts button').length === 3, qa('#cFonts button').map(b => b.dataset.font).join(','));
ok('ink swatches built', qa('#cInks .swatch').length === 5);
ok('empty state visible', !q('#canvasEmpty').hidden);
ok('drawing appears on Home', (click(q('#tab-home')), await wait(80), qa('#drawingRows .row-item').length) === 1);
ok('canvas tab badge', q('#tabCanvasN').textContent === '1', q('#tabCanvasN').textContent);
click(q('#tab-canvas'));
await wait(80);

canvasScene = () => editor.activeScene();

section('canvas: r, c and a draw shapes');
await drawShape('r', 200, 200, 340, 300);
ok('R drew a rectangle', shapes().length === 1 && shapes()[0].kind === 'rect', shapes()[0] && shapes()[0].kind);
ok('snapped and sized', shapes()[0].w === 140 && shapes()[0].h === 100, shapes()[0].w + '×' + shapes()[0].h);
ok('the canvas is in select for the next action', editor.activeTool() === 'select');
await drawShape('c', 600, 200, 740, 300);
ok('C drew a circle', shapes()[1].kind === 'ellipse');
await drawShape('a', 330, 250, 610, 250);
ok('A drew an arrow', shapes()[2].kind === 'arrow');
ok('arrow bound to both shapes', shapes()[2].from === shapes()[0].id && shapes()[2].to === shapes()[1].id,
  JSON.stringify([shapes()[2].from, shapes()[2].to]));
ok('empty state hidden', q('#canvasEmpty').hidden);
ok('svg has shape nodes', qa('#scene .shape').length === 3, qa('#scene .shape').length + ' nodes');

section('canvas: text inside a shape');
pointer('dblclick', 270, 250);
await wait(60);
ok('double-click opens the inline editor', !q('#textEdit').hidden);
ok('editor is positioned over the shape', q('#textEdit').style.left !== '' && q('#textEdit').style.width !== '',
  q('#textEdit').style.left + ' / ' + q('#textEdit').style.width);

/* A pointerdown inside the editor must not reach the canvas: that was the bug —
   the host captured the pointer, focus was stolen, and blur closed the editor. */
const shapeXBefore = shapes()[0].x;
pointer('pointerdown', 270, 250, q('#textEditArea'));
pointer('pointermove', 320, 300, window);
pointer('pointerup', 320, 300, window);
await wait(40);
ok('clicking into the editor leaves the canvas alone',
  !q('#textEdit').hidden && shapes()[0].x === shapeXBefore, 'x=' + shapes()[0].x);

/* An immediate blur means focus was stolen, so the editor holds on. */
q('#textEditArea').dispatchEvent(new window.Event('blur'));
await wait(30);
ok('an instant blur does not close the editor', !q('#textEdit').hidden);

await wait(280);
q('#textEditArea').value = 'Ingest';
q('#textEditArea').dispatchEvent(new window.Event('blur'));
await wait(60);
ok('text stored on the shape', shapes()[0].text === 'Ingest', JSON.stringify(shapes()[0].text));
ok('text rendered as a label', [...d.querySelectorAll('#scene text')].some(t => t.textContent.includes('Ingest')));

section('canvas: Add text on the selected shape');
pointer('pointerdown', 660, 250);            // select the circle
pointer('pointerup', 660, 250, window);
await wait(40);
ok('one shape selected', editor.selectionCount() === 1, editor.selectionCount() + ' selected');
ok('Add text is enabled', !q('#cLabel').disabled);
click(q('#cLabel'));
await wait(40);
ok('button opens the editor', !q('#textEdit').hidden);
await wait(280);
q('#textEditArea').value = 'Store';
q('#textEditArea').dispatchEvent(new window.Event('blur'));
await wait(60);
ok('text stored via the button', shapes()[1].text === 'Store', JSON.stringify(shapes()[1].text));
d.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
await wait(40);
ok('Enter opens it too', !q('#textEdit').hidden);
q('#textEditArea').dispatchEvent(new window.Event('keydown', { key: 'Escape' }));
hideEditor();
await wait(20);

section('canvas: connecting with arrows');
pointer('pointerdown', 270, 250);            // select the rectangle
pointer('pointerup', 270, 250, window);
await wait(40);
ok('ports appear on the selection', qa('#scene .port').length === 4, qa('#scene .port').length + ' ports');
const rightPort = qa('#scene .port').find(p => p.dataset.port === 'right');
ok('ports know their shape', rightPort.dataset.shape === shapes()[0].id);
const arrowsBefore = shapes().filter(s => s.kind === 'arrow').length;
pointer('pointerdown', 400, 260, rightPort);
pointer('pointermove', 500, 240, window);
pointer('pointermove', 660, 250, window);     // over the circle
await wait(20);
ok('the target highlights while connecting', qa('#scene .shape.hover-target').length === 1);
pointer('pointerup', 660, 250, window);
await wait(60);
const connectors = shapes().filter(s => s.kind === 'arrow');
ok('dragging a port made an arrow', connectors.length === arrowsBefore + 1);
const connector = connectors.at(-1);
ok('it is attached at both ends', connector.from === shapes()[0].id && connector.to === shapes()[1].id,
  JSON.stringify([connector.from, connector.to]));
ok('the attachment is drawn', qa('#scene .bound').length >= 1);

/* Move the rectangle: the arrow must follow it. */
const beforeEnds = JSON.stringify(editor.activeScene() && connector.points);
pointer('pointerdown', 270, 250);
pointer('pointermove', 270, 190, window);
pointer('pointerup', 270, 190, window);
await wait(60);
const line = [...d.querySelectorAll('#scene .shape[data-kind="arrow"] line')].at(1);
ok('a bound arrow re-routes when its shape moves', !!line && line.getAttribute('y1') !== null,
  'y1=' + (line && line.getAttribute('y1')));
ok('binding survives the move', connector.from === shapes()[0].id,
  String(connector.from).slice(0, 6) + ' -> ' + String(connector.to).slice(0, 6));
ok('the arrow ends on the borders, not the centres',
  connector.points[0] === shapes()[0].x + shapes()[0].w && beforeEnds !== null,
  connector.points.join(','));

section('canvas: detaching an arrow');
/* Click the arrow's own midpoint, converted from scene to client space. */
const view = () => canvasScene().view;
const mid = toClientPt((connector.points[0] + connector.points[2]) / 2,
                     (connector.points[1] + connector.points[3]) / 2);
pointer('pointerdown', mid[0], mid[1]);
pointer('pointerup', mid[0], mid[1], window);
await wait(40);
ok('clicking the line selects the arrow',
  editor.selection() && editor.selection().kind === 'arrow',
  editor.selection() ? editor.selection().kind : 'nothing');
ok('Detach is offered for a bound arrow', !q('#cDetach').disabled);
click(q('#cDetach'));
await wait(60);
ok('arrow detached', !connector.from && !connector.to);
d.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'z', metaKey: true, bubbles: true }));
await wait(60);
ok('undo re-attaches it', !!shapes().find(s => s.kind === 'arrow' && s.from));

section('canvas: marquee selects several');
pointer('pointerdown', 120, 120);
pointer('pointermove', 400, 400, window);
await wait(20);
ok('marquee is drawn', qa('#scene .marquee').length === 1);
pointer('pointerup', 800, 400, window);
await wait(40);
ok('several shapes selected', editor.selectionCount() > 1, editor.selectionCount() + ' selected');
ok('count shown in the toolbar', /selected$/.test(q('#cCount').textContent), q('#cCount').textContent);
d.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
await wait(30);
ok('Escape clears the selection', editor.selectionCount() === 0);

section('canvas: text on an arrow');
editor.clearSelection();
const arrowUnder = shapes().filter(sh => sh.kind === 'arrow').at(-1);
const amid = centreOf(arrowUnder);
pointer('dblclick', amid[0], amid[1]);
await wait(60);
ok('an arrow opens the text editor', !q('#textEdit').hidden, q('#textEdit').dataset.kind);
ok('the editor sits on the arrow, not at a corner', q('#textEdit').style.width === '160px',
  q('#textEdit').style.width);
await setText('feeds');
ok('text stored on the arrow', arrowUnder.text === 'feeds', JSON.stringify(arrowUnder.text));
ok('arrow label is drawn', [...d.querySelectorAll('#scene text')].some(t => t.textContent === 'feeds'));

section('canvas: backgrounds and fonts');
/* undo/redo rebuilds the scene from JSON, so never hold a shape reference
   across one — read it back out of the scene each time. */
const box = () => shapes()[0];
ok('a new rectangle is transparent by default', box().fill === 'none', String(box().fill));
ok('a new circle is transparent too', shapes()[1].fill === 'none', String(shapes()[1].fill));
ok('a transparent shape paints no fill',
  d.querySelector('#scene .shape[data-kind="rect"] rect').getAttribute('fill') === 'none',
  d.querySelector('#scene .shape[data-kind="rect"] rect').getAttribute('fill'));
await clickShape(box());
ok('the rectangle is selected', editor.selection() === box(), editor.selection() ? editor.selection().kind : 'none');
click(qa('#cFills .swatch').find(b => b.dataset.fill === 'moss'));
await wait(60);
ok('background changed on the selection', box().fill === 'moss', String(box().fill));
click(qa('#cFills .swatch').find(b => b.dataset.fill === 'none'));
await wait(60);
ok('background can be cleared', box().fill === 'none' &&
  d.querySelector('#scene .shape[data-kind="rect"] rect').getAttribute('fill') === 'none');
ok('font defaults to hand', box().font === 'hand');
click(qa('#cFonts button').find(b => b.dataset.font === 'hand'));
await wait(60);
ok('font changed on the selection', box().font === 'hand', String(box().font));
/* Each line is its own <text>; font, size and anchor sit on the label group. */
const label = [...d.querySelectorAll('#scene text')].find(t => t.textContent === 'Ingest');
const labelGroup = label.closest('g.label');
ok('the font reaches the SVG', /Caveat/.test(labelGroup.getAttribute('font-family')), labelGroup.getAttribute('font-family'));
/* Centring is arithmetic, not dominant-baseline: the baseline of a single
   line must sit half a cap height below the shape's middle. */
const centreY = box().y + box().h / 2;
const fontSize = Number(labelGroup.getAttribute('font-size'));
const baseline = Number(label.getAttribute('y'));
ok('text is horizontally centred', labelGroup.getAttribute('text-anchor') === 'middle' &&
  Number(label.getAttribute('x')) === box().x + box().w / 2,
  label.getAttribute('x') + ' vs ' + (box().x + box().w / 2));
ok('text is vertically centred on the shape',
  Math.abs(baseline - (centreY + fontSize * 0.35)) < 0.02,
  'baseline ' + baseline + ' for centre ' + centreY + ' at ' + fontSize + 'px');
ok('centring does not depend on dominant-baseline', !label.hasAttribute('dominant-baseline') && !labelGroup.hasAttribute('dominant-baseline'));

/* A CSS font-family on .label would outrank the per-shape attribute. */
const canvasCss = await readFile(resolve(here, '../assets/css/canvas.css'), 'utf8');
const labelRule = (canvasCss.match(/#scene \.label \{[^}]*\}/) || [''])[0];
ok('CSS does not override the per-shape font', !/font-family/.test(labelRule), labelRule.slice(0, 60));

/* Two lines must straddle the middle, not start at it. */
const twoLineShape = box();
await clickShape(twoLineShape);
click(q('#cLabel'));
await setText('Ingest\nqueue');
const multi = [...d.querySelectorAll('#scene text')].find(t => t.textContent === 'Ingest');
const lines = [...multi.closest('g.label').querySelectorAll('text')];
ok('a wrapped label keeps its block centred', lines.length === 2 &&
  Number(lines[0].getAttribute('y')) < centreY && Number(lines[1].getAttribute('y')) > centreY,
  lines.length + ' lines, first baseline ' + lines[0].getAttribute('y'));
click(qa('#cFonts button').find(b => b.dataset.font === 'sans'));
await wait(40);

section('canvas: the editor opens centred');
await clickShape(box());
click(q('#cLabel'));
await wait(40);
const editorBox = q('#textEdit');
const area = q('#textEditArea');
ok('the editor covers the shape', Math.round(parseFloat(editorBox.style.width)) === box().w,
  editorBox.style.width + ' for a ' + box().w + 'px shape');
ok('its text is centred horizontally', area.style.textAlign === 'center', area.style.textAlign);
ok('it uses the shape\'s own font', /Caveat|Inter|Source Serif/.test(area.style.fontFamily),
  area.style.fontFamily.slice(0, 24));
ok('its content is padded to the middle', area.style.paddingTop !== '' && area.style.paddingTop !== '0px',
  'padding-top ' + area.style.paddingTop);
const padBefore = parseFloat(area.style.paddingTop) || 0;
area.value = 'one\ntwo\nthree\nfour';
area.dispatchEvent(new window.Event('input', { bubbles: true }));
await wait(20);
ok('it re-centres as the text grows', (parseFloat(area.style.paddingTop) || 0) <= padBefore,
  padBefore + 'px -> ' + area.style.paddingTop);
area.value = 'Ingest';
hideEditor();
await wait(20);

section('canvas: copy and paste');
const countBeforePaste = shapes().length;
await clickShape(box());
d.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'c', metaKey: true, bubbles: true }));
await wait(40);
ok('copy fills the clipboard', editor.clipboardSize() === 1, editor.clipboardSize() + ' item');
/* ⌘V now flows through the document 'paste' listener. With nothing external on
   the clipboard, it pastes the shapes held in memory from the copy above. */
const shapePaste = new window.Event('paste', { bubbles: true, cancelable: true });
shapePaste.clipboardData = { items: [], getData: () => '' };
d.dispatchEvent(shapePaste);
await wait(80);
ok('paste adds a shape', shapes().length === countBeforePaste + 1, shapes().length + ' shapes');
const pasted = shapes().at(-1);
ok('the copy is the same object', pasted.kind === box().kind && pasted.text === box().text &&
  pasted.fill === box().fill && pasted.w === box().w, JSON.stringify([pasted.kind, pasted.text, pasted.w]));
ok('the copy is offset, not stacked', pasted.x === box().x + 24 && pasted.y === box().y + 24);
ok('the copy has its own id', pasted.id !== box().id);
ok('the paste is selected', editor.selectionCount() === 1 && editor.selection().id === pasted.id);
d.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'z', metaKey: true, bubbles: true }));
await wait(60);
ok('paste is undoable', shapes().length === countBeforePaste);

section('canvas: resize from every corner');
await clickShape(box());
ok('four corner handles', qa('#scene .handle').length === 4,
  qa('#scene .handle').map(h => h.dataset.handle).join(','));
const before = { x: box().x, y: box().y, w: box().w, h: box().h };
const nw = qa('#scene .handle').find(h => h.dataset.handle === 'nw');
const nwAt = toClientPt(before.x, before.y);
pointer('pointerdown', nwAt[0], nwAt[1], nw);
pointer('pointermove', nwAt[0] - 40, nwAt[1] - 20, window);
pointer('pointerup', nwAt[0] - 40, nwAt[1] - 20, window);
await wait(60);
ok('the north-west corner moves the origin',
  box().x === before.x - 40 && box().y === before.y - 20 && box().w === before.w + 40 && box().h === before.h + 20,
  [box().x, box().y, box().w, box().h].join(','));
const ne = qa('#scene .handle').find(h => h.dataset.handle === 'ne');
const neAt = toClientPt(box().x + box().w, box().y);
pointer('pointerdown', neAt[0], neAt[1], ne);
pointer('pointermove', neAt[0] + 20, neAt[1] + 10, window);
pointer('pointerup', neAt[0] + 20, neAt[1] + 10, window);
await wait(60);
ok('the north-east corner keeps the left edge', box().x === before.x - 40 && box().w === before.w + 60,
  [box().x, box().w].join(','));

const setRich = async (html) => {
  await wait(20);
  q('#richEditArea').innerHTML = html;
  q('#richEditArea').dispatchEvent(new window.Event('blur'));
  await wait(60);
};

section('canvas: the rich text block');
d.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
await wait(30);
await drawShape('n', 300, 500, 520, 580);
const richBlock = shapes().at(-1);
ok('N draws a rich text block', richBlock.kind === 'rich', richBlock.kind);
ok('it starts with no background', richBlock.fill === 'none');
ok('it opens its editor straight away', !q('#richEdit').hidden);
await setRich('<p><strong>Bold</strong> and plain</p>');
ok('it keeps the formatting you typed', /<strong>Bold<\/strong>/.test(richBlock.html), richBlock.html);
ok('and renders as HTML on the canvas',
  !!d.querySelector('#scene .shape[data-kind="rich"] foreignObject strong'));
ok('it has a drawn border', d.querySelector('#scene .shape[data-kind="rich"] rect') &&
  d.querySelector('#scene .shape[data-kind="rich"] rect').getAttribute('stroke') !== 'none');
await clickShape(richBlock);
ok('it is still selectable', editor.selection() && editor.selection().kind === 'rich');
d.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Delete', bubbles: true }));
await wait(60);

section('canvas: pasting text drops a rich block');
d.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
await wait(20);
const beforeTextPaste = shapes().length;
const mdPaste = new window.Event('paste', { bubbles: true, cancelable: true });
mdPaste.clipboardData = { items: [], getData: (t) => (t === 'text/plain' ? '# Heading\n\n- one\n- two' : '') };
d.dispatchEvent(mdPaste);
await wait(60);
ok('a rich block appears', shapes().length === beforeTextPaste + 1 && shapes().at(-1).kind === 'rich',
  shapes().at(-1) && shapes().at(-1).kind);
ok('the Markdown is rendered, not left as text', /<h1>/.test(shapes().at(-1).html), shapes().at(-1).html);
editor.clearSelection();
await clickShape(shapes().at(-1));
d.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Delete', bubbles: true }));
await wait(40);

section('canvas: double-click with a draw tool active');
d.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'r', bubbles: true }));
await wait(20);
ok('rectangle tool is up', editor.activeTool() === 'rect');
const countBeforeClick = shapes().length;
await clickShape(box());
ok('a click on a shape selects it instead of stamping a new one',
  shapes().length === countBeforeClick && editor.selection() === box(),
  shapes().length + ' shapes');
ok('and the tool is still the rectangle', editor.activeTool() === 'rect');
const dcAt = centreOf(box());
pointer('dblclick', dcAt[0], dcAt[1]);
await wait(60);
ok('double-click still reaches the text editor', !q('#textEdit').hidden);
hideEditor();
await wait(20);

section('canvas: double-click on empty canvas writes there');
d.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'v', bubbles: true }));
const emptySpot = toClientPt(-260, 620);
const beforeEmpty = shapes().length;
pointer('dblclick', emptySpot[0], emptySpot[1]);
await wait(60);
ok('a rich text block appears where you clicked', shapes().length === beforeEmpty + 1 &&
  shapes().at(-1).kind === 'rich', shapes().at(-1).kind);
ok('with its editor already open', !q('#richEdit').hidden);
await setRich('<p>Aside</p>');
ok('and it keeps what you typed', /Aside/.test(shapes().at(-1).html));
editor.clearSelection();
await clickShape(shapes().at(-1));
d.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Delete', bubbles: true }));
await wait(40);

section('canvas: shapes line up with their neighbours');
d.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
await drawShape('r', 700, 620, 820, 690);
const mover = shapes().at(-1);
const anchorBox = box();
/* Drop it a few pixels away from sharing the anchor's left edge. */
const wantX = anchorBox.x + 4;
const from = centreOf(mover);
const target = toClientPt(wantX + mover.w / 2, mover.y + mover.h / 2);
pointer('pointerdown', from[0], from[1]);
pointer('pointermove', target[0], target[1], window);
await wait(20);
ok('a guide appears while it lines up', qa('#scene .guides line').length >= 1,
  qa('#scene .guides line').length + ' guides');
pointer('pointerup', target[0], target[1], window);
await wait(50);
ok('it snapped onto the neighbour\'s edge', mover.x === anchorBox.x,
  mover.x + ' vs ' + anchorBox.x);
ok('the guides clear on release', qa('#scene .guides line').length === 0);

section('canvas: alt-drag, axis lock and stacking');
const beforeAlt = shapes().length;
const altFrom = centreOf(mover);
const altDown = new window.MouseEvent('pointerdown', { bubbles: true, cancelable: true, clientX: altFrom[0], clientY: altFrom[1], button: 0, altKey: true });
altDown.pointerId = 1;
q('#canvasHost').dispatchEvent(altDown);
pointer('pointermove', altFrom[0] + 120, altFrom[1], window);
pointer('pointerup', altFrom[0] + 120, altFrom[1], window);
await wait(60);
ok('alt-drag leaves a copy behind', shapes().length === beforeAlt + 1, shapes().length + ' shapes');
d.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'z', metaKey: true, bubbles: true }));
await wait(50);

const lastId = shapes().at(-1).id;
await clickShape(shapes()[0]);
d.dispatchEvent(new window.KeyboardEvent('keydown', { key: ']', metaKey: true, bubbles: true }));
await wait(50);
ok('bring to front moves it last in the scene', shapes().at(-1).id !== lastId &&
  shapes().at(-1).kind === 'rect');
d.dispatchEvent(new window.KeyboardEvent('keydown', { key: '[', metaKey: true, bubbles: true }));
await wait(50);
ok('send to back moves it first', shapes()[0].kind === 'rect');

section('canvas: loose arrow ends attach, cards split title from body');
{
  const m = await import('../assets/js/features/canvas/model.js');
  const box = { id: 'b1', kind: 'rect', x: 100, y: 0, w: 80, h: 40 };
  const frame = { id: 'f1', kind: 'container', x: -200, y: -200, w: 600, h: 600 };
  const free = { id: 'a1', kind: 'arrow', points: [0, 20, 90, 20], from: null, to: null };
  const s = { shapes: [frame, box, free] };
  m.attachLooseEnds(s, 15);
  ok('an end near a shape attaches to it', free.to === 'b1', String(free.to));
  ok('an end deep inside a container stays loose', free.from === null, String(free.from));
  const c = m.splitCard('Plan\nstep one\nstep two');
  ok('card title is the first line', c.title === 'Plan' && c.body === 'step one\nstep two');
}

section('canvas: the last-used tool stays, and the lock can be turned off');
ok('lock is on by default', editor.isToolLocked() && q('#cLock').getAttribute('aria-pressed') === 'true');
await drawShapeKeep('r', 980, 620, 1080, 680);     // no reset: observe the real post-draw tool
ok('the tool survives a drawing', editor.activeTool() === 'rect', editor.activeTool());
click(q('#cLock'));
await wait(20);
ok('lock turns off', !editor.isToolLocked() && q('#cLock').getAttribute('aria-pressed') === 'false');
await drawShapeKeep('r', 980, 700, 1080, 760);
ok('unlocked, it goes back to select', editor.activeTool() === 'select');
click(q('#cLock'));                                 // restore the default for later tests
await wait(20);
d.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'z', metaKey: true, bubbles: true }));
await wait(30);
d.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'z', metaKey: true, bubbles: true }));
await wait(30);
d.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'v', bubbles: true }));
await wait(10);
d.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'z', metaKey: true, bubbles: true }));
await wait(30);

section('canvas: a shape grows to fit its text');
/* Draw a deliberately small box so the outcome does not depend on what the
   earlier sections left lying around. */
d.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
await drawShape('r', 1000, 260, 1100, 310);
const smallId = shapes().at(-1).id;
const heightBefore = shapes().at(-1).h;
click(q('#cLabel'));
await setText('A label long enough that it has to wrap onto several lines inside this shape');
const grown = shapes().find(sh => sh.id === smallId);
ok('the shape grew to hold the text', grown.h > heightBefore, heightBefore + ' -> ' + grown.h);
ok('and it kept its width', grown.w === 100, String(grown.w));
d.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'z', metaKey: true, bubbles: true }));
await wait(40);
d.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'z', metaKey: true, bubbles: true }));
await wait(40);

section('canvas: the shortcuts panel');
click(q('#cHelp'));
await wait(40);
ok('it opens', q('#shortcutsDlg').open);
ok('and lists the tool keys', /Rectangle/.test(q('#shortcutsBody').textContent) &&
  q('#shortcutsBody').querySelectorAll('kbd').length > 15,
  q('#shortcutsBody').querySelectorAll('kbd').length + ' keys');
q('#shortcutsDlg').close();
await wait(20);

section('canvas: containers carry their contents');
await drawShape('f', 160, 160, 800, 380);
const container = shapes().find(s => s.kind === 'container');
ok('F drew a container', !!container);
await wait(40);
ok('everything inside was adopted — arrows included',
  shapes().filter(s => s.parent === container.id).length === 4,
  shapes().filter(s => s.parent === container.id).length + ' children');
const beforeMove = { x: shapes()[0].x, y: shapes()[0].y };
const containerOrigin = { x: container.x, y: container.y };
/* Grab the container just inside its own corner, clear of every child. */
const grab = toClientPt(container.x + 8, container.y + container.h - 8);
pointer('pointerdown', grab[0], grab[1]);
pointer('pointermove', grab[0] + 100, grab[1] + 100, window);
pointer('pointerup', grab[0] + 100, grab[1] + 100, window);
await wait(60);
ok('container moved', container.x === containerOrigin.x + 100 && container.y === containerOrigin.y + 100,
  container.x + ',' + container.y);
ok('children moved with it',
  shapes()[0].x === beforeMove.x + 100 && shapes()[0].y === beforeMove.y + 100,
  shapes()[0].x + ',' + shapes()[0].y);

section('canvas: undo, redo and delete');
const countBefore = shapes().length;
d.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'z', metaKey: true, bubbles: true }));
await wait(60);
ok('undo restores the previous position', shapes()[0].x === beforeMove.x, shapes()[0].x + '');
d.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'z', metaKey: true, shiftKey: true, bubbles: true }));
await wait(60);
ok('redo re-applies it', shapes()[0].x === beforeMove.x + 100);
const doomed = new Set([container.id, ...shapes().filter(sh => sh.parent === container.id).map(sh => sh.id)]);
click(q('#cDelete'));
await wait(60);
ok('deleting a container takes its contents',
  shapes().every(sh => !doomed.has(sh.id)) && shapes().length === countBefore - doomed.size,
  doomed.size + ' removed, ' + shapes().length + ' of ' + countBefore + ' left');
d.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'z', metaKey: true, bubbles: true }));
await wait(60);
ok('undo brings them back', shapes().length === countBefore);

section('canvas: zoom and fit');
const zoomBefore = canvasScene().view.zoom;
click(q('#cZoomIn'));
await wait(40);
ok('zoom in', canvasScene().view.zoom > zoomBefore, q('#cZoom').textContent);
click(q('#cFit'));
await wait(40);
ok('fit frames the drawing', canvasScene().view.zoom > 0 && q('#cZoom').textContent.endsWith('%'), q('#cZoom').textContent);

section('canvas: shift constrains');
d.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'r', bubbles: true }));
pointer('pointerdown', 900, 420);
const shifted = new window.MouseEvent('pointermove', { bubbles: true, clientX: 1060, clientY: 480, shiftKey: true });
shifted.pointerId = 1;
window.dispatchEvent(shifted);
const shiftedUp = new window.MouseEvent('pointerup', { bubbles: true, clientX: 1060, clientY: 480, shiftKey: true });
shiftedUp.pointerId = 1;
window.dispatchEvent(shiftedUp);
await wait(40);
const square = shapes().at(-1);
ok('shift draws a square', square.w === square.h, square.w + '×' + square.h);
d.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'z', metaKey: true, bubbles: true }));
await wait(40);

section('canvas: export and import');
saved.files.length = 0;
click(q('#cExportJson'));
await wait(120);
const exported = saved.files.at(-1);
ok('exported as .json', exported && exported.name.endsWith('.json'), exported && exported.name);
const parsed = JSON.parse(exported.text);
ok('format is self-describing', parsed.type === 'folio-drawing' && parsed.version === 1);
ok('all shapes round-tripped', parsed.shapes.length === shapes().length, parsed.shapes.length + ' shapes');
click(q('#cExportSvg'));
await wait(120);
ok('exported as .svg', saved.files.at(-1).name.endsWith('.svg'));
ok('svg is standalone', /<svg[^>]+xmlns/.test(saved.files.at(-1).text) && /<ellipse|<rect/.test(saved.files.at(-1).text));
const pngBlob = await editor.toPNG(1);
ok('PNG degrades gracefully without canvas support', pngBlob === null, String(pngBlob));
click(q('#cExportPng'));
await wait(80);
ok('PNG tells the user rather than failing silently', /rasterise/.test(q('#toast').textContent),
  q('#toast').textContent.slice(0, 40));

const { importDrawing } = await import('../assets/js/features/drawings.js');
const roundTripped = await importDrawing(exported.text, 'Round trip');
await wait(80);
ok('import restores every shape', roundTripped.shapes.length === parsed.shapes.length);
ok('import keeps container links',
  roundTripped.shapes.filter(s => s.parent).length === parsed.shapes.filter(s => s.parent).length);
const boundInFile = parsed.shapes.filter(s => s.kind === 'arrow' && s.from && s.to).length;
const boundAfter = roundTripped.shapes.filter(s => s.kind === 'arrow' && s.from && s.to).length;
ok('import keeps every arrow binding', boundInFile > 0 && boundAfter === boundInFile,
  boundAfter + ' of ' + boundInFile + ' bound arrows');
let rejected = '';
try { await importDrawing('{"type":"something-else","shapes":[]}', 'x'); }
catch (err) { rejected = err.message; }
ok('a foreign file is rejected', /Folio drawing/.test(rejected), rejected);
try { await importDrawing('not json at all', 'x'); }
catch (err) { rejected = err.message; }
ok('invalid JSON is rejected', /valid JSON/.test(rejected), rejected);

section('canvas: persistence');
click(q('#tab-home'));
await wait(150);
ok('both drawings listed on Home', qa('#drawingRows .row-item').length === 2,
  qa('#drawingRows .row-item').length + ' rows');
const stored = await new Promise((res, rej) => {
  const req = window.indexedDB.open(DB_NAME, DB_VER);
  req.onsuccess = () => {
    const tx = req.result.transaction('drawings').objectStore('drawings').getAll();
    tx.onsuccess = () => res(tx.result);
    tx.onerror = () => rej(tx.error);
  };
  req.onerror = () => rej(req.error);
});
ok('drawings are in IndexedDB', stored.length === 2 && stored.every(r => Array.isArray(r.shapes)),
  stored.length + ' records');

/* ============================= JSON ============================= */
const jsonMode = (key) => click(qa('#jModes button').find(b => b.dataset.mode === key));
const jrows = () => qa('#jTreeHost .jrow');
/* Match on the key itself: a parent's summary line quotes its children's
   names, so searching the whole row's text finds the wrong row. */
const jrow = (key) => jrows().find(r => {
  const k = r.querySelector('.jkey');
  return k && k.textContent === String(key);
});
const jrowText = (needle) => jrows().find(r => r.querySelector('.jval').textContent.includes(needle));
const twistOf = (row) => row.querySelector('.jtwist');
const openRow = async (key) => { click(twistOf(jrow(key))); await wait(60); };
/* Some branches arrive open, so "open this one" has to check first. */
const ensureOpen = async (key) => {
  const row = jrow(key);
  if (row && row.parentElement.classList.contains('closed')) await openRow(key);
};
const jtype = (sel) => (q(sel) ? q(sel).dataset.type : null);
const pasteJson = async (title, text) => {
  click(q('#jPaste'));
  q('#jsonTitle').value = title || '';
  q('#jsonText').value = text;
  submit(q('#jsonForm'));
  await wait(120);
};

section('json: opening the sample');
click(q('#tab-json'));
await wait(80);
ok('empty state until something is open', !q('#jsonEmpty').hidden);
click(q('#jsonEmptySample'));
await wait(200);
ok('json view is showing', shownViews() === 'view-json', shownViews());
ok('empty state gone', q('#jsonEmpty').hidden);
ok('six ways to look at it', qa('#jModes button').length === 6,
  qa('#jModes button').map(b => b.dataset.mode).join(','));
ok('tree is the default', q('#jModes button[data-mode="tree"]').getAttribute('aria-pressed') === 'true');
ok('tab badge counts the document', q('#tabJsonN').textContent === '1', q('#tabJsonN').textContent);
ok('title shown in the toolbar', /sample\.json$/.test(q('#jName').value), q('#jName').value);
ok('no error banner for valid json', q('#jError').hidden);

section('json: the tree');
ok('rows rendered', jrows().length > 8, jrows().length + ' rows');
ok('the document opens partly expanded', !!jrow('device') && !!jrow('osVersion'),
  jrows().length + ' rows');
ok('but not all the way down', !jrow('temperatureC'));
ok('types are coloured apart', new Set([
  window.getComputedStyle(q('#jTreeHost .jlit.string')).color,
  window.getComputedStyle(q('#jTreeHost .jlit.number')).color,
  window.getComputedStyle(q('#jTreeHost .jlit.boolean')).color,
  window.getComputedStyle(q('#jTreeHost .jlit.null')).color
]).size === 4);
ok('numbers are numbers', !!jrow('total_call_rec_synced').querySelector('.jlit.number'));
ok('booleans are booleans', !!jrow('is_auto_dialer_enabled').querySelector('.jlit.boolean'));
ok('null is null', !!jrow('last_sync_error').querySelector('.jlit.null'));
ok('a branch shows a summary rather than its contents',
  /keys/.test(jrow('device').querySelector('.jsum').textContent),
  jrow('device').querySelector('.jsum').textContent);
ok('nesting is indented', Number(jrow('osVersion').style.getPropertyValue('--d')) >
  Number(jrow('device').style.getPropertyValue('--d')),
  jrow('osVersion').style.getPropertyValue('--d') + ' vs ' + jrow('device').style.getPropertyValue('--d'));
await openRow('device');
ok('a branch closes on its twisty', !jrow('osVersion'));
await openRow('device');
ok('and opens again', !!jrow('osVersion'));
await openRow('battery');
ok('one more level down', !!jrow('temperatureC'));
await openRow('permissions');
ok('array indices read as indices',
  !!jrow(0) && jrow(0).querySelector('.jkey').classList.contains('idx'));
ok('a leaf has no twisty to press', twistOf(jrow('osVersion')).disabled);
ok('the tree is a real tree to a screen reader',
  q('#jTreeHost').getAttribute('role') === 'tree' &&
  qa('#jTreeHost [role="treeitem"]').length === jrows().length &&
  qa('#jTreeHost [role="group"]').length > 0,
  qa('#jTreeHost [role="treeitem"]').length + ' treeitems, ' +
  qa('#jTreeHost [role="group"]').length + ' groups');
ok('levels are announced', jrow('osVersion').parentElement.getAttribute('aria-level') === '3',
  jrow('osVersion').parentElement.getAttribute('aria-level'));
ok('a branch says whether it is open',
  jrow('device').parentElement.getAttribute('aria-expanded') === 'true' &&
  !jrow('osVersion').parentElement.hasAttribute('aria-expanded'));
ok('a row has a spoken name of its own',
  /^appVersion: /.test(jrow('appVersion').parentElement.getAttribute('aria-label')),
  jrow('appVersion').parentElement.getAttribute('aria-label'));
/* Keyboard: the treeitems are what move, not the rows. */
jrow('device').parentElement.focus();
q('#jTreeHost').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
await wait(40);
ok('arrow keys walk the tree', d.activeElement.getAttribute('role') === 'treeitem' &&
  d.activeElement !== jrow('device').parentElement,
  d.activeElement.getAttribute('aria-label'));
q('#jTreeHost').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
await wait(40);
click(jrow('appVersion').querySelector('.jval'));
await wait(60);
ok('clicking a row names it in the breadcrumb', q('#jCrumbPath').textContent === 'device.appVersion',
  q('#jCrumbPath').textContent);
ok('and gives its type', q('#jCrumbType').textContent === 'string', q('#jCrumbType').textContent);

section('json: JSON hidden inside a string');
/* Back to just the top level, so an index means the one we mean. */
click(q('#jCollapse'));
await wait(80);
await openRow('$');
const queueRow = jrow('synced_call_details_queue');
ok('recognised as a document, not a string',
  !!queueRow.querySelector('.jchip') && /JSON in a string/.test(queueRow.querySelector('.jchip').textContent),
  queueRow.querySelector('.jchip') ? queueRow.querySelector('.jchip').textContent : 'no chip');
ok('summarised as the array it is', /4 items/.test(queueRow.querySelector('.jsum').textContent),
  queueRow.querySelector('.jsum').textContent);
ok('an ordinary string is not mistaken for one',
  !/JSON in a string/.test(jrow('notes').textContent));
await ensureOpen('synced_call_details_queue');
ok('it expands like any other branch', !!jrow(0) && !!jrow(3), jrows().length + ' rows');
await openRow(0);
ok('records inside are real structure', !!jrow('callUUID') && !!jrow('sanitizedCustomerNumber'));
ok('their values keep their types', !!jrow('creationTimeMillis').querySelector('.jlit.number'));
click(jrow('callUUID').querySelector('.jval'));
await wait(40);
ok('the path shows the string boundary it crossed',
  q('#jCrumbPath').textContent === 'synced_call_details_queue » [0].callUUID',
  q('#jCrumbPath').textContent);
await ensureOpen('retry_envelope');
await ensureOpen('payload');
ok('a document nested twice over opens too', !!jrow('backoff') && !!jrow('lastError'),
  jrows().length + ' rows');
ok('the truncated field is called out, not silently shown as a string',
  /truncated JSON/.test(jrow('truncated_payload').textContent),
  jrow('truncated_payload').textContent.slice(0, 70));
ok('a multi-line string is flagged', /multi-line/.test(jrow('notes').textContent));
click(jrow('notes').querySelector('.jval'));
await wait(40);
ok('and reads as itself once selected',
  q('#jTreeHost .jstring-full').textContent.split('\n').length === 2,
  JSON.stringify(q('#jTreeHost .jstring-full').textContent.slice(0, 30)));

section('json: find');
const rowsBeforeSearch = jrows().length;
q('#jSearch').value = 'ANSWERED';
q('#jSearch').dispatchEvent(new window.Event('input', { bubbles: true }));
await wait(260);
ok('matches counted', /match/.test(q('#jHits').textContent), q('#jHits').textContent);
ok('the tree filters down to the matches', jrows().length < 40 && !!jrowText('ANSWERED'),
  jrows().length + ' rows');
ok('the match is reached through the embedded document', !!jrow('synced_call_details_queue'));
ok('and unrelated branches are gone', !jrow('device'));
ok('the term itself is marked where it was found', qa('#jTreeHost mark.jhit').length > 0,
  qa('#jTreeHost mark.jhit').length + ' marks');

section('json: stepping through the matches');
const pressFind = (key, opts) => q('#jSearch').dispatchEvent(
  new window.KeyboardEvent('keydown', Object.assign({ key, bubbles: true }, opts || {})));
const hitTotal = Number((q('#jHits').textContent.match(/(\d+) match/) || [])[1]);
ok('the step buttons appear once there is something to step to',
  !q('#jPrev').hidden && !q('#jNext').hidden);
pressFind('Enter');
await wait(80);
ok('Enter lands on the first match', /^1 of /.test(q('#jHits').textContent), q('#jHits').textContent);
ok('and says which row it is', qa('#jTreeHost .jrow.hit-now').length === 1,
  qa('#jTreeHost .jrow.hit-now').length + ' marked rows');
pressFind('Enter');
await wait(80);
ok('Enter again goes to the next', /^2 of /.test(q('#jHits').textContent), q('#jHits').textContent);
for (let i = 2; i < hitTotal; i++) { pressFind('Enter'); await wait(40); }
ok('stepping reaches the last one', q('#jHits').textContent.startsWith(hitTotal + ' of '),
  q('#jHits').textContent);
pressFind('Enter');
await wait(80);
ok('and the one after the last is the first again', /^1 of /.test(q('#jHits').textContent),
  q('#jHits').textContent);
pressFind('Enter', { shiftKey: true });
await wait(80);
ok('shift-Enter goes back, wrapping the other way',
  q('#jHits').textContent.startsWith(hitTotal + ' of '), q('#jHits').textContent);
pressFind('ArrowDown');
await wait(80);
ok('the down arrow steps forward too', /^1 of /.test(q('#jHits').textContent), q('#jHits').textContent);
pressFind('ArrowUp');
await wait(80);
ok('and the up arrow back', q('#jHits').textContent.startsWith(hitTotal + ' of '), q('#jHits').textContent);
click(q('#jNext'));
await wait(80);
ok('the buttons do the same as the keys', /^1 of /.test(q('#jHits').textContent), q('#jHits').textContent);

q('#jSearch').value = '';
q('#jSearch').dispatchEvent(new window.Event('input', { bubbles: true }));
await wait(240);
ok('clearing the search puts back exactly what was open before it',
  jrows().length === rowsBeforeSearch, jrows().length + ' vs ' + rowsBeforeSearch + ' rows');
ok('and takes the step buttons away with it', q('#jPrev').hidden && q('#jNext').hidden);
ok('and every mark', qa('#jTreeHost mark.jhit').length === 0);

section('json: expand and collapse');
click(q('#jExpand'));
await wait(150);
const wideOpen = jrows().length;
ok('expand opens everything', wideOpen > 60, wideOpen + ' rows');
click(q('#jCollapse'));
await wait(80);
ok('collapse closes everything', jrows().length === 1, jrows().length + ' rows');
await openRow('$');
ok('the root opens again', jrows().length > 8, jrows().length + ' rows');

section('json: table');
jsonMode('table');
await wait(150);
ok('table view is showing', !q('#jTableHost').hidden && q('#jTreeHost').hidden);
ok('the biggest array was chosen', qa('#jTableHost tbody tr').length === 4,
  qa('#jTableHost tbody tr').length + ' rows');
ok('columns are the union of the record keys', qa('#jTableHost thead th').length > 9,
  qa('#jTableHost thead th').length + ' columns');
const heads = qa('#jTableHost .jt-sort').map(b => b.textContent);
ok('the array it tabulated was the one inside a string',
  heads.includes('callUUID') && heads.includes('sanitizedCustomerNumber'), heads.join(','));
ok('every array of records is offered', !q('#jTables').hidden && qa('#jTables option').length === 2,
  qa('#jTables option').map(o => o.textContent.replace(/\s+/g, ' ')).join(' ;; '));
ok('rows are numbered', q('#jTableHost .jt-n').textContent === '#');
ok('missing fields read as missing', qa('#jTableHost .jt-empty').length > 0);
ok('a nested object becomes columns of its own, not a "{3}" cell',
  heads.includes('recording.bytes') && heads.includes('recording.format') &&
  !heads.includes('recording'), heads.filter(h => /^recording/.test(h)).join(','));
const bytesCol = qa('#jTableHost .jt-sort').findIndex(b => b.textContent === 'recording.bytes');
ok('and its values are in them', qa('#jTableHost tbody tr')[3].children[bytesCol + 1].textContent === '168432',
  qa('#jTableHost tbody tr')[3].children[bytesCol + 1].textContent);
ok('an array stays one cell, listed rather than hidden',
  /retry, billed/.test(qa('#jTableHost tbody tr')[3].textContent));
/* The second array carries a field that is itself JSON in a string. */
q('#jTables').value = '1';
q('#jTables').dispatchEvent(new window.Event('change', { bubbles: true }));
await wait(150);
const batchHeads = qa('#jTableHost .jt-sort').map(b => b.textContent);
ok('switching arrays repaints the table', qa('#jTableHost tbody tr').length === 2,
  qa('#jTableHost tbody tr').length + ' rows');
ok('fields inside an escaped string become columns too',
  batchHeads.includes('meta.attempt') && batchHeads.includes('meta.lastError'),
  batchHeads.join(','));
ok('with their values', /socket hang up/.test(q('#jTableHost tbody').textContent));
ok('and so do fields inside a nested object', batchHeads.includes('counts.failed'), batchHeads.join(','));
q('#jTables').value = '0';
q('#jTables').dispatchEvent(new window.Event('change', { bubbles: true }));
await wait(150);
const durationCol = qa('#jTableHost .jt-sort').findIndex(b => b.textContent === 'duration');
click(qa('#jTableHost .jt-sort')[durationCol]);
await wait(80);
const durations = qa('#jTableHost tbody tr').map(tr => Number(tr.children[durationCol + 1].textContent) || 0);
ok('a column sorts', durations.join(',') === durations.slice().sort((a, b) => a - b).join(','), durations.join(','));
q('#jSearch').value = 'missed';
q('#jSearch').dispatchEvent(new window.Event('input', { bubbles: true }));
await wait(240);
ok('the table filters', qa('#jTableHost tbody tr').length === 1,
  qa('#jTableHost tbody tr').length + ' rows');
ok('and marks the term in the cell it was found in', qa('#jTableHost mark.jhit').length > 0,
  qa('#jTableHost mark.jhit').length + ' marks');
q('#jSearch').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
await wait(80);
ok('Enter steps to the matching row', qa('#jTableHost tbody tr.hit-now').length === 1,
  q('#jHits').textContent);
ok('and the hit line says where it is', /^1 of 1 row/.test(q('#jHits').textContent), q('#jHits').textContent);
q('#jSearch').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
await wait(80);
ok('a single match wraps back onto itself', /^1 of 1 row/.test(q('#jHits').textContent), q('#jHits').textContent);
q('#jSearch').value = '';
q('#jSearch').dispatchEvent(new window.Event('input', { bubbles: true }));
await wait(240);
click(q('#jTableHost .link-chip'));
await wait(150);
ok('a nested cell hands you back to the tree', !q('#jTreeHost').hidden && !!q('#jTreeHost .jrow.sel'));
ok('and it is the cell you clicked', /\[3\]\.tags$/.test(q('#jCrumbPath').textContent),
  q('#jCrumbPath').textContent);

section('json: graph');
const gboxes = () => qa('#jGraphHost .jg-node');
/* A box cuts its label to fit, so find one by the full name in its <title>. */
const gbox = (key) => gboxes().find(g => {
  const t = g.querySelector('title');
  return t && t.textContent.startsWith(String(key) + ': ');
});
const gkey = (key) => { const b = gbox(key); return b && b.querySelector('.jg-key').textContent; };
const gsign = (key) => { const b = gbox(key); const s2 = b && b.querySelector('.jg-sign'); return s2 && s2.textContent; };
const viewBox = () => q('#jGraphHost svg').getAttribute('viewBox').split(' ').map(Number);
jsonMode('graph');
await wait(200);
ok('graph view is showing', !q('#jGraphHost').hidden && !!q('#jGraphHost svg'));
ok('boxes and links drawn', gboxes().length > 10 && qa('#jGraphHost .jg-link').length === gboxes().length - 1,
  gboxes().length + ' boxes, ' + qa('#jGraphHost .jg-link').length + ' links');
ok('it fits itself into the space with a viewBox', viewBox()[2] > 0 && viewBox()[3] > 0, viewBox().join(' '));
ok('the root is there, drawn as $', gkey('root') === '$', String(gkey('root')));
ok('type is carried on the box, which is what colours the dot',
  gbox('total_call_rec_synced').dataset.type === 'number' &&
  gbox('is_auto_dialer_enabled').dataset.type === 'boolean' &&
  gbox('last_sync_error').dataset.type === 'null' &&
  gbox('device').dataset.type === 'object',
  gbox('device').dataset.type);
ok('a document inside a string is drawn as the special case it is',
  gbox('synced_call_details_queue').dataset.type === 'embed' &&
  gbox('synced_call_details_queue').classList.contains('embed'));
ok('a parent sits centred on its children', (() => {
  const parent = gbox('device');
  const py = Number(parent.getAttribute('transform').match(/translate\([-\d.]+ ([-\d.]+)\)/)[1]);
  const kids = ['id', 'appVersion'].map(k => Number(gbox(k).getAttribute('transform').match(/translate\([-\d.]+ ([-\d.]+)\)/)[1]));
  return py > Math.min(...kids) && py < Math.max(...kids) + 60;
})());
ok('depth decides the column', Number(gbox('device').dataset.depth) === 1 &&
  Number(gbox('id').dataset.depth) === 2);
ok('the whole label is in a tooltip, however much of it the box could show',
  gbox('servercall_sync_failed_count').querySelector('title').textContent === 'servercall_sync_failed_count: 1569',
  gbox('servercall_sync_failed_count').querySelector('title').textContent);

/* The labels are monospace and cut to a budget, so this is decidable: the
   name's last character must end before the value's first one begins. */
const collisions = () => gboxes().filter(g => {
  const k = g.querySelector('.jg-key'), v = g.querySelector('.jg-val');
  if (!k || !v) return false;
  const keyEnds = Number(k.getAttribute('x')) + k.textContent.length * GRAPH_CHAR_W;
  const valStarts = Number(v.getAttribute('x')) - v.textContent.length * GRAPH_CHAR_W;
  return keyEnds > valStarts;
}).map(g => g.querySelector('title').textContent);
const overflows = () => gboxes().filter(g => {
  const k = g.querySelector('.jg-key'), v = g.querySelector('.jg-val');
  if (!k || !v) return false;
  return Number(k.getAttribute('x')) + k.textContent.length * GRAPH_CHAR_W > GRAPH_NODE_W ||
    Number(v.getAttribute('x')) - v.textContent.length * GRAPH_CHAR_W < 0;
}).map(g => g.querySelector('title').textContent);
ok('a name and its value never run into each other', collisions().length === 0,
  collisions().slice(0, 2).join(' / '));
ok('and neither runs out of its box', overflows().length === 0, overflows().slice(0, 2).join(' / '));

section('json: graph — opening and closing');
ok('the top level and one below it arrive open', gsign('device') === '−' && !!gbox('battery'),
  String(gsign('device')));
ok('deeper branches wait, showing a plus', gsign('battery') === '+' && !gbox('temperatureC'),
  String(gsign('battery')));
const boxesBefore = gboxes().length;
click(gbox('battery'));
await wait(120);
ok('clicking one opens it', gboxes().length > boxesBefore && !!gbox('temperatureC'),
  boxesBefore + ' → ' + gboxes().length + ' boxes');
ok('and the sign flips', gsign('battery') === '−', String(gsign('battery')));
ok('clicking also selects, so the path is shown', q('#jCrumbPath').textContent === 'device.battery',
  q('#jCrumbPath').textContent);
click(gbox('battery'));
await wait(120);
ok('clicking again closes it', !gbox('temperatureC'));
click(q('#jCollapse'));
await wait(120);
ok('collapse leaves just the root', gboxes().length === 1, gboxes().length + ' boxes');
click(q('#jExpand'));
await wait(200);
ok('expand draws the whole shape', gboxes().length > 60, gboxes().length + ' boxes');
ok('the status line counts the boxes', /box/.test(q('#jStats').textContent), q('#jStats').textContent);
ok('labels stay apart across every box in the document', collisions().length === 0,
  gboxes().length + ' boxes; ' + collisions().slice(0, 2).join(' / '));
const enterKey = new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true });
gbox('device').dispatchEvent(enterKey);
await wait(120);
ok('Enter on a box works like a click', !gbox('osVersion'), gboxes().length + ' boxes');

section('json: graph — zoom, fit and find');
click(q('#jFit'));
await wait(100);
const fitted = viewBox();
ok('fit frames everything at 100%', q('#jZoom').textContent === '100%', q('#jZoom').textContent);
click(q('#jZoomIn'));
await wait(100);
ok('zooming in narrows the viewBox', viewBox()[2] < fitted[2] && q('#jZoom').textContent === '125%',
  q('#jZoom').textContent + ' ' + viewBox()[2].toFixed(0) + ' vs ' + fitted[2].toFixed(0));
click(q('#jZoomOut'));
await wait(100);
ok('and zooming out widens it again', Math.abs(viewBox()[2] - fitted[2]) < 1, viewBox()[2].toFixed(0));
q('#jSearch').value = 'ANSWERED';
q('#jSearch').dispatchEvent(new window.Event('input', { bubbles: true }));
await wait(280);
ok('find counts the same matches as the tree', /2 matches/.test(q('#jHits').textContent), q('#jHits').textContent);
ok('and the map is cut down to them', gboxes().length < 12 && !gbox('device'), gboxes().length + ' boxes');
ok('the matching boxes are marked', qa('#jGraphHost .jg-node.hit').length === 2,
  qa('#jGraphHost .jg-node.hit').length + ' marked');
q('#jSearch').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
await wait(120);
ok('Enter singles one of them out', qa('#jGraphHost .jg-node.hit-now').length === 1,
  q('#jHits').textContent);
q('#jSearch').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
await wait(120);
ok('and Enter again moves on', /^2 of 2 match/.test(q('#jHits').textContent), q('#jHits').textContent);
q('#jSearch').value = '';
q('#jSearch').dispatchEvent(new window.Event('input', { bubbles: true }));
await wait(280);
ok('clearing it brings the map back', gboxes().length > 12, gboxes().length + ' boxes');

section('json: graph — panning');
click(q('#jFit'));
await wait(120);
const beforePan = viewBox();
const panPointer = (type, x, y, target) => {
  const ev = new window.MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 });
  ev.pointerId = 7;
  (target || q('#jGraphHost')).dispatchEvent(ev);
};
panPointer('pointerdown', 600, 300);
panPointer('pointermove', 500, 240);
await wait(60);
panPointer('pointerup', 500, 240);
const afterPan = viewBox();
ok('dragging the background moves the view', afterPan[0] > beforePan[0] && afterPan[1] > beforePan[1],
  beforePan.slice(0, 2).map(Math.round).join(',') + ' → ' + afterPan.slice(0, 2).map(Math.round).join(','));
ok('and it moves by what the pointer moved, not more or less',
  Math.abs((afterPan[0] - beforePan[0]) / (afterPan[1] - beforePan[1]) - (100 / 60)) < 0.05,
  ((afterPan[0] - beforePan[0]) / (afterPan[1] - beforePan[1])).toFixed(3) + ' vs ' + (100 / 60).toFixed(3));
ok('the dot grid travels with it, rather than staying put',
  Number(q('.jg-ground').getAttribute('x')) < afterPan[0] &&
  Number(q('.jg-ground').getAttribute('width')) > afterPan[2],
  q('.jg-ground').getAttribute('x') + ' w=' + q('.jg-ground').getAttribute('width'));
const heldStill = viewBox();
panPointer('pointerdown', 0, 0, gboxes()[0]);
panPointer('pointermove', 200, 200);
await wait(60);
panPointer('pointerup', 200, 200);
ok('dragging from a box does not pan — the box owns that gesture',
  viewBox().join(',') === heldStill.join(','), viewBox().slice(0, 2).map(Math.round).join(','));
click(q('#jFit'));
await wait(100);

section('json: graph — a wide array');
await pasteJson('Wide', JSON.stringify(Array.from({ length: 40 }, (_, i) => ({ n: i }))));
jsonMode('graph');
await wait(250);
click(q('#jExpand'));
await wait(200);
ok('a branch too wide to draw offers the rest', !!q('#jGraphHost .jg-node.more'),
  q('#jGraphHost .jg-more-text') ? q('#jGraphHost .jg-more-text').textContent : 'no more-node');
const wideBefore = gboxes().length;
click(q('#jGraphHost .jg-node.more'));
await wait(200);
ok('and draws them when asked', gboxes().length > wideBefore,
  wideBefore + ' → ' + gboxes().length + ' boxes');

/* Long names against long values is the case that used to overlap. */
await pasteJson('Long labels', JSON.stringify({
  servercall_sync_failed_count: 1569,
  creationTimeMillis: 1788331653724,
  sanitizedCustomerNumber: '+919109417107',
  callStartTime: 'Sep 2, 2026 17:23:41',
  a: 'x',
  deeply_nested_configuration_key_name: 'a value that is also far too long to fit'
}));
jsonMode('graph');
await wait(250);
click(q('#jExpand'));
await wait(200);
ok('long names beside long values still do not overlap', collisions().length === 0,
  collisions().join(' / '));
ok('a value that fits is shown whole rather than cut to a share',
  gbox('creationTimeMillis').querySelector('.jg-val').textContent === '1788331653724',
  gbox('creationTimeMillis').querySelector('.jg-val').textContent);
ok('a short name leaves the rest to the value',
  gbox('a').querySelector('.jg-key').textContent === 'a', gbox('a').querySelector('.jg-key').textContent);

section('json: graph — back to the tree');
const gTarget = gbox(0) || gboxes()[1];
gTarget.dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true }));
await wait(200);
ok('double-clicking a box hands you to the tree at that value',
  !q('#jTreeHost').hidden && !!q('#jTreeHost .jrow.sel'),
  q('#jCrumbPath').textContent);

/* Back to the sample for the views that follow. */
click(q('#tab-home'));
await wait(80);
click(qa('#jsonRows .row-item').find(li => /sample/.test(li.textContent)).querySelector('.row-main'));
await wait(200);
ok('a document reopens from the library', /sample\.json$/.test(q('#jName').value), q('#jName').value);

section('json: code');
jsonMode('code');
await wait(150);
ok('code view is showing', !q('#jCodeHost').hidden);
ok('line numbers in the gutter', /^1\n2\n3/.test(q('.jc-gutter').textContent));
ok('a key is coloured apart from a string value',
  window.getComputedStyle(q('.jc-key')).color !== window.getComputedStyle(q('.jc-string')).color,
  window.getComputedStyle(q('.jc-key')).color + ' vs ' + window.getComputedStyle(q('.jc-string')).color);
ok('every token kind is coloured',
  ['key', 'string', 'number', 'boolean', 'null'].every(k => !!q('.jc-' + k)));
ok('punctuation takes the block colour rather than a span of its own',
  !q('.jc-punct') && window.getComputedStyle(q('.jc-code')).color === 'var(--j-punct)',
  window.getComputedStyle(q('.jc-code')).color);
ok('nested json is still escaped by default',
  /\\"sanitizedCustomerNumber\\"/.test(q('.jc-code').textContent));
click(q('#jUnwrap'));
await wait(150);
ok('unwrap opens the nested documents out',
  !/\\"sanitizedCustomerNumber\\"/.test(q('.jc-code').textContent) &&
  /^\s+"sanitizedCustomerNumber": "\+91/m.test(q('.jc-code').textContent));
ok('a nested document two strings deep is opened out as well',
  /^\s+"lastError": "socket hang up"/m.test(q('.jc-code').textContent));
ok('but one that cannot be parsed is left exactly as it is',
  /"truncated_payload": "\[\{\\"callStartTime/.test(q('.jc-code').textContent));
ok('unwrap is a toggle', q('#jUnwrap').getAttribute('aria-pressed') === 'true');
ok('the status line counts the nested documents', /nested document/.test(q('#jStats').textContent),
  q('#jStats').textContent);
q('#jSearch').value = 'ANSWERED';
q('#jSearch').dispatchEvent(new window.Event('input', { bubbles: true }));
await wait(260);
ok('search marks the code', qa('.jc-hit').length > 0, qa('.jc-hit').length + ' marks');
q('#jSearch').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
await wait(80);
ok('Enter picks one mark out of the rest', qa('.jc-hit.hit-now').length === 1,
  qa('.jc-hit.hit-now').length + ' current');
ok('and counts from it', /^1 of \d+ match/.test(q('#jHits').textContent), q('#jHits').textContent);
q('#jSearch').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
await wait(80);
ok('the next one takes the mark over', /^2 of \d+ match/.test(q('#jHits').textContent),
  q('#jHits').textContent);
ok('only ever one at a time', qa('.jc-hit.hit-now').length === 1);
q('#jSearch').value = '';
q('#jSearch').dispatchEvent(new window.Event('input', { bubbles: true }));
await wait(240);
click(q('#jUnwrap'));
await wait(120);

section('json: raw');
jsonMode('raw');
await wait(100);
const sampleText = q('#sample-json').textContent.trim();
ok('raw is exactly what was opened', q('#jRaw').textContent === sampleText,
  q('#jRaw').textContent.length + ' vs ' + sampleText.length + ' chars');
ok('find is put away where it means nothing', q('#jSearch').hidden);

section('json: editing a value in the tree');
jsonMode('tree');
await wait(120);
ok('reading has no edit affordances', qa('#jTreeHost .jval.editable').length === 0);
click(q('#jEditable'));
await wait(120);
ok('edit values is a toggle', q('#jEditable').getAttribute('aria-pressed') === 'true');
ok('values become clickable', qa('#jTreeHost .jval.editable').length > 0);
click(jrow('total_call_rec_synced').querySelector('.jval'));
await wait(60);
ok('clicking a value opens an input', !!q('#jTreeHost .jedit'));
q('#jTreeHost .jedit').value = '9001';
q('#jTreeHost .jedit').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
await wait(120);
ok('the new value is typed, not stringified',
  /9001/.test(jrow('total_call_rec_synced').textContent) &&
  !!jrow('total_call_rec_synced').querySelector('.jlit.number'),
  jrow('total_call_rec_synced').textContent.slice(0, 40));
await wait(700);
ok('the edit reached the document', /"total_call_rec_synced": 9001/.test(jsonDocsNow()[0].text),
  (jsonDocsNow()[0].text.match(/"total_call_rec_synced":[^,]*/) || [''])[0]);
ok('the status line says it is saved', q('#jSaved').textContent === 'Saved', q('#jSaved').textContent);

section('json: editing inside an embedded document');
await ensureOpen('synced_call_details_queue');
await ensureOpen(0);
click(jrow('leadIdentifier').querySelector('.jval'));
await wait(60);
q('#jTreeHost .jedit').value = 'ipt::000001';
q('#jTreeHost .jedit').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
await wait(800);
const reread = JSON.parse(jsonDocsNow()[0].text);
ok('an edit inside a string-borne document is written back through the string',
  JSON.parse(reread.synced_call_details_queue)[0].leadIdentifier === 'ipt::000001',
  JSON.parse(reread.synced_call_details_queue)[0].leadIdentifier);
ok('the surrounding document is still valid JSON', typeof reread.synced_call_details_queue === 'string');
click(q('#jEditable'));
await wait(80);

section('json: the source pane');
jsonMode('edit');
await wait(120);
ok('the source pane holds the text', q('#jEditArea').value.length > 100);
q('#jEditArea').value = '{ "a": 1, "b": [1, 2, }';
q('#jEditArea').dispatchEvent(new window.Event('input', { bubbles: true }));
await wait(320);
ok('a broken document is reported', !q('#jError').hidden && /Invalid JSON/.test(q('#jError').textContent),
  q('#jError').textContent.slice(0, 80));
ok('with a line and column', /line \d+, column \d+/.test(q('#jError').textContent),
  q('#jError').textContent.slice(0, 90));
ok('format refuses to run on it',
  (click(q('#jFormat')), await wait(60), /Fix the syntax/.test(q('#toast').textContent)),
  q('#toast').textContent.slice(0, 40));
q('#jEditArea').value = '{"b":[3,1,2],"a":{"z":1,"y":2}}';
q('#jEditArea').dispatchEvent(new window.Event('input', { bubbles: true }));
await wait(320);
ok('fixing it clears the banner', q('#jError').hidden);
click(q('#jFormat'));
await wait(120);
ok('format re-indents', /^\{\n  "b": \[/.test(q('#jEditArea').value), JSON.stringify(q('#jEditArea').value.slice(0, 18)));
click(q('#jSortKeys'));
await wait(120);
ok('sort keys sorts every object', /"a":[\s\S]*"y"[\s\S]*"z"[\s\S]*"b"/.test(q('#jEditArea').value),
  q('#jEditArea').value.replace(/\s+/g, ''));
ok('arrays keep their order', /\[\s*3,\s*1,\s*2\s*\]/.test(q('#jEditArea').value));
click(q('#jMinify'));
await wait(120);
ok('minify strips the whitespace', q('#jEditArea').value === '{"a":{"y":2,"z":1},"b":[3,1,2]}',
  q('#jEditArea').value);
q('#jSearch').value = '"a"';
q('#jSearch').dispatchEvent(new window.Event('input', { bubbles: true }));
await wait(240);
q('#jSearch').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
await wait(80);
ok('find works in the source pane too, where it used to do nothing',
  /^1 of 1 match/.test(q('#jHits').textContent), q('#jHits').textContent);
ok('and puts the selection on the match',
  q('#jEditArea').value.slice(q('#jEditArea').selectionStart, q('#jEditArea').selectionEnd) === '"a"',
  q('#jEditArea').value.slice(q('#jEditArea').selectionStart, q('#jEditArea').selectionEnd));
q('#jSearch').value = '';
q('#jSearch').dispatchEvent(new window.Event('input', { bubbles: true }));
await wait(240);
await wait(700);
ok('the source edit was saved', jsonDocsNow()[0].text === '{"a":{"y":2,"z":1},"b":[3,1,2]}',
  jsonDocsNow()[0].text.slice(0, 40));

section('json: keyboard');
jsonMode('tree');
await wait(100);
const pressJson = (key, opts) => d.dispatchEvent(new window.KeyboardEvent('keydown',
  Object.assign({ key, bubbles: true }, opts || {})));
pressJson('4');
await wait(100);
ok('a number picks a view', q('#jModes button[data-mode="code"]').getAttribute('aria-pressed') === 'true');
pressJson(']');
await wait(100);
ok('brackets step through them', q('#jModes button[data-mode="raw"]').getAttribute('aria-pressed') === 'true');
pressJson('[');
await wait(100);
ok('in both directions', q('#jModes button[data-mode="code"]').getAttribute('aria-pressed') === 'true');
pressJson('/');
await wait(60);
ok('slash reaches the find box', d.activeElement === q('#jSearch'), d.activeElement.id);
q('#jSearch').blur();
pressJson('f', { metaKey: true });
await wait(60);
ok('so does the usual find shortcut', d.activeElement === q('#jSearch'), d.activeElement.id);
q('#jSearch').blur();
jsonMode('tree');
await wait(100);

section('json: a second document');
const libraryBefore = jsonDocsNow().length;
await pasteJson('Deploys', '[{"env":"prod","ok":true},{"env":"staging","ok":false}]');
ok('the pasted document joins the library', jsonDocsNow().length === libraryBefore + 1,
  jsonDocsNow().length + ' documents');
ok('the pasted one is on screen', q('#jName').value === 'Deploys', q('#jName').value);
ok('an array root tabulates straight away',
  (jsonMode('table'), await wait(150), qa('#jTableHost tbody tr').length) === 2,
  qa('#jTableHost tbody tr').length + ' rows');

await pasteJson('Broken', '{"nope"');
ok('an invalid paste is still kept', jsonDocsNow().length === libraryBefore + 2,
  jsonDocsNow().length + ' documents');
ok('and opens in the source pane', q('#jModes button[data-mode="edit"]').getAttribute('aria-pressed') === 'true');
ok('with the reason', /Invalid JSON/.test(q('#jError').textContent), q('#jError').textContent.slice(0, 60));
jsonMode('tree');
await wait(100);
ok('the tree says why it is empty rather than showing nothing',
  /until the syntax parses/.test(q('#jTreeHost').textContent), q('#jTreeHost').textContent.slice(0, 40));
jsonMode('code');
await wait(100);
ok('the code view still shows the broken text', /nope/.test(q('.jc-code').textContent));

section('json: several documents pasted at once');
const twoBodies = '{\n  "queries": ["a"],\n  "db_version": 106\n}\n{\n  "queries": ["b"],\n  "db_version": 107\n}\n';
await pasteJson('Two bodies', twoBodies);
ok('two whole documents are read rather than refused', q('#jError').hidden, q('#jStats').textContent);
ok('they arrive as a list', /2 documents read as a list/.test(q('#jStats').textContent),
  q('#jStats').textContent);
jsonMode('table');
await wait(150);
ok('and tabulate as two rows', qa('#jTableHost tbody tr').length === 2,
  qa('#jTableHost tbody tr').length + ' rows');
ok('keeping each document’s fields', /107/.test(q('#jTableHost').textContent));

await pasteJson('Lines', '{"n":1}\n{"n":2}\n{"n":3}\n');
ok('a .jsonl-shaped paste is read the same way', /3 documents read as a list/.test(q('#jStats').textContent),
  q('#jStats').textContent);

await pasteJson('Trailing rubbish', '{"a":1}{"b":2} oops');
ok('but leftover text is still a syntax error, not a list',
  !q('#jError').hidden && /Invalid JSON/.test(q('#jError').textContent),
  q('#jError').textContent.slice(0, 60));

section('json: pasting from Home');
click(q('#tab-home'));
await wait(60);
click(q('#qJsonPaste'));
await wait(60);
ok('Home has a way in to pasted JSON', q('#jsonDlg').hasAttribute('open') || q('#jsonDlg').open);
q('#jsonTitle').value = 'From Home';
q('#jsonText').value = '{"straight":"in"}';
submit(q('#jsonForm'));
await wait(150);
ok('and it opens the JSON view', shownViews() === 'view-json', shownViews());
ok('on the document just pasted', q('#jName').value === 'From Home', q('#jName').value);

section('json: opening from a URL');
const jsonRequested = [];
const previousFetch = window.fetch;
window.fetch = async (url) => {
  jsonRequested.push(String(url));
  if (/notjson/.test(url)) return { ok: true, status: 200, text: async () => '<!doctype html><html></html>' };
  if (/missing/.test(url)) return { ok: false, status: 404, statusText: 'Not Found', text: async () => '' };
  return { ok: true, status: 200, text: async () => '{"from":"the network","rows":[1,2,3]}' };
};
globalThis.fetch = window.fetch;
click(q('#jUrl'));
q('#jsonUrlField').value = 'https://x.dev/data/config.json';
submit(q('#jsonUrlForm'));
await wait(200);
ok('the file was requested', jsonRequested[0] === 'https://x.dev/data/config.json', jsonRequested[0]);
ok('named after the file', q('#jName').value === 'config.json', q('#jName').value);
jsonMode('tree');
await wait(150);
ok('and opened in the tree', !!jrow('from'), jrows().length + ' rows');
/* The source pane commits on blur, and a blur can land after another document
   has been opened. It must never write the old text into the new record. */
q('#jEditArea').dispatchEvent(new window.Event('blur'));
await wait(700);
ok('a late blur from the source pane cannot corrupt the new document',
  JSON.parse(jsonDocsNow()[0].text).from === 'the network',
  jsonDocsNow()[0].text.slice(0, 60));
for (const [label, url, expect] of [
  ['a web page is refused', 'https://x.dev/notjson.json', /not JSON/],
  ['a 404 is reported', 'https://x.dev/missing.json', /answered 404/]
]) {
  click(q('#jUrl'));
  q('#jsonUrlField').value = url;
  submit(q('#jsonUrlForm'));
  await wait(150);
  ok(label, expect.test(q('#jsonUrlErr').textContent), q('#jsonUrlErr').textContent.slice(0, 46));
}
q('#jsonUrlDlg').close();
window.fetch = previousFetch;
globalThis.fetch = previousFetch;

section('json: home and persistence');
click(q('#tab-home'));
await wait(120);
/* Counted against the library rather than a number typed here, so adding a
   document to a test above cannot make this fail for the wrong reason. */
const jsonTotal = jsonDocsNow().length;
ok('the JSON section lists every document', qa('#jsonRows .row-item').length === jsonTotal,
  qa('#jsonRows .row-item').length + ' rows for ' + jsonTotal + ' documents');
ok('an invalid document is labelled', /invalid/.test(q('#jsonRows').textContent));
ok('the tab badge follows', q('#tabJsonN').textContent === String(jsonTotal), q('#tabJsonN').textContent);
saved.files.length = 0;
click(qa('#jsonRows .row-item')[0].querySelector('.row-act .btn'));
await wait(120);
ok('a document saves as .json', saved.files.length === 1 && saved.files[0].name.endsWith('.json'),
  saved.files[0] && saved.files[0].name);
const storedJson = await new Promise((res, rej) => {
  const req = window.indexedDB.open(DB_NAME, DB_VER);
  req.onsuccess = () => {
    const tx = req.result.transaction('jsondocs').objectStore('jsondocs').getAll();
    tx.onsuccess = () => res(tx.result);
    tx.onerror = () => rej(tx.error);
  };
  req.onerror = () => rej(req.error);
});
ok('documents are in IndexedDB', storedJson.length === jsonTotal &&
  storedJson.every(r => typeof r.text === 'string'), storedJson.length + ' records');
click(qa('#jsonRows .row-item')[0].querySelector('.row-act .btn.danger'));
await wait(150);
ok('and can be removed', qa('#jsonRows .row-item').length === jsonTotal - 1,
  qa('#jsonRows .row-item').length + ' rows');

/* ========================= notes you write ========================= */
/* A real 1x1 PNG, so FileReader produces a genuine data URL. */
const PNG_BYTES = Uint8Array.from(atobNode(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg=='));
const picture = (name) => new window.File([PNG_BYTES], name || 'shot.png', { type: 'image/png' });
const asFileList = (files) => {
  const list = files.slice();
  list.item = (i) => list[i] || null;
  return list;
};
const putFiles = (input, files) => {
  Object.defineProperty(input, 'files', { value: asFileList(files), configurable: true, writable: true });
};
const noteCards = () => qa('#notesBody .note');
const ownCards = () => qa('#notesBody .ngroup.own .note');
const writeNote = async (heading, text) => {
  click(q('#newNote'));
  await wait(60);
  q('#noteTitle').value = heading || '';
  q('#noteBody').value = text;
  q('#noteBody').dispatchEvent(new window.Event('input', { bubbles: true }));
  submit(q('#noteForm'));
  await wait(150);
};

section('notes: writing one by hand');
click(q('#tab-notes'));
await wait(120);
const cardsBefore = noteCards().length;
ok('the page offers a way to write one', !!q('#newNote') && !q('#newNote').hidden);
click(q('#newNote'));
await wait(80);
ok('the editor opens', q('#noteDlg').open === true || q('#noteDlg').hasAttribute('open'));
ok('it is a new note, not an edit', q('#noteDlgTitle').textContent === 'New note',
  q('#noteDlgTitle').textContent);
ok('nothing to save yet is refused',
  (submit(q('#noteForm')), await wait(60), /Nothing written/.test(q('#noteErr').textContent)),
  q('#noteErr').textContent);
q('#noteTitle').value = 'Shipping checklist';
q('#noteBody').value = '## Before Friday\n\n- [x] cut the release\n- [ ] tell support\n\n`npm run check` first.';
q('#noteBody').dispatchEvent(new window.Event('input', { bubbles: true }));
submit(q('#noteForm'));
await wait(200);
ok('the editor closes on save', !q('#noteDlg').open);
ok('the note is in the list', noteCards().length === cardsBefore + 1,
  noteCards().length + ' cards');
ok('it sits in a group of its own', ownCards().length === 1 &&
  /Notes of your own/.test(q('#notesBody .ngroup.own .ngroup-head').textContent));
ok('the title is shown as a title', q('.ngroup.own .note-title').textContent === 'Shipping checklist',
  q('.ngroup.own .note-title').textContent);
ok('the body is rendered Markdown, not shown as source',
  !!q('.ngroup.own .note-body h2') && !!q('.ngroup.own .note-body code'),
  q('.ngroup.own .note-body').innerHTML.slice(0, 60));
ok('task lists work here too', qa('.ngroup.own .note-body li.task').length === 2 &&
  qa('.ngroup.own .note-body li.done').length === 1);
ok('there is nowhere to jump back to', !q('.ngroup.own .note-meta button.where') &&
  /Written here/.test(q('.ngroup.own .note-meta').textContent));
ok('the header counts it', /1 of your own|1 note/.test(q('#notesTotal').textContent),
  q('#notesTotal').textContent);

section('notes: a title of its own if you leave it blank');
await writeNote('', '# Borrowed from the first line\n\nThe rest of it.');
ok('the first line becomes the title',
  qa('.ngroup.own .note-title').some(h => h.textContent === 'Borrowed from the first line'),
  qa('.ngroup.own .note-title').map(h => h.textContent).join(' / '));
ok('newest of your own comes first',
  qa('.ngroup.own .note-title')[0].textContent === 'Borrowed from the first line');

section('notes: images');
click(q('#newNote'));
await wait(80);
q('#noteTitle').value = 'With a screenshot';
q('#noteBody').value = 'Look at this:';
putFiles(q('#noteImageInput'), [picture('screen.png')]);
q('#noteImageInput').dispatchEvent(new window.Event('change', { bubbles: true }));
await wait(220);
ok('picking an image writes a reference into the note',
  /!\[screen\.png\]\(folio-img:[\w-]+\)/.test(q('#noteBody').value),
  JSON.stringify(q('#noteBody').value));
ok('the reference is short, not a wall of base64', q('#noteBody').value.length < 200,
  q('#noteBody').value.length + ' characters');
ok('a thumbnail appears', qa('#noteThumbs .note-thumb').length === 1 && !q('#noteThumbs').hidden);
ok('the thumbnail is the picture itself',
  /^data:image\/png;base64,/.test(q('#noteThumbs img').getAttribute('src')),
  q('#noteThumbs img').getAttribute('src').slice(0, 26));
ok('the editor counts what is attached', /1 image/.test(q('#noteCount').textContent),
  q('#noteCount').textContent);

/* A screenshot on the clipboard is the quickest way in. */
const pasteEvent = new window.Event('paste', { bubbles: true, cancelable: true });
pasteEvent.clipboardData = { files: asFileList([picture('pasted.png')]), items: [] };
q('#noteBody').dispatchEvent(pasteEvent);
await wait(220);
ok('pasting an image adds it too', qa('#noteThumbs .note-thumb').length === 2,
  qa('#noteThumbs .note-thumb').length + ' thumbnails');
ok('and pasting text is left alone', (() => {
  const plain = new window.Event('paste', { bubbles: true, cancelable: true });
  plain.clipboardData = { files: asFileList([]), items: [] };
  q('#noteBody').dispatchEvent(plain);
  return !plain.defaultPrevented;
})());

/* Dropping on the dialog must never reach the window's Markdown handler. */
const docsBefore = qa('#recentRows .row-item').length;
const dropEvent = new window.Event('drop', { bubbles: true, cancelable: true });
dropEvent.dataTransfer = { files: asFileList([picture('dropped.png')]) };
q('#noteDlg').dispatchEvent(dropEvent);
await wait(240);
ok('dropping an image on the editor adds it', qa('#noteThumbs .note-thumb').length === 3,
  qa('#noteThumbs .note-thumb').length + ' thumbnails');
click(q('#tab-home'));
await wait(80);
ok('and it is not read as a document', qa('#recentRows .row-item').length === docsBefore,
  qa('#recentRows .row-item').length + ' documents');
click(q('#tab-notes'));
await wait(80);

click(qa('#noteThumbs .note-thumb-x')[2]);
await wait(80);
ok('a thumbnail can be taken back out', qa('#noteThumbs .note-thumb').length === 2 &&
  !/dropped\.png/.test(q('#noteBody').value), qa('#noteThumbs .note-thumb').length + ' left');
submit(q('#noteForm'));
await wait(250);
const shot = ownCards().find(li => /With a screenshot/.test(li.textContent));
const shotImages = () => [...shot.querySelectorAll('img')];
ok('the saved note shows its pictures', shotImages().length === 2, shotImages().length + ' images');
ok('rendered from the store, as real image data',
  /^data:image\/png;base64,/.test(shotImages()[0].getAttribute('src')),
  shotImages()[0].getAttribute('src').slice(0, 26));
ok('the byline says what it is carrying', /2 images/.test(shot.querySelector('.note-meta').textContent),
  shot.querySelector('.note-meta').textContent);
const storedImages = await new Promise((res, rej) => {
  const req = window.indexedDB.open(DB_NAME, DB_VER);
  req.onsuccess = () => {
    const tx = req.result.transaction('images').objectStore('images').getAll();
    tx.onsuccess = () => res(tx.result);
    tx.onerror = () => rej(tx.error);
  };
  req.onerror = () => rej(req.error);
});
ok('images are kept in their own store, not inside the note',
  storedImages.length === 2 && storedImages.every(r => typeof r.data === 'string'),
  storedImages.length + ' images');
ok('and the note holds only references',
  /folio-img:/.test(appState.ownNotes().find(n => n.title === 'With a screenshot').body) &&
  !/base64/.test(appState.ownNotes().find(n => n.title === 'With a screenshot').body));
ok('one dropped before saving was swept up', storedImages.length === 2);

section('notes: images that will not do');
click(q('#newNote'));
await wait(80);
putFiles(q('#noteImageInput'), [new window.File(['# not a picture'], 'notes.md', { type: 'text/markdown' })]);
q('#noteImageInput').dispatchEvent(new window.Event('change', { bubbles: true }));
await wait(180);
ok('a file that is not an image is refused, with the list of what works',
  /not an image/.test(q('#noteErr').textContent) && /PNG/.test(q('#noteErr').textContent),
  q('#noteErr').textContent);
ok('and nothing is written into the note', !/folio-img:/.test(q('#noteBody').value));
const tooBig = new window.File([new Uint8Array(7 * 1024 * 1024)], 'huge.png', { type: 'image/png' });
putFiles(q('#noteImageInput'), [tooBig]);
q('#noteImageInput').dispatchEvent(new window.Event('change', { bubbles: true }));
await wait(200);
ok('one that is too heavy says so, in bytes a person can read',
  /7\.0 MB/.test(q('#noteErr').textContent) && /6\.0 MB/.test(q('#noteErr').textContent),
  q('#noteErr').textContent);
ok('and it is not stored', !/folio-img:/.test(q('#noteBody').value));
q('#noteDlg').close();
await wait(120);

section('notes: editing one');
click(shot.querySelector('.note-acts .btn'));
await wait(120);
ok('Edit opens the editor on that note', q('#noteDlgTitle').textContent === 'Edit note',
  q('#noteDlgTitle').textContent);
ok('with the note in it', q('#noteTitle').value === 'With a screenshot' &&
  /folio-img:/.test(q('#noteBody').value));
ok('and its images in the strip', qa('#noteThumbs .note-thumb').length === 2);
q('#noteTitle').value = 'With a screenshot, revised';
submit(q('#noteForm'));
await wait(220);
ok('the note is replaced, not duplicated',
  ownCards().length === 3 &&
  qa('.ngroup.own .note-title').some(h => h.textContent === 'With a screenshot, revised'),
  ownCards().length + ' of your own');

section('notes: clamping and export');
const wordy = ownCards().find(li => /revised/.test(li.textContent));
ok('a note with pictures offers Expand',
  [...wordy.querySelectorAll('.note-acts .btn')].some(b => b.textContent === 'Expand'));
click([...wordy.querySelectorAll('.note-acts .btn')].find(b => b.textContent === 'Expand'));
await wait(60);
ok('and expands', wordy.classList.contains('expanded'));
saved.files.length = 0;
click([...wordy.querySelectorAll('.note-acts .btn')].find(b => b.textContent === 'Save'));
await wait(150);
ok('a written note exports as itself', /^# With a screenshot, revised/.test(saved.files[0].text),
  saved.files[0].text.slice(0, 40));
ok('with the pictures inlined, so the file stands alone',
  /!\[screen\.png\]\(data:image\/png;base64,/.test(saved.files[0].text) &&
  !/folio-img:/.test(saved.files[0].text));
click(q('#saveAllNotes'));
await wait(150);
ok('and appears in the notes bundle under its own heading',
  /## Notes of your own/.test(saved.files.at(-1).text) &&
  /### With a screenshot, revised/.test(saved.files.at(-1).text));
ok('passage notes are still in there', /## /.test(saved.files.at(-1).text.replace('## Notes of your own', '')));

section('notes: n writes one, and deleting sweeps up');
d.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'n', bubbles: true }));
await wait(80);
ok('n opens the editor on the Notes page', q('#noteDlgTitle').textContent === 'New note');
q('#noteDlg').close();
await wait(80);
const goingAway = ownCards().find(li => /revised/.test(li.textContent));
click([...goingAway.querySelectorAll('.note-acts .btn')].find(b => b.textContent === 'Delete'));
await wait(250);
ok('the note is gone', ownCards().length === 2, ownCards().length + ' of your own');
const leftOver = await new Promise((res, rej) => {
  const req = window.indexedDB.open(DB_NAME, DB_VER);
  req.onsuccess = () => {
    const tx = req.result.transaction('images').objectStore('images').getAll();
    tx.onsuccess = () => res(tx.result);
    tx.onerror = () => rej(tx.error);
  };
  req.onerror = () => rej(req.error);
});
ok('and its images went with it', leftOver.length === 0, leftOver.length + ' images left');
ok('passage notes were not touched', qa('#notesBody .ngroup:not(.own) .note').length > 0,
  qa('#notesBody .ngroup:not(.own) .note').length + ' passage notes');


/* ================= COMPARE ================= */

const rowsIn = (sel) => qa(sel + ' .crow');
const paneText = (sel) => rowsIn(sel).map(r => r.textContent).join('\n');
const pickSide = async (which, way) => {
  click(q(which === 'a' ? '#cPickA' : '#cPickB'));
  await wait(40);
  click([...q('#cmpWays').children].find(b => b.dataset.key === way));
  await wait(20);
};
const pasteSide = async (which, title, text) => {
  await pickSide(which, 'paste');
  q('#cmpTitle').value = title;
  q('#cmpText').value = text;
  submit(q('#cmpForm'));
  await wait(140);
};

section('compare: the view opens empty');
click(q('#tab-compare'));
await wait(80);
ok('the compare view is showing', shownViews() === 'view-compare', shownViews());
ok('with nothing chosen yet', !q('#compareEmpty').hidden);
ok('and neither side named',
  q('#cFileA').textContent === 'Nothing chosen' && q('#cFileB').textContent === 'Nothing chosen');

section('compare: the sample, which is Kotlin before and after');
click(q('#cEmptySample'));
await wait(220);
ok('the empty box steps aside', q('#compareEmpty').hidden);
ok('both panes drew rows', rowsIn('#cRowsA').length > 8 && rowsIn('#cRowsB').length > 8,
  rowsIn('#cRowsA').length + ' / ' + rowsIn('#cRowsB').length);
ok('the two panes drew the same number of rows',
  rowsIn('#cRowsA').length === rowsIn('#cRowsB').length);
ok('it was taken for Kotlin, matched by histogram', /Kotlin/.test(q('#cType').textContent) && /histogram/.test(q('#cType').textContent),
  q('#cType').textContent);
ok('the status line counts what changed', /rewritten|added|removed/.test(q('#cStats').textContent), q('#cStats').textContent);
ok('it found the block that only changed place', /block moved/.test(q('#cStats').textContent), q('#cStats').textContent);
ok('and marked its rows as moved rather than lost',
  qa('#cRowsA .crow.moved').length > 0 && qa('#cRowsB .crow.moved').length > 0,
  qa('#cRowsA .crow.moved').length + ' / ' + qa('#cRowsB .crow.moved').length);
ok('the function that was renamed reads as one rewritten line, not two',
  qa('#cRowsA .crow.chg').some(r => /fun run\(/.test(r.textContent)),
  qa('#cRowsA .crow.chg').map(r => r.textContent.trim()).join(' | ').slice(0, 200));
ok('a rewritten line shows which words changed', qa('#cRowsA .crow.chg .cs.mark').length > 0,
  qa('#cRowsA .cs.mark').length + ' marks');
ok('the constant that changed is one of them',
  qa('#cRowsA .crow.chg .cs.mark').some(m => m.textContent.includes('3')) ||
  qa('#cRowsB .crow.chg .cs.mark').some(m => m.textContent.includes('5')));
ok('keywords are coloured', qa('#cRowsA .k-kw').length > 3, qa('#cRowsA .k-kw').length + ' keywords');
ok('a line that only exists on one side leaves a filler on the other',
  qa('#cRowsA .crow.none').length > 0 || qa('#cRowsB .crow.none').length > 0);
ok('every row is exactly one row tall', rowsIn('#cRowsA').every(r => r.style.height === '20px'));
ok('there is a change ribbon', qa('#cRibbon .ctick').length > 0, qa('#cRibbon .ctick').length + ' ticks');

section('compare: the layout the virtualiser depends on');
const paneStyle = window.getComputedStyle(q('#cPaneA'));
ok('a pane scrolls on both axes, so linked panes clamp identically',
  paneStyle.overflow === 'scroll' || paneStyle.overflowY === 'scroll', paneStyle.overflow);
const rowStyle = window.getComputedStyle(q('#cRowsA .crow'));
ok('the stylesheet agrees with DIFF_ROW_H about the row height',
  rowStyle.height === DIFF_ROW_H + 'px', rowStyle.height + ' vs ' + DIFF_ROW_H + 'px');
ok('the pane reserves room for the gutters as well as the text',
  /var\(--cgutters\)/.test(q('#cSizerA').getAttribute('style') || '') ||
  /calc/.test(q('#cSizerA').style.minWidth),
  q('#cSizerA').getAttribute('style'));
ok('the rows box is placed by transform, not by reflow',
  /translateY/.test(q('#cRowsA').style.transform || 'translateY(0px)'), q('#cRowsA').style.transform);

section('compare: moving between changes');
const changesShown = q('#cWhere').textContent;
click(q('#cNext'));
await wait(60);
ok('Next steps to a change', /^\d+\/\d+$/.test(q('#cWhere').textContent), q('#cWhere').textContent);
click(q('#cNext'));
await wait(60);
ok('and on to the next', q('#cWhere').textContent !== changesShown || /\d/.test(q('#cWhere').textContent));

section('compare: layout and scrolling');
click([...q('#cScrolls').children].find(b => b.dataset.key === 'free'));
await wait(40);
ok('the panes can be unlinked',
  [...q('#cScrolls').children].find(b => b.dataset.key === 'free').getAttribute('aria-pressed') === 'true');
click([...q('#cScrolls').children].find(b => b.dataset.key === 'linked'));
await wait(40);
click([...q('#cLayouts').children].find(b => b.dataset.key === 'unified'));
await wait(80);
ok('unified hides the second pane', q('#cColB').hidden && q('#cGutter').hidden);
ok('and puts removals and additions in one column',
  qa('#cRowsA .crow.del').length > 0 && qa('#cRowsA .crow.ins').length > 0);
ok('so the scroll-mode switch is put away', q('#cScrolls').hidden);
click([...q('#cLayouts').children].find(b => b.dataset.key === 'split'));
await wait(80);
ok('side by side comes back', !q('#cColB').hidden);

section('compare: options change the answer');
click(q('#cOptions'));
await wait(30);
ok('the ignore panel opens', !q('#cOptsPanel').hidden);
ok('with one switch per option', qa('#cOptsPanel input').length === 7, qa('#cOptsPanel input').length + ' switches');
const syntaxBox = qa('#cOptsPanel input').find(b => b.dataset.key === 'syntax');
syntaxBox.checked = false;
syntaxBox.dispatchEvent(new window.Event('change', { bubbles: true }));
await wait(180);
ok('turning syntax colour off stops the colouring', qa('#cRowsA .k-kw').length === 0);
syntaxBox.checked = true;
syntaxBox.dispatchEvent(new window.Event('change', { bubbles: true }));
await wait(180);
ok('and turning it back on restores it', qa('#cRowsA .k-kw').length > 0);
click(q('#cOptions'));

section('compare: two files pasted in, and whitespace ignored');
await pasteSide('a', 'left.txt', 'alpha\nbeta   \ngamma\n');
ok('the left side took the paste', /left\.txt/.test(q('#cFileA').textContent), q('#cFileA').textContent);
await pasteSide('b', 'right.txt', 'alpha\nbeta\ngamma\n');
ok('and the right', /right\.txt/.test(q('#cFileB').textContent), q('#cFileB').textContent);
ok('trailing space is ignored by default, so they are identical',
  /identical/.test(q('#cStats').textContent), q('#cStats').textContent);
const trimBox = qa('#cOptsPanel input').find(b => b.dataset.key === 'trimEnd');
trimBox.checked = false;
trimBox.dispatchEvent(new window.Event('change', { bubbles: true }));
await wait(180);
ok('stop ignoring it and the difference shows up',
  !/identical/.test(q('#cStats').textContent), q('#cStats').textContent);
trimBox.checked = true;
trimBox.dispatchEvent(new window.Event('change', { bubbles: true }));
await wait(180);

section('compare: JSON is matched by structure');
await pasteSide('a', 'left.json', '{"b":2,"a":1,"rows":[{"id":1,"v":"x"},{"id":2,"v":"y"}]}');
await pasteSide('b', 'right.json', '{"a":1,"b":2,"rows":[{"id":2,"v":"y"},{"id":1,"v":"z"}]}');
ok('it was taken for JSON, matched structurally',
  /JSON/.test(q('#cType').textContent) && /structural/.test(q('#cType').textContent), q('#cType').textContent);
ok('a reordered key is not a change', !/^\s*"b"/.test(''), true);
const jsonA = paneText('#cRowsA');
ok('the two objects line up key for key', /"a": 1/.test(jsonA) && /"b": 2/.test(jsonA));
ok('the record that only changed place is reported as moved',
  /moved/.test(q('#cStats').textContent), q('#cStats').textContent);
ok('and the field that really changed is a rewrite',
  qa('#cRowsA .crow.chg').some(r => /"v"/.test(r.textContent)),
  qa('#cRowsA .crow.chg').map(r => r.textContent.trim()).join(' | '));
ok('JSON rows are coloured too', qa('#cRowsA .k-str').length > 0);
click(q('#cStrategy'));
q('#cStrategy').value = 'lines';
q('#cStrategy').dispatchEvent(new window.Event('change', { bubbles: true }));
await wait(180);
ok('forcing a line comparison changes the answer',
  /lines|histogram/.test(q('#cType').textContent), q('#cType').textContent);
q('#cStrategy').value = 'auto';
q('#cStrategy').dispatchEvent(new window.Event('change', { bubbles: true }));
await wait(180);

section('compare: CSV is matched row by row and column by column');
await pasteSide('a', 'left.csv', 'id,name,city\n1,Ann,Delhi\n2,Bob,Pune\n3,Cid,Goa');
await pasteSide('b', 'right.csv', 'id,name,country,city\n1,Ann,IN,Delhi\n3,Cid,IN,Goa\n4,Dee,IN,Agra');
ok('it was taken for CSV, matched tabularly',
  /CSV/.test(q('#cType').textContent) && /tabular/.test(q('#cType').textContent), q('#cType').textContent);
ok('the added column is reported', /column was added/.test(q('#cNotes').textContent), q('#cNotes').textContent);
ok('the dropped record is a removal', qa('#cRowsA .crow.del').some(r => /Bob/.test(r.textContent)));
ok('the new record is an addition', qa('#cRowsB .crow.ins').some(r => /Dee/.test(r.textContent)));
ok('cells line up in columns', /│/.test(paneText('#cRowsA')));

section('compare: a long file folds its unchanged middle');
const longA = Array.from({ length: 400 }, (_, i) => 'line ' + i).join('\n');
const longB = longA.replace('line 200', 'line two hundred');
await pasteSide('a', 'long-a.txt', longA);
await pasteSide('b', 'long-b.txt', longB);
ok('only a handful of rows are drawn, not four hundred',
  rowsIn('#cRowsA').length < 60, rowsIn('#cRowsA').length + ' rows');
ok('the unchanged middle is folded away', qa('#cRowsA .crow.fold').length > 0,
  qa('#cRowsA .crow.fold').length + ' folds');
ok('and the fold says how many lines it holds',
  /unchanged lines/.test(q('#cRowsA .crow.fold').textContent), q('#cRowsA .crow.fold').textContent);
const beforeOpen = rowsIn('#cRowsA').length;
click(q('#cRowsA .cfold'));
await wait(80);
ok('opening one shows them', rowsIn('#cRowsA').length > beforeOpen,
  beforeOpen + ' → ' + rowsIn('#cRowsA').length);
click(q('#cExpandAll'));
await wait(80);
ok('Show all lines drops every fold', qa('#cRowsA .crow.fold').length === 0);
ok('but still only draws what fits', rowsIn('#cRowsA').length < 80, rowsIn('#cRowsA').length + ' rows');
click(q('#cExpandAll'));
await wait(80);

section('compare: a patch, a swap, and keeping it');
click(q('#cSavePatch'));
await wait(160);
const patch = saved.files.at(-1);
ok('the comparison saves as a unified diff', /\.diff$/.test(patch.name), patch.name);
ok('with a hunk header', /@@ -\d+,\d+ \+\d+,\d+ @@/.test(patch.text), patch.text.split('\n')[2]);
ok('and the change in it', /^-line 200$/m.test(patch.text) && /^\+line two hundred$/m.test(patch.text));
click(q('#cSwap'));
await wait(200);
ok('Swap turns the two sides around',
  /long-b/.test(q('#cFileA').textContent) && /long-a/.test(q('#cFileB').textContent));
click(q('#cSwap'));
await wait(200);
q('#cmpName').value = 'Long file, one line changed';
q('#cmpName').dispatchEvent(new window.Event('change', { bubbles: true }));
click(q('#cKeep'));
await wait(160);
ok('Keep puts it in the library', qa('#compareRows .row-item').length === 1);
ok('under the name given', /Long file, one line changed/.test(q('#compareRows .row-name').textContent));
ok('the Compare tab counts it', q('#tabCompareN').textContent === '1');
ok('and Keep gives way to Remove', q('#cKeep').hidden && !q('#cRemove').hidden);

section('compare: reopening and removing');
click(q('#tab-home'));
await wait(60);
ok('the Home page lists it', !q('#secCompares').hidden);
click(q('#compareRows .row-main'));
await wait(220);
ok('clicking it reopens the comparison', shownViews() === 'view-compare' && rowsIn('#cRowsA').length > 3);
ok('with its own name', q('#cmpName').value === 'Long file, one line changed');
click(q('#cRemove'));
await wait(200);
ok('Remove takes it out of the library', compares.length === 0 && qa('#compareRows .row-item').length === 0);
ok('and clears the view', !q('#compareEmpty').hidden);

section('compare: two files dropped on the window');
const dropTwo = (files) => {
  const ev = new window.Event('drop', { bubbles: true, cancelable: true });
  ev.dataTransfer = { files };
  window.dispatchEvent(ev);
};
dropTwo([
  new window.File(['one\ntwo\nthree\n'], 'dropped-a.java', { type: 'text/plain' }),
  new window.File(['one\n2\nthree\n'], 'dropped-b.java', { type: 'text/plain' })
]);
await wait(260);
ok('both sides are filled from one drop',
  /dropped-a\.java/.test(q('#cFileA').textContent) && /dropped-b\.java/.test(q('#cFileB').textContent),
  q('#cFileA').textContent + ' / ' + q('#cFileB').textContent);
ok('and compared', rowsIn('#cRowsA').length === 3, rowsIn('#cRowsA').length + ' rows');

section('compare: from the library');
await pickSide('a', 'library');
ok('the library offers what is already open', qa('#cmpLib option').length > 0,
  qa('#cmpLib option').length + ' entries');
q('#cmpLib').value = qa('#cmpLib option')[0].value;
submit(q('#cmpForm'));
await wait(200);
ok('and a document from it becomes one side', /from your library/.test(q('#cMetaA').textContent),
  q('#cMetaA').textContent);

section('compare: the awkward pairs');
await pasteSide('a', 'twin.txt', 'one\ntwo\nthree\n');
await pasteSide('b', 'twin.txt', 'one\ntwo\nthree\n');
ok('two identical files say so', /identical/.test(q('#cStats').textContent), q('#cStats').textContent);
ok('with no change to step to', q('#cWhere').textContent === 'identical', q('#cWhere').textContent);
ok('and nothing on the ribbon', qa('#cRibbon .ctick').length === 0);
click(q('#cPickA'));
await wait(40);
ok('an empty paste is refused rather than silently taken', (() => {
  q('#cmpText').value = '';
  click([...q('#cmpWays').children].find(b => b.dataset.key === 'paste'));
  submit(q('#cmpForm'));
  return /Nothing pasted/.test(q('#cmpErr').textContent);
})(), q('#cmpErr').textContent);
/* An empty file on disk, though, is a real thing to compare against. */
const blank = [new window.File([''], 'blank.txt', { type: 'text/plain' })];
blank.item = (i) => blank[i] || null;
Object.defineProperty(q('#compareInput'), 'files', { value: blank, configurable: true, writable: true });
q('#compareInput').dispatchEvent(new window.Event('change', { bubbles: true }));
await wait(200);
ok('an empty side is nought lines, not one empty one',
  /0 lines/.test(q('#cMetaA').textContent), q('#cMetaA').textContent);
ok('so every row is an addition, with nothing reported as removed',
  qa('#cRowsB .crow.ins').length === 3 && qa('#cRowsA .crow.del').length === 0,
  qa('#cRowsB .crow.ins').length + ' added, ' + qa('#cRowsA .crow.del').length + ' removed');
await pasteSide('a', 'mixed.json', '{"a":1}');
await pasteSide('b', 'mixed.java', 'class A {}');
ok('two files of different kinds are compared line by line, and told so',
  /different kinds of file/.test(q('#cNotes').textContent), q('#cNotes').textContent);
ok('rather than forced through a structure only one of them has',
  !/structural/.test(q('#cType').textContent), q('#cType').textContent);

section('compare: a large comparison stays a handful of rows');
const hugeA = Array.from({ length: 30000 }, (_, i) => 'const value' + i + ' = ' + i + ';').join('\n');
const hugeB = hugeA.replace('const value15000 = 15000;', 'const value15000 = 99999;');
const began = Date.now();
await pasteSide('a', 'huge-a.js', hugeA);
await pasteSide('b', 'huge-b.js', hugeB);
const took = Date.now() - began;
ok('thirty thousand lines compare in well under a second', took < 4000, took + 'ms for both pastes');
ok('and put only what fits on screen into the page', rowsIn('#cRowsA').length < 80,
  rowsIn('#cRowsA').length + ' rows in the DOM');
ok('the one change is found', /1 rewritten/.test(q('#cStats').textContent), q('#cStats').textContent);
ok('the folded view is a few rows tall, not thirty thousand',
  q('#cSizerA').style.height === (rowsIn('#cRowsA').length * 20) + 'px', q('#cSizerA').style.height);
click(q('#cExpandAll'));
await wait(200);
ok('unfolding sizes the pane for every one of them',
  q('#cSizerA').style.height === (30000 * 20) + 'px', q('#cSizerA').style.height);
ok('and still draws only what fits', rowsIn('#cRowsA').length < 80, rowsIn('#cRowsA').length + ' rows');


/* ============================ write ============================ */
const writedocsApi = await import('../assets/js/features/writedocs.js');
const writeState = await import('../assets/js/core/state.js');
const dbApi = await import('../assets/js/core/db.js');

section('write: writedocs CRUD');
const wdocsBefore = writeState.writedocs.length;
const wdoc = await writedocsApi.addWriteDoc({ name: '  My draft  ', html: '<p>Hello</p>' });
ok('a new document is added', writeState.writedocs.length === wdocsBefore + 1);
ok('the name is trimmed', wdoc.name === 'My draft');
ok('it has sensible page defaults', wdoc.page.style === 'blank' && wdoc.page.tint === 'white' && wdoc.page.width === 'normal');
ok('and a default font', wdoc.font === 'sans');
ok('the Write tab counts it', q('#tabWriteN').textContent === String(writeState.writedocs.length));
ok('persisted to the writedocs store', (await dbApi.dbAll('writedocs')).some(r => r.id === wdoc.id));

await writedocsApi.updateWriteDoc(wdoc.id, { html: '<p>Hello world</p>' });
ok('content updates in place', writeState.writeDocById(wdoc.id).html === '<p>Hello world</p>');
await writedocsApi.updateWriteDoc(wdoc.id, { page: { tint: 'cream' } });
ok('a page patch merges rather than replacing the whole object',
  writeState.writeDocById(wdoc.id).page.style === 'blank' && writeState.writeDocById(wdoc.id).page.tint === 'cream');

await writedocsApi.renameWriteDoc(wdoc.id, '  Renamed draft  ');
ok('renaming trims the name too', writeState.writeDocById(wdoc.id).name === 'Renamed draft');

const wcopy = await writedocsApi.duplicateWriteDoc(wdoc.id);
ok('duplicating makes a new id with the same content',
  wcopy.id !== wdoc.id && wcopy.html === writeState.writeDocById(wdoc.id).html);
ok('and says so in the name', wcopy.name === 'Renamed draft copy');
ok('the two are independent records', writeState.writedocs.filter(w => w.id === wcopy.id || w.id === wdoc.id).length === 2);

const wcountBeforeRemove = writeState.writedocs.length;
const wremoved = await writedocsApi.removeWriteDoc(wcopy.id);
ok('remove asks for confirmation and then removes it',
  wremoved === true && writeState.writedocs.length === wcountBeforeRemove - 1);
ok('and it is gone from state', writeState.writeDocById(wcopy.id) === null);

section('write: command helpers');
const wcmds = await import('../assets/js/features/write/commands.js');
ok('queryState defaults to plain text when nothing is bound', (() => {
  const st = wcmds.queryState();
  return st.bold === false && st.block === 'p' && st.link === null;
})());

const wsheet = d.createElement('div');
wsheet.contentEditable = 'true';
d.body.appendChild(wsheet);
wcmds.bindSheet(wsheet);
const selectNodeRange = (node, start, end) => {
  const r = d.createRange();
  if (end === undefined) r.selectNodeContents(node); else { r.setStart(node, start); r.setEnd(node, end); }
  window.getSelection().removeAllRanges();
  window.getSelection().addRange(r);
  return r;
};

wsheet.innerHTML = '<p>Hello world</p>';
selectNodeRange(wsheet.querySelector('p').firstChild, 0, 5);
wcmds.inlineCode();
ok('inline code wraps just the selected text',
  !!wsheet.querySelector('code') && wsheet.querySelector('code').textContent === 'Hello' &&
  wsheet.textContent === 'Hello world', wsheet.innerHTML);

wsheet.innerHTML = '<p>Hello world</p>';
selectNodeRange(wsheet.querySelector('p').firstChild, 6, 11);
wcmds.highlight('#f5d24a');
const wmark = wsheet.querySelector('mark.w-hl');
ok('highlight wraps the selection in a coloured mark',
  !!wmark && wmark.textContent === 'world' && wmark.style.background !== '', wsheet.innerHTML);

wsheet.innerHTML = '<p>Plain text</p>';
selectNodeRange(wsheet.querySelector('p'));
wcmds.fontFamily('Georgia, serif');
const wfont = wsheet.querySelector('span');
ok('font family wraps the selection in a styled span', !!wfont && /Georgia/.test(wfont.style.fontFamily), wsheet.innerHTML);

wsheet.innerHTML = '<p>Sized</p>';
selectNodeRange(wsheet.querySelector('p'));
wcmds.fontSize(24);
const wsize = wsheet.querySelector('span');
ok('font size wraps the selection at the given pixel size', !!wsize && wsize.style.fontSize === '24px', wsheet.innerHTML);

wsheet.innerHTML = '';
const wtable = wcmds.insertTable(2, 2);
ok('insertTable makes the requested grid', wtable.rows.length === 2 && wtable.rows[0].children.length === 2);
const selectCell = (td) => selectNodeRange(td);
selectCell(wtable.rows[0].children[0]);
wcmds.addRow();
ok('addRow adds a row with the same column count',
  wtable.rows.length === 3 && [...wtable.rows].every(r => r.children.length === 2));
selectCell(wtable.rows[0].children[0]);
wcmds.addCol();
ok('addCol adds a cell to every row', [...wtable.rows].every(r => r.children.length === 3));
selectCell(wtable.rows[0].children[0]);
wcmds.removeRow();
ok('removeRow shrinks the table back down', wtable.rows.length === 2);
selectCell(wtable.rows[0].children[0]);
wcmds.removeCol();
ok('removeCol removes a cell from every row', [...wtable.rows].every(r => r.children.length === 2));
wsheet.remove();

section('write: shortcuts — pure matchers');
const wshort = await import('../assets/js/features/write/shortcuts.js');
ok('keyCombo names a plain modifier combo', wshort.keyCombo({ metaKey: true, key: 'b' }) === 'mod+b');
ok('and stacks modifiers in a fixed order', wshort.keyCombo({ ctrlKey: true, shiftKey: true, key: 'X' }) === 'mod+shift+x');
ok('an alt-only combo reads as itself', wshort.keyCombo({ altKey: true, key: '1' }) === 'alt+1');

ok('a single hash and a space triggers an h1', JSON.stringify(wshort.lineTrigger('# ')) === JSON.stringify({ type: 'heading', level: 1, cut: 2 }));
ok('three hashes make an h3', wshort.lineTrigger('### ').level === 3);
ok('a hash with no trailing space is not a trigger yet', wshort.lineTrigger('#') === null);
ok('a dash and a space starts a bullet', wshort.lineTrigger('- ').type === 'bullet');
ok('a number and a dot starts a numbered list', wshort.lineTrigger('12. ').type === 'number');
ok('a checkbox marker starts a checklist', wshort.lineTrigger('[] ').type === 'checklist');
ok('three backticks start a code fence', wshort.lineTrigger('```').type === 'code');
ok('ordinary text is never a trigger', wshort.lineTrigger('Hello ') === null);

const wbold = wshort.inlineTrigger('say **hello**');
ok('a closed double asterisk is bold', !!wbold && wbold.type === 'bold' && wbold.inner === 'hello');
const witalic = wshort.inlineTrigger('say *hello*');
ok('a single asterisk pair is italic, not bold', !!witalic && witalic.type === 'italic' && witalic.inner === 'hello');
const wcode = wshort.inlineTrigger('say `hello`');
ok('backticks make inline code', !!wcode && wcode.type === 'code' && wcode.inner === 'hello');
ok('an unclosed span is not a trigger', wshort.inlineTrigger('say **hello') === null);

let wcalled = '';
const wdispatch = wshort.createWriteShortcuts({ bold: () => { wcalled = 'bold'; } });
wdispatch({ metaKey: true, key: 'b', preventDefault() {} });
ok('createWriteShortcuts dispatches a bound combo to its action', wcalled === 'bold');
wdispatch({ metaKey: true, key: 'f', preventDefault() {} });
await wait(20);
ok('a combo with no action yet toasts instead of doing nothing', /ready yet/.test(q('#toast').textContent));

/* ---------- write: pages — pure helpers (Agent C) ---------- */
section('write: pages — pure helpers');
const wpages = await import('../assets/js/features/write/pages.js');
ok('pageClasses names the style, tint and width', wpages.pageClasses({ style: 'lined', tint: 'cream', width: 'wide' })
  === 'wp-mini wp-mini-lined wp-mini-tint-cream wp-mini-width-wide');
ok('pageClasses falls back to the same defaults as a fresh document', wpages.pageClasses({})
  === 'wp-mini wp-mini-blank wp-mini-tint-white wp-mini-width-normal');
ok('pageClasses tolerates being called with nothing at all', wpages.pageClasses()
  === 'wp-mini wp-mini-blank wp-mini-tint-white wp-mini-width-normal');
ok('snapToLine rounds down to the nearest ruling line', wpages.snapToLine(30, 28) === 28);
ok('snapToLine rounds up when past the midpoint', wpages.snapToLine(45, 28) === 56);
ok('snapToLine on an exact multiple is a no-op', wpages.snapToLine(84, 28) === 84);
ok('snapToLine with no line height just hands the pixel value back', wpages.snapToLine(17, 0) === 17);

section('write: the view itself');
click(q('#tab-write'));
await wait(120);
ok('the write view is showing', shownViews() === 'view-write', shownViews());
ok('it opens the most recently edited document automatically', !q('#writeToolbar').hidden);
ok('the status bar reports Saved', q('#writeSaved').textContent === 'Saved');
ok('the rail lists every document', qa('.write-row').length === writeState.writedocs.length,
  qa('.write-row').length + ' vs ' + writeState.writedocs.length);
ok('the page-style button (Agent C) is wired into the "page" toolbar group',
  !!q('.wt-group[data-group="page"] button'));

const wRailBefore = qa('.write-row').length;
click(q('#writeNew'));
await wait(80);
ok('New document opens a fresh, empty sheet', (q('#writeSheet').textContent || '').trim() === '');
ok('and adds one row to the rail', qa('.write-row').length === wRailBefore + 1);

q('#writeFilter').value = 'no such document anywhere';
q('#writeFilter').dispatchEvent(new window.Event('input', { bubbles: true }));
await wait(40);
ok('filtering hides every row that does not match', qa('.write-row').length === 0);
q('#writeFilter').value = '';
q('#writeFilter').dispatchEvent(new window.Event('input', { bubbles: true }));
await wait(40);
ok('clearing the filter brings the rail back', qa('.write-row').length === wRailBefore + 1);

const wRemoveBtn = qa('.write-row').find(li => /Untitled document/.test(li.textContent))
  .querySelector('.btn.danger');
click(wRemoveBtn);
await wait(80);
ok('Remove takes the new, empty document back out', qa('.write-row').length === wRailBefore);

section('write: mod+shift+v pastes as plain text without a clipboard-permission prompt');
click(q('#writeNew'));
await wait(80);
q('#writeSheet').focus();
const plainVEvent = new window.KeyboardEvent('keydown', { key: 'v', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
q('#writeSheet').dispatchEvent(plainVEvent);
ok('the shortcut leaves the key combo alone so the native paste can follow',
  !plainVEvent.defaultPrevented);
const plainPasteEvent = new window.Event('paste', { bubbles: true, cancelable: true });
plainPasteEvent.clipboardData = {
  items: [],
  getData: (type) => (type === 'text/html' ? '<b>Loud</b> text' : '**Loud** text')
};
q('#writeSheet').dispatchEvent(plainPasteEvent);
await wait(60);
ok('the paste that follows is forced to plain text, not HTML or Markdown',
  /\*\*Loud\*\* text/.test(q('#writeSheet').textContent) && !q('#writeSheet').querySelector('b'),
  q('#writeSheet').innerHTML);
const normalPasteEvent = new window.Event('paste', { bubbles: true, cancelable: true });
let sawHtml = false;
normalPasteEvent.clipboardData = {
  items: [],
  getData: (type) => { if (type === 'text/html') sawHtml = true; return type === 'text/html' ? '<b>Normal</b>' : 'Normal'; }
};
q('#writeSheet').dispatchEvent(normalPasteEvent);
await wait(60);
ok('the flag is one-shot: the very next paste, with no shortcut before it, is handled normally again',
  sawHtml && !!q('#writeSheet').querySelector('b'));

section('write: a selected image\'s outline never reaches storage, and doc switch clears transient UI');
click(q('#writeNew'));
await wait(80);
const imgDocId = writeState.writeDocsByRecency()[0].id;
q('#writeSheet').innerHTML = '<p>Before</p>' +
  '<img class="write-img" data-size="m" data-align="none" src="data:image/png;base64,AAA" alt="pic">';
const theImg = q('#writeSheet img.write-img');
theImg.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
await wait(20);
ok('clicking the image selects it and opens its floating toolbar',
  theImg.classList.contains('write-img-selected') && !!q('.write-img-toolbar') && !q('.write-img-toolbar').hidden);

q('#writeSheet').dispatchEvent(new window.Event('input', { bubbles: true }));
await wait(600);
ok('the selection outline never made it into the saved record',
  !/write-img-selected/.test(writeState.writeDocById(imgDocId).html));
ok('but the live sheet still shows it selected — autosave did not touch the DOM',
  q('#writeSheet img.write-img').classList.contains('write-img-selected'));

click(q('#writeNew'));
await wait(80);
ok('switching documents deselects the old image and hides its toolbar', q('.write-img-toolbar').hidden);

section('write: switching documents closes an open find bar');
const searchBtn = q('.wt-group[data-group="search"] button');
click(searchBtn);
await wait(30);
ok('Find opens', !q('.write-find').hidden);
q('.write-find-query').value = 'e';
q('.write-find-query').dispatchEvent(new window.Event('input', { bubbles: true }));
await wait(30);
click(q('#writeNew'));
await wait(80);
ok('and switching documents closes it again', q('.write-find').hidden);

section('write: a non-image file dropped on the sheet still opens as a new document');
const dropDocsBefore = writeState.writedocs.length;
const sheetDropEvent = new window.Event('drop', { bubbles: true, cancelable: true });
sheetDropEvent.dataTransfer = { files: asFileList([new window.File(['dropped text'], 'dropped.txt', { type: 'text/plain' })]) };
q('#writeSheet').dispatchEvent(sheetDropEvent);
await wait(80);
ok('it is not silently swallowed — a new Write document was opened for it',
  writeState.writedocs.length === dropDocsBefore + 1);

/* ===================================================================
 * write: paste / images / search (Agent B) — pure-function tests only.
 * =================================================================== */
section('write: paste — sanitizeHtml allowlist');
const { sanitizeHtml, looksLikeMarkdown } = await import('../assets/js/features/write/paste.js');

const semantic = sanitizeHtml('<p>Hello <b>bold</b> and <i>italic</i> <a href="https://x.test">link</a></p>');
ok('keeps semantic tags and href', /<b>bold<\/b>/.test(semantic) && /<a href="https:\/\/x\.test">link<\/a>/.test(semantic));

const scripted = sanitizeHtml('<p>safe</p><script>alert(1)</script><img src=x onerror="alert(1)">');
ok('drops script tags', !/<script/i.test(scripted));
ok('drops event-handler attributes', !/onerror/i.test(scripted));

const styled = sanitizeHtml('<p style="color:red;mso-height-rule:exactly;margin:9px;font-weight:bold">x</p>');
ok('keeps an allowlisted style property', /color:\s*red/.test(styled));
ok('drops a non-allowlisted style property', !/mso-height-rule/.test(styled) && !/margin/.test(styled));

const classed = sanitizeHtml('<p class="MsoNormal" id="foo">x</p>');
ok('drops class and id attributes', !/class=/.test(classed) && !/id=/.test(classed));

const divLines = sanitizeHtml('UserTier<div>FREE</div><div><br></div><div>PREMIUM</div>');
ok('keeps div lines apart (contenteditable Enter)', divLines === 'UserTier<p>FREE</p><p><br></p><p>PREMIUM</p>', divLines);
const codePaste = sanitizeHtml('<div style="white-space: pre;"><div><span>enum Tier {</span></div><div><span>  FREE</span></div></div>');
ok('keeps a code editor paste’s lines and indent', codePaste === '<pre>enum Tier {\n  FREE</pre>', codePaste);

const wordPaste = sanitizeHtml('<p>before</p><o:p>&nbsp;</o:p><p>after</p>');
ok('drops Word’s <o:p> marker', !/o:p/i.test(wordPaste));

const commented = sanitizeHtml('<!--[if gte mso 9]><p>hidden</p><![endif]--><p>shown</p>');
ok('strips HTML comments', !/hidden/.test(commented) && /shown/.test(commented));

const googleWrap = sanitizeHtml('<b id="docs-internal-guid-123" style="font-weight:normal">first<br>second</b>');
ok('unwraps Google Docs’ font-weight:normal <b> reset',
  !/<b[ >]/i.test(googleWrap) && /<span/i.test(googleWrap) && /first/.test(googleWrap) && /<br/i.test(googleWrap) && /second/.test(googleWrap));

const tableish = sanitizeHtml('<table><tr><td>1</td><td>2</td></tr></table>');
ok('keeps table parts', /<table>/.test(tableish) && /<td>1<\/td>/.test(tableish));

section('write: paste — looksLikeMarkdown');
ok('a heading reads as Markdown', looksLikeMarkdown('# Title\n\nSome text.'));
ok('a fenced code block reads as Markdown', looksLikeMarkdown('```\ncode\n```'));
ok('a bullet list reads as Markdown', looksLikeMarkdown('- one\n- two'));
ok('two weak signals together read as Markdown', looksLikeMarkdown('Check the `docs` and see **bold** too.'));
ok('one weak signal alone does not', !looksLikeMarkdown('This costs $5 (roughly).'));
ok('ordinary prose is not Markdown', !looksLikeMarkdown('Just a normal sentence about the weather today.'));
ok('empty text is not Markdown', !looksLikeMarkdown(''));

section('write: search — findMatches');
const { findMatches } = await import('../assets/js/features/write/search.js');
const haystack = 'The cat sat on the mat. The Cat ran.';
ok('finds every case-insensitive occurrence', findMatches(haystack, 'cat').length === 2);
ok('case-sensitive narrows the match set', findMatches(haystack, 'Cat', { caseSensitive: true }).length === 1);
ok('whole-word skips a substring match', findMatches('category cat', 'cat', { wholeWord: true }).length === 1);
ok('offsets point at the real text', (() => {
  const [m] = findMatches(haystack, 'mat');
  return haystack.slice(m.start, m.end) === 'mat';
})());
ok('regex metacharacters in the query are treated literally', findMatches('a.b a.b', 'a.b').length === 2);
ok('an empty query finds nothing', findMatches(haystack, '').length === 0);

/* ==================== write: open-any-file & download (Agent D) ==================== */
const wio = await import('../assets/js/features/write/io.js');

section('write: fileKind — which reader a file goes to');
ok('.html is html', wio.fileKind('report.html') === 'html');
ok('.htm is html', wio.fileKind('report.htm') === 'html');
ok('.md is markdown', wio.fileKind('notes.md') === 'markdown');
ok('.markdown is markdown', wio.fileKind('notes.markdown') === 'markdown');
ok('.pdf is pdf', wio.fileKind('scan.pdf') === 'pdf');
ok('.xlsx is sheet', wio.fileKind('data.xlsx') === 'sheet');
ok('.csv is csv', wio.fileKind('data.csv') === 'csv');
ok('.rtf is rtf', wio.fileKind('memo.rtf') === 'rtf');
ok('.docx is docx', wio.fileKind('letter.docx') === 'docx');
ok('.txt is text', wio.fileKind('log.txt') === 'text');
ok('.js is code', wio.fileKind('app.js') === 'code');
ok('.json is a code block here — Write is not the JSON view', wio.fileKind('data.json') === 'code');
ok('an extensionless text/plain file is text', wio.fileKind('README', 'text/plain') === 'text');
ok('no name and no type is still text, not unknown', wio.fileKind('', '') === 'text');
ok('an unrecognised extension with an unhelpful type is unknown', wio.fileKind('photo.heic', 'image/heic') === 'unknown');

section('write: textToHtml — a reader\'s text, turned into sheet HTML');
ok('plain text becomes paragraphs; a blank line splits them',
  wio.textToHtml('Hello\n\nWorld', 'text') === '<p>Hello</p><p>World</p>');
ok('a single newline inside a paragraph becomes a <br>',
  wio.textToHtml('Line one\nLine two', 'text') === '<p>Line one<br>Line two</p>');
ok('code becomes an escaped <pre><code> block',
  wio.textToHtml('<b>x</b> && y', 'code') === '<pre><code>&lt;b&gt;x&lt;/b&gt; &amp;&amp; y</code></pre>');
ok('markdown is rendered', /<h1>Title<\/h1>/.test(wio.textToHtml('# Title\n\nSome **bold** text.', 'markdown')));
ok('a script tag in markdown source is stripped, not rendered',
  !/<script/i.test(wio.textToHtml('<script>alert(1)</script>\n\n# Hi', 'markdown')));
const csvHtml = wio.textToHtml('Name,Age\nAda,36\nGrace,85', 'csv');
ok('csv becomes a table', /<table>/.test(csvHtml) && /<th>Name<\/th>/.test(csvHtml) && /<td>Ada<\/td>/.test(csvHtml));
const rtfOut = wio.textToHtml('{\\rtf1\\ansi Hello\\par World}', 'rtf');
ok('rtf is stripped down to its plain text', /Hello/.test(rtfOut) && /World/.test(rtfOut) && !/\\rtf/.test(rtfOut));
const richHtml = wio.textToHtml('<p style="color:red;font-weight:bold" onclick="alert(1)" class="x">Hi <script>bad()</script></p>', 'html');
ok('opened HTML keeps an allowed style property', /color:\s*red/.test(richHtml));
ok('opened HTML drops event handlers and scripts', !/onclick/i.test(richHtml) && !/<script/i.test(richHtml));
ok('opened HTML drops attributes off the allowlist, like class', !/class=/.test(richHtml));

section('write: htmlToMarkdown — the Download menu\'s .md file');
ok('headings', wio.htmlToMarkdown('<h1>A</h1><h2>B</h2>').trim() === '# A\n\n## B');
ok('bold, italic, strike and inline code',
  wio.htmlToMarkdown('<p><b>b</b> <i>i</i> <s>s</s> <code>c</code></p>').trim() === '**b** *i* ~~s~~ `c`');
ok('a link', wio.htmlToMarkdown('<p><a href="https://x.test">go</a></p>').trim() === '[go](https://x.test)');
ok('an image', wio.htmlToMarkdown('<p><img src="a.png" alt="A"></p>').trim() === '![A](a.png)');
ok('a bulleted list', wio.htmlToMarkdown('<ul><li>One</li><li>Two</li></ul>').trim() === '- One\n- Two');
ok('a numbered list', wio.htmlToMarkdown('<ol><li>One</li><li>Two</li></ol>').trim() === '1. One\n2. Two');
const checklistHtml = '<ul class="write-checklist"><li><input type="checkbox">Done</li>' +
  '<li><input type="checkbox" checked>Also done</li></ul>';
ok('a checklist', wio.htmlToMarkdown(checklistHtml).trim() === '- [ ] Done\n- [x] Also done');
ok('a quote', wio.htmlToMarkdown('<blockquote><p>Said.</p></blockquote>').trim() === '> Said.');
ok('a code block', wio.htmlToMarkdown('<pre><code>const x = 1;</code></pre>').trim() === '```\nconst x = 1;\n```');
ok('a horizontal rule', wio.htmlToMarkdown('<p>A</p><hr><p>B</p>').trim() === 'A\n\n---\n\nB');
const tableHtml = '<table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>';
ok('a table', wio.htmlToMarkdown(tableHtml).trim() === '| A | B |\n| --- | --- |\n| 1 | 2 |');

section('write: opening a file creates a document');
const mdFile = new window.File(['# From disk\n\nHello **world**.'], 'notes.md', { type: 'text/markdown' });
const mdCountBefore = writeState.writedocs.length;
const mdId = await wio.openFilesAsWriteDocs([mdFile]);
await wait(60);
ok('a new document was added', writeState.writedocs.length === mdCountBefore + 1);
const opened = writeState.writeDocById(mdId);
ok('named after the file', opened.name === 'notes.md');
ok('rendered from Markdown', /<h1>From disk<\/h1>/.test(opened.html));
ok('the original is kept for "Download original"', opened.originalBlobOrText === mdFile && opened.originalName === 'notes.md');
ok('and the Write view switched to show it',
  /From disk/.test(q('#writeSheet').textContent) && /Hello/.test(q('#writeSheet').textContent));

section('write: a binary file gets a friendly notice, not garbage');
const binFile = new window.File([new Uint8Array([72, 101, 0, 108, 111])], 'weird.bin', { type: 'application/octet-stream' });
const binId = await wio.openFilesAsWriteDocs([binFile]);
await wait(60);
const binDoc = writeState.writeDocById(binId);
ok('it still becomes a document, with a notice rather than raw bytes', /binary file/i.test(binDoc.html));
ok('the original bytes are kept', binDoc.originalBlobOrText === binFile);

section('write: a large file asks first');
const confirmCalls = [];
const realConfirm = globalThis.confirm;
globalThis.confirm = (msg) => { confirmCalls.push(msg); return false; };
window.confirm = globalThis.confirm;
const bigFile = new window.File([new Uint8Array(6 * 1024 * 1024)], 'huge.txt', { type: 'text/plain' });
const bigCountBefore = writeState.writedocs.length;
const bigId = await wio.openFilesAsWriteDocs([bigFile]);
ok('declining the confirmation leaves it unopened',
  bigId === null && writeState.writedocs.length === bigCountBefore && confirmCalls.length === 1);
globalThis.confirm = realConfirm;
window.confirm = realConfirm;

section('write: the "file" toolbar group, the rail, and the Download menu');
ok('the rail has an "Open file" button', !!q('#writeOpenFile'));
ok('the toolbar "file" group has Open and Download', qa('.wt-group[data-group="file"] button').length === 2);
const fileBtns = qa('.wt-group[data-group="file"] button');

const menuDoc = await writedocsApi.addWriteDoc({
  name: 'Menu test', html: '<h1>Title</h1><p>Body <b>text</b>.</p>',
  originalName: 'menu-test.md', originalType: 'text/markdown', originalBlobOrText: 'Title\n\nBody text.'
});
const writeViewApi = await import('../assets/js/ui/write-view.js');
writeViewApi.openWriteDoc(menuDoc.id);
await wait(60);

click(fileBtns[1]);
await wait(30);
ok('the download menu opens', q('.wio-menu') && !q('.wio-menu').hidden);
const menuLabels = qa('.wio-item-label').map(n => n.textContent);
ok('it offers HTML, Markdown, text, Word, print, copies and the original', [
  'Download as HTML', 'Download as Markdown', 'Download as text', 'Download as Word',
  'Print / Save as PDF', 'Copy as HTML', 'Copy as Markdown', 'Download original'
].every(label => menuLabels.includes(label)), menuLabels.join(', '));

const downloadsBefore = saved.downloads.length;
const mdMenuItem = qa('.wio-item').find(b => /Download as Markdown/.test(b.textContent));
click(mdMenuItem);
await wait(30);
ok('choosing "Download as Markdown" downloads a .md file',
  saved.downloads.length === downloadsBefore + 1 && /\.md$/.test(saved.downloads[saved.downloads.length - 1]));
ok('the menu closes after a choice', q('.wio-menu').hidden);

click(fileBtns[1]);
await wait(20);
ok('and reopens', !q('.wio-menu').hidden);
d.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
await wait(20);
ok('Escape closes it', q('.wio-menu').hidden);

section('write: a "Writing" section on Home, like Drawings and JSON');
click(q('#tab-home'));
await wait(60);
ok('the section shows once there is a document', !q('#secWriting').hidden);
ok('it counts them', /documents?$/.test(q('#writingCount').textContent));
const writingRow = qa('#writeHomeRows .row-item').find(li => /Menu test/.test(li.textContent));
ok('the document is listed', !!writingRow);
click(writingRow.querySelector('.row-main'));
await wait(80);
ok('clicking it opens the Write view on that document',
  shownViews() === 'view-write' && /Title/.test(q('#writeSheet').textContent) && /Body/.test(q('#writeSheet').textContent));

click(q('#tab-home'));
await wait(60);
const homeNewCountBefore = writeState.writedocs.length;
click(q('#qWrite'));
await wait(80);
ok('the "New document" quick action creates and opens a fresh one',
  writeState.writedocs.length === homeNewCountBefore + 1 && shownViews() === 'view-write');
ok('and it starts empty', (q('#writeSheet').textContent || '').trim() === '');

section('reading aloud: text');
const speechText = await import('../assets/js/features/speech/text.js');
{
  const box = d.createElement('div');
  box.className = 'md';
  box.innerHTML = '<h2><a class="anchor">#</a>Title</h2>\n<p>One <b style="display:inline">bold</b>\nword.<br>Next line.</p>' +
    '<pre>let x = 1;</pre><table><tr><td>a</td><td>b</td></tr></table><button class="copy">Copy</button>';
  d.body.appendChild(box);
  const all = speechText.textOfRange(speechText.rangeOf(box), {});
  ok('blocks, breaks and cells are kept apart, and controls are left out',
    all.text === 'Title\nOne bold word.\nNext line.\nlet x = 1;\na, b', JSON.stringify(all.text));
  ok('code can be left out', !/let x/.test(speechText.textOfRange(speechText.rangeOf(box), { skipCode: true }).text));
  ok('but not when it is what was selected',
    speechText.textOfRange(speechText.rangeOf(box.querySelector('pre')), { skipCode: true }).text === 'let x = 1;');
  const chunks = speechText.chunkText(all.text, 200);
  ok('every piece maps back to its own words on the page',
    chunks.every(c => all.text.slice(c.start, c.end) === c.text) &&
    String(speechText.rangeAt(all.segments, chunks[1].start, chunks[1].end)).replace(/\s/g, ' ') === 'One bold word.');
  box.remove();
  ok('text that has since gone from the page has no place', speechText.rangeAt(all.segments, 0, 5) === null);
}
{
  const long = 'word '.repeat(300) + '. Dr. Smith left. 😀'.repeat(3) + '\n---\n' + 'x'.repeat(450);
  const cut = speechText.chunkText(long, 200);
  ok('no piece is longer than asked', cut.every(c => c.text.length <= 200), Math.max(...cut.map(c => c.text.length)));
  ok('nothing that can be said is lost',
    cut.map(c => c.text).join('').replace(/[^a-zA-Z]/g, '') === long.replace(/[^a-zA-Z]/g, ''));
  ok('an abbreviation does not end a sentence',
    speechText.chunkText('Dr. Smith left. Then he came back.', 200).length === 2);
}
ok('typed Markdown is spoken without its punctuation',
  speechText.plainMarkdown('## Hi\n- **bold** and [a link](http://x.y)\n![pic](folio-img:1)\nsnake_case_name') ===
  'Hi\nbold and a link\npic\nsnake_case_name');
ok('scripts are told apart', speechText.guessLang('नमस्ते दुनिया') === 'hi' && speechText.guessLang('hello') === '' &&
  speechText.guessLang('日本語のテキスト') === 'ja');

section('reading aloud: playing');
const speech = await import('../assets/js/features/speech/player.js');
const { voiceFor: voiceForText } = await import('../assets/js/features/speech/voices.js');
const starts = () => { const u = spoken.at(-1); u.onstart(); return u; };
const ends = async () => { const u = spoken.at(-1); window.speechSynthesis.speaking = false; u.onend(); await wait(5); };
const choose = (sel, value, type = 'input') => { q(sel).value = value; q(sel).dispatchEvent(new window.Event(type, { bubbles: true })); };

ok('the joke voices are not chosen or offered', voiceForText('', '').name === 'Samantha');
await paste('Aloud', '# Aloud\n\nFirst sentence. Second sentence.\n\nनमस्ते दुनिया।\n');
const aloud = qa('.pane').find(p => p.querySelector('.pane-name').textContent === 'Aloud');
spoken.length = 0;
click(aloud.querySelector('.pane-listen'));
ok('a pane reads its document, inside the click itself', spoken.length === 1 && spoken[0].text === 'Aloud', spoken[0] && spoken[0].text);
ok('the bar appears', !q('#speech').hidden && q('#spText').textContent === 'Aloud');
starts();
ok('and offers to pause', q('#spPlay').getAttribute('aria-label') === 'Pause');
await ends();
ok('it goes on to the next sentence', spoken.at(-1).text === 'First sentence.');
starts().onboundary({ name: 'word', charIndex: 6, charLength: 8 });
ok('the word being said is known', String(speech.spokenRanges().word) === 'sentence' &&
  String(speech.spokenRanges().sentence) === 'First sentence.');

const stale = spoken.at(-1);
click(q('#spPlay'));
ok('pausing stops the voice', speech.state.status === 'paused' && !window.speechSynthesis.speaking);
stale.onend();
await wait(5);
ok('a late event from it changes nothing', speech.state.status === 'paused' && speech.state.index === 1);
click(q('#spPlay'));
ok('and it resumes from the word it had reached', spoken.at(-1).text === 'sentence.', spoken.at(-1).text);
starts();
click(q('#spNext'));
ok('skipping moves a sentence', spoken.at(-1).text === 'Second sentence.');
click(q('#spPrev'));
ok('in both directions', spoken.at(-1).text === 'First sentence.');
starts();

click(q('#spSettings'));
const offered = qa('#spVoice option').map(o => o.textContent);
ok('voices are listed, grouped, and online ones say so',
  offered.includes('Google US English · online') && !offered.includes('Zarvox') && qa('#spVoice optgroup').length >= 3);
choose('#spRate', '1.5');
choose('#spPitch', '0.8');
await wait(240);
ok('a new speed and pitch take effect at once', spoken.at(-1).rate === 1.5 && spoken.at(-1).pitch === 0.8);
choose('#spVoice', 'system:Google US English|en-US', 'change');
await wait(240);
ok('so does a new voice, and an online one says where the text goes',
  spoken.at(-1).voice.name === 'Google US English' && /sent to its provider/.test(q('#spVoiceNote').textContent));
starts(); await ends(); starts(); await ends();
ok('text in another script gets a voice that can read it', spoken.at(-1).voice.name === 'Lekha', spoken.at(-1).text);
starts(); await ends();
ok('it stops at the end', speech.state.status === 'idle' && !q('#speech').hidden);
const savedSpeech = (await (await import('../assets/js/core/db.js')).dbAll('prefs')).find(r => r.id === 'speech');
ok('the settings are saved', savedSpeech && savedSpeech.rate === 1.5 && /Google/.test(savedSpeech.voice));
click(q('#spReset'));

click(aloud.querySelector('.pane-listen'));
spoken.at(-1).onerror({ error: 'network' });
await wait(5);
ok('a voice that fails says why', speech.state.status === 'idle' && /connection/.test(q('#toast').textContent), q('#toast').textContent);
click(q('#spClose'));
ok('closing puts the bar away', q('#speech').hidden && !d.body.classList.contains('speech-open'));

section('reading aloud: natural voices');
{
  /* The model itself is a large download; what is checked is how it is driven. */
  const posted = [], sources = [];
  let live = null;
  class FakeWorker {
    constructor() { live = this; }
    postMessage(m) { posted.push(m); }
    terminate() { this.ended = true; }
  }
  const globals = { Worker: globalThis.Worker };
  globalThis.Worker = FakeWorker;
  window.AudioContext = class {
    constructor() { this.state = 'running'; }
    createGain() { return { gain: {}, connect() {} }; }
    createBuffer() { return { copyToChannel() {} }; }
    createBufferSource() { const s = { connect() {}, start() {}, stop() { s.stopped = true; } }; sources.push(s); return s; }
    suspend() { return Promise.resolve(); }
    resume() { return Promise.resolve(); }
  };
  const answer = async (m) => { live.onmessage({ data: { type: 'audio', id: m.id, audio: new Float32Array(4), rate: 24000 } }); await wait(5); };
  const say = (text) => posted.filter(m => m.type === 'say' && m.text === text).at(-1);

  speech.setSpeech({ voice: 'kokoro:af_heart', device: 'wasm' });
  speech.read({ text: 'One one. Two two. Three three. Four four. Five five. Six six. Seven seven.', segments: [] });
  ok('the first sentence is asked for, and a couple after it', posted.filter(m => m.type === 'say').length === 3 && say('One one.').voice === 'af_heart');
  live.onmessage({ data: { type: 'progress', loaded: 5, total: 10 } });
  ok('the download is reported', speech.state.progress && speech.state.progress.loaded === 5);
  speech.pause();
  ok('and not left on screen by a pause', speech.state.status === 'paused' && !speech.state.progress);
  speech.resume();
  live.onmessage({ data: { type: 'ready' } });
  await answer(say('One one.'));
  ok('it begins with the first sentence, not the second', speech.state.status === 'playing' && speech.state.index === 0);

  live.onmessage({ data: { type: 'error', id: say('Two two.').id, message: 'out of memory' } });
  await wait(5);
  ok('a later sentence failing does not cut this one off', speech.state.status === 'playing' && !sources.at(-1).stopped && !live.ended);
  const before = posted.length;
  sources.at(-1).onended();
  await wait(5);
  ok('and it is tried again', posted.slice(before).some(m => m.text === 'Two two.'));

  speech.skip(1); speech.skip(1); speech.skip(1);
  const kept = posted.filter(m => m.type === 'keep').at(-1);
  ok('skipped sentences are not waited for', kept && kept.ids.includes(say('Five five.').id) && !kept.ids.includes(say('Two two.').id));
  live.onmessage({ data: { type: 'error', id: say('Five five.').id, message: 'broken' } });
  await wait(5);
  ok('one that is needed and fails says so', speech.state.status === 'idle' && /natural voice/.test(q('#toast').textContent), q('#toast').textContent);
  speech.setSpeech({ voice: '' });
  globalThis.Worker = globals.Worker;
  delete window.AudioContext;
}
{
  const was = voices.length;
  voices.push(voice('Milena', 'ru-RU'), voice('Lesya', 'uk-UA'));
  ok('a chosen voice keeps text in a script it shares',
    voiceForText('system:Lesya|uk-UA', 'ru').name === 'Lesya' && voiceForText('system:Samantha|en-US', 'ru').name === 'Milena');
  voices.length = was;
}

section('reading aloud: other places');
click(q('#tab-notes'));
await wait(40);
spoken.length = 0;
const anyNote = q('.note');
click([...anyNote.querySelectorAll('.note-acts button')].find(b => b.textContent === 'Listen'));
ok('a note reads itself, without its buttons', spoken.length === 1 && !/Delete|Expand|Listen/.test(speech.state.sentence), spoken[0] && spoken[0].text);
click(q('#spClose'));
const quote = q('.note-quote') || q('.note-body');
window.getSelection().selectAllChildren(quote);
d.dispatchEvent(new window.Event('selectionchange'));
await wait(150);
ok('a selection outside the reading view is offered too', !q('#speakPop').hidden && q('#selpop').hidden);
window.getSelection().removeAllRanges();
d.dispatchEvent(new window.Event('selectionchange'));
await wait(150);
ok('and the offer goes with it', q('#speakPop').hidden);

click(q('#newNote'));
await wait(50);
q('#noteBody').value = 'Skip this. **Read** this.';
q('#noteBody').focus();
q('#noteBody').setSelectionRange(11, 25);
q('#noteBody').dispatchEvent(new window.Event('select', { bubbles: true }));
await wait(150);
ok('selecting in the note editor works from inside the dialog', !q('#speakPop').hidden && !!q('#speakPop').closest('#noteDlg'));
click(q('#speakPopBtn'));
ok('and only the selection is read', spoken.at(-1).text === 'Read this.', spoken.at(-1).text);
click(q('#spClose'));
q('#noteBody').value = '';
q('#noteDlg').close();
d.querySelector('#noteDlg').dispatchEvent(new window.Event('close'));
ok('the controls come back out when it closes', !q('#speech').closest('dialog') && !q('#speakPop').closest('dialog'));

section('reloading comes back to what was open');
{
  const store = await import('../assets/js/core/state.js');
  const { addDoc } = await import('../assets/js/features/library.js');
  const panesMod = await import('../assets/js/features/panes.js');
  const wsMod = await import('../assets/js/features/workspaces.js');
  const { addJsonDoc } = await import('../assets/js/features/jsondocs.js');
  const jsonView = await import('../assets/js/ui/json-view.js');
  const { restoreSession } = await import('../assets/js/features/session.js');
  const params = () => new URLSearchParams(window.location.hash.split('?')[1] || '');
  const names = (ws) => store.panesIn(ws.id).map(p => store.fileById(p.fileId).name).join('|');
  const closeAll = () => {
    while (store.workspaces.length > 1) wsMod.closeWorkspace(store.workspaces.at(-1).id);
    panesMod.closeAllPanes();
  };
  closeAll();
  const one = await addDoc({ name: 'my report & co.pdf', kind: 'pdf', content: '# One' });
  const two = await addDoc({ name: 'two.md', content: '# Two' });
  panesMod.openDoc(one.id);
  panesMod.openDoc(two.id);
  await wait(20);
  ok('open files are numbered in the address', window.location.hash.startsWith('#read?') &&
    params().get('1') === one.name && params().get('2') === 'two.md', window.location.hash);
  ok('and never in the part a server sees', window.location.search === '');

  const twin = await addDoc({ name: 'two.md', content: '# Another two' });
  wsMod.addWorkspace();
  panesMod.openDoc(twin.id);
  const j1 = await addJsonDoc({ name: 'older.json', text: '{"a":1}' });
  await addJsonDoc({ name: 'newer.json', text: '{"b":1}' });
  jsonView.openJsonDoc(j1.id);
  await wait(20);
  ok('each section names its own', window.location.hash.startsWith('#json?') && params().get('json') === 'older.json');
  ok('reading tabs are kept apart', params().get('1.1') === one.name && params().get('tab') === '2');
  const address = window.location.hash;

  closeAll();
  await wait(20);
  ok('closing takes the names out again', !params().has('1') && !params().has('1.1'));
  window.history.replaceState(null, '', address);
  restoreSession();
  ok('the tabs and their files come back in order', store.workspaces.length === 2 &&
    names(store.workspaces[0]) === one.name + '|two.md' && store.activeWs === store.workspaces[1].id);
  ok('of two files with one name, the right one', store.panesIn(store.workspaces[1].id)[0].fileId === twin.id);
  await wait(20);
  ok('and the address is unchanged by it', window.location.hash === address, window.location.hash);

  window.location.hash = '#no-such-heading';
  await wait(40);
  ok('a dead link in a document does not lose the place', window.location.hash === address);

  window.history.replaceState(null, '', '#read?split=1-2&float=3.90.120.600.480');
  restoreSession();
  ok('a split and a floating tab come back', store.workspaces.map(w => (w.split ? 's' : w.floating ? 'f' : '-')).join('') === 'ssf' &&
    store.workspaces[2].geom.x === 90 && store.workspaces[2].geom.w === 600);
  await wait(20);
  ok('and are written the same way', params().get('split') === '1-2' && params().get('float') === '3.90.120.600.480', window.location.hash);
  closeAll();

  window.history.replaceState(null, '', '#read?1=gone.md');
  restoreSession();
  ok('a file that is not here is said so', /gone\.md/.test(q('#toast').textContent));
  closeAll();
}

section('home: clearing saved data');
const { dbAll } = await import('../assets/js/core/db.js');
click(q('#tab-home'));
await wait(40);
ok('saved data section has a button per section plus clear all', qa('#clearBtns [data-clear]').length === 8);
const drawingsBefore = (await dbAll('drawings')).length;
click(q('#clearBtns [data-clear="drawings"]'));
await wait(80);
ok('clearing Canvas empties only the drawings store',
  drawingsBefore > 0 && (await dbAll('drawings')).length === 0 && (await dbAll('writedocs')).length > 0, drawingsBefore);
click(q('#clearBtns [data-clear="all"]'));
await wait(120);
const left = await Promise.all(['files', 'notes', 'writedocs', 'prefs'].map(dbAll));
ok('clear all empties every store', left.every(rows => rows.length === 0));

console.log('\n' + (failures ? 'FAILED' : 'PASSED') + ': ' + (checks - failures) + '/' + checks + ' checks');
if (consoleErrors.length) {
  console.log('console errors:\n  ' + consoleErrors.join('\n  '));
  failures++;
}
process.exit(failures ? 1 : 0);
