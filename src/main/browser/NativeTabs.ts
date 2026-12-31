import {
  BROWSER_DOWNLOAD_MAX_RECORDS,
  BROWSER_HOST_MAX_PAGE_TEXT_CHARS,
  BROWSER_HOST_MAX_TABS,
  BROWSER_HOST_MAX_TITLE_LENGTH,
  BrowserHostTransportError,
  parseBrowserHostFocus,
  type BrowserHostDownloadRecord,
  type BrowserHostDownloads,
  type BrowserHostFocus,
  type BrowserHostInput,
  type BrowserHostInputKey,
  type BrowserHostPageSize,
  type BrowserHostViewport
} from '../../shared/browserHostTransport'
import { randomUUID } from 'node:crypto'
import { browserPartition } from '../../shared/browserPartition'
import { rmSync, statSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { markWebContentsRole } from '../diagnostics/webContentsRoles'
import { ensureDownloadDir, pickDownloadPath, safeDownloadFilename } from './downloads'
import { applyBrowserIdentity } from './browserIdentity'
import { focusKey } from './focusKey'
import { CANCEL_PICK, PICK_ELEMENT, PICK_WORLD, elementAt, type PickedRect } from './elementPicker'
import { pageIcon } from './pageIcon'
import { BaseWindow, BrowserWindow, WebContentsView, session as electronSession, type ContextMenuParams, type DownloadItem, type NativeImage, type NavigationEntry, type Rectangle, type Session, type WebContents, type WebFrameMain } from 'electron'
import { isWebUrl, type BrowserSession, type NativeBrowserHistoryAction, type NativeBrowserTab } from '../../shared/nativeBrowser'

/**
 * Who a tab belongs to: one thread of one profile, and only that thread reaches it. `session` says only where its site
 * data lives; a shared session grants no thread another's tabs.
 */
export interface BrowserOwner {
  profileId: string
  threadId: string
  session: BrowserSession
}

/** The tabs one thread of one profile may reach. */
export type TabScope = Pick<BrowserOwner, 'profileId' | 'threadId'>

export type TabMount =
  | { kind: 'hidden' }
  | { kind: 'panel'; window: BrowserWindow; bounds: Rectangle }

type Tab = {
  view: WebContentsView
  mount: TabMount
  owner: BrowserOwner
  openerId?: string
  /** A window its opener opened to talk to (a sign-in pop-up): it closes with its opener. A link's tab stays. */
  tied?: true
  /** The site's icon (a `data:` address) and the origin it is of. */
  icon?: { origin: string; data: string }
  documentVersion: number
  /** Counts the pages the tab went to (`pageVersion`). */
  pageVersion: number
  /** Counts the pages the tab has shown (`pageCount`). */
  pageCount: number
  /** Someone else controls the tab: a person's own input here is blocked (`setLocked`). */
  locked: boolean
  /** The transparent view laid over the tab where it is shown while locked. */
  shield?: { view: WebContentsView; parent: BrowserWindow }
  /** Folder where downloads from this tab save automatically (no Save dialog). Absent: downloads are cancelled. */
  downloadDir?: string
  /** Downloads its page started (saved, cancelled or failed). */
  downloads?: BrowserHostDownloads
  /** Where remote input pressed the left button and has not let go yet (a long press dragging), in 0..1 of the view. */
  pressed?: { x: number; y: number }
  /** Where the keyboard was at the last focus read, and how many times it moved in this document (`focus`). */
  focusRead?: { version: number; at: string; moves: number }
  /** Phone viewport emulation while a phone holds control (`setPageSize`), absent for the desktop layout. */
  pageSize?: BrowserHostPageSize
  /** The page's size changed since its last picture. */
  resized?: boolean
  /** A picture of the page was taken, so it has drawn at least once. */
  drawn?: boolean
  /** Set while the small preview shows the tab (`preview`): runs out once no picture was asked for a while. */
  previewed?: ReturnType<typeof setTimeout>
  readyForEmulation: boolean
  /** Requested http(s) URL while a main-frame navigation is pending. */
  pendingUrl?: string
  /** When the tab was last shown, watched, read, acted in or held (`unloadIdle`). */
  usedAt: number
  /** What someone did in this page, so it may hold something of theirs (`holdsWork`). */
  touched?: 'pressed' | 'typed'
  /** Downloads of its page still on their way. */
  downloading: number
  /** Its page was unloaded to save memory: what brings it back (`awake`). `view` is then the closed one. */
  unloaded?: { entries: NavigationEntry[]; index: number }
  /** An unloaded page is on its way back: it is the page the tab had, not a new one. */
  restoring?: boolean
}

/** What the registry tells its host. Each callback names a tab that is still listed, except `closed`. */
export interface NativeTabEvents {
  /**
   * A page opened a child window (a sign-in, a link to a new tab): the child is a tab of the same owner, in the same
   * session, until it closes. `background`: the page opened it behind (a Ctrl/Cmd or middle click), not in front.
   */
  popup?(openerId: string, id: string, options: { background: boolean }): void
  /** A page asks for a new tab; false refuses it (the caps on tabs pages open). */
  mayOpenPage?(openerId: string): boolean
  /** A page's new tab was refused because too many are open. */
  pageRefused?(openerId: string): void
  /** The person pressed or typed on a tab while someone else controls it. */
  blocked?(id: string): void
  /** The person pressed or typed on a tab nobody else controls; scrolling is only reading. */
  used?(id: string): void
  /** The person asked for the page's menu (a right click), at a point of the tab's view. */
  contextMenu?(id: string, params: ContextMenuParams): void
  /** The tab's address, title, loading or history changed. */
  changed?(id: string): void
  /** Whether nobody holds the tab for something still going on in it (an agent at work, an open ask). */
  mayUnload?(id: string): boolean
  /** A download of the tab ended, saved or not. */
  downloaded?(id: string, record: BrowserHostDownloadRecord): void
  /** The tab ended: closed here, or its page closed itself (`itself`). `nextId`: its neighbour in the thread's order. */
  closed?(id: string, tab: { owner: BrowserOwner; openerId?: string; nextId?: string; itself?: true }): void
}

/** The most tabs one profile holds, of every kind: the service lists them all in one answer, which holds no more. */
export const TABS_PER_PROFILE = BROWSER_HOST_MAX_TABS

/** How long nobody needs a hidden tab before its page is unloaded, and how often that is looked at. */
export const UNLOAD_AFTER_MS = 10 * 60_000
const UNLOAD_LOOK_MS = 60_000
/** How long a page may take to say whether it holds something of a person's; one that does not answer stays. */
const HOLDS_WORK_MS = 2000

/**
 * `focusOnNavigation` off: Electron otherwise gives a view the keyboard at every page it loads (a shield's blank page
 * too), so a tab an agent browses in would take it from the message box someone types in.
 */
const guestPreferences = { sandbox: true, contextIsolation: true, nodeIntegration: false, focusOnNavigation: false } as const
/** A shield's own throwaway session: it loads nothing but a blank page, with scripts off. */
const SHIELD_PARTITION = 'browser-shield'

const ELECTRON_KEY_CODES: Readonly<Record<BrowserHostInputKey, string>> = {
  Enter: 'Enter',
  Backspace: 'Backspace',
  Tab: 'Tab',
  Escape: 'Escape',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  Delete: 'Delete'
}

/**
 * The nine keys as Chrome's DevTools protocol sends them, for a frame of another site that has the keyboard: Electron's
 * `sendInputEvent` delivers keys only to the main page, so they never reach such a frame.
 */
const DEVTOOLS_KEYS: Readonly<Record<BrowserHostInputKey, { key: string; code: string; windowsVirtualKeyCode: number; text?: string }>> = {
  Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
  Backspace: { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 },
  Tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 },
  Delete: { key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 }
}

/** Mousse's own isolated world in a tab's page: the page's scripts never see what runs there, nor it theirs. */
const FOCUS_WORLD = 1307
/** How long a focus read may take (a page stuck in a dialog never answers). */
const FOCUS_READ_MS = 1000
/** Bounded wait for a still-loading page to finish or show visible text during observation. */
const CONTENT_WAIT_MS = 1000
/**
 * Reads bounded visible page text in Mousse's isolated world without raw debugger access, with what its fields hold in
 * brackets, passwords included. Leaves out scripts, styles, hidden elements and frames. What may hold part of a saved
 * password Mousse typed reads as `[hidden]`: anything typed in the page it went to, until that page is loaded anew
 * (`MARK_SIGNED_IN`), and every password field on a site it was typed on (`signInSite`).
 */
const pageTextScript = (maxChars: number, signInSite: boolean): string => `(() => {
  const MAX_CHARS = ${maxChars};
  const SIGNED_IN = !!globalThis.__mousseSignedIn;
  const SIGN_IN_SITE = ${signInSite};
  const MAX_DEPTH = 32;
  const MAX_NODES = 4000;
  const SKIP_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'META', 'LINK', 'TITLE',
    'SVG', 'MATH', 'IFRAME', 'FRAME', 'OBJECT', 'EMBED', 'CANVAS', 'AUDIO', 'VIDEO', 'DATALIST'
  ]);
  const BLOCK_TAGS = new Set([
    'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'BR', 'DD', 'DETAILS', 'DIALOG',
    'DIV', 'DL', 'DT', 'FIELDSET', 'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM',
    'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HEADER', 'HR', 'LI', 'MAIN', 'NAV',
    'OL', 'P', 'PRE', 'SECTION', 'SUMMARY', 'TABLE', 'TD', 'TH', 'TR', 'UL'
  ]);
  const out = [];
  let len = 0;
  let nodes = 0;
  let truncated = false;
  let pendingSpace = false;
  let pendingBreak = false;
  const pushText = (raw, asTyped) => {
    if (truncated) return;
    const clean = asTyped ? raw : String(raw || '').replace(/\\s+/g, ' ');
    if (!clean) return;
    const trimmedStart = clean.startsWith(' ');
    const trimmedEnd = clean.endsWith(' ');
    const body = clean.trim();
    if (!body) {
      if (len > 0) pendingSpace = true;
      return;
    }
    let prefix = '';
    if (len > 0) {
      if (pendingBreak) prefix = '\\n';
      else if (pendingSpace || trimmedStart) prefix = ' ';
    }
    const piece = prefix + body;
    if (len + piece.length > MAX_CHARS) {
      const room = MAX_CHARS - len;
      if (room > 0) out.push(piece.slice(0, room));
      len = MAX_CHARS;
      truncated = true;
      return;
    }
    out.push(piece);
    len += piece.length;
    pendingBreak = false;
    pendingSpace = trimmedEnd;
  };
  const hidden = (el) => {
    if (el.hidden) return true;
    const ariaHidden = el.getAttribute && el.getAttribute('aria-hidden');
    if (ariaHidden === 'true') return true;
    try {
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || style.opacity === '0') return true;
    } catch (error) {
      return false;
    }
    return false;
  };
  const pushField = (text) => {
    pendingSpace = len > 0;
    pushText('[' + text + ']', true);
    pendingSpace = true;
  };
  const readField = (field) => {
    const type = field.tagName === 'INPUT' ? field.type : '';
    if (type === 'hidden') return;
    if (type === 'checkbox' || type === 'radio') return pushField(field.checked ? 'x' : ' ');
    const chosen = field.tagName === 'SELECT';
    const value = chosen ? Array.from(field.selectedOptions, (each) => each.label).join(', ') : field.value;
    const typed = !chosen && type !== 'submit' && type !== 'button' && type !== 'reset';
    const secret = (SIGNED_IN && typed) || (SIGN_IN_SITE && type === 'password');
    if (value.trim()) pushField(secret ? 'hidden' : value);
  };
  const walk = (node, depth) => {
    if (!node || truncated || depth > MAX_DEPTH || ++nodes > MAX_NODES) {
      if (nodes > MAX_NODES) truncated = true;
      return;
    }
    if (node.nodeType === 3) {
      pushText(node.nodeValue);
      return;
    }
    if (node.nodeType !== 1 && node.nodeType !== 11) return;
    if (node.nodeType === 1) {
      const tag = node.tagName;
      if (SKIP_TAGS.has(tag)) return;
      if (hidden(node)) return;
      if ((tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') && 'value' in node) {
        readField(node);
        return;
      }
      if (SIGNED_IN && node.isContentEditable) {
        if (node.textContent.trim()) pushField('hidden');
        return;
      }
      const block = BLOCK_TAGS.has(tag);
      if (block && len > 0) pendingBreak = true;
      if (tag === 'BR' || tag === 'HR') return;
      if (tag === 'DETAILS' && !node.open) {
        for (let child = node.firstChild; child; child = child.nextSibling) {
          if (child.nodeType === 1 && child.tagName === 'SUMMARY') { walk(child, depth + 1); break; }
        }
        if (block && len > 0) pendingBreak = true;
        return;
      }
      if (node.shadowRoot) walk(node.shadowRoot, depth + 1);
      for (let child = node.firstChild; child; child = child.nextSibling) {
        walk(child, depth + 1);
        if (truncated) break;
      }
      if (block && len > 0) pendingBreak = true;
      return;
    }
    for (let child = node.firstChild; child; child = child.nextSibling) {
      walk(child, depth + 1);
      if (truncated) break;
    }
  };
  if (document.body) walk(document.body, 0);
  return { text: out.join('').trimEnd(), truncated };
})()`
/**
 * After a sign-in typing failed, how long until the page it went to is swept once more: typing still in that page's
 * process (its main thread was busy) lands in that time.
 */
const SIGN_IN_SETTLE_MS = 300
/** How long a tab counts as previewed after a picture for its preview: longer than the longest gap between two. */
const PREVIEWED_MS = 6000
/** How long a hidden tab waits for its page to draw a wheel's scroll. */
const WHEEL_SETTLE_MS = 1500
/** Resolves once the page drew two more frames. */
const AFTER_TWO_FRAMES = 'new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))'
/** How long one input through the DevTools protocol may take before it is given up and the protocol let go. */
const DEVTOOLS_INPUT_MS = 1500
/** How long a page may take to let the tab leave it; Chrome itself stops waiting for its answer after a second. */
const LEAVE_MS = 2000
/** Chrome's code for a load that was given up (stopped, replaced, or it became a download). */
const ERR_ABORTED = -3
/** Keys that change nothing in a page: they scroll it, or only go with another key. */
const READING_KEYS: ReadonlySet<string> = new Set(['Shift', 'Control', 'Alt', 'Meta', ' ', 'PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'])
/**
 * Whether this document holds something that a reload could lose: words stand in a field, a file is chosen, or it objects
 * to being left (`beforeunload`, which editors and uploads use). `typed`: someone typed in the page, so any words count;
 * else only those the page did not come with. (Some pages, React's among them, make typed words the field's own default.)
 * A search field does not count: its words stay long after the search. Open shadow roots are looked into.
 */
const holdsWorkScript = (typed: boolean): string => `((typed) => {
  const wordless = ['hidden', 'search', 'button', 'submit', 'reset', 'image', 'checkbox', 'radio', 'range', 'color'];
  const held = (el) => {
    if (el.tagName === 'INPUT' && el.type === 'file') return el.files.length > 0;
    if (el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && !wordless.includes(el.type)))
      return el.value !== '' && (typed || el.value !== el.defaultValue) && !el.closest('search, [role="search"], [role="searchbox"]');
    return typed && el.isContentEditable && el.textContent.trim() !== '';
  };
  const holds = (root) => {
    for (const el of root.querySelectorAll('*')) if (held(el) || (el.shadowRoot && holds(el.shadowRoot))) return true;
    return false;
  };
  if (holds(document)) return true;
  // Asked last, only of a page about to go: some act on it as if they were left already.
  const leaving = document.createEvent('BeforeUnloadEvent');
  leaving.initEvent('beforeunload', false, true);
  window.dispatchEvent(leaving);
  return leaving.defaultPrevented || !!leaving.returnValue;
})(${typed})`

/** Whether a history entry is the answer to a submitted form: loading it again asks for another page. */
function answersForm(entry: NavigationEntry | undefined): boolean {
  const state = Buffer.from(entry?.pageState ?? '', 'base64')
  return ['application/x-www-form-urlencoded', 'multipart/form-data', 'text/plain'].some((type) => state.includes(Buffer.from(type, 'utf16le')))
}

/** Focus changes counted within one document; the document version counts above them, so generations only rise. */
const FOCUS_PER_DOCUMENT = 2 ** 20
/**
 * Reads only the kind of field that has the keyboard, never its value, name or label, and counts each change of the
 * focused element or its kind in this document. Open shadow roots and same-origin frames are looked into; a frame of
 * another origin cannot be, so it reads as a password field, the kind typing treats most carefully.
 */
const focusScript = (global: string): string => `(() => {
  const state = globalThis.${global} || (globalThis.${global} = { element: null, kind: 'none', count: 0, doc: Math.random().toString(36).slice(2) + Date.now().toString(36) });
  let element = document.activeElement;
  let kind = 'none';
  for (let depth = 0; element && depth < 16; depth++) {
    if (element.shadowRoot && element.shadowRoot.activeElement) { element = element.shadowRoot.activeElement; continue; }
    const tag = element.tagName;
    if (tag === 'IFRAME' || tag === 'FRAME') {
      let inner = null;
      try { inner = element.contentDocument && element.contentDocument.activeElement; } catch (error) { inner = null; }
      if (inner && inner !== element.contentDocument.body) { element = inner; continue; }
      if (!element.contentDocument) kind = 'password';
      break;
    }
    if (tag === 'OBJECT' || tag === 'EMBED') { kind = 'password'; break; }
    if (tag === 'INPUT') {
      const type = String(element.type || 'text').toLowerCase();
      kind = type === 'password' ? 'password'
        : ['checkbox', 'radio', 'button', 'submit', 'reset', 'image', 'file', 'range', 'color', 'hidden'].includes(type) ? 'none' : 'text';
    } else if (tag === 'TEXTAREA') kind = 'textarea';
    else if (element.isContentEditable) kind = 'contenteditable';
    break;
  }
  if (element !== state.element || kind !== state.kind) { state.element = element; state.kind = kind; state.count += 1; }
  return { kind, count: state.count, doc: state.doc };
})()`
/** Read in Mousse's own world of the main page. */
const FOCUS_SCRIPT = focusScript('__mousseFocus')
/**
 * Read in a frame of another site that has the keyboard, in that frame's own page (a frame has no world of Mousse's):
 * moves between its fields count there, which the main page cannot see.
 */
const FRAME_FOCUS_SCRIPT = focusScript('__mousseFrameFocus')

/** Marks the page a saved password is about to be typed in, for its reads (`pageTextScript`). */
const MARK_SIGNED_IN = 'globalThis.__mousseSignedIn = true'

/**
 * Where a saved sign-in password would go: the focused field (through open shadow roots and same-origin frames), whether
 * it is a password field, and its document's origin, read in Mousse's own world so the page cannot fake them. The field
 * is kept there for `signInTyped`. A field inside a frame of another origin cannot be read from the page, so it never
 * qualifies there; a frame of another site with the keyboard runs this in its own page instead (`signInRefusal`).
 * Marks the page too, in this one step, so the keyboard gets no more time to move before the typing.
 */
const SIGN_IN_FIELD = `(() => {
  let element = document.activeElement;
  for (let depth = 0; element && depth < 16; depth++) {
    if (element.shadowRoot && element.shadowRoot.activeElement) { element = element.shadowRoot.activeElement; continue; }
    if (element.tagName === 'IFRAME' || element.tagName === 'FRAME') {
      let inner = null;
      try { inner = element.contentDocument && element.contentDocument.activeElement; } catch (error) { inner = null; }
      if (!inner || inner === element.contentDocument.body) return { password: false, origin: '' };
      element = inner;
      continue;
    }
    break;
  }
  const password = !!element && element.tagName === 'INPUT' && String(element.type).toLowerCase() === 'password';
  const doc = element && element.ownerDocument;
  if (password) ${MARK_SIGNED_IN};
  globalThis.__mousseSignInField = password ? { field: element, before: String(element.value).length } : null;
  globalThis.__mousseSignInSweep = password
    ? { doc, fields: Array.from(doc.querySelectorAll('input, textarea'), (each) => [each, String(each.value).length]) }
    : null;
  return { password, origin: doc ? String(doc.location.origin) : '' };
})()`

/**
 * After a sign-in typing failed: every field of the page \`SIGN_IN_FIELD\` checked that grew by at least the password's
 * \`length\` since that check is emptied (typing still in that page's process lands after the first check). Answers how
 * many it emptied.
 */
const signInSweep = (length: number): string => `((length) => {
  const kept = globalThis.__mousseSignInSweep;
  globalThis.__mousseSignInSweep = null;
  if (!kept) return 0;
  const before = new Map(kept.fields);
  let emptied = 0;
  for (const each of kept.doc.querySelectorAll('input, textarea')) {
    if (String(each.value).length >= (before.get(each) || 0) + length) { each.value = ''; emptied += 1; }
  }
  return emptied;
})(${length})`

/**
 * After a saved password of \`length\` characters was typed: whether it landed whole in the field \`SIGN_IN_FIELD\` checked,
 * which still has the keyboard and is still a password field. If not, any of it in that field is cleared. If so, the
 * field is watched and cleared if the page turns it into a plain field (a "show password" button), so the password
 * never shows on the page or in a picture of it.
 */
const signInTyped = (length: number, focused = true): string => `((length, focused) => {
  const kept = globalThis.__mousseSignInField;
  globalThis.__mousseSignInField = null;
  if (!kept) return { typed: false };
  const { field, before } = kept;
  let element = document.activeElement;
  for (let depth = 0; element && depth < 16; depth++) {
    if (element.shadowRoot && element.shadowRoot.activeElement) { element = element.shadowRoot.activeElement; continue; }
    if (element.tagName === 'IFRAME' || element.tagName === 'FRAME') {
      let inner = null;
      try { inner = element.contentDocument && element.contentDocument.activeElement; } catch (error) { inner = null; }
      if (!inner || inner === element.contentDocument.body) break;
      element = inner;
      continue;
    }
    break;
  }
  const password = String(field.type).toLowerCase() === 'password';
  const here = focused && element === field;
  if (!here || !password || !field.isConnected || String(field.value).length !== before + length) {
    if (!password || String(field.value).length !== before) field.value = '';
    return { typed: false, here };
  }
  const observer = new MutationObserver(() => {
    if (String(field.type).toLowerCase() === 'password') return;
    field.value = '';
    observer.disconnect();
  });
  observer.observe(field, { attributes: true, attributeFilter: ['type'] });
  globalThis.__mousseSignInSweep = null;
  return { typed: true, here };
})(${length}, ${focused})`

/** Text that went to the wrong place: the focused field of the frame that has the keyboard is emptied. */
const CLEAR_FOCUSED = `(() => {
  let element = document.activeElement;
  for (let depth = 0; element && element.shadowRoot && element.shadowRoot.activeElement && depth < 16; depth++) element = element.shadowRoot.activeElement;
  if (!element) return false;
  if (element.tagName === 'INPUT' || element.tagName === 'TEXTAREA') { element.value = ''; return true; }
  if (element.isContentEditable) { document.execCommand('undo'); return true; }
  return false;
})()`

/** The frame of another site (another process) that has `page`'s keyboard, or undefined while the page itself has it. */
function otherSiteFrame(page: WebContents): WebFrameMain | undefined {
  const frame = page.focusedFrame
  return frame && frame !== page.mainFrame && frame.processId !== page.mainFrame.processId ? frame : undefined
}

function countOf(read: unknown): number | undefined {
  const count = (read as { count?: unknown } | null | undefined)?.count
  return typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 ? count : undefined
}

function sameFrame(a: WebFrameMain | null | undefined, b: WebFrameMain): boolean {
  return !!a && a.processId === b.processId && a.routingId === b.routingId
}

/** The site of a tab's page as the page itself names it (`location.origin`), which a sign-in is checked against. */
const siteOf = (page: WebContents): string => {
  try {
    return new URL(page.getURL()).origin
  } catch {
    return ''
  }
}

/** Finds `text` with any run of spaces for its own: page text is read with its spaces collapsed. */
const spacedPattern = (text: string): string =>
  text.split(/\s+/).map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+')

/** `text` with `password` dotted out, and when the read was `cut` short, also the start of it that the text ends with. */
function dotOut(text: string, password: string, cut: boolean): string {
  const dots = (found: string): string => '•'.repeat(found.length)
  const whole = password.trim()
  if (!whole) return text
  const shown = text.replace(new RegExp(spacedPattern(whole), 'g'), dots)
  for (let length = whole.length - 1; cut && length > 0; length--) {
    const start = new RegExp(`${spacedPattern(whole.slice(0, length))}$`)
    if (start.test(shown)) return shown.replace(start, dots)
  }
  return shown
}

const hostOf = (origin: string): string => {
  try {
    return new URL(origin).host || 'another page'
  } catch {
    return 'another page'
  }
}

/** How much smaller a page laid out at a phone's size is drawn, so that all of it fits where the tab is shown. */
function shownScale({ mount, pageSize }: Tab): number {
  if (!pageSize || mount.kind === 'hidden') return 1
  return Math.min(1, mount.bounds.width / pageSize.width, mount.bounds.height / pageSize.height)
}

/** The part of the tab's view its page is drawn in: pictures show it, and the places of remote input are in it. */
function shownArea(tab: Tab): Rectangle {
  const { width, height } = tab.view.getBounds()
  if (!tab.pageSize || tab.mount.kind === 'hidden') return { x: 0, y: 0, width, height }
  const scale = shownScale(tab)
  return {
    x: 0, y: 0,
    width: Math.min(width, Math.max(1, Math.round(tab.pageSize.width * scale))),
    height: Math.min(height, Math.max(1, Math.round(tab.pageSize.height * scale)))
  }
}

function viewportPoint(tab: Tab, x: number, y: number): { x: number; y: number } {
  const { width, height } = shownArea(tab)
  if (width < 1 || height < 1) throw new BrowserHostTransportError('host_error', 'Browser tab has no viewport')
  return {
    x: Math.min(width - 1, Math.max(0, Math.floor(x * width))),
    y: Math.min(height - 1, Math.max(0, Math.floor(y * height)))
  }
}

function originOf(url: string): string {
  try {
    return new URL(url).origin
  } catch {
    return ''
  }
}

function isWebPage(url: string): boolean {
  return url === 'about:blank' || isWebUrl(url)
}

/** Whether a tab's owner is the thread `scope` names. The session plays no part. */
export function inScope(owner: BrowserOwner, scope: TabScope): boolean {
  return owner.profileId === scope.profileId && owner.threadId === scope.threadId
}

/** Site permissions a tab's page gets without asking: none but writing to the clipboard. */
const ALLOWED_PERMISSIONS: ReadonlySet<string> = new Set(['clipboard-sanitized-write'])
const guardedSessions = new WeakSet<Session>()
/** Who hears of a download a tab's page started, by the page that started it. */
const downloadListeners = new WeakMap<WebContents, (item: DownloadItem) => void>()

/**
 * Electron grants every permission by default and shows its own pickers and Save dialogs: a tab's session asks no one,
 * grants none of the others, picks no device, and never shows a Save dialog (downloads save directly into the tab's
 * owning folder or are cancelled).
 */
function guardSession(session: Session): void {
  if (guardedSessions.has(session)) return
  guardedSessions.add(session)
  applyBrowserIdentity(session)
  session.setPermissionRequestHandler((_contents, permission, callback) => callback(ALLOWED_PERMISSIONS.has(permission)))
  session.setPermissionCheckHandler((_contents, permission) => ALLOWED_PERMISSIONS.has(permission))
  session.setDevicePermissionHandler(() => false)
  session.setBluetoothPairingHandler((_details, callback) => callback({ confirmed: false }))
  session.on('select-hid-device', (event, _details, callback) => {
    event.preventDefault()
    callback(null)
  })
  session.on('select-serial-port', (event, _ports, _contents, callback) => {
    event.preventDefault()
    callback('')
  })
  session.on('select-usb-device', (event, _details, callback) => {
    event.preventDefault()
    callback()
  })
  session.on('will-download', (event, item, contents) => {
    const listener = contents ? downloadListeners.get(contents) : undefined
    if (!listener) {
      event.preventDefault()
      item.cancel()
      return
    }
    listener(item)
  })
}

export { browserPartition }

function partition(owner: BrowserOwner): string {
  return browserPartition(owner.profileId, owner.session, owner.threadId)
}

function copyOwner(owner: BrowserOwner): BrowserOwner {
  const session: BrowserSession = owner.session.kind === 'bot' ? { kind: 'bot', botId: owner.session.botId } : { kind: 'thread' }
  return { profileId: owner.profileId, threadId: owner.threadId, session }
}

/** Window lifetime belongs to the shell. Only closing a tab ends its document. */
export class NativeTabs {
  private readonly tabs = new Map<string, Tab>()
  private readonly host = new BaseWindow({ show: false, width: 1024, height: 768, useContentSize: true })
  /** Pictures being taken. A `cancelled` one lets go of its tab a moment later (`done`); one for the `preview` gives way. */
  private readonly captures = new Map<Tab, { stop: AbortController; cancelled: boolean; done: Promise<void>; preview: boolean }>()
  private readonly inputs = new Map<Tab, AbortController>()
  private readonly hiddenSurfaces = new Set<Tab>()
  private readonly surfaces = new WeakSet<BrowserWindow>()
  /** Saved passwords Mousse typed in any tab, by the site they were typed on; no agent sees them there (`readText`). */
  private readonly savedTyped = new Map<string, Set<string>>()

  private readonly unloading = setInterval(() => void this.unloadIdle(), UNLOAD_LOOK_MS)

  constructor(private readonly events: NativeTabEvents = {}) {
    this.unloading.unref()
  }

  open(owner: BrowserOwner, options?: { downloadDir?: string }): string {
    if (this.countIn(owner.profileId) >= TABS_PER_PROFILE) throw new BrowserHostTransportError('busy', 'Too many browser tabs are open')
    return this.register(this.blankView(owner), copyOwner(owner), undefined, options?.downloadDir)
  }

  private blankView(owner: BrowserOwner): WebContentsView {
    const session = electronSession.fromPartition(partition(owner))
    guardSession(session)
    return new WebContentsView({ webPreferences: { ...guestPreferences, session } })
  }

  /**
   * A tab on `url` that a link of `openerId`'s page asked for from its menu: same owner, session and download folder.
   * Undefined when the caps refuse it.
   */
  openLink(openerId: string, url: string): string | undefined {
    const opener = this.awake(openerId)
    if (!isWebUrl(url)) return undefined
    if (!this.pageMayOpen(openerId, opener.owner)) return undefined
    const view = new WebContentsView({ webPreferences: { ...guestPreferences, session: opener.view.webContents.session } })
    const id = this.register(view, opener.owner, { openerId, tied: false }, opener.downloadDir)
    void this.navigate(id, url)
    return id
  }

  private pageMayOpen(openerId: string, owner: BrowserOwner): boolean {
    if (this.countIn(owner.profileId) < TABS_PER_PROFILE && this.events.mayOpenPage?.(openerId) !== false) return true
    this.events.pageRefused?.(openerId)
    return false
  }

  private recordDownload(tab: Tab, record: BrowserHostDownloadRecord): void {
    const count = (tab.downloads?.count ?? 0) + 1
    for (const [id, entry] of this.tabs) if (entry === tab) this.events.downloaded?.(id, record)
    const recent = [...(tab.downloads?.recent ?? []), record].slice(-BROWSER_DOWNLOAD_MAX_RECORDS)
    tab.downloads = {
      count,
      last: record.name,
      status: record.status,
      ...(record.path !== undefined ? { path: record.path } : {}),
      ...(record.size !== undefined ? { size: record.size } : {}),
      ...(record.error !== undefined ? { error: record.error } : {}),
      recent
    }
  }

  private handleDownload(id: string, item: DownloadItem, changed: () => void): void {
    const tab = this.tabs.get(id)
    if (!tab) {
      item.cancel()
      return
    }
    const name = safeDownloadFilename(item.getFilename())
    const fail = (status: 'cancelled' | 'failed', error: string): void => {
      this.recordDownload(tab, { name, status, error })
      changed()
    }
    const dir = tab.downloadDir ? ensureDownloadDir(tab.downloadDir) : null
    if (!dir) {
      item.cancel()
      fail('cancelled', tab.downloadDir ? 'The download folder is unavailable.' : 'No download folder is configured for this tab.')
      return
    }
    const savePath = pickDownloadPath(dir, name)
    // Calling setSavePath synchronously suppresses Electron's Save dialog.
    item.setSavePath(savePath)
    tab.downloading += 1
    // One that could be resumed (a dropped connection) is never "done" by itself: nothing here resumes it, so it failed.
    let interrupted = false
    item.on('updated', (_event, state) => {
      if (state !== 'interrupted' || interrupted) return
      interrupted = true
      item.cancel()
    })
    item.once('done', (_event, state) => {
      tab.downloading -= 1
      if (!this.tabs.get(id)) {
        if (state !== 'completed') { try { rmSync(savePath, { force: true }) } catch { /* best-effort */ } }
        return
      }
      if (state === 'completed') {
        let size = item.getReceivedBytes()
        try { size = statSync(savePath).size } catch { /* keep reported size */ }
        this.recordDownload(tab, { name, status: 'saved', path: savePath, size })
        changed()
        return
      }
      try { rmSync(savePath, { force: true }) } catch { /* best-effort */ }
      const cancelled = state === 'cancelled' && !interrupted
      fail(cancelled ? 'cancelled' : 'failed', cancelled ? 'Download was cancelled.' : 'Download failed.')
    })
  }

  private register(view: WebContentsView, owner: BrowserOwner, opened?: { openerId: string; tied: boolean }, downloadDir?: string): string {
    const openerId = opened?.openerId
    const id = randomUUID()
    this.follow(id, view, owner)
    this.tabs.set(id, {
      view,
      mount: { kind: 'hidden' },
      owner,
      documentVersion: 1,
      pageVersion: 1,
      pageCount: 1,
      locked: false,
      readyForEmulation: false,
      usedAt: Date.now(),
      downloading: 0,
      ...(opened?.tied ? { tied: true as const } : {}),
      ...(openerId ? { openerId } : {}),
      ...(downloadDir ? { downloadDir } : {})
    })
    return id
  }

  /** Puts a new page of tab `id` on the hidden host and hears what happens in it. */
  private follow(id: string, view: WebContentsView, owner: BrowserOwner): void {
    const page = view.webContents
    markWebContentsRole(page, 'browser', () => view.getBounds(), () => this.tabs.get(id)?.mount.kind === 'panel')
    const changed = () => {
      if (this.tabs.has(id)) this.events.changed?.(id)
    }
    const bumpDocument = () => {
      const tab = this.tabs.get(id)
      if (tab) tab.documentVersion += 1
    }
    page.on('did-start-loading', changed)
    page.on('did-stop-loading', () => {
      const tab = this.tabs.get(id)
      if (tab && !page.isLoading()) tab.pendingUrl = undefined
      changed()
    })
    page.on('dom-ready', () => {
      const tab = this.tabs.get(id)
      if (!tab) return
      tab.readyForEmulation = true
      if (tab.pageSize) this.applyPageSize(tab)
    })
    page.on('render-process-gone', () => {
      const tab = this.tabs.get(id)
      if (tab && page.isCrashed()) tab.readyForEmulation = false
    })
    page.on('did-start-navigation', (details) => {
      if (!details.isMainFrame) return
      const tab = this.tabs.get(id)
      if (tab && !details.isSameDocument) {
        tab.pendingUrl = isWebUrl(details.url) ? details.url : undefined
        tab.pageVersion += 1
      }
      bumpDocument()
    })
    page.on('did-navigate', () => {
      const tab = this.tabs.get(id)
      if (tab) {
        tab.pendingUrl = undefined
        tab.pageVersion += 1
        if (!tab.restoring) {
          tab.pageCount += 1
          tab.touched = undefined
        }
        tab.restoring = false
        if (tab.icon && tab.icon.origin !== originOf(page.getURL())) tab.icon = undefined
      }
      bumpDocument()
      changed()
    })
    page.on('page-favicon-updated', (_event, urls) => {
      const origin = originOf(page.getURL())
      void pageIcon(page.session, urls, origin).then((data) => {
        const tab = this.tabs.get(id)
        if (!data || !tab || page.isDestroyed() || originOf(page.getURL()) !== origin) return
        tab.icon = { origin, data }
        changed()
      })
    })
    page.on('context-menu', (_event, params) => {
      const tab = this.tabs.get(id)
      if (!tab) return
      // Its menu can paste there.
      if (params.isEditable) tab.touched = 'typed'
      this.events.contextMenu?.(id, params)
    })
    page.on('did-fail-load', (_event, code, _desc, _url, isMainFrame) => {
      if (!isMainFrame) return
      const tab = this.tabs.get(id)
      if (tab) {
        tab.pendingUrl = undefined
        // An error page took the page's place; a load that was only given up left it.
        if (code !== ERR_ABORTED && !tab.restoring) tab.pageCount += 1
        tab.restoring = false
      }
      changed()
    })
    // The page asked to stay (unsaved input): Electron shows no dialog and leaves it where it was.
    page.on('will-prevent-unload', () => {
      const tab = this.tabs.get(id)
      if (tab) tab.pendingUrl = undefined
      changed()
    })
    page.on('did-navigate-in-page', (_event, _url, isMainFrame) => {
      if (!isMainFrame) return
      const tab = this.tabs.get(id)
      if (tab) tab.pendingUrl = undefined
      bumpDocument()
      changed()
    })
    page.on('page-title-updated', changed)
    // No device picker is ever shown for a tab: Web Bluetooth's chooser is refused like the session's others.
    page.on('select-bluetooth-device', (event, _devices, callback) => {
      event.preventDefault()
      callback('')
    })
    downloadListeners.set(page, (item) => this.handleDownload(id, item, changed))
    // A backstop for the shield: while the tab is locked its page never takes a person's keys, even when it kept focus.
    // Synthetic input reaches here too, so this holds only while the page has the window's focus, which the shield takes.
    // However the page gets the keyboard while locked (its own script, a window switch), the shield takes it back.
    page.on('focus', () => {
      const tab = this.tabs.get(id)
      if (tab?.locked && tab.shield) setImmediate(() => {
        if (tab.locked && tab.shield && !tab.shield.view.webContents.isDestroyed()) tab.shield.view.webContents.focus()
      })
    })
    const used = (how: 'pressed' | 'typed') => {
      const tab = this.tabs.get(id)
      // Mousse's own input arrives here too, while it is on its way.
      if (!tab || tab.locked || tab.mount.kind === 'hidden' || this.inputs.has(tab)) return
      if (tab.touched !== 'typed') tab.touched = how
      this.events.used?.(id)
    }
    page.on('before-mouse-event', (_event, mouse) => { if (mouse.type === 'mouseDown') used('pressed') })
    page.on('before-input-event', (event, input) => {
      if (input.type === 'keyDown' && !READING_KEYS.has(input.key)) used('typed')
      const tab = this.tabs.get(id)
      if (!tab?.locked || !page.isFocused()) return
      event.preventDefault()
      tab.shield?.view.webContents.focus()
    })
    page.on('will-navigate', event => {
      if (!isWebPage(event.url)) event.preventDefault()
    })
    page.on('will-redirect', event => {
      if (event.isMainFrame && !isWebPage(event.url)) event.preventDefault()
    })
    page.setWindowOpenHandler(({ url, disposition, features }) => {
      if (!isWebPage(url) || !this.pageMayOpen(id, owner)) return { action: 'deny' }
      // A window with its own size is one the page keeps talking to; anything else is a tab in its own right.
      const tied = disposition === 'new-window' && features !== ''
      return {
        action: 'allow',
        outlivesOpener: !tied,
        overrideBrowserWindowOptions: {
          webPreferences: { ...guestPreferences, session: page.session }
        },
        createWindow: options => {
          // Adopt Electron's child so its opener, form submission and session survive.
          const child = new WebContentsView(options)
          const childId = this.register(child, owner, { openerId: id, tied }, this.tabs.get(id)?.downloadDir)
          this.events.popup?.(id, childId, { background: disposition === 'background-tab' })
          return child.webContents
        }
      }
    })
    page.once('destroyed', () => {
      const tab = this.tabs.get(id)
      if (tab?.view === view && !tab.unloaded) this.forget(id, true)
    })
    this.host.contentView.addChildView(view)
    view.setBounds({ ...this.host.getContentBounds(), x: 0, y: 0 })
  }

  private forget(id: string, itself = false): void {
    const tab = this.tabs.get(id)
    if (!tab) return
    const siblings = [...this.tabs].filter(([, other]) => inScope(other.owner, tab.owner)).map(([other]) => other)
    const at = siblings.indexOf(id)
    this.tabs.delete(id)
    clearTimeout(tab.previewed)
    // A closed page leaves no dead view on the panel it was shown in.
    const parent = tab.mount.kind === 'hidden' ? this.host : tab.mount.window
    if (!tab.unloaded && !parent.isDestroyed()) parent.contentView.removeChildView(tab.view)
    tab.locked = false
    this.syncShield(tab)
    for (const [childId, child] of this.tabs) {
      if (child.openerId === id && child.tied) this.close(childId)
    }
    const nextId = [...siblings.slice(at + 1), ...siblings.slice(0, at).reverse()].find((other) => this.tabs.has(other))
    this.events.closed?.(id, { owner: tab.owner, ...(tab.openerId ? { openerId: tab.openerId } : {}), ...(nextId ? { nextId } : {}), ...(itself ? { itself } : {}) })
  }

  private tab(id: string): Tab {
    const tab = this.tabs.get(id)
    if (!tab) throw new Error('Tab closed')
    return tab
  }

  /** The tab for someone who needs its page now: one that was unloaded starts to load again, where it was. */
  private awake(id: string): Tab {
    const tab = this.tab(id)
    tab.usedAt = Date.now()
    const was = tab.unloaded
    if (!was) return tab
    tab.unloaded = undefined
    tab.restoring = true
    tab.view = this.blankView(tab.owner)
    this.follow(id, tab.view, tab.owner)
    // Its address and title are there at once. A page that cannot load shows that itself, as in any tab.
    tab.view.webContents.navigationHistory.restore(was).catch(() => undefined)
    return tab
  }

  /** Whether the tab's page was unloaded and nobody needed it since. */
  unloaded(id: string): boolean {
    return this.tabs.get(id)?.unloaded !== undefined
  }

  /** Someone took the tab or let go of it: it was needed until now. */
  usedNow(id: string): void {
    const tab = this.tabs.get(id)
    if (tab) tab.usedAt = Date.now()
  }

  /**
   * Unloads the pages nobody needed for `UNLOAD_AFTER_MS`, to free their memory. The tab stays, with its address, title,
   * icon and history; `awake` loads the page again, scrolled where it was. A page stays loaded while it is shown, held,
   * watched, playing or downloading, while it and a page it opened can reach each other (`linked`, as a sign-in and the
   * page it is for), and when loading it again could lose something (`holdsWork`) or bring another page (`answersForm`).
   */
  async unloadIdle(now = Date.now()): Promise<void> {
    await Promise.all([...this.tabs].map(async ([id, tab]) => {
      if (!this.idle(id, tab, now)) return
      const version = tab.documentVersion
      if (tab.touched && await this.holdsWork(tab.view.webContents, tab.touched === 'typed')) {
        tab.usedAt = now
        return
      }
      if (tab.documentVersion === version && this.idle(id, tab, now)) this.unload(id, tab)
    }))
  }

  private idle(id: string, tab: Tab, now: number): boolean {
    if (this.tabs.get(id) !== tab || tab.unloaded || now - tab.usedAt < UNLOAD_AFTER_MS) return false
    if (this.onScreen(id) || tab.pageSize || tab.pressed || tab.downloading || this.captures.has(tab) || this.inputs.has(tab) || this.hiddenSurfaces.has(tab)) return false
    const linked = (child: Tab) => !child.unloaded && (child.tied || !!child.view.webContents.opener)
    if (linked(tab) || [...this.tabs.values()].some((other) => other.openerId === id && linked(other))) return false
    const page = tab.view.webContents
    return !page.isDestroyed() && !page.isLoading() && !page.isCurrentlyAudible() && !page.isDevToolsOpened() && this.events.mayUnload?.(id) !== false
  }

  /** Whether the page or a frame in it holds something of whoever used it. One that does not say in time may. */
  private async holdsWork(page: WebContents, typed: boolean): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<boolean[]>((resolve) => { timer = setTimeout(resolve, HOLDS_WORK_MS, [true]) })
    const frames = Promise.all(page.mainFrame.framesInSubtree.map((frame) =>
      // A frame that went away or may run no scripts (sandboxed, as many ads are) refuses: nothing of a person's is there.
      (frame.executeJavaScript(holdsWorkScript(typed)) as Promise<boolean>).catch(() => frame === page.mainFrame)))
    return Promise.race([frames, late]).then((held) => held.some(Boolean), () => true).finally(() => clearTimeout(timer))
  }

  private unload(id: string, tab: Tab): void {
    const { view } = tab
    const history = view.webContents.navigationHistory
    const entries = history.getAllEntries()
    const index = history.getActiveIndex()
    // A blank tab has no page to unload.
    if (!entries.length || answersForm(entries[index])) return
    tab.unloaded = { entries, index }
    // What was seen of the page is of a document that is gone.
    tab.documentVersion += 1
    tab.pageVersion += 1
    tab.readyForEmulation = false
    tab.drawn = false
    tab.touched = undefined
    this.host.contentView.removeChildView(view)
    view.webContents.close({ waitForBeforeUnload: false })
    this.events.changed?.(id)
  }

  contents(id: string) {
    return this.awake(id).view.webContents
  }

  /** Monotonic per-tab document version; advances on main-frame navigation so stale input can be rejected. */
  documentVersion(id: string): number {
    return this.tab(id).documentVersion
  }

  /** Rises when the tab goes to another page; unlike `documentVersion`, not when a page only changes its own address. */
  pageVersion(id: string): number {
    return this.tab(id).pageVersion
  }

  /** Counts the pages the tab has shown; unlike `pageVersion`, not a load that was refused or became a download. */
  pageCount(id: string): number {
    return this.tab(id).pageCount
  }

  /** The document that has the page's keyboard now, the page's own or a frame's: another one reads differently. */
  focusedDocument(id: string): string {
    try {
      const frame = this.tab(id).view.webContents.focusedFrame
      return frame ? `${frame.processId}:${frame.routingId}:${frame.origin}` : ''
    } catch {
      return ''
    }
  }

  /** The page's size in CSS pixels: the holding phone's emulated size, or the view's bounds. */
  viewport(id: string): BrowserHostViewport | undefined {
    const tab = this.tab(id)
    if (tab.pageSize) return { width: tab.pageSize.width, height: tab.pageSize.height }
    const { width, height } = tab.view.getBounds()
    return width >= 1 && height >= 1 ? { width, height } : undefined
  }

  /** Lays `id` out at a holding phone's CSS size and scale, or restores the desktop layout when `page` is null. */
  setPageSize(id: string, page: BrowserHostPageSize | null): void {
    const tab = page ? this.awake(id) : this.tab(id)
    const next = page ? { width: page.width, height: page.height, scale: page.scale } : undefined
    const before = tab.pageSize
    if (before === next || (before && next && before.width === next.width && before.height === next.height && before.scale === next.scale)) return
    tab.pageSize = next
    this.applyPageSize(tab)
  }

  private applyPageSize(tab: Tab): void {
    tab.resized = true
    const next = tab.pageSize
    const contents = tab.view.webContents
    // Electron's emulation calls dereference the renderer's view, which a fresh tab does not have yet.
    if (tab.readyForEmulation && !contents.isDestroyed() && !contents.isCrashed()) {
      if (next) {
        const screenPosition = next.width < 768 ? 'mobile' : 'desktop'
        contents.enableDeviceEmulation({
          screenPosition,
          screenSize: { width: next.width, height: next.height },
          viewPosition: { x: 0, y: 0 },
          deviceScaleFactor: next.scale,
          viewSize: { width: next.width, height: next.height },
          scale: shownScale(tab)
        })
      } else {
        contents.disableDeviceEmulation()
      }
    }
    if (tab.mount.kind === 'hidden') {
      tab.view.setBounds(next
        ? { x: 0, y: 0, width: next.width, height: next.height }
        : { ...this.host.getContentBounds(), x: 0, y: 0 })
    }
  }

  /**
   * Bounded visible page text and what its fields hold, read in Mousse's isolated world (`pageTextScript`). A saved
   * password Mousse typed on this site, in any tab, is dotted out; the read runs past the bound by its length, so the
   * cut never leaves part of one. Undefined when unreadable or the document changed mid-read.
   */
  async readText(id: string, signal?: AbortSignal): Promise<{ text: string; truncated: boolean } | undefined> {
    if (signal?.aborted) return undefined
    const tab = this.awake(id)
    const version = tab.documentVersion
    const page = tab.view.webContents
    if (page.isDestroyed()) return undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<undefined>((resolve) => { timer = setTimeout(resolve, FOCUS_READ_MS, undefined) })
    const aborted = signal
      ? new Promise<undefined>((resolve) => { signal.addEventListener('abort', () => resolve(undefined), { once: true }) })
      : undefined
    try {
      const saved = () => [...(this.savedTyped.get(siteOf(page)) ?? [])].sort((a, b) => b.length - a.length)
      const before = saved()
      const result = await Promise.race([
        page.executeJavaScriptInIsolatedWorld(FOCUS_WORLD, [{ code: pageTextScript(BROWSER_HOST_MAX_PAGE_TEXT_CHARS + (before[0]?.length ?? 0), before.length > 0) }]),
        timeout,
        ...(aborted ? [aborted] : [])
      ]) as { text?: unknown; truncated?: unknown } | undefined
      if (!result || this.tabs.get(id) !== tab || tab.documentVersion !== version || typeof result.text !== 'string') return undefined
      // Looked up again: one may have been typed in another tab meanwhile.
      const text = saved().reduce((shown, each) => dotOut(shown, each, result.truncated === true), result.text)
        .slice(0, BROWSER_HOST_MAX_PAGE_TEXT_CHARS)
      const truncated = result.truncated === true || result.text.length > BROWSER_HOST_MAX_PAGE_TEXT_CHARS
      return { text, truncated }
    } catch {
      return undefined
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Bounded wait while a tab is still loading so observations capture usable content when a page
   * finishes quickly, without blocking indefinitely on slow or stalled navigations. An unloaded page starts to load.
   */
  async waitForContent(id: string, signal?: AbortSignal, timeoutMs = CONTENT_WAIT_MS): Promise<void> {
    this.awake(id)
    const deadline = Date.now() + Math.max(0, timeoutMs)
    while (!signal?.aborted && Date.now() < deadline) {
      const tab = this.tabs.get(id)
      if (!tab) return
      const page = tab.view.webContents
      if (page.isDestroyed() || !page.isLoading()) return
      const remaining = deadline - Date.now()
      if (remaining <= 0) return
      await delay(Math.min(80, remaining), undefined, signal ? { signal } : undefined).catch(() => undefined)
    }
  }

  /** Requested http(s) URL while a main-frame navigation is pending and differs from the committed URL. */
  pendingUrl(id: string): string | undefined {
    const tab = this.tabs.get(id)
    if (!tab?.pendingUrl) return undefined
    const page = tab.view.webContents
    if (page.isDestroyed()) return undefined
    const current = page.getURL()
    return tab.pendingUrl !== current ? tab.pendingUrl : undefined
  }

  /**
   * Where the keyboard is in `id`'s page now: the kind of field and its generation, which rises with each focus change
   * and each new document. Undefined when the page could not be read in time.
   */
  async focus(id: string): Promise<BrowserHostFocus | undefined> {
    const tab = this.awake(id)
    const version = tab.documentVersion
    const page = tab.view.webContents
    if (page.isDestroyed()) return undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<undefined>((resolve) => { timer = setTimeout(resolve, FOCUS_READ_MS, undefined) })
    try {
      const other = otherSiteFrame(page)
      const [read, inFrame] = await Promise.all([
        Promise.race([page.executeJavaScriptInIsolatedWorld(FOCUS_WORLD, [{ code: FOCUS_SCRIPT }]), timeout]),
        other ? Promise.race([other.executeJavaScript(FRAME_FOCUS_SCRIPT), timeout]) : undefined
      ]) as [unknown, unknown]
      // A new document while it was read: what it read is of the one before.
      if (this.tabs.get(id) !== tab || tab.documentVersion !== version) return undefined
      const count = countOf(read)
      if (count === undefined) return undefined
      const { kind } = read as { kind?: unknown }
      let at = focusKey(count)
      if (other) {
        // Unreadable, the frame's keyboard cannot be followed: no generation, so typing fenced on one is refused.
        const frameCount = countOf(inFrame)
        // Its document's own token: a new document in the same frame (a card form's next step) starts its count again.
        const frameDoc = (inFrame as { doc?: unknown } | null)?.doc
        if (frameCount === undefined || typeof frameDoc !== 'string' || !sameFrame(page.focusedFrame, other)) return undefined
        at = focusKey(count, { processId: other.processId, routingId: other.routingId, doc: frameDoc, count: frameCount })
      }
      // Each move of the keyboard, in the page or inside the frame of another site that has it, raises the generation.
      const last = tab.focusRead
      if (last?.version !== version) tab.focusRead = { version, at, moves: 1 }
      else if (last.at !== at) tab.focusRead = { version, at, moves: last.moves + 1 }
      const moves = tab.focusRead!.moves
      return parseBrowserHostFocus({ kind, generation: version * FOCUS_PER_DOCUMENT + Math.min(moves, FOCUS_PER_DOCUMENT - 1) }) ?? undefined
    } catch {
      return undefined
    } finally {
      clearTimeout(timer)
    }
  }

  /** Empties the focused field of whichever frame has the keyboard (the main page or a frame of another site). */
  private async clearFocused(page: WebContents): Promise<void> {
    const frame = page.focusedFrame
    // A frame of another site runs it in its own page (a frame has no world of Mousse's); the main page in Mousse's.
    const cleared = frame && frame !== page.mainFrame ? await frame.executeJavaScript(CLEAR_FOCUSED).catch(() => false) : false
    if (!cleared) await page.executeJavaScriptInIsolatedWorld(FOCUS_WORLD, [{ code: CLEAR_FOCUSED }]).catch(() => false)
  }

  /**
   * Waits until the page drew two frames, with captures making it draw meanwhile: what was asked of it before, a scroll
   * or a new size, is then in its picture. Bounded, and cut short by `signal`. A hidden tab stays on its wake surface
   * for it after a wheel; the scroll otherwise goes back to the unpainted host before it is applied.
   */
  private async drawnTwice(page: WebContents, signal: AbortSignal): Promise<void> {
    let drawn = false
    const twice = page.executeJavaScriptInIsolatedWorld(FOCUS_WORLD, [{ code: AFTER_TWO_FRAMES }])
      .then(() => { drawn = true }, () => { drawn = true })
    const deadline = Date.now() + WHEEL_SETTLE_MS
    while (!drawn && !signal.aborted && !page.isDestroyed() && Date.now() < deadline) {
      await Promise.race([
        page.capturePage(undefined, { stayHidden: true, stayAwake: true }).catch(() => undefined),
        twice,
        delay(100)
      ])
    }
  }

  /**
   * Types into a frame of another site that has the keyboard, through Chrome's DevTools protocol, which delivers to the
   * focused frame: Electron's `insertText` crashes the page then, and its `sendInputEvent` reaches only the main page.
   * Bounded: cancelled (`signal`) or past `DEVTOOLS_INPUT_MS`, the protocol is let go, which ends what it still had to
   * deliver, and this throws. It is always let go before this settles.
   */
  private async devtoolsInput(
    page: WebContents,
    signal: AbortSignal,
    send: (command: (method: string, params: object) => Promise<unknown>) => Promise<void>
  ): Promise<void> {
    const devtools = page.debugger
    // Only Mousse's own attach shows here (a person's developer tools do not); one input at a time holds it per tab.
    if (devtools.isAttached()) throw new BrowserHostTransportError('busy', 'An earlier input into this tab is still finishing. Try again.')
    const stop = AbortSignal.any([signal, AbortSignal.timeout(DEVTOOLS_INPUT_MS)])
    const letGo = () => { if (!page.isDestroyed() && devtools.isAttached()) devtools.detach() }
    let stopped: (() => void) | undefined
    const given = new Promise<never>((_, reject) => {
      stopped = () => {
        letGo()
        reject(signal.aborted
          ? new BrowserHostTransportError('cancelled', 'Input cancelled')
          : new BrowserHostTransportError('host_error', 'The input did not finish in time'))
      }
      stop.addEventListener('abort', stopped, { once: true })
    })
    given.catch(() => undefined)
    try {
      stop.throwIfAborted()
      devtools.attach('1.3')
      await Promise.race([send((method, params) => devtools.sendCommand(method, params)), given])
    } finally {
      if (stopped) stop.removeEventListener('abort', stopped)
      letGo()
    }
  }

  /**
   * Why a saved password for `origin` may not go into the page's focused field now, or undefined when it may. In a frame
   * of another site (`other`) the field is read in that frame's page, and its origin is the one Electron knows it by.
   */
  private async signInRefusal(page: WebContents, origin: string, other?: WebFrameMain): Promise<string | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const read = await Promise.race([
        // The page around the frame is marked too: the keyboard may go back to it before the typing.
        other
          ? page.executeJavaScriptInIsolatedWorld(FOCUS_WORLD, [{ code: MARK_SIGNED_IN }]).then(() => other.executeJavaScript(SIGN_IN_FIELD))
          : page.executeJavaScriptInIsolatedWorld(FOCUS_WORLD, [{ code: SIGN_IN_FIELD }]),
        new Promise((resolve) => { timer = setTimeout(resolve, FOCUS_READ_MS, undefined) })
      ]) as { password?: unknown; origin?: unknown } | undefined
      if (!read) return 'The focused field could not be checked, so the password was not typed.'
      if (read.password !== true) return 'A saved password goes only into a password field: click the page\'s password box, then type it.'
      const fieldOrigin = other ? other.origin : read.origin
      if (fieldOrigin !== origin || read.origin !== origin) return `This password is saved for signing in at ${hostOf(origin)}; the focused field is on ${hostOf(String(fieldOrigin ?? ''))}. It is typed only on its own site.`
      return undefined
    } catch {
      return 'The focused field could not be checked, so the password was not typed.'
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Lets go of the left button remote input pressed in `id` and never released (control of the tab changed hands mid
   * long-press), where it went down. Only ever a release, never a press; nothing when no button is down. An input still
   * in flight there is waited out briefly.
   */
  async letGo(id: string): Promise<void> {
    for (let tries = 0; tries < 10; tries++) {
      const tab = this.tabs.get(id)
      const at = tab?.pressed
      if (!tab || !at) return
      try {
        await this.input(id, tab.documentVersion, { kind: 'pointer', type: 'up', ...at })
        return
      } catch (error) {
        if ((error as { code?: unknown } | null)?.code !== 'busy' && (error as { code?: unknown } | null)?.code !== 'stale_document') {
          if (this.tabs.get(id) === tab) tab.pressed = undefined
          return
        }
      }
      await delay(50)
    }
  }

  /** Whether remote input holds the left button down in `id` (checks). */
  isPressed(id: string): boolean {
    return this.tabs.get(id)?.pressed !== undefined
  }

  /** The downloads the tab's page started (saved, cancelled or failed); undefined while it started none. */
  downloads(id: string): BrowserHostDownloads | undefined {
    const downloads = this.tabs.get(id)?.downloads
    return downloads && { ...downloads, ...(downloads.recent ? { recent: downloads.recent.map((item) => ({ ...item })) } : {}) }
  }

  /** Every live tab's id with its owner. */
  /** Every tab, with the tab that opened it when a page did. */
  owners(): Array<{ id: string; owner: BrowserOwner; openerId?: string }> {
    return [...this.tabs].map(([id, tab]) => ({ id, owner: copyOwner(tab.owner), ...(tab.openerId ? { openerId: tab.openerId } : {}) }))
  }

  private countIn(profileId: string): number {
    let count = 0
    for (const tab of this.tabs.values()) if (tab.owner.profileId === profileId) count++
    return count
  }

  ownerOf(id: string): BrowserOwner | undefined {
    const owner = this.tabs.get(id)?.owner
    return owner && copyOwner(owner)
  }

  /** Whether a person has the tab before them: in the panel, or in the small preview of it. */
  onScreen(id: string): boolean {
    const tab = this.tabs.get(id)
    return tab !== undefined && (tab.mount.kind !== 'hidden' || tab.previewed !== undefined)
  }

  /** Current mount state of a live tab. */
  mountOf(id: string): TabMount | undefined {
    const mount = this.tabs.get(id)?.mount
    return mount ? (mount.kind === 'hidden' ? { kind: 'hidden' } : { kind: mount.kind, window: mount.window, bounds: { ...mount.bounds } }) : undefined
  }

  /** The thread's live tabs in the order they opened, sign-in children included. */
  list(scope: TabScope): NativeBrowserTab[] {
    const tabs: NativeBrowserTab[] = []
    for (const [id, tab] of this.tabs) if (inScope(tab.owner, scope)) tabs.push(this.info(id))
    return tabs
  }

  /** The threads of `profileId` with live tabs. */
  threadsWithTabs(profileId: string): string[] {
    const threads = new Set<string>()
    for (const { owner } of this.tabs.values()) if (owner.profileId === profileId) threads.add(owner.threadId)
    return [...threads]
  }

  info(id: string): NativeBrowserTab {
    const { view, openerId, tied, unloaded } = this.tab(id)
    const page = view.webContents
    const { url, title } = unloaded ? unloaded.entries[unloaded.index]! : { url: page.getURL(), title: page.getTitle() }
    return {
      id,
      url: url === 'about:blank' ? '' : url,
      title: title.slice(0, BROWSER_HOST_MAX_TITLE_LENGTH),
      loading: !unloaded && page.isLoading(),
      canGoBack: unloaded ? unloaded.index > 0 : page.navigationHistory.canGoBack(),
      canGoForward: unloaded ? unloaded.index < unloaded.entries.length - 1 : page.navigationHistory.canGoForward(),
      ...(openerId ? { openerId } : {}),
      ...(tied ? { tied } : {})
    }
  }

  /** The site's icon as a `data:` address, once it was read. */
  icon(id: string): string | undefined {
    return this.tabs.get(id)?.icon?.data
  }

  /**
   * Lets the person pick an element of the page: it lights up under the mouse until a click takes it. Undefined when it
   * ended without one: Escape, `cancelPick`, another page, or a tab that is not theirs to use or no longer on screen.
   */
  async pick(id: string): Promise<PickedRect | undefined> {
    const tab = this.awake(id)
    const page = tab.view.webContents
    if (tab.locked || tab.mount.kind === 'hidden') return undefined
    page.focus()
    let left: (() => void) | undefined
    const gone = new Promise<undefined>((resolve) => { left = () => resolve(undefined) })
    const navigating = (details: { isMainFrame: boolean; isSameDocument: boolean }) => { if (details.isMainFrame && !details.isSameDocument) left!() }
    page.once('destroyed', left!)
    page.once('render-process-gone', left!)
    page.on('did-start-navigation', navigating)
    try {
      return await Promise.race([page.executeJavaScriptInIsolatedWorld(PICK_WORLD, [{ code: PICK_ELEMENT }]), gone]) as PickedRect | undefined ?? undefined
    } catch {
      return undefined
    } finally {
      page.off('destroyed', left!)
      page.off('render-process-gone', left!)
      page.off('did-start-navigation', navigating)
    }
  }

  cancelPick(id: string): void {
    const page = this.tabs.get(id)?.view.webContents
    if (page && !page.isDestroyed()) page.executeJavaScriptInIsolatedWorld(PICK_WORLD, [{ code: CANCEL_PICK }]).catch(() => undefined)
  }

  /** The element at a point of the tab's view, or undefined when the page could not say in time. */
  async elementAt(id: string, x: number, y: number): Promise<PickedRect | undefined> {
    const page = this.awake(id).view.webContents
    const zoom = page.getZoomFactor()
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<undefined>((resolve) => { timer = setTimeout(resolve, FOCUS_READ_MS, undefined) })
    try {
      return await Promise.race([page.executeJavaScriptInIsolatedWorld(PICK_WORLD, [{ code: elementAt(x / zoom, y / zoom) }]), timeout]) as PickedRect | undefined ?? undefined
    } catch {
      return undefined
    } finally {
      clearTimeout(timer)
    }
  }

  /** A picture (PNG) of what the tab shows now, or of `rect` of its page in CSS pixels. Undefined when it draws nothing. */
  async picture(id: string, rect?: Rectangle): Promise<Buffer | undefined> {
    const page = this.awake(id).view.webContents
    const zoom = page.getZoomFactor()
    const area = rect && {
      x: Math.floor(rect.x * zoom), y: Math.floor(rect.y * zoom),
      width: Math.max(1, Math.ceil(rect.width * zoom)), height: Math.max(1, Math.ceil(rect.height * zoom))
    }
    const image = await page.capturePage(area)
    return image.isEmpty() ? undefined : image.toPNG()
  }

  /**
   * Loads a web page as the tab's document. Anything but http(s) is refused. Answers whether the tab left its page:
   * false when that page asked to stay (`leaves`).
   */
  navigate(id: string, url: string): Promise<boolean> {
    if (!isWebUrl(url)) throw new Error('Only web addresses open in the browser')
    // A failed or replaced load shows on the page and in `changed`; it is not the caller's error.
    const tab = this.awake(id)
    tab.restoring = false
    tab.pendingUrl = url
    const page = tab.view.webContents
    return this.leaves(page, () => {
      page.loadURL(url).catch(() => {
        if (this.tabs.get(id) === tab && tab.pendingUrl === url) tab.pendingUrl = undefined
      })
    })
  }

  /** The page takes the keyboard where it is shown: a person sent it somewhere from the panel, and reads on there. */
  giveKeys(id: string): void {
    const tab = this.tab(id)
    if (tab.mount.kind !== 'hidden' && !tab.locked) tab.view.webContents.focus()
  }

  /** Back, forward or reload; false when the page asked to stay (`leaves`). With nowhere to go, nothing asked. */
  go(id: string, action: NativeBrowserHistoryAction): Promise<boolean> {
    const tab = this.awake(id)
    tab.restoring = false
    const page = tab.view.webContents
    const history = page.navigationHistory
    if (action === 'back' ? !history.canGoBack() : action === 'forward' && !history.canGoForward()) return Promise.resolve(true)
    return this.leaves(page, () => (action === 'reload' ? page.reload() : action === 'back' ? history.goBack() : history.goForward()))
  }

  /** Sends the tab elsewhere and answers whether it left: false when its page asked to stay (`beforeunload`: unsaved input). */
  private leaves(page: WebContents, go: () => void): Promise<boolean> {
    return new Promise((resolve) => {
      const settle = (left: boolean) => {
        clearTimeout(timer)
        page.off('will-prevent-unload', stays)
        page.off('did-start-navigation', starts)
        page.off('destroyed', stays)
        resolve(left)
      }
      const stays = () => settle(false)
      const starts = (details: { isMainFrame: boolean }) => { if (details.isMainFrame) settle(true) }
      const timer = setTimeout(stays, LEAVE_MS)
      page.on('will-prevent-unload', stays)
      page.on('did-start-navigation', starts)
      page.on('destroyed', stays)
      go()
    })
  }

  mount(id: string, next: TabMount): void {
    const tab = next.kind === 'hidden' ? this.tab(id) : this.awake(id)
    // Off screen from now on, or already without a page.
    if (tab.unloaded) return
    tab.usedAt = Date.now()
    const destination = next.kind === 'hidden' ? this.host : next.window
    if (destination.isDestroyed()) throw new Error('Browser surface closed')
    if (next.kind !== 'hidden') {
      this.observeSurface(next.window)
      for (const [otherId, other] of this.tabs) {
        if (otherId !== id && other.mount.kind !== 'hidden' && other.mount.window === destination) {
          this.mount(otherId, { kind: 'hidden' })
        }
      }
    }
    const previous = tab.mount.kind === 'hidden' ? this.host : tab.mount.window
    if (previous !== destination) {
      this.captures.get(tab)?.stop.abort()
      this.inputs.get(tab)?.abort()
      destination.contentView.addChildView(tab.view)
    }
    const beforeMount = tab.mount
    if (next.kind !== 'hidden') tab.view.setBounds(next.bounds)
    tab.mount = next
    // Off screen, nothing would say that a pick goes on.
    if (next.kind === 'hidden' && beforeMount.kind !== 'hidden') this.cancelPick(id)
    const hiddenChanged = (beforeMount.kind === 'hidden') !== (next.kind === 'hidden')
    const boundsChanged = next.kind !== 'hidden' && (
      beforeMount.kind === 'hidden' ||
      beforeMount.bounds.width !== next.bounds.width ||
      beforeMount.bounds.height !== next.bounds.height
    )
    if (tab.pageSize && (hiddenChanged || boundsChanged)) this.applyPageSize(tab)
    else if (next.kind === 'hidden' && !tab.pageSize) tab.view.setBounds({ ...this.host.getContentBounds(), x: 0, y: 0 })
    this.syncShield(tab)
  }

  /**
   * Blocks (`true`) or lets through a person's own mouse and keys on the tab wherever it is shown, while the agent or a
   * person elsewhere controls it. Typed input (`input`) still reaches the page. The page keeps painting under a
   * transparent view; nothing runs in the page.
   */
  setLocked(id: string, locked: boolean): void {
    const tab = this.tabs.get(id)
    if (!tab || tab.locked === locked) return
    tab.locked = locked
    if (locked) this.cancelPick(id)
    this.syncShield(tab)
  }

  isLocked(id: string): boolean {
    return this.tabs.get(id)?.locked === true
  }

  /** The shield over a locked tab's surface, for checks. */
  shieldOf(id: string): WebContentsView | undefined {
    return this.tabs.get(id)?.shield?.view
  }

  /**
   * Lays a transparent blank view over a locked tab where it is shown, topmost, at its bounds, and gives it the keyboard
   * when the page had it; removes it otherwise. A view over another catches the window's mouse there; typed input goes
   * to the page's own contents and is unaffected.
   */
  private syncShield(tab: Tab): void {
    const mount = tab.mount
    const parent = tab.locked && mount.kind !== 'hidden' && !mount.window.isDestroyed() ? mount.window : undefined
    const shield = tab.shield
    if (shield && shield.parent !== parent && !shield.parent.isDestroyed()) shield.parent.contentView.removeChildView(shield.view)
    if (!parent || mount.kind === 'hidden') {
      if (shield) {
        tab.shield = undefined
        if (!shield.view.webContents.isDestroyed()) shield.view.webContents.close()
      }
      return
    }
    let next = shield
    if (!next) {
      const view = new WebContentsView({ webPreferences: { ...guestPreferences, javascript: false, partition: SHIELD_PARTITION } })
      view.setBackgroundColor('#00000000')
      const contents = view.webContents
      contents.on('will-navigate', (event) => event.preventDefault())
      contents.setWindowOpenHandler(() => ({ action: 'deny' }))
      const blocked = () => {
        for (const [id, entry] of this.tabs) if (entry === tab) this.events.blocked?.(id)
      }
      contents.on('before-mouse-event', (_event, mouse) => { if (mouse.type === 'mouseDown') blocked() })
      contents.on('before-input-event', (_event, input) => {
        if (input.type === 'keyDown' && !input.isAutoRepeat && !['Shift', 'Control', 'Alt', 'Meta'].includes(input.key)) blocked()
      })
      contents.once('did-finish-load', () => {
        if (tab.shield?.view === view && !tab.view.webContents.isDestroyed() && tab.view.webContents.isFocused()) contents.focus()
      })
      // A blank page: a view with no document neither paints nor takes the keyboard.
      contents.loadURL('about:blank').catch(() => {})
      next = { view, parent }
      tab.shield = next
    }
    next.parent = parent
    parent.contentView.addChildView(next.view)
    next.view.setBounds(mount.bounds)
    if (!tab.view.webContents.isDestroyed() && tab.view.webContents.isFocused()) next.view.webContents.focus()
  }

  /**
   * A picture of a tab that is not in the panel, for the small preview of it. The page keeps its own size, and is held
   * awake until the pictures end: at each one it would otherwise be told that it shows and hides again, and some pages
   * load anew then. Undefined while the tab is in the panel, or whenever anything else needs it.
   */
  async preview(id: string): Promise<NativeImage | undefined> {
    const tab = this.awake(id)
    if (tab.mount.kind !== 'hidden') return undefined
    const page = tab.view.webContents
    if (tab.previewed) clearTimeout(tab.previewed)
    else page.setBackgroundThrottling(false)
    tab.previewed = setTimeout(() => {
      tab.previewed = undefined
      if (!this.captures.has(tab) && !this.hiddenSurfaces.has(tab) && !page.isDestroyed()) page.setBackgroundThrottling(true)
    }, PREVIEWED_MS)
    if (this.inputs.has(tab) || this.captures.has(tab)) return undefined
    return this.capture(id, undefined, true).catch(() => undefined)
  }

  /** Ends a preview's picture of `tab`: what an agent or a person does comes first. Settles once a cancelled one let go. */
  private givenUp(tab: Tab): Promise<void> | undefined {
    const last = this.captures.get(tab)
    if (last?.preview) last.stop.abort()
    return last?.cancelled ? last.done : undefined
  }

  async capture(id: string, caller?: AbortSignal, preview = false): Promise<NativeImage> {
    caller?.throwIfAborted()
    const last = this.givenUp(this.awake(id))
    if (last) {
      await last
      caller?.throwIfAborted()
    }
    const tab = this.awake(id)
    if (this.captures.has(tab) || this.hiddenSurfaces.has(tab)) {
      throw new BrowserHostTransportError('busy', 'Capture in progress')
    }
    let finish = (): void => undefined
    const done = new Promise<void>((resolve) => { finish = resolve })
    const capture = { stop: new AbortController(), cancelled: false, done, preview }
    this.captures.set(tab, capture)
    const signal = caller ? AbortSignal.any([caller, capture.stop.signal]) : capture.stop.signal
    signal.addEventListener('abort', () => { capture.cancelled = true }, { once: true })
    try {
      return await this.captureFrame(tab, capture.stop, signal, caller)
    } finally {
      this.captures.delete(tab)
      finish()
    }
  }

  /**
   * Dispatches one narrow typed input directly to `id` without focusing its window or touching any other tab.
   * Rejects immediately if the tab closed, moved, navigated, or its document version no longer matches. Text with
   * `focus` is typed only while the keyboard is still at that generation (`focus_changed` otherwise, nothing typed).
   */
  async input(id: string, expectedVersion: number, input: BrowserHostInput, caller?: AbortSignal, focus?: number, signIn?: string): Promise<number> {
    if (caller?.aborted) throw new BrowserHostTransportError('cancelled', 'Input cancelled')
    const tab = this.tabs.get(id)
    if (!tab) throw new BrowserHostTransportError('host_error', 'Tab closed')
    if (tab.documentVersion !== expectedVersion) {
      throw new BrowserHostTransportError('stale_document', 'Document changed. Capture a fresh frame.')
    }
    if (this.inputs.has(tab)) {
      throw new BrowserHostTransportError('busy', 'Input is already in flight for this tab')
    }

    const controller = new AbortController()
    this.inputs.set(tab, controller)
    // The version seen is of the page loaded now: an unloaded one had moved on (`unload`).
    const page = this.awake(id).view.webContents
    if (input.kind === 'text') tab.touched = 'typed'
    else if (input.kind !== 'wheel') tab.touched ??= 'pressed'
    const signal = caller ? AbortSignal.any([caller, controller.signal]) : controller.signal
    const cancel = () => controller.abort()
    const navigating = (details: { isMainFrame: boolean }) => { if (details.isMainFrame) cancel() }
    page.once('destroyed', cancel)
    page.on('did-start-navigation', navigating)

    const staleOrAborted = (): BrowserHostTransportError => {
      if (caller?.aborted) return new BrowserHostTransportError('cancelled', 'Input cancelled')
      if (this.tabs.get(id) !== tab || page.isDestroyed()) return new BrowserHostTransportError('host_error', 'Tab closed')
      if (tab.documentVersion !== expectedVersion) {
        return new BrowserHostTransportError('stale_document', 'Document changed. Capture a fresh frame.')
      }
      return new BrowserHostTransportError('cancelled', 'Input cancelled')
    }

    const assertFresh = (): void => {
      if (signal.aborted || this.tabs.get(id) !== tab || page.isDestroyed() || tab.documentVersion !== expectedVersion) {
        throw staleOrAborted()
      }
    }

    const aborted = new Promise<never>((_, reject) => {
      if (signal.aborted) reject(staleOrAborted())
      else signal.addEventListener('abort', () => reject(staleOrAborted()), { once: true })
    })
    aborted.catch(() => undefined)

    const dispatch = async (): Promise<void> => {
      switch (input.kind) {
        case 'click': {
          const point = viewportPoint(tab, input.x, input.y)
          assertFresh()
          page.sendInputEvent({ type: 'mouseMove', x: point.x, y: point.y })
          page.sendInputEvent({ type: 'mouseDown', x: point.x, y: point.y, button: 'left', clickCount: 1 })
          page.sendInputEvent({ type: 'mouseUp', x: point.x, y: point.y, button: 'left', clickCount: 1 })
          tab.pressed = undefined
          return
        }
        case 'key': {
          const keyCode = ELECTRON_KEY_CODES[input.key]
          assertFresh()
          if (otherSiteFrame(page)) {
            const { text, ...key } = DEVTOOLS_KEYS[input.key]
            // A navigation the key itself starts (Enter on a form) is no failure: it landed. Only the caller cancels it.
            await this.devtoolsInput(page, caller ?? new AbortController().signal, async (send) => {
              await send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', ...key, ...(text ? { text } : {}) })
              await send('Input.dispatchKeyEvent', { type: 'keyUp', ...key })
            })
            return
          }
          page.sendInputEvent({ type: 'keyDown', keyCode })
          if (input.key === 'Enter') page.sendInputEvent({ type: 'char', keyCode })
          page.sendInputEvent({ type: 'keyUp', keyCode })
          return
        }
        case 'text': {
          assertFresh()
          if (focus !== undefined) {
            const now = await Promise.race([this.focus(id), aborted])
            assertFresh()
            if (now?.generation !== focus) throw new BrowserHostTransportError('focus_changed', 'The focused field changed')
          }
          const other = otherSiteFrame(page)
          if (signIn !== undefined) {
            const refusal = await Promise.race([this.signInRefusal(page, signIn, other), aborted])
            assertFresh()
            if (refusal) throw new BrowserHostTransportError('sign_in_refused', refusal)
            // Before the typing, so no read made meanwhile shows it. The page around a frame may end up with it too.
            for (const site of [signIn, siteOf(page)]) this.savedTyped.set(site, (this.savedTyped.get(site) ?? new Set()).add(input.text))
          }
          // Electron's `insertText` crashes the renderer while a frame of another site (another process) has the
          // keyboard: such a frame is typed into through the DevTools protocol instead.
          // Through the protocol the typing is bounded on its own, and the hidden tab's wake surface stays until it ends.
          const typeInFrame = (): Promise<void> =>
            this.devtoolsInput(page, signal, async (send) => { await send('Input.insertText', { text: input.text }) })
          if (signIn === undefined) {
            if (other) await typeInFrame().catch((error) => { throw signal.aborted ? staleOrAborted() : error })
            else await Promise.race([page.insertText(input.text), aborted])
            return
          }
          // The check and the typing are two steps: the keyboard could move between them. Whatever the password reached
          // other than the field checked is emptied, and the typing fails. Bounded, and checked even when cancelled: the
          // typing never settles while a frame of another site has the keyboard of a hidden tab. Through the protocol,
          // typing that did not finish in time counts as failed, and is checked only once the protocol was let go.
          // Letting go does not take back typing that already reached the page's process: the check runs as a script
          // in that same page, which its main thread runs after input it already has, and once more after a settle.
          const finished = other
            ? await typeInFrame().then(() => true, () => false)
            : await Promise.race([page.insertText(input.text).then(() => true, () => false), aborted.then(() => false, () => false), delay(FOCUS_READ_MS, false)])
          if (page.isDestroyed()) throw staleOrAborted()
          // In a frame of another site, Electron says whether that frame still has the keyboard; the frame's own page
          // says which of its fields does.
          const typed = await (other
            ? other.executeJavaScript(signInTyped(input.text.length, finished && sameFrame(page.focusedFrame, other)))
            : page.executeJavaScriptInIsolatedWorld(FOCUS_WORLD, [{ code: signInTyped(input.text.length) }]))
            .catch(() => undefined) as { typed?: unknown; here?: unknown } | undefined
          if (typed?.typed === true) return
          if (typed?.here !== true) await this.clearFocused(page)
          await delay(SIGN_IN_SETTLE_MS)
          if (!page.isDestroyed()) {
            const sweep = signInSweep(input.text.length)
            await (other ? other.executeJavaScript(sweep) : page.executeJavaScriptInIsolatedWorld(FOCUS_WORLD, [{ code: sweep }])).catch(() => 0)
            if (typed?.here !== true) await this.clearFocused(page)
          }
          throw new BrowserHostTransportError('sign_in_refused', 'The password did not go into the password field checked, so it was cleared. Click the password box and type it again.')
        }
        case 'pointer': {
          const point = viewportPoint(tab, input.x, input.y)
          assertFresh()
          if (input.type === 'down') {
            page.sendInputEvent({ type: 'mouseDown', x: point.x, y: point.y, button: 'left', clickCount: 1 })
            tab.pressed = { x: input.x, y: input.y }
          } else if (input.type === 'up') {
            page.sendInputEvent({ type: 'mouseUp', x: point.x, y: point.y, button: 'left', clickCount: 1 })
            tab.pressed = undefined
          } else page.sendInputEvent({ type: 'mouseMove', x: point.x, y: point.y, modifiers: ['leftbuttondown'] })
          return
        }
        case 'wheel': {
          const point = viewportPoint(tab, input.x, input.y)
          assertFresh()
          page.sendInputEvent({ type: 'mouseMove', x: point.x, y: point.y })
          page.sendInputEvent({
            type: 'mouseWheel',
            x: point.x,
            y: point.y,
            deltaX: -input.deltaX,
            deltaY: -input.deltaY,
            hasPreciseScrollingDeltas: true,
            canScroll: true
          })
          if (tab.mount.kind === 'hidden') await this.drawnTwice(page, signal)
          return
        }
      }
    }

    try {
      if (tab.mount.kind !== 'hidden') {
        await dispatch()
        return tab.documentVersion
      }
      const last = this.givenUp(tab)
      if (last) {
        await last
        assertFresh()
      }
      if (this.captures.has(tab) || this.hiddenSurfaces.has(tab)) {
        throw new BrowserHostTransportError('busy', 'Capture in progress')
      }
      // Hidden views on an unshown host need an active compositor frame before accepting input,
      // without focusing any window or stealing desktop focus from visible tabs.
      const { width, height } = tab.view.getBounds()
      const surface = new BaseWindow({ show: false, width, height, useContentSize: true })
      const wakeTimeout = setTimeout(cancel, 2500)
      this.hiddenSurfaces.add(tab)
      try {
        surface.contentView.addChildView(tab.view)
        page.setBackgroundThrottling(false)
        page.invalidate()
        for (;;) {
          assertFresh()
          try {
            const frame = await Promise.race([
              page.capturePage(undefined, { stayHidden: true, stayAwake: true }),
              aborted
            ])
            if (!frame.isEmpty()) break
          } catch (error) {
            if (!(error instanceof Error) || !/display surface|UnknownVizError/.test(error.message)) throw error
          }
          await delay(20, undefined, { signal })
        }
        await dispatch()
      } finally {
        clearTimeout(wakeTimeout)
        this.hiddenSurfaces.delete(tab)
        if (!page.isDestroyed()) page.setBackgroundThrottling(!tab.previewed)
        if (!surface.isDestroyed()) {
          // A tab closed meanwhile stays gone: only one still listed goes back on the host.
          if (!this.host.isDestroyed() && surface.contentView.children.includes(tab.view) && !page.isDestroyed() && this.tabs.get(id) === tab) {
            this.host.contentView.addChildView(tab.view)
          }
          surface.destroy()
        }
      }
      return tab.documentVersion
    } finally {
      page.off('destroyed', cancel)
      page.off('did-start-navigation', navigating)
      if (this.inputs.get(tab) === controller) this.inputs.delete(tab)
    }
  }

  private async captureFrame(tab: Tab, controller: AbortController, signal: AbortSignal, caller?: AbortSignal): Promise<NativeImage> {
    const { view, mount } = tab
    const startVersion = tab.documentVersion
    const page = view.webContents
    const { width, height } = view.getBounds()
    // On Wayland the second capture on an unmapped window can stall indefinitely.
    // Give a hidden capture its own compositor without moving any other tab.
    const surface = mount.kind === 'hidden' ? new BaseWindow({ show: false, width, height, useContentSize: true }) : undefined
    let abortReason: 'cancelled' | 'changed' | 'timeout' | 'closed' = 'cancelled'
    const cancel = (reason: 'cancelled' | 'changed' | 'timeout' | 'closed') => {
      if (!controller.signal.aborted) abortReason = reason
      controller.abort()
    }
    const onDestroyed = () => cancel('closed')
    const navigating = (details: { isMainFrame: boolean }) => { if (details.isMainFrame) cancel('changed') }
    let picture: Promise<NativeImage> | undefined
    const over = new AbortController()
    const timeout = setTimeout(() => cancel('timeout'), 3000)
    const abortError = (): BrowserHostTransportError => {
      if (caller?.aborted) return new BrowserHostTransportError('cancelled', 'Capture cancelled')
      if (abortReason === 'timeout') return new BrowserHostTransportError('timeout', 'Timed out waiting for a picture of the page')
      if (abortReason === 'changed') return new BrowserHostTransportError('stale_document', 'The page changed while it was captured')
      if (abortReason === 'closed') return new BrowserHostTransportError('host_error', 'Tab closed while it was captured')
      return new BrowserHostTransportError('host_error', 'Frame no longer available')
    }
    page.once('destroyed', onDestroyed)
    page.on('did-start-navigation', navigating)
    try {
      const cancelled = new Promise<never>((_, reject) => {
        signal.addEventListener('abort', () => reject(abortError()), { once: true })
      })
      if (surface) {
        surface.contentView.addChildView(view)
        page.setBackgroundThrottling(false)
        page.invalidate()
      }
      if (!surface && tab.resized) {
        // A picture taken at once may still be the drawing at the old size, and a page whose window is not seen draws
        // only while pictures are taken.
        tab.resized = false
        await Promise.race([this.drawnTwice(page, signal), cancelled]).catch((error) => {
          tab.resized = true
          throw error
        })
      }
      picture = this.drawnPicture(tab, over.signal)
      const frame = await Promise.race([picture, cancelled])
      if (tab.documentVersion !== startVersion) throw new BrowserHostTransportError('stale_document', 'The page changed while it was captured')
      return frame
    } finally {
      clearTimeout(timeout)
      // Also when it was cancelled: a page moved away before it has drawn for the first time may never draw again.
      if (surface && !tab.drawn) await Promise.race([picture?.catch(() => undefined), delay(500)])
      over.abort()
      // Also after a picture in the panel: a preview may have run out meanwhile.
      if (!page.isDestroyed()) page.setBackgroundThrottling(!tab.previewed)
      page.off('destroyed', onDestroyed)
      page.off('did-start-navigation', navigating)
      if (surface && !surface.isDestroyed()) {
        // A tab closed meanwhile stays gone: only one still listed goes back on the host.
        if (!this.host.isDestroyed() && surface.contentView.children.includes(view) && !page.isDestroyed() && this.listed(tab)) {
          this.host.contentView.addChildView(view)
        }
        surface.destroy()
      }
    }
  }

  /** A picture as soon as the page has drawn one. Until then Electron answers with an error or an empty one. */
  private async drawnPicture(tab: Tab, over: AbortSignal): Promise<NativeImage> {
    for (;;) {
      try {
        const frame = await tab.view.webContents.capturePage(shownArea(tab), { stayHidden: true, stayAwake: true })
        if (!frame.isEmpty()) {
          tab.drawn = true
          return frame
        }
      } catch (error) {
        if (!(error instanceof Error) || !/display surface|UnknownVizError/.test(error.message)) throw error
      }
      await delay(20, undefined, { signal: over })
    }
  }

  private listed(tab: Tab): boolean {
    for (const entry of this.tabs.values()) if (entry === tab) return true
    return false
  }

  private observeSurface(window: BrowserWindow): void {
    if (this.surfaces.has(window)) return
    this.surfaces.add(window)
    const release = () => this.release(window)
    window.on('hide', release)
    window.once('closed', release)
    window.webContents.on('did-start-navigation', details => {
      if (details.isMainFrame && !details.isSameDocument) release()
    })
  }

  release(window: BrowserWindow): void {
    // Mousse is exiting and the hidden window went first: no tab has anywhere to go, and an error here would hold the
    // exit in Electron's error box.
    if (this.host.isDestroyed()) return
    for (const [id, { mount }] of this.tabs) {
      if (mount.kind !== 'hidden' && mount.window === window) this.mount(id, { kind: 'hidden' })
    }
  }

  close(id: string): void {
    const tab = this.tabs.get(id)
    if (!tab) return
    this.captures.get(tab)?.stop.abort()
    this.inputs.get(tab)?.abort()
    this.forget(id)
    if (!tab.unloaded) tab.view.webContents.close({ waitForBeforeUnload: false })
  }

  /** Closes every tab whose owner `matches`; answers how many closed. */
  closeWhere(matches: (owner: BrowserOwner) => boolean): number {
    let closed = 0
    for (const [id, { owner }] of [...this.tabs]) {
      if (!this.tabs.has(id) || !matches(copyOwner(owner))) continue
      this.close(id)
      closed++
    }
    return closed
  }

  /** Closes the tabs of one thread; other threads' tabs stay, those sharing its session too. */
  closeThread(scope: TabScope): void {
    for (const [id, { owner }] of [...this.tabs]) if (inScope(owner, scope)) this.close(id)
  }

  dispose(): void {
    clearInterval(this.unloading)
    for (const id of this.tabs.keys()) this.close(id)
    this.host.destroy()
  }
}
