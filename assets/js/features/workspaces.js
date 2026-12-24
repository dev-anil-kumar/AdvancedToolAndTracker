/**
 * Reading tabs. Each tab owns an independent grid of panes, held in a frame.
 * This module owns the tab strip's DOM and decides which frames are on screen:
 *
 *   - normally one: the docked tab last selected
 *   - split: a group of docked tabs side by side, shown whenever one of them
 *     is selected; there is at most one such group
 *   - floating: any number of tabs as free windows, on screen whatever is
 *     selected
 *
 * The active tab is the one new documents open in.
 */
import { emit, EVENTS } from '../core/bus.js';
import { $, $$, cssEscape, el, uid } from '../core/dom.js';
import {
  activeWs, panes, workspaces,
  panesIn, setActiveWs, setPanes, setWorkspaces, wsById
} from '../core/state.js';
import { toast } from '../core/toast.js';
import { makeGutter } from './pane-resize.js';
import { applyGeom, clearGeom, dragWindow, fitGeom } from './window-drag.js';

let picked = [];                // tabs chosen together with ⌘/Ctrl- or Shift-click
let front = null;               // the docked tab last selected
let zTop = 1;
let lastSplit = '';             // who was in the split when it was last laid out

export function wsEl(id) { return $('.workspace[data-ws="' + cssEscape(id) + '"]'); }

const inSplit = () => workspaces.filter(w => w.split);
/* A floating tab stays under the app header, where its title bar can be reached. */
const topEdge = () => ($('main').getBoundingClientRect().top || 0);

export function addWorkspace(name, opts) {
  const ws = {
    id: uid(), name: name || ('Tab ' + (workspaces.length + 1)),
    el: null, split: false, floating: false, geom: null
  };
  workspaces.push(ws);
  ws.el = makeFrame(ws);
  $('#wsStack').appendChild(ws.el);
  if (!(opts && opts.quiet)) selectWorkspace(ws.id);
  else updateWorkspaceState();
  return ws;
}

function makeFrame(ws) {
  const frame = el('div', 'ws-frame');
  frame.setAttribute('role', 'tabpanel');
  frame.setAttribute('aria-label', ws.name);

  const head = el('div', 'ws-head');
  const floatBtn = el('button', 'btn tiny ghost ws-float', 'Float');
  floatBtn.type = 'button';
  floatBtn.addEventListener('click', () => (ws.floating ? dockTabs([ws.id]) : floatTabs([ws.id])));
  const closeBtn = el('button', 'btn tiny ghost', '✕');
  closeBtn.type = 'button';
  closeBtn.title = 'Close this reading tab';
  closeBtn.setAttribute('aria-label', 'Close ' + ws.name);
  closeBtn.addEventListener('click', () => closeWorkspace(ws.id));
  head.append(el('span', 'ws-name', ws.name), floatBtn, closeBtn);
  head.addEventListener('pointerdown', e => dragWindow(e, ws, {
    minY: topEdge(),
    float: (geom) => floatTabs([ws.id], geom),
    onDone: () => emit(EVENTS.PANES)
  }));

  const box = el('div', 'workspace');
  box.dataset.ws = ws.id;
  frame.append(head, box, el('p', 'ws-empty', 'Nothing open in this tab. Click here, then open a file.'));

  const activate = () => { if (activeWs !== ws.id) selectWorkspace(ws.id); else raise(ws); };
  frame.addEventListener('pointerdown', activate, true);
  frame.addEventListener('focusin', activate);
  watchSize(ws, frame);
  return frame;
}

/* The browser's own corner handle resizes a floating tab; remember the result. */
function watchSize(ws, frame) {
  if (typeof ResizeObserver !== 'function') return;
  let timer = null;
  new ResizeObserver(() => {
    if (!ws.floating || !frame.offsetWidth) return;
    ws.geom.w = frame.offsetWidth;
    ws.geom.h = frame.offsetHeight;
    clearTimeout(timer);
    timer = setTimeout(() => emit(EVENTS.PANES), 250);
  }).observe(frame);
}

function raise(ws) {
  if (ws.floating && ws.el.style.zIndex !== String(zTop)) ws.el.style.zIndex = String(++zTop);
}

export function selectWorkspace(id) {
  const ws = wsById(id);
  if (!ws) return;
  picked = [];
  setActiveWs(id);
  if (!ws.floating) front = id;
  raise(ws);
  updateWorkspaceState();
}

export function closeWorkspace(id) {
  if (workspaces.length <= 1) { toast('Keep at least one reading tab.'); return; }
  panesIn(id).forEach(p => p.el.remove());
  setPanes(panes.filter(p => p.wsId !== id));
  wsById(id).el.remove();
  picked = picked.filter(x => x !== id);
  const i = workspaces.findIndex(w => w.id === id);
  setWorkspaces(workspaces.filter(w => w.id !== id));
  if (activeWs === id) selectWorkspace(workspaces[Math.max(0, i - 1)].id);
  else updateWorkspaceState();
  emit(EVENTS.LIBRARY);
}

/* ---------- Split and float ---------- */

/** What the Split and Float buttons act on: the picked tabs, or the active one. */
const targets = () => (picked.length ? picked.slice() : [activeWs]);

/** Show these tabs side by side. One alone is paired with its neighbour. */
export function splitTabs(ids) {
  const group = ids.slice();
  if (group.length === 1) {
    const i = workspaces.findIndex(w => w.id === group[0]);
    const mate = workspaces.slice(i + 1).concat(workspaces.slice(0, i).reverse()).find(w => !w.floating);
    group.push((mate || addWorkspace(null, { quiet: true })).id);
  }
  workspaces.forEach(w => {
    w.split = group.includes(w.id);
    if (w.split) dock(w);
  });
  selectWorkspace(group.includes(activeWs) ? activeWs : group[0]);
}

export function unsplitTabs() {
  workspaces.forEach(w => { w.split = false; });
  selectWorkspace(activeWs);
}

/** Turn tabs into free windows, stepped so that none hides another. */
export function floatTabs(ids, geom) {
  const top = topEdge();
  ids.map(wsById).filter(w => w && !w.floating).forEach(w => {
    const step = 36 * (workspaces.filter(x => x.floating).length % 8);
    w.geom = fitGeom(geom || w.geom || {
      x: innerWidth * .12 + step, y: top + 70 + step, w: Math.min(680, innerWidth * .6), h: innerHeight * .6
    }, top);
    w.floating = true;
    w.split = false;
    w.el.classList.add('floating');
    applyGeom(w);
    raise(w);
  });
  selectWorkspace(ids.includes(activeWs) ? activeWs : ids[ids.length - 1]);
}

function dock(w) {
  if (!w.floating) return;
  w.floating = false;
  w.el.classList.remove('floating');
  clearGeom(w);
}

export function dockTabs(ids) {
  ids.map(wsById).filter(Boolean).forEach(dock);
  selectWorkspace(ids.includes(activeWs) ? activeWs : ids[0]);
}

const allFloating = (ids) => ids.every(id => wsById(id).floating);
const splitIsOn = () => !picked.length && wsById(activeWs).split;

/** The Split button in the tab strip. */
export function toggleSplit() { if (splitIsOn()) unsplitTabs(); else splitTabs(targets()); }
/** The Float button in the tab strip. */
export function toggleFloat() {
  const ids = targets();
  if (allFloating(ids)) dockTabs(ids); else floatTabs(ids);
}

/* ---------- The tab strip ---------- */

function pick(id, range) {
  if (range) {
    const at = [activeWs, id].map(x => workspaces.findIndex(w => w.id === x)).sort((a, b) => a - b);
    picked = workspaces.slice(at[0], at[1] + 1).map(w => w.id);
  } else {
    const now = picked.length ? picked : [activeWs];
    picked = now.includes(id) ? now.filter(x => x !== id) : now.concat(id);
  }
  /* Keep strip order, so a split reads left to right as the tabs do. */
  picked = workspaces.map(w => w.id).filter(x => picked.includes(x));
  renderWsTabs();
  $('#wstab-' + id).focus();
}

export function renderWsTabs() {
  const bar = $('#wsTabs');
  const hadFocus = bar.contains(document.activeElement) ? document.activeElement.id : '';
  bar.innerHTML = '';
  workspaces.forEach(w => {
    const isPicked = picked.includes(w.id);
    const wrap = el('span', 'ws-tab' + (w.id === activeWs ? ' current' : '') + (isPicked ? ' picked' : '') +
      (w.split ? ' split' : '') + (w.floating ? ' afloat' : ''));
    wrap.setAttribute('role', 'presentation');

    const tab = el('button', null);
    tab.type = 'button';
    tab.id = 'wstab-' + w.id;
    tab.title = (w.floating ? 'Floating. ' : w.split ? 'In the split. ' : '') + '⌘/Ctrl-click to select several tabs';
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-selected', String(w.id === activeWs || isPicked));
    tab.tabIndex = w.id === activeWs ? 0 : -1;
    tab.appendChild(document.createTextNode(w.name));
    const count = panesIn(w.id).length;
    if (count) tab.appendChild(el('span', 'n', '· ' + count));
    tab.addEventListener('click', e => {
      if (e.metaKey || e.ctrlKey || e.shiftKey) pick(w.id, e.shiftKey);
      else selectWorkspace(w.id);
    });
    tab.addEventListener('keydown', e => {
      const i = workspaces.findIndex(x => x.id === w.id);
      if (e.key === 'ArrowRight') { e.preventDefault(); const n = workspaces[(i + 1) % workspaces.length]; selectWorkspace(n.id); $('#wstab-' + n.id).focus(); }
      if (e.key === 'ArrowLeft') { e.preventDefault(); const n = workspaces[(i - 1 + workspaces.length) % workspaces.length]; selectWorkspace(n.id); $('#wstab-' + n.id).focus(); }
    });
    wrap.appendChild(tab);

    if (workspaces.length > 1) {
      const x = el('button', 'ws-close', '✕');
      x.type = 'button';
      x.setAttribute('aria-label', 'Close ' + w.name);
      x.title = 'Close this reading tab';
      x.addEventListener('click', e => { e.stopPropagation(); closeWorkspace(w.id); });
      wrap.appendChild(x);
    }
    bar.appendChild(wrap);
  });
  /* The strip is rebuilt under the keyboard; put the focus back. */
  const again = hadFocus && document.getElementById(hadFocus);
  if (again) again.focus();
  renderButtons();
}

function renderButtons() {
  if (!wsById(activeWs)) return;
  const several = picked.length > 1 ? ' ' + picked.length + ' tabs' : '';
  const split = splitIsOn(), afloat = allFloating(targets());
  const splitBtn = $('#wsSplit'), floatBtn = $('#wsFloat');
  splitBtn.textContent = split ? 'Unsplit' : 'Split' + several;
  splitBtn.title = split ? 'Show one tab at a time again'
    : several ? 'Show the selected tabs side by side'
      : 'Show this tab beside the next one — ⌘/Ctrl-click tabs to choose which';
  floatBtn.textContent = (afloat ? 'Dock' : 'Float') + several;
  floatBtn.title = afloat ? 'Return to the page'
    : several ? 'Float the selected tabs as free windows'
      : 'Float this tab as a free window — ⌘/Ctrl-click tabs to float several';
}

/* ---------- What is on screen ---------- */

/** The docked tabs on screen, left to right. */
function shownTabs() {
  if (inSplit().length === 1) inSplit()[0].split = false;
  let ws = wsById(front);
  if (!ws || ws.floating) ws = workspaces.find(w => !w.floating);
  front = ws ? ws.id : null;
  if (!ws) return [];
  return ws.split ? inSplit() : [ws];
}

/**
 * Show or hide every tab's frame, and the empty states. Lives here rather
 * than in panes.js so that workspaces has no dependency on pane internals.
 */
export function updateWorkspaceState() {
  const stack = $('#wsStack');
  const shown = shownTabs();

  /* Widths survive switching tabs, but not a change of who is in the split. */
  const group = inSplit().map(w => w.id).join(' ');
  if (group !== lastSplit) workspaces.forEach(w => { w.el.style.flexGrow = '1'; });
  lastSplit = group;

  const key = shown.map(w => w.id).join(' ');
  if (stack.dataset.shown !== key) {
    stack.dataset.shown = key;
    $$('.gutter', stack).filter(g => g.parentElement === stack).forEach(g => g.remove());
    shown.slice(1).forEach(w => stack.insertBefore(makeGutter(), w.el));
  }

  workspaces.forEach(w => {
    const on = w.floating || shown.includes(w);
    const framed = w.floating || shown.length > 1;
    const mine = panesIn(w.id);
    w.el.hidden = !on;
    w.el.classList.toggle('solo', !framed);
    w.el.classList.toggle('current', w.id === activeWs);
    $('.ws-head', w.el).hidden = !framed;
    $('.ws-empty', w.el).hidden = !framed || mine.length > 0;
    wsEl(w.id).hidden = !on || mine.every(p => p.floating);
    const b = $('.ws-float', w.el);
    b.textContent = w.floating ? 'Dock' : 'Float';
    b.title = w.floating ? 'Return this tab to the page' : 'Float this tab as a free window';
    /* A floated document belongs to the tab it was opened in. */
    mine.forEach(p => { if (p.floating) p.el.hidden = !on; });
  });

  const bare = shown.length === 1 && panesIn(shown[0].id).length === 0;
  $('#readEmpty').hidden = !bare;
  $('#allFloating').hidden = shown.length > 0;
  stack.classList.toggle('bare', bare || !shown.length);
  renderWsTabs();
  emit(EVENTS.PANES);
}
