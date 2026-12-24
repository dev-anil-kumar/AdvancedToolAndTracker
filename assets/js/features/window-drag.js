/**
 * Free windows: what a floating document and a floating reading tab share.
 *
 * A "window" is any object with { el, floating, geom }, where geom is
 * { x, y, w, h } in viewport pixels.
 */
import { DRAG_THRESHOLD, FLOAT_MIN_H, FLOAT_MIN_W } from '../core/config.js';
import { clamp } from '../core/dom.js';

/** A geometry that is big enough to use and has its title bar on screen. */
export function fitGeom(g, minY = 8) {
  const w = clamp(g.w, FLOAT_MIN_W, Math.max(FLOAT_MIN_W + 20, innerWidth - 24));
  const h = clamp(g.h, FLOAT_MIN_H, Math.max(FLOAT_MIN_H + 20, innerHeight - 80));
  return {
    x: clamp(g.x, 8, Math.max(8, innerWidth - w - 8)),
    y: clamp(g.y, minY, Math.max(minY, innerHeight - 60)),
    w: w, h: h
  };
}

export function applyGeom(win) {
  const g = win.geom;
  win.el.style.left = Math.round(g.x) + 'px';
  win.el.style.top = Math.round(g.y) + 'px';
  win.el.style.width = Math.round(g.w) + 'px';
  win.el.style.height = Math.round(g.h) + 'px';
}

export function clearGeom(win) {
  ['left', 'top', 'width', 'height', 'zIndex'].forEach(k => { win.el.style[k] = ''; });
}

/**
 * Drag a title bar: a docked window floats once you pull it, a floating one
 * moves. `float(geom)` must set win.geom and win.floating.
 */
export function dragWindow(e, win, { float, minY = 0, onDone }) {
  if (e.button != null && e.button !== 0) return;
  if (e.target.closest && e.target.closest('button')) return;

  const head = e.currentTarget;
  const rect = win.el.getBoundingClientRect();
  const startX = e.clientX, startY = e.clientY;
  const offX = startX - rect.left, offY = startY - rect.top;
  let moving = win.floating;

  if (win.floating) win.geom = { x: rect.left, y: rect.top, w: rect.width, h: rect.height };
  try { head.setPointerCapture(e.pointerId); } catch (err) { /* older browsers */ }

  const move = (ev) => {
    const dx = ev.clientX - startX, dy = ev.clientY - startY;
    if (!moving) {
      if (Math.abs(dx) < DRAG_THRESHOLD && Math.abs(dy) < DRAG_THRESHOLD) return;
      moving = true;
      float({ x: rect.left, y: rect.top, w: rect.width, h: rect.height });
      win.el.classList.add('dragging');
    }
    const g = win.geom;
    g.x = clamp(ev.clientX - offX, 20 - g.w, innerWidth - 60);
    g.y = clamp(ev.clientY - offY, minY, innerHeight - 40);
    applyGeom(win);
  };
  const done = () => {
    win.el.classList.remove('dragging');
    if (win.floating) {
      const r = win.el.getBoundingClientRect();
      win.geom = { x: r.left, y: r.top, w: r.width, h: r.height };
    }
    head.removeEventListener('pointermove', move);
    head.removeEventListener('pointerup', done);
    head.removeEventListener('pointercancel', done);
    if (onDone) onDone();
  };
  head.addEventListener('pointermove', move);
  head.addEventListener('pointerup', done);
  head.addEventListener('pointercancel', done);
}
