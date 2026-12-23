import type { Rectangle } from 'electron'
import type { PickedElement } from '../../shared/nativeBrowser'

/** A picked element with where it is on the page's screen now, in CSS pixels. */
export interface PickedRect extends PickedElement {
  rect: Rectangle
}

/** The picker's own isolated world: the page's scripts never see it. */
export const PICK_WORLD = 1308

/**
 * Names an element for a person and for a script, and clips its box to what is on screen. Its text is what the page
 * shows (`innerText`): never the value of a field.
 */
const DESCRIBE = `const describe = (element) => {
  const only = (selector) => { try { return document.querySelectorAll(selector).length === 1 } catch { return false } };
  const selectorOf = () => {
    const parts = [];
    for (let node = element; node && node.nodeType === 1 && parts.length < 8; node = node.parentElement) {
      const test = node.getAttribute('data-testid');
      const own = node.id ? '#' + CSS.escape(node.id) : test ? '[data-testid="' + CSS.escape(test) + '"]' : '';
      if (own && only(own)) { parts.unshift(own); break; }
      const tag = CSS.escape(node.localName);
      const same = node.parentElement ? [...node.parentElement.children].filter((other) => other.localName === node.localName) : [];
      parts.unshift(same.length > 1 ? tag + ':nth-of-type(' + (same.indexOf(node) + 1) + ')' : tag);
      if (only(parts.join(' > '))) break;
    }
    return parts.join(' > ');
  };
  const box = element.getBoundingClientRect();
  const x = Math.max(0, box.left), y = Math.max(0, box.top);
  const width = Math.min(innerWidth, box.right) - x, height = Math.min(innerHeight, box.bottom) - y;
  if (width < 1 || height < 1) return undefined;
  const label = ['aria-label', 'alt', 'title', 'placeholder'].map((name) => element.getAttribute(name)).find(Boolean);
  const text = String(element.innerText || '').trim();
  return { tag: element.localName, selector: selectorOf(), ...(label ? { label: label.slice(0, 200) } : {}), ...(text ? { text: text.slice(0, 200) } : {}), rect: { x, y, width, height } };
};`

export const elementAt = (x: number, y: number): string => `(() => {
  ${DESCRIBE}
  const element = document.elementFromPoint(${Number(x)}, ${Number(y)});
  return element ? describe(element) : undefined;
})()`

/** Ends a pick still going on, without an element. */
export const CANCEL_PICK = `globalThis.__mousseEndPick && globalThis.__mousseEndPick(); true`

/**
 * Lights up the element under the mouse and settles with the one clicked, or undefined on Escape or `CANCEL_PICK`. A
 * clear sheet over the page takes the mouse meanwhile, so the click never reaches the page. The page's scripts can reach
 * the sheet, so only the person's own input counts (`isTrusted`), never an event a script made. An open modal dialog
 * takes no input for anything outside it: the sheet then lies in that dialog, and with no place that takes the mouse
 * there is no pick. It settles once the page drew without the sheet, so a picture taken next shows only the page.
 */
export const PICK_ELEMENT = `new Promise((settle) => {
  ${DESCRIBE}
  if (globalThis.__mousseEndPick) globalThis.__mousseEndPick();
  const sheet = document.createElement('div');
  sheet.style.cssText = 'all:initial;position:fixed;inset:0;width:auto;height:auto;margin:0;border:0;padding:0;background:transparent;z-index:2147483647;cursor:crosshair';
  sheet.popover = 'manual';
  const root = sheet.attachShadow({ mode: 'closed' });
  const mark = document.createElement('div');
  mark.style.cssText = 'position:fixed;display:none;box-sizing:border-box;border:2px solid #8b5cf6;border-radius:3px;background:rgba(139,92,246,.16);pointer-events:none';
  root.append(mark);
  let current = null, at = null;
  const under = (x, y) => {
    sheet.style.pointerEvents = 'none';
    const element = document.elementFromPoint(x, y);
    sheet.style.pointerEvents = 'auto';
    return element;
  };
  const show = () => {
    if (!at) return;
    current = under(at.x, at.y);
    const box = current && current.getBoundingClientRect();
    mark.style.display = box ? 'block' : 'none';
    if (box) Object.assign(mark.style, { left: box.left + 'px', top: box.top + 'px', width: box.width + 'px', height: box.height + 'px' });
  };
  const stop = (event) => { event.preventDefault(); event.stopImmediatePropagation(); };
  const move = (event) => { if (!event.isTrusted) return; at = { x: event.clientX, y: event.clientY }; show(); };
  const click = (event) => { stop(event); if (!event.isTrusted) return; at = { x: event.clientX, y: event.clientY }; show(); end(current); };
  const key = (event) => { if (event.isTrusted && event.key === 'Escape') { stop(event); end(null); } };
  const end = (element) => {
    globalThis.__mousseEndPick = undefined;
    removeEventListener('keydown', key, true);
    removeEventListener('scroll', show, true);
    sheet.remove();
    const picked = element ? describe(element) : undefined;
    if (!picked) return settle(undefined);
    requestAnimationFrame(() => requestAnimationFrame(() => settle(picked)));
    // A tab hidden meanwhile draws no frames.
    setTimeout(() => settle(picked), 500);
  };
  globalThis.__mousseEndPick = () => end(null);
  for (const type of ['mousedown', 'mouseup', 'pointerdown', 'pointerup', 'auxclick', 'dblclick']) sheet.addEventListener(type, stop);
  sheet.addEventListener('contextmenu', (event) => { stop(event); if (event.isTrusted) end(null); });
  sheet.addEventListener('mousemove', move);
  sheet.addEventListener('click', click);
  addEventListener('keydown', key, true);
  addEventListener('scroll', show, true);
  const covers = (parent) => {
    parent.append(sheet);
    sheet.showPopover();
    return sheet.getRootNode().elementFromPoint(innerWidth / 2, innerHeight / 2) === sheet;
  };
  const modals = (within) => [...within.querySelectorAll('*')].flatMap((element) => [
    ...(element.matches('dialog:modal') ? [element] : []), ...(element.shadowRoot ? modals(element.shadowRoot) : [])]);
  if (!covers(document.documentElement) && !modals(document).some(covers)) end(null);
})`
