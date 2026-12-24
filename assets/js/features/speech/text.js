/**
 * What to say, and where it is on the page.
 *
 * Reading aloud needs two things from a selection: plain text a voice can
 * speak, and a way back from "the voice is at character 412" to the words on
 * screen. So text is gathered as *segments* — each a slice of one text node and
 * the offset it landed at — and nothing in the page is wrapped or changed. That
 * matters: some of these surfaces are editors, and a stray <mark> in one would
 * be saved into the document.
 *
 * Text from a <textarea> has no nodes to point at, so it is spoken without
 * segments and nothing is highlighted.
 */

/* Never spoken. */
const SKIP = 'script,style,noscript,template,select,textarea,svg,[hidden],[aria-hidden="true"]';
/* Nor are our own controls that sit among the text (Copy, the # anchors). Not
   every button — the column headings of a JSON table are buttons, and worth
   hearing. Someone else's page may use these names for anything, so this is not
   applied to the HTML preview. */
const OURS = ',.anchor,.copy,.btn,.link,.note-meta';
/* Only inside a document; a view that is nothing but source is there to be read. */
const CODE = ',.md pre,.write-sheet pre';

/* A selection outlives the view it was made in, so one left behind in a tab
   that is no longer showing does not count. */
const offScreen = (node) => {
  const n = node.nodeType === 1 ? node : node.parentElement;
  return !n || !!n.closest('[hidden], dialog:not([open])');
};

/** The selected part of a text field, or null. */
export function fieldSelection(field) {
  if (!field || field.tagName !== 'TEXTAREA' || offScreen(field)) return null;
  const start = field.selectionStart, end = field.selectionEnd;
  if (start === end) return null;
  const text = field.value.slice(start, end);
  return text.trim() ? { text, segments: [], field } : null;
}

/** The live selection of a document (ours, or the HTML preview's), or null. */
export function rangeSelection(doc) {
  const sel = doc && doc.getSelection && doc.getSelection();
  if (!sel || !sel.rangeCount || sel.isCollapsed) return null;
  const range = sel.getRangeAt(0);
  return String(range).trim() && !offScreen(range.startContainer) ? range.cloneRange() : null;
}

/** Everything inside an element, as a range. */
export function rangeOf(node) {
  const range = node.ownerDocument.createRange();
  range.selectNodeContents(node);
  return range;
}

/**
 * Turn a range into { text, segments }. Block boundaries become newlines, so a
 * heading does not run into the paragraph under it, and table cells are
 * separated by commas, so a row is read as a list rather than one long word.
 */
export function textOfRange(range, opts) {
  const root = range.commonAncestorContainer;
  const rootEl = root.nodeType === 1 ? root : root.parentElement;
  /* Selecting inside a code block is asking for that code, whatever the setting. */
  const wantsCode = !(opts && opts.skipCode) || (rootEl && rootEl.closest('pre'));
  const doc = root.ownerDocument || root;
  const skip = SKIP + (doc === document ? OURS : '') + (wantsCode ? '' : CODE);
  const view = doc.defaultView || self;
  const styles = new Map(), shown = new Map();
  const styleOf = (n) => {
    if (!styles.has(n)) {
      const s = view.getComputedStyle(n);
      styles.set(n, {
        inline: /^(inline|contents|ruby)/.test(s.display),
        hidden: s.display === 'none' || s.visibility === 'hidden' ||
          s.userSelect === 'none' || s.webkitUserSelect === 'none'
      });
    }
    return styles.get(n);
  };

  const segments = [];
  let text = '', lastBlock = null, lastCell = null;

  const take = (node) => {
    const parent = node.parentElement;
    if (!parent) return;
    const start = node === range.startContainer ? range.startOffset : 0;
    const end = node === range.endContainer ? range.endOffset : node.data.length;
    if (end <= start) return;
    if (parent.closest(skip) || styleOf(parent).hidden) return;

    let block = parent;
    while (block.parentElement && styleOf(block).inline) block = block.parentElement;
    /* Its own style says nothing of a parent that is not displayed. */
    if (!shown.has(block)) shown.set(block, !block.checkVisibility || block.checkVisibility());
    if (!shown.get(block)) return;
    const piece = node.data.slice(start, end);
    if (block !== lastBlock) {
      if (!piece.trim()) return;                 // the indentation between two tags
      const cell = block.closest('td,th');
      const sameRow = cell && lastCell && cell !== lastCell && cell.parentElement === lastCell.parentElement;
      if (text) text += sameRow ? ', ' : '\n';
      lastBlock = block;
      lastCell = cell;
    }
    segments.push({ node, start, at: text.length, length: piece.length });
    /* Same length in, same length out: offsets must keep lining up. A line
       break in the source of a paragraph is only a space, except in code. */
    text += parent.closest('pre') ? piece : piece.replace(/\s/g, ' ');
  };

  /* Walked by hand from the first node to the last. Asking the range about each
     node instead takes seconds in a long document. */
  const { startContainer: a, startOffset: i, endContainer: z, endOffset: k } = range;
  const stop = (z.nodeType === 1 && z.childNodes[k]) || after(z);
  let node = a.nodeType === 1 ? a.childNodes[i] || after(a) : a;
  for (; node && node !== stop; node = node.firstChild || after(node)) {
    if (node.nodeType === 3) take(node);
    else if (node.tagName === 'BR' && text) text += '\n';
  }
  return { text, segments };
}

/** The next node in reading order that is not inside this one. */
function after(node) {
  while (node && !node.nextSibling) node = node.parentNode;
  return node && node.nextSibling;
}

/** The stretch of page that characters [start, end) came from, or null. */
export function rangeAt(segments, start, end) {
  const from = segments.find(s => s.at + s.length > start);
  let to = null;
  for (const s of segments) { if (s.at >= end) break; to = s; }
  if (!from || !to || to.at + to.length <= start) return null;
  /* The page may have been edited or redrawn since the text was read. */
  if (!from.node.isConnected || !to.node.isConnected) return null;
  const clip = (s, at) => Math.min(s.node.data.length, s.start + Math.max(0, Math.min(s.length, at - s.at)));
  try {
    const range = from.node.ownerDocument.createRange();
    range.setStart(from.node, clip(from, start));
    range.setEnd(to.node, clip(to, end));
    return range.collapsed ? null : range;
  } catch (e) { return null; }
}

/* ---------- Cutting it up ---------- */

/** Whether there is anything here to pronounce. */
export const canSay = (text) => /[\p{L}\p{N}]/u.test(text);

const ABBR = /(?:^|[\s(])(?:Mr|Mrs|Ms|Dr|Prof|St|vs|etc|e\.g|i\.e|No|Fig)\.\s*$/i;

function sentences(line, lang) {
  if (typeof Intl !== 'undefined' && Intl.Segmenter) {
    let seg;
    try { seg = new Intl.Segmenter(lang || undefined, { granularity: 'sentence' }); }
    catch (e) { seg = new Intl.Segmenter(undefined, { granularity: 'sentence' }); }
    /* The segmenter ends a sentence at "Dr." — put those back together. */
    return [...seg.segment(line)].reduce((out, s) => {
      if (out.length && ABBR.test(out[out.length - 1])) out[out.length - 1] += s.segment;
      else out.push(s.segment);
      return out;
    }, []);
  }
  return line.match(/[^.!?।。！？]+[.!?।。！？]*\s*/g) || [line];
}

/** Where to break a sentence that is too long: a clause, else a space, else anywhere. */
function breakPoint(s, max) {
  const head = s.slice(0, max);
  const clause = Math.max(...[', ', '; ', ': ', ' — ', ' – '].map(m => head.lastIndexOf(m) + 1));
  if (clause > max * 0.4) return clause;
  const space = head.lastIndexOf(' ');
  if (space > 0) return space;
  /* Never between the two halves of an emoji. */
  return /[\uD800-\uDBFF]$/.test(head) ? max - 1 : max;
}

/**
 * Cut text into pieces a voice can take one at a time: whole sentences, none
 * longer than `max`. Each keeps its offsets into the original. Pieces with
 * nothing to pronounce — a row of dashes — are dropped.
 */
export function chunkText(text, max, lang) {
  const out = [];
  const push = (from, to) => {
    while (from < to && /\s/.test(text[from])) from++;
    while (to > from && /\s/.test(text[to - 1])) to--;
    const piece = text.slice(from, to);
    if (canSay(piece)) out.push({ text: piece, start: from, end: to });
  };
  let at = 0;
  for (const line of text.split('\n')) {
    let pos = at;
    for (const s of sentences(line, lang)) {
      let from = pos, rest = s;
      while (rest.trim().length > max) {
        const cut = breakPoint(rest, max);
        push(from, from + cut);
        from += cut;
        rest = rest.slice(cut);
      }
      push(from, from + rest.length);
      pos += s.length;
    }
    at += line.length + 1;
  }
  return out;
}

/**
 * Markdown as it is typed, made fit to hear. Used for the note editor only,
 * where the source is what is on screen; everywhere else the text has already
 * been rendered. Offsets are lost, which a textarea has no use for anyway.
 */
export function plainMarkdown(src) {
  return String(src)
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}(#{1,6}\s+|>\s?|[-*+]\s+(\[[ xX]\]\s+)?)/gm, '')
    .replace(/^\s*(```|~~~).*$/gm, '')
    .replace(/(\*\*|__|~~|`)/g, '')
    .replace(/(^|\W)[*_]([^*_\n]+)[*_](?=\W|$)/g, '$1$2');
}

/** Two letters that say what script the text is in, when it is plainly not Latin. */
export function guessLang(text) {
  const sample = text.slice(0, 600);
  const letters = (sample.match(/\p{L}/gu) || []).length;
  if (!letters) return '';
  for (const [lang, re] of SCRIPTS) {
    if ((sample.match(re) || []).length > letters * 0.3) return lang;
  }
  return '';
}
const SCRIPTS = [
  ['ja', /[\p{Script=Hiragana}\p{Script=Katakana}]/gu], ['zh', /\p{Script=Han}/gu],
  ['ko', /\p{Script=Hangul}/gu], ['hi', /\p{Script=Devanagari}/gu],
  ['ta', /\p{Script=Tamil}/gu], ['te', /\p{Script=Telugu}/gu], ['kn', /\p{Script=Kannada}/gu],
  ['ml', /\p{Script=Malayalam}/gu], ['bn', /\p{Script=Bengali}/gu], ['gu', /\p{Script=Gujarati}/gu],
  ['pa', /\p{Script=Gurmukhi}/gu], ['ar', /\p{Script=Arabic}/gu], ['he', /\p{Script=Hebrew}/gu],
  ['ru', /\p{Script=Cyrillic}/gu], ['el', /\p{Script=Greek}/gu], ['th', /\p{Script=Thai}/gu]
];
