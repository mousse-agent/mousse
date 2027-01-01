import type { AppletAppearance } from './appletAppearance'
import type { AppletSource } from './appletDocument'
import { APPLET_MAX_HEIGHT, appletFrameHeight } from './appletRuntime'
import { webImageAddress } from './replyImages'

/**
 * `preview_applet`: an agent renders an applet it has not published yet in the real applet host, off screen, and gets
 * back a short text report. The daemon prepares the source as publishing would (`AppletPreviewService`), the preview
 * host renders it (`src/main/applets/preview/host.ts`), and this module holds what both share: the frames it is drawn
 * in, the script that reads the page, and the report.
 */

/**
 * Where the app draws an applet. `chat`: inline in the transcript's 736 px text column (`CHAT_TEXT_WIDTH.normal`), its
 * frame following the page's height from a 320 px start. `panel`: the side panel at its default 440 px
 * (`DEFAULT_MAIN_AREA_WIDTH`), a stage of fixed height the page scrolls in. `narrow`: a 320 px inline column, as in a
 * narrow window or panel.
 */
export const APPLET_PREVIEW_FRAMES = {
  chat: { width: 736 },
  panel: { width: 440, height: 600 },
  narrow: { width: 320 }
} as const satisfies Record<string, { width: number; height?: number }>
export type AppletPreviewFrameName = keyof typeof APPLET_PREVIEW_FRAMES
export const APPLET_PREVIEW_FRAME_NAMES = Object.keys(APPLET_PREVIEW_FRAMES) as AppletPreviewFrameName[]
/** The frames a preview draws when the call names none. */
export const APPLET_PREVIEW_DEFAULT_FRAMES: readonly AppletPreviewFrameName[] = ['chat', 'panel']
/** An inline frame's height before the page's first report (`AppletCard`'s start). */
export const APPLET_PREVIEW_START_HEIGHT = 320
/** A screenshot shows at most this much of the page's height. */
export const APPLET_PREVIEW_SCREENSHOT_MAX_HEIGHT = 2000

/** The switch that starts the app's binary as a preview host instead of the app or the CLI (`src/main/index.ts`). */
export const APPLET_PREVIEW_HOST_SWITCH = '--applet-preview-host'
/** The folder the daemon made for one preview: the request in, the host's user data and its result out. */
export const APPLET_PREVIEW_DIR_ARGUMENT = '--applet-preview-dir='
export const APPLET_PREVIEW_REQUEST_FILE = 'request.json'
export const APPLET_PREVIEW_RESULT_FILE = 'result.json'

/** What the daemon asks the preview host to render (`APPLET_PREVIEW_REQUEST_FILE`). */
export interface AppletPreviewRequest {
  source: AppletSource
  appearance?: AppletAppearance
  frames: AppletPreviewFrameName[]
  /** One of `frames`: return a PNG of the page in that frame too. */
  screenshot?: AppletPreviewFrameName
  /** What was saved in the applet: the page starts from it, as its card does. */
  state?: unknown
  /** Also read each page's visible text and what its fields hold. */
  text?: true
  /** The pictures from the web the source shows that the daemon read: each address and the file that holds its bytes. */
  pictures?: AppletPreviewPicture[]
}
export interface AppletPreviewPicture { address: string; path: string; mimeType: string }

/** One element of the page outline or a finding, as the collector reads it. */
export interface AppletPreviewFlag {
  code: string
  /** The element, named `tag#id`, `tag.class` or `tag:nth(n)`. */
  at: string
  detail: string
  /** The address of a picture that drew nothing. */
  src?: string
}

/** What the collector reads from a page once it has settled. */
export interface AppletPreviewScan {
  /** The page's width inside its frame (without the scrollbar) and its scrolling size. */
  width: number
  scrollWidth: number
  /** The height of the page's content (the root element's box, as the page reports it), not of its frame. */
  contentHeight: number
  /** Indented lines: `tag#id w×h "text"`. */
  outline: string[]
  /** Lines the outline left out. */
  outlineCut: number
  flags: AppletPreviewFlag[]
  /** The walk stopped at its element limit, so the flags may be incomplete. */
  truncated: boolean
}

/** How one frame went, as the preview host reports it. */
export interface AppletPreviewFrameResult {
  name: AppletPreviewFrameName
  width: number
  /** A fixed stage's height (the panel); absent for an inline frame, which follows the page. */
  height?: number
  /** Every height the page reported, in order, with the milliseconds since it was mounted. */
  heights: Array<{ ms: number; height: number }>
  ready: boolean
  /** Still reporting new heights when the preview stopped watching. */
  unsettled: boolean
  /** Errors the page reported (uncaught exceptions, `reportError`) and the host's own (stopped, crashed). */
  errors: string[]
  /** Chromium's own warnings and errors for the page: refused loads, blocked handlers. */
  console: string[]
  stopped?: string
  scan?: AppletPreviewScan
  /** The page's visible text, when the request asked for it. */
  text?: { text: string; truncated: boolean }
}

export interface AppletPreviewHostResult {
  frames: AppletPreviewFrameResult[]
  image?: { png: string; width: number; height: number; cropped: boolean }
  ms: number
}

/**
 * Runs in the applet's page (an isolated world, so it sees the page's DOM and styles but none of its globals) once the
 * page has settled, and returns an `AppletPreviewScan`. Bounded: it visits at most 4,000 nodes and writes at most 24
 * outline lines and 40 findings.
 */
export const APPLET_PREVIEW_COLLECTOR = String.raw`(() => {
  const NODE_LIMIT = 4000, LINES = 24, DEPTH = 5, TEXT = 40;
  const root = document.documentElement, body = document.body || root;
  const width = root.clientWidth, sx = scrollX, sy = scrollY;
  const clean = (text) => String(text || '').replace(/\s+/g, ' ').trim();
  const cut = (text) => (text.length > TEXT ? text.slice(0, TEXT - 1) + '…' : text);
  const quote = (text) => JSON.stringify(cut(text));
  const signature = (el) => el.tagName + '.' + [...el.classList].filter((c) => !c.startsWith('mousse-')).sort().join('.');
  const name = (el) => {
    const tag = el.tagName.toLowerCase();
    if (el.id) return tag + '#' + el.id.slice(0, 32);
    const cls = [...el.classList].find((c) => !c.startsWith('mousse-'));
    if (cls) return tag + '.' + cls.slice(0, 32);
    const parent = el.parentElement;
    if (!parent) return tag;
    const same = [...parent.children].filter((c) => c.tagName === el.tagName);
    return same.length > 1 ? tag + ':nth(' + (same.indexOf(el) + 1) + ')' : tag;
  };
  const rect = (el) => el.getBoundingClientRect();
  const size = (r) => Math.round(r.width) + '×' + Math.round(r.height);
  const shown = (el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  const flags = [];
  const flag = (code, at, detail, more) => { if (flags.length < 40) flags.push({ code, at, detail, ...more }); };
  const MEANINGFUL = 'canvas,svg,img,video,table,input,button,select,textarea,output,progress,meter,h1,h2,h3,h4,label,p,li,td,th';
  const clipsX = (el) => { for (let node = el.parentElement; node && node !== root; node = node.parentElement) if (getComputedStyle(node).overflowX !== 'visible') return true; return false; };
  let visited = 0, truncated = false, widest = null;
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_ELEMENT);
  for (let el = walker.currentNode; el; el = walker.nextNode()) {
    if (++visited > NODE_LIMIT) { truncated = true; break; }
    if (el.tagName === 'SCRIPT' || el.tagName === 'STYLE' || !el.getClientRects().length) continue;
    const style = getComputedStyle(el), r = rect(el);
    for (const attribute of el.attributes) if (/^on/i.test(attribute.name)) { flag('inline-handler', name(el), attribute.name + ' never runs: the applet allows no inline handlers; use addEventListener'); break; }
    if (el.getAttribute('data-mousse-icon-name') === 'missing') { const host = el.closest('[data-mousse-icon]'); flag('icon-unknown', name(host || el), 'no icon named ' + JSON.stringify(host ? host.getAttribute('data-mousse-icon') : '?')); }
    if (el.tagName === 'IMG' && el.complete && !el.naturalWidth) flag('image-failed', name(el), 'drew nothing; an image loads from a data: address, or from the web when its whole https: address is written in the applet', { src: el.currentSrc || el.src });
    if (el.tagName === 'CANVAS' && el.width === 300 && el.height === 150 && r.width > 0 && (Math.abs(r.width - 300) > 30 || Math.abs(r.height - 150) > 30)) flag('canvas-size', name(el), 'bitmap is the default 300×150 but shows at ' + size(r) + ', so it is stretched');
    if (style.visibility !== 'hidden' && (r.width < 1 || r.height < 1) && el.matches(MEANINGFUL) && !(el.tagName === 'INPUT' && el.type === 'hidden') && (el.tagName !== 'P' && el.tagName !== 'LI' && el.tagName !== 'TD' && el.tagName !== 'TH' || clean(el.textContent))) flag('zero-size', name(el), 'shown at ' + size(r));
    if (r.width > 2 && r.height > 2 && (r.right + sx <= 0 || r.bottom + sy <= 0)) flag('offscreen', name(el), 'at ' + Math.round(r.left + sx) + ',' + Math.round(r.top + sy) + ', above or left of the page where nobody can scroll to it');
    if (el !== body && el.tagName !== 'HTML') {
      const hiddenX = /hidden|clip/.test(style.overflowX), hiddenY = /hidden|clip/.test(style.overflowY);
      const dx = el.scrollWidth - el.clientWidth, dy = el.scrollHeight - el.clientHeight;
      if ((hiddenX && dx > 1) || (hiddenY && dy > 1)) {
        const lost = [hiddenX && dx > 1 ? dx + 'px wide' : '', hiddenY && dy > 1 ? dy + 'px tall' : ''].filter(Boolean).join(' and ');
        flag('clipped', name(el), 'hides ' + lost + ' of its content' + (style.textOverflow === 'ellipsis' ? ' (ellipsis)' : ''));
      }
    }
    if (r.right + sx > width + 1 && (!widest || r.right > widest.r.right) && !clipsX(el)) {
      const parent = el.parentElement;
      if (!parent || parent === root || rect(parent).right + sx <= width + 1 || parent === body) widest = { el, r };
    }
  }
  if (root.scrollWidth > width + 1 && widest) flag('overflow-x', name(widest.el), Math.round(widest.r.width) + 'px wide, ' + Math.round(widest.r.right + sx - width) + 'px past the right edge; the page scrolls sideways');
  else if (root.scrollWidth > width + 1) flag('overflow-x', 'html', 'the page is ' + root.scrollWidth + 'px wide in ' + width + 'px; it scrolls sideways');
  const LEAF = new Set(['TABLE', 'SVG', 'svg', 'CANVAS', 'SELECT', 'IMG', 'INPUT', 'TEXTAREA', 'BUTTON', 'VIDEO', 'PROGRESS', 'METER']);
  // Text with a few inline children (a word in bold, a link) reads as one line; a control among them gets its own.
  const inline = (el) => el.children.length <= 6 && [...el.children].every((child) => !LEAF.has(child.tagName) && /^inline/.test(getComputedStyle(child).display) && child.children.length <= 2);
  const label = (el) => {
    const tag = el.tagName;
    if (tag === 'INPUT') return '[' + el.type + ']' + (el.type === 'checkbox' || el.type === 'radio' ? (el.checked ? ' checked' : '') : el.value ? ' ' + quote(el.value) : '');
    if (tag === 'SELECT') return el.selectedOptions[0] ? ' ' + quote(el.selectedOptions[0].text) : '';
    if (tag === 'TABLE') { const rows = el.rows.length, cols = el.rows[0] ? el.rows[0].cells.length : 0; return ' ' + rows + '×' + cols + (el.rows[0] ? ' ' + quote([...el.rows[0].cells].map((c) => clean(c.textContent)).join('|')) : ''); }
    if (tag === 'svg' || tag === 'SVG' || tag === 'CANVAS' || tag === 'IMG') { const text = el.getAttribute('aria-label') || el.getAttribute('alt') || (tag === 'svg' ? clean(el.textContent) : ''); return text ? ' ' + quote(clean(text)) : ''; }
    const text = el.children.length && !inline(el) ? clean([...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.data).join(' ')) : clean(el.innerText);
    return text ? ' ' + quote(text) : '';
  };
  const outline = [];
  let outlineCut = 0;
  const visit = (el, depth) => {
    const kids = [...el.children].filter((child) => child.tagName !== 'SCRIPT' && child.tagName !== 'STYLE' && shown(child));
    const leaf = LEAF.has(el.tagName) || !kids.length || inline(el);
    if (!leaf && kids.length === 1 && !clean([...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.data).join(''))) {
      const a = rect(el), b = rect(kids[0]);
      if (Math.abs(a.width - b.width) < 2 && Math.abs(a.height - b.height) < 2) return visit(kids[0], depth);
    }
    if (outline.length >= LINES) { outlineCut++; return; }
    const r = rect(el);
    const deeper = !leaf && depth >= DEPTH ? ' (+' + el.querySelectorAll('*').length + ' inside)' : '';
    outline.push(' '.repeat(depth) + name(el) + ' ' + size(r) + label(el) + deeper);
    if (leaf || depth >= DEPTH) return;
    for (let i = 0; i < kids.length; i++) {
      let j = i;
      while (j + 1 < kids.length && signature(kids[j + 1]) === signature(kids[i])) j++;
      if (j - i >= 2) {
        if (outline.length >= LINES) { outlineCut += j - i + 1; i = j; continue; }
        const first = kids[i], tag = first.tagName.toLowerCase(), cls = [...first.classList].find((c) => !c.startsWith('mousse-'));
        const text = clean(first.innerText);
        outline.push(' '.repeat(depth + 1) + tag + (cls ? '.' + cls.slice(0, 32) : '') + ' ×' + (j - i + 1) + ' ' + size(rect(first)) + (text ? ' first ' + quote(text) : ''));
        i = j;
        continue;
      }
      visit(kids[i], depth + 1);
    }
  };
  visit(body, 0);
  const contentHeight = Math.ceil(root.getBoundingClientRect().height);
  if (!clean(body.innerText) && !body.querySelector('canvas,svg,img,video,input,select,textarea,button')) flag('blank', 'body', 'the page shows no text and no graphics');
  return { width, scrollWidth: root.scrollWidth, contentHeight, outline, outlineCut, flags, truncated };
})()`

/** Flags that report a fact, not a fault: they never count toward `flags:`. */
const NOTES = new Set(['capped'])

/** The findings of one frame, its height history and its page's reports included. */
export function appletPreviewFlags(frame: AppletPreviewFrameResult): AppletPreviewFlag[] {
  const out: AppletPreviewFlag[] = []
  if (frame.stopped) out.push({ code: 'stopped', at: 'page', detail: frame.stopped })
  else if (!frame.ready) out.push({ code: 'not-ready', at: 'page', detail: 'the page never reported it was ready' })
  for (const error of frame.errors) out.push({ code: 'error', at: 'page', detail: error })
  for (const line of frame.console) out.push({ code: /refused|blocked|failed to load|violates the following content security policy/i.test(line) ? 'blocked-load' : 'console', at: 'page', detail: line })
  const heights = frame.heights.map((entry) => entry.height)
  if (frame.unsettled && heights.length >= 4) {
    const tail = heights.slice(-6)
    const growing = tail.every((height, index) => index === 0 || height > tail[index - 1])
    let turns = 0
    for (let index = 2; index < tail.length; index++) if (Math.sign(tail[index] - tail[index - 1]) !== Math.sign(tail[index - 1] - tail[index - 2])) turns++
    if (growing) out.push({ code: 'resize-loop', at: 'page', detail: `height keeps growing: ${tail.join('→')}; size it by its content, never by its frame` })
    else if (turns >= 2) out.push({ code: 'height-jitter', at: 'page', detail: `height keeps changing back and forth: ${tail.join('→')}` })
    else out.push({ code: 'not-settled', at: 'page', detail: `height still changing: ${tail.join('→')}` })
  } else if (frame.unsettled) out.push({ code: 'not-settled', at: 'page', detail: `height still changing: ${heights.join('→')}` })
  const last = heights.at(-1)
  if (frame.height === undefined && last !== undefined && frame.scan && !frame.unsettled && last < APPLET_MAX_HEIGHT && (appletFrameHeight(frame.scan.contentHeight) ?? last) - last > 2)
    out.push({ code: 'not-settled', at: 'page', detail: `reported height ${last} but its content is ${frame.scan.contentHeight} tall now: something keeps changing its size, so it never reports` })
  if (frame.height === undefined && heights.at(-1) === APPLET_MAX_HEIGHT) out.push({ code: 'capped', at: 'page', detail: `taller than ${APPLET_MAX_HEIGHT}px, so it scrolls inside its frame` })
  if (frame.scan) out.push(...frame.scan.flags)
  return out
}

const key = (flag: AppletPreviewFlag) => `${flag.code}\u0000${flag.at}\u0000${flag.detail.replace(/\d+/g, '#')}`

/** The report's limits: findings shown, outline lines, characters per line, and characters in all. */
const REPORT_FINDINGS = 10
const REPORT_OUTLINE = 20
const REPORT_LINE = 200
export const APPLET_PREVIEW_REPORT_LIMIT = 3000

/**
 * The report an agent reads: a header, a line per frame, the findings (`!`), and the outline of the first frame that
 * drew. A finding seen in every frame is written once with `@all`; one only some frames have names them. A picture from
 * the web that could not be read (`missing`) is one finding with why, not one per place it shows. Every line, and the
 * whole report, is bounded, whatever the page holds.
 */
export function formatAppletPreview(result: AppletPreviewHostResult, context: { title?: string; theme: string; missing?: ReadonlyMap<string, string> }): string {
  const line = (text: string) => (text.length > REPORT_LINE ? `${text.slice(0, REPORT_LINE - 1)}…` : text)
  const lines: string[] = []
  lines.push(line(`preview${context.title ? ` ${JSON.stringify(context.title)}` : ''} · theme ${context.theme} · ${(result.ms / 1000).toFixed(1)} s`))
  const findings = new Map<string, { flag: AppletPreviewFlag; frames: string[] }>()
  for (const frame of result.frames) {
    const heights = frame.heights.map((entry) => entry.height).filter((height, index, all) => index === 0 || height !== all[index - 1])
    const scan = frame.scan
    if (frame.height !== undefined) {
      const content = scan?.contentHeight ?? heights.at(-1)
      lines.push(`${frame.name} ${frame.width}×${frame.height}: ${content === undefined ? 'no content height' : `content ${content}${content > frame.height ? ', scrolls inside' : ''}`}`)
    } else {
      const shown = heights.length > 5 ? [...heights.slice(0, 2), '…', ...heights.slice(-2)] : heights
      lines.push(`${frame.name} ${frame.width}: ${heights.length ? `height ${heights.at(-1)}${heights.length > 1 ? ` (${shown.join('→')})` : ''}` : 'no height reported'}`)
    }
    for (const flag of appletPreviewFlags(frame)) {
      if (flag.src && context.missing?.has(webImageAddress(flag.src) ?? '')) continue
      const entry = findings.get(key(flag))
      if (entry) {
        if (!entry.frames.includes(frame.name)) entry.frames.push(frame.name)
      } else findings.set(key(flag), { flag, frames: [frame.name] })
    }
  }
  const missing = [...(context.missing ?? [])].map(([address, why]) => ({ flag: { code: 'image-failed', at: 'page', detail: `${why} ${address}` }, frames: result.frames.map((frame) => frame.name) }))
  const all = [...missing, ...findings.values()]
  const faults = all.filter((entry) => !NOTES.has(entry.flag.code))
  lines.push(faults.length ? `flags: ${faults.length}` : 'flags: none')
  for (const { flag, frames } of all.slice(0, REPORT_FINDINGS)) {
    const where = result.frames.length > 1 ? ` @${frames.length === result.frames.length ? 'all' : frames.join(',')}` : ''
    lines.push(line(`! ${flag.code}${where}: ${flag.at === 'page' ? '' : `${flag.at} `}${flag.detail}`))
  }
  if (all.length > REPORT_FINDINGS) lines.push(`… ${all.length - REPORT_FINDINGS} more findings`)
  const outlined = result.frames.find((frame) => frame.scan?.outline.length)
  if (outlined?.scan) {
    const outline = outlined.scan.outline.slice(0, REPORT_OUTLINE)
    lines.push(`outline @${outlined.name}:`, ...outline.map(line))
    const cut = outlined.scan.outlineCut + outlined.scan.outline.length - outline.length
    if (cut > 0) lines.push(`… ${cut} more lines`)
    if (outlined.scan.truncated) lines.push('… the page has more than 4,000 elements; only the first were checked')
  }
  if (result.image) lines.push(`screenshot: ${result.image.width}×${result.image.height}${result.image.cropped ? `, cut at ${APPLET_PREVIEW_SCREENSHOT_MAX_HEIGHT}px` : ''}`)
  const text = lines.join('\n')
  if (text.length <= APPLET_PREVIEW_REPORT_LIMIT) return text
  const kept = text.slice(0, APPLET_PREVIEW_REPORT_LIMIT)
  return `${kept.slice(0, kept.lastIndexOf('\n'))}\n… the rest of the report was cut`
}

/** Characters of an applet's page text a look returns at most, and of what was saved in it. */
export const APPLET_LOOK_TEXT_CHARS = 4000
const LOOK_SAVED_CHARS = 4000

/** An applet as its chat shows it, for a look (`read_applet` with part `screen`). */
export interface AppletLook {
  appletId: string
  title: string
  /** What was last saved in it, and when; absent when nothing was. */
  saved?: { state: unknown; at: string }
  /** Its script calls `saveState`. */
  saves: boolean
  /** The other applets the conversation shows, when none was named and the one used last was taken. */
  others?: ReadonlyArray<{ appletId: string; title: string }>
}

const APPLET_NAMES = 10

/** Applets by title and id, so a call can name one of them. */
export function appletNames(applets: ReadonlyArray<{ appletId: string; title: string }>): string {
  const names = applets.slice(0, APPLET_NAMES).map(({ appletId, title }) => `${JSON.stringify(title)} (${appletId})`)
  return [...names, ...(applets.length > APPLET_NAMES ? [`${applets.length - APPLET_NAMES} more (read_applet without arguments)`] : [])].join(', ')
}

/**
 * What an agent reads when it looks at an applet: whether this is how the person left it, the page's text, what was
 * saved in it, and what broke. `unavailable`: why this computer could not draw it; what was saved is still there.
 * `missing`: how many of its pictures from the web are not drawn.
 */
export function formatAppletLook(look: AppletLook, seen: { result: AppletPreviewHostResult } | { unavailable: string }, picture: 'asked' | 'unreadable', missing = 0): string {
  const lines = [`applet ${appletNames([look])}${look.others ? `, the one used last. If they mean another, look at that one by its appletId: ${appletNames(look.others)}` : ''}`]
  if (look.saved) lines.push(`as the person left it (last saved ${look.saved.at}); anything done since and not saved is not in it`)
  else if (look.saves) lines.push('as it starts: nothing has been saved in it yet, so nobody has used it, or not far enough to save')
  else lines.push("as it starts, NOT as the person sees it: this applet never saves what is done in it. Ask them what they see; to be able to see it later, revise it to call saveState after each change and to start from .state")
  if ('unavailable' in seen) lines.push(`picture: none. ${seen.unavailable}`)
  else {
    const frame = seen.result.frames[0]
    if (frame?.stopped) lines.push(`! ${frame.stopped}`)
    else if (frame && !frame.ready) lines.push('! the page never reported it was ready')
    for (const error of frame?.errors ?? []) lines.push(`! error: ${error}`)
    const text = frame?.text
    if (text?.text) lines.push('text:', text.text, ...(text.truncated ? ['… the rest of the text was cut'] : []))
    if (missing) lines.push(`! ${missing} of its pictures from the web could not be read here and are left out; the person may see them`)
    const image = seen.result.image
    if (picture === 'unreadable') lines.push('picture: none, this model cannot read images in tool results')
    else lines.push(image ? `picture: ${image.width}×${image.height}${image.cropped ? `, cut at ${APPLET_PREVIEW_SCREENSHOT_MAX_HEIGHT}px` : ''}` : 'picture: none, it could not be taken')
  }
  if (look.saved) {
    const saved = JSON.stringify(look.saved.state) ?? 'null'
    lines.push(`saved: ${saved.length > LOOK_SAVED_CHARS ? `${saved.slice(0, LOOK_SAVED_CHARS)}… (${saved.length} characters in all)` : saved}`)
  }
  return lines.join('\n')
}
