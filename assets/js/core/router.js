/**
 * Which of the three views is on screen, reflected in the URL hash so the
 * browser's Back button works. Emits VIEW; it never renders anything itself.
 */
import { $ } from './dom.js';
import { emit, EVENTS } from './bus.js';

export const VIEWS = {
  home:  { tab: 'tab-home',  view: 'view-home' },
  read:  { tab: 'tab-read',  view: 'view-read' },
  notes: { tab: 'tab-notes', view: 'view-notes' },
  canvas: { tab: 'tab-canvas', view: 'view-canvas' },
  json: { tab: 'tab-json', view: 'view-json' },
  html: { tab: 'tab-html', view: 'view-html' },
  compare: { tab: 'tab-compare', view: 'view-compare' },
  write: { tab: 'tab-write', view: 'view-write' }
};
export const tabOrder = ['home', 'read', 'notes', 'write', 'canvas', 'json', 'html', 'compare'];
let current = 'home';
let params = '';                // what is open, after the view: #read?1=a.md

const address = () => '#' + current + (params ? '?' + params : '');

export function route(name, opts) {
  const options = opts || {};
  if (!VIEWS[name]) name = 'home';
  current = name;
  tabOrder.forEach(key => {
    const on = key === name;
    const tab = $('#' + VIEWS[key].tab);
    tab.setAttribute('aria-selected', String(on));
    tab.tabIndex = on ? 0 : -1;
    $('#' + VIEWS[key].view).hidden = !on;
  });
  document.body.dataset.view = name;
  if (options.focusTab) $('#' + VIEWS[name].tab).focus();
  if (hashView() !== name) {
    if (options.replace) history.replaceState(null, '', address());
    else location.hash = address();
  }
  emit(EVENTS.VIEW, name);
}
export function hashView() {
  const h = (location.hash || '').replace(/^#\/?/, '').split('?')[0];
  return VIEWS[h] ? h : null;
}
/** The part of the address after the view, as it stands. */
export function hashParams() {
  const at = location.hash.indexOf('?');
  return new URLSearchParams(at < 0 ? '' : location.hash.slice(at + 1));
}
/** Say what is open, without adding a step to the Back button. */
export function setHashParams(next) {
  params = next;
  if (location.hash !== address()) history.replaceState(null, '', address());
}
addEventListener('hashchange', () => {
  const v = hashView();
  /* A dead link inside a document (#nowhere) must not lose the reader's place. */
  if (!v) history.replaceState(null, '', address());
  if (v && v !== current) route(v);
});




/** The view currently on screen. */
export function currentView() { return current; }
