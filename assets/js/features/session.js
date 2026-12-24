/**
 * What is open, kept in the address so a reload comes back to it:
 *
 *   #read?1=report.pdf&2=notes.md        two documents side by side
 *   #read?1.1=a.md&2.1=b.md&tab=2        two reading tabs, the second in front
 *   #read?1.1=a.md&2.1=b.md&split=1-2     the two tabs side by side
 *   ...&float=2.90.120.600.480           the second floating, at x.y.w.h
 *   #json?json=data.json&1=report.pdf    each section remembers its own
 *
 * It sits after the #, not in a ?query before it: a query is sent to the web
 * server with every reload, and file names are nobody's business but yours.
 * Only names are written; the contents come back from the library. When two
 * records share a name, the record's id is added after a "~".
 */
import { on, EVENTS } from '../core/bus.js';
import { hashParams, setHashParams } from '../core/router.js';
import {
  activeWs, compares, drawings, files, htmldocs, jsondocs, workspaces, writedocs,
  panesIn
} from '../core/state.js';
import { toast } from '../core/toast.js';
import { restorePane } from './panes.js';
import { addWorkspace, floatTabs, selectWorkspace, splitTabs } from './workspaces.js';

const SECTIONS = {
  json: () => jsondocs,
  html: () => htmldocs,
  write: () => writedocs,
  canvas: () => drawings,
  compare: () => compares
};
const MAX_TABS = 50;           // a hand-typed address must not build thousands

const open = {};               // section -> id of the record open in it
let restored = false, timer = null;

/** A view says which record it has open; null for none. */
export function setOpen(section, id) { open[section] = id; queueSync(); }
/** The record a section had open, including before a reload. */
export function lastOpen(section) {
  return SECTIONS[section]().find(r => r.id === open[section]) || null;
}

/* ---------- Names ---------- */

const token = (list, rec) =>
  list.some(r => r !== rec && r.name === rec.name) ? rec.name + '~' + rec.id : rec.name;

const when = (r) => r.openedAt || r.updatedAt || 0;
function find(list, wanted) {
  const byId = list.find(r => wanted === r.name + '~' + r.id);
  if (byId) return byId;
  return list.filter(r => r.name === wanted).sort((a, b) => when(b) - when(a))[0] || null;
}

/* ---------- Writing the address ---------- */

function sync() {
  const params = new URLSearchParams();
  const tabs = workspaces.length > 1;
  workspaces.forEach((w, t) => {
    panesIn(w.id)
      .map(p => files.find(f => f.id === p.fileId))
      .filter(Boolean)
      .forEach((rec, i) => params.set((tabs ? (t + 1) + '.' : '') + (i + 1), token(files, rec)));
  });
  if (tabs) params.set('tab', String(workspaces.findIndex(w => w.id === activeWs) + 1));
  const numbered = workspaces.map((w, i) => ({ w, n: i + 1 }));
  const split = numbered.filter(t => t.w.split).map(t => t.n);
  if (split.length) params.set('split', split.join('-'));
  const floats = numbered.filter(t => t.w.floating).map(({ w, n }) =>
    [n, w.geom.x, w.geom.y, w.geom.w, w.geom.h].map(v => Math.max(0, Math.round(v))).join('.'));
  if (floats.length) params.set('float', floats.join('-'));
  Object.keys(SECTIONS).forEach(key => {
    const rec = lastOpen(key);
    if (rec) params.set(key, token(SECTIONS[key](), rec));
  });
  setHashParams(params.toString());
}

/* One write per burst of events, once whatever caused them has settled. */
function queueSync() {
  if (!restored) return;       // not before the old address has been read
  clearTimeout(timer);
  timer = setTimeout(sync, 0);
}

/* ---------- Reading it back ---------- */

/** Reopen what the address names. Called once, when the library is loaded. */
export function restoreSession() {
  const params = hashParams();
  const missing = [];

  const docs = [...params]
    .map(([key, name]) => ({ at: /^(?:(\d+)\.)?(\d+)$/.exec(key), name }))
    .filter(d => d.at)
    .map(d => ({ tab: Number(d.at[1] || 1), pos: Number(d.at[2]), name: d.name }))
    .filter(d => d.tab >= 1 && d.tab <= MAX_TABS)
    .sort((a, b) => a.tab - b.tab || a.pos - b.pos);
  const front = Math.min(MAX_TABS, Number(params.get('tab')) || 1);
  const isTab = (n) => Number.isInteger(n) && n >= 1 && n <= MAX_TABS;
  const split = [...new Set((params.get('split') || '').split('-').map(Number).filter(isTab))];
  const floats = (params.get('float') || '').split('-').map(f => f.split('.').map(Number))
    .filter(f => f.length === 5 && isTab(f[0]) && f.every(Number.isFinite));
  const count = Math.max(front, ...docs.map(d => d.tab), ...split, ...floats.map(f => f[0]));
  while (workspaces.length < count) addWorkspace(null, { quiet: true });

  docs.forEach(d => {
    const rec = find(files, d.name);
    if (rec) restorePane(rec, workspaces[d.tab - 1].id);
    else missing.push(d.name);
  });
  if (split.length > 1) splitTabs(split.map(n => workspaces[n - 1].id));
  floats.forEach(([n, x, y, w, h]) => floatTabs([workspaces[n - 1].id], { x, y, w, h }));
  selectWorkspace((workspaces[front - 1] || workspaces[0]).id);

  /* The other sections open theirs when they are next shown. */
  Object.keys(SECTIONS).forEach(key => {
    const name = params.get(key);
    if (!name) return;
    const rec = find(SECTIONS[key](), name);
    if (rec) open[key] = rec.id;
    else missing.push(name);
  });

  if (missing.length) {
    toast('Not in this browser’s library: ' + missing.map(n => '“' + n.replace(/~[\w-]+$/, '') + '”').join(', ') + '.');
  }
  restored = true;
  queueSync();
}

[EVENTS.PANES, EVENTS.LIBRARY, EVENTS.VIEW, EVENTS.JSONDOCS, EVENTS.HTMLDOCS,
  EVENTS.WRITEDOCS, EVENTS.DRAWINGS, EVENTS.COMPARES].forEach(evt => on(evt, queueSync));
