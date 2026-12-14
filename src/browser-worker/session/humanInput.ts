import type { CdpTransport } from '../cdp/transport'
import { dispatchHumanInput, readSelectedText, type DispatchedHumanInput } from '../action/dispatch'
import { forgetSelect, pickerOpener, pickOption, readOpenedSelect } from '../action/selectPicker'
import { hostOf, type BrowserNavigation } from '../../shared/browser/navigation'
import {
  BROWSER_FOCUS_CHANGED,
  type BrowserFileChooser,
  type BrowserHumanInput,
  type BrowserHumanInputResult,
  type BrowserMouseButton,
  type BrowserPageDialog,
  type BrowserPictureHits,
  type BrowserPictureSpot,
  type BrowserSelectPicker
} from '../../shared/browser/types'
import { boundText } from '../util'
import { FocusWatch } from './focusWatch'

/**
 * A person's input from a view of a tab (`human.input`), shared by the managed browser (`Session`) and the in-app
 * browser in the app's window (`AttachedPageSession`): pointer, keys and composition, wheel, copy, the page's dialogs,
 * its file picker and its dropdowns, each checked against the picture the person acted on (`fencePoint`), and what they
 * hold down let go of when they leave (`release`). One driver per CDP connection: its state is kept by CDP session.
 */

/** A tab as the driver needs it: its CDP session, its current document and main frame, and its address. */
export interface HumanInputTab {
  cdpSessionId: string
  /** The tab's main document now: it changes with each page. */
  page: string
  /** The tab's main frame, once known (read from the page when empty). */
  frameId: string
  /** The frame a world is made in when the main frame is not known yet. */
  targetId?: string
  url: string
}

export type HumanNavigationInput = Extract<BrowserHumanInput, { kind: 'navigate' | 'back' | 'forward' | 'reload' }>

export interface HumanInputHost {
  /** The CDP connection now (a managed browser may start again): undefined once it is gone. */
  cdp(): CdpTransport | undefined
  /** How many times the session's pages were resized: a picture from another size shows another layout. */
  sizeSeq(): number
  /** Whether a person holds the browser now, so each picture reads what is on top (`readHits`). */
  readsHits(): boolean
  /** The person's own navigation, answered once the page has committed. */
  navigate(tab: HumanInputTab, input: HumanNavigationInput, signal?: AbortSignal): Promise<BrowserNavigation>
  /**
   * The person's navigation answered before any dialog of the page opened: only then is its address the tab's. A page
   * that asked first (leave this page?) may still stay where it was, and its commit says where it went.
   */
  navigated?(tab: HumanInputTab, navigation: BrowserNavigation): void
  /** A tab's address, by CDP session, when its frame's own is not known. */
  tabUrl?(cdpSessionId: string): string | undefined
  /** The page opened a dialog, or it was answered. */
  onDialog?(cdpSessionId: string, dialog: BrowserPageDialog | undefined): void
  /** The page asks for files, or was answered. */
  onChooser?(cdpSessionId: string, chooser: BrowserFileChooser | undefined): void
  /** The field that has the keyboard in a tab changed, or a new document came (`focus`). */
  onFocus?(cdpSessionId: string): void
}


/** A page's file picker waiting for the person, and the site whose frame asks. */
export interface PageChooser {
  mode: 'selectSingle' | 'selectMultiple'
  backendNodeId: number
  site?: string
  /** This opening of the picker: every `Page.fileChooserOpened` gets its own, so an identical second asking is told apart. */
  opening: number
}

/** What the person holds down (keys, buttons, a composition), and where the pointer was. */
interface HumanPressed {
  keys: Map<string, { key: string; code: string; keyCode: number }>
  buttons: Set<BrowserMouseButton>
  point?: { x: number; y: number }
  composing: boolean
  tabSessionId?: string
}

/** What `untilDialog` races the input against. */
const DIALOG_OPENED = Symbol('dialog opened')
/** How long a release or an intercept switch waits for the page. */
const MARK_ANSWER_MS = 2_000

/** The grid read with each picture while a person holds the browser: 16 by 9 points (80 px apart on a 1280 by 720 page). */
export const HIT_COLS = 16
export const HIT_ROWS = 9
/** How far, in CSS pixels, an element under a press may have moved on the page and still count as where it was. */
const HIT_SLACK_PX = 6

/**
 * Run in a tab's own isolated world: the element on top at each point (`points`, or the grid's
 * centres), as an id this world gives each element it meets (kept while the element lives), with its
 * left and top on the page. The world's name tells ids of another world apart. Nothing the page can see.
 */
const READ_HITS = `function (points, cols, rows) {
  const g = globalThis
  g.__mousseHitIds = g.__mousseHitIds || new WeakMap()
  g.__mousseHitWorld = g.__mousseHitWorld || Math.random().toString(36).slice(2, 12)
  g.__mousseHitNext = g.__mousseHitNext || 1
  const width = innerWidth
  const height = innerHeight
  const at = points || []
  if (!points) for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) at.push([(c + 0.5) * width / cols, (r + 0.5) * height / rows])
  const samples = []
  for (const [x, y] of at) {
    const element = document.elementFromPoint(x, y)
    if (!element) { samples.push(0, 0, 0); continue }
    let id = g.__mousseHitIds.get(element)
    if (!id) { id = g.__mousseHitNext++; g.__mousseHitIds.set(element, id) }
    const box = element.getBoundingClientRect()
    samples.push(id, Math.round(box.left + scrollX), Math.round(box.top + scrollY))
  }
  return { world: g.__mousseHitWorld, width, height, samples }
}`

/** The document and scroll of the picture a person acted on, and its grid when it has one, as the daemon sent them. */
export function pictureSpot(value: unknown): BrowserPictureSpot | undefined {
  if (!value || typeof value !== 'object') return undefined
  const spot = value as Record<string, unknown>
  const finite = (entry: unknown) => typeof entry === 'number' && Number.isFinite(entry) && Math.abs(entry) <= 10_000_000
  if (typeof spot.documentId !== 'string' || !/^doc_[A-Za-z0-9-]{1,64}$/.test(spot.documentId) || !finite(spot.scrollX) || !finite(spot.scrollY)) return undefined
  const hits = spot.hits as Record<string, unknown> | undefined
  const grid = hits && typeof hits === 'object' && typeof hits.world === 'string' && hits.world.length <= 32
    && hits.cols === HIT_COLS && hits.rows === HIT_ROWS && finite(hits.width) && (hits.width as number) > 0 && finite(hits.height) && (hits.height as number) > 0
    && Array.isArray(hits.samples) && hits.samples.length === HIT_COLS * HIT_ROWS * 3 && hits.samples.every(finite)
    ? { world: hits.world as string, width: hits.width as number, height: hits.height as number, cols: HIT_COLS, rows: HIT_ROWS, samples: hits.samples as number[] }
    : undefined
  const sizeSeq = typeof spot.sizeSeq === 'number' && Number.isSafeInteger(spot.sizeSeq) && spot.sizeSeq >= -1 ? spot.sizeSeq : undefined
  return { documentId: spot.documentId, scrollX: spot.scrollX as number, scrollY: spot.scrollY as number, ...(grid ? { hits: grid } : {}), ...(sizeSeq !== undefined ? { sizeSeq } : {}) }
}

/** A page's dialog as CDP reports it opening (`Page.javascriptDialogOpening`). */
export function pageDialogOf(params: unknown): BrowserPageDialog {
  const opened = params as { type?: string; message?: string; defaultPrompt?: string }
  const type = opened.type === 'confirm' || opened.type === 'prompt' || opened.type === 'beforeunload' ? opened.type : 'alert'
  return { type, message: boundText(String(opened.message ?? ''), 2_000), ...(type === 'prompt' ? { defaultPrompt: boundText(String(opened.defaultPrompt ?? ''), 2_000) } : {}) }
}

export function viewerChooser(chooser: PageChooser | undefined): BrowserFileChooser | undefined {
  return chooser ? { multiple: chooser.mode === 'selectMultiple', ...(chooser.site ? { site: chooser.site } : {}), opening: chooser.opening } : undefined
}

export class HumanInputDriver {
  /** Each tab's open dialog (alert, confirm, prompt, leave page), by CDP session: the page waits for its answer. */
  private readonly dialogs = new Map<string, BrowserPageDialog>()
  /** Each tab's file picker waiting for the person, and the site that asks, by CDP session. */
  private readonly choosers = new Map<string, PageChooser>()
  /** The dropdown the person's last press or key opened in each tab (its handle in the page), for their `pick`. */
  private readonly selects = new Map<string, string>()
  /** A person's input waiting on a tab that may open a dialog (`untilDialog`), by CDP session. */
  private readonly dialogWaiters = new Map<string, Set<() => void>>()
  /** What the person holds down now, so it is let go of when they leave (`release`). */
  private pressed: HumanPressed = { keys: new Map(), buttons: new Set(), composing: false }
  /** What the person held when they left while the page showed a dialog: let go of once it is answered, by CDP session. */
  private readonly owedRelease = new Map<string, HumanPressed>()
  /** Each tab's own world for reading what is under a point (`readHits`), by CDP session, for its current page. */
  private readonly hitWorlds = new Map<string, { page: string; contextId: Promise<number> }>()
  /** Counts each tab's documents: a file picker read for one page is never kept once another committed. */
  private readonly documents = new Map<string, number>()
  /** Openings of file pickers, counted across the browser; and each tab's latest, so a late site lookup never shows an older one. */
  private openings = 0
  private readonly latestOpening = new Map<string, number>()

  /** Which kind of field has the keyboard in each tab (`FocusWatch`): its host starts it on each tab and frame. */
  readonly focusWatch: FocusWatch

  constructor(private readonly host: HumanInputHost) {
    this.focusWatch = new FocusWatch({ cdp: () => host.cdp(), changed: (cdpSessionId) => host.onFocus?.(cdpSessionId) })
  }

  private requireCdp(): CdpTransport {
    const cdp = this.host.cdp()
    if (!cdp) throw new Error('The browser is gone')
    return cdp
  }

  dialog(cdpSessionId: string): BrowserPageDialog | undefined { return this.dialogs.get(cdpSessionId) }
  chooser(cdpSessionId: string): BrowserFileChooser | undefined { return viewerChooser(this.choosers.get(cdpSessionId)) }
  hasChooser(cdpSessionId: string): boolean { return this.choosers.has(cdpSessionId) }

  /** A new document committed in a tab: its page's file picker, waiting or still being read, is gone. */
  committed(cdpSessionId: string): void {
    this.documents.set(cdpSessionId, (this.documents.get(cdpSessionId) ?? 0) + 1)
    this.focusWatch.committed(cdpSessionId)
    if (this.choosers.has(cdpSessionId)) this.pageChooser(cdpSessionId, undefined)
  }
  anyDialog(): boolean { return this.dialogs.size > 0 }
  anyChooser(): boolean { return this.choosers.size > 0 }

  /** A tab is gone: what was kept for it goes too. */
  forget(cdpSessionId: string): void {
    this.dialogs.delete(cdpSessionId)
    this.choosers.delete(cdpSessionId)
    this.latestOpening.delete(cdpSessionId)
    this.owedRelease.delete(cdpSessionId)
    this.hitWorlds.delete(cdpSessionId)
    this.selects.delete(cdpSessionId)
    this.documents.delete(cdpSessionId)
    this.focusWatch.forget(cdpSessionId)
  }

  /** The browser is gone: every waiting input is woken, and everything kept is dropped. */
  clear(): void {
    for (const waiters of this.dialogWaiters.values()) for (const wake of waiters) wake()
    this.dialogWaiters.clear()
    this.dialogs.clear()
    this.choosers.clear()
    this.owedRelease.clear()
    this.hitWorlds.clear()
    this.selects.clear()
    this.focusWatch.clear()
    this.pressed = { keys: new Map(), buttons: new Set(), composing: false }
  }

  /** Forgets kept state without waking waiters (a browser starting again keeps its in-flight inputs). */
  reset(): void {
    this.dialogs.clear()
    this.choosers.clear()
    this.owedRelease.clear()
    this.hitWorlds.clear()
    this.selects.clear()
  }

  /** The page opened a dialog, or it was answered: kept per tab, for the person watching. Once answered, what was owed is let go of. */
  pageDialog(cdpSessionId: string, dialog: BrowserPageDialog | undefined): void {
    if (dialog) this.dialogs.set(cdpSessionId, dialog)
    else this.dialogs.delete(cdpSessionId)
    this.host.onDialog?.(cdpSessionId, dialog)
    if (dialog) for (const wake of [...this.dialogWaiters.get(cdpSessionId) ?? []]) wake()
    const owed = dialog ? undefined : this.owedRelease.get(cdpSessionId)
    if (owed) {
      this.owedRelease.delete(cdpSessionId)
      void this.sendRelease(cdpSessionId, owed)
    }
  }

  /** The page asks for files (while a person holds the browser), or was answered. */
  pageChooser(cdpSessionId: string, chooser: PageChooser | undefined): void {
    if (chooser) this.choosers.set(cdpSessionId, chooser)
    else this.choosers.delete(cdpSessionId)
    this.host.onChooser?.(cdpSessionId, viewerChooser(chooser))
  }

  /** The page asked for files (`Page.fileChooserOpened`): kept with the site that asks, once `still()` holds. */
  chooserOpened(cdpSessionId: string, params: unknown, still: () => boolean): void {
    const opened = params as { mode?: string; backendNodeId?: number; frameId?: string }
    if (typeof opened.backendNodeId !== 'number') return
    const opening = ++this.openings
    this.latestOpening.set(cdpSessionId, opening)
    const chooser: PageChooser = { mode: opened.mode === 'selectMultiple' ? 'selectMultiple' : 'selectSingle', backendNodeId: opened.backendNodeId, opening }
    const document = this.documents.get(cdpSessionId) ?? 0
    // Until its site is known, the picker the page had is no longer the one asking: files for it are refused from now.
    const older = this.choosers.get(cdpSessionId)
    if (older) this.pageChooser(cdpSessionId, undefined)
    void this.chooserSite(cdpSessionId, opened.frameId).then((site) => {
      // Another page committed while the site was read: this picker's input is gone with its page. A later asking won.
      if (!still() || (this.documents.get(cdpSessionId) ?? 0) !== document || this.latestOpening.get(cdpSessionId) !== opening) return
      this.pageChooser(cdpSessionId, { ...chooser, ...(site ? { site } : {}) })
    })
  }

  /** The site whose frame asks for files: the frame's own address, else the tab's. */
  private async chooserSite(cdpSessionId: string, frameId: string | undefined): Promise<string | undefined> {
    const tabUrl = this.host.tabUrl?.(cdpSessionId)
    try {
      type Tree = { frame?: { id?: string; url?: string }; childFrames?: Tree[] }
      const { frameTree } = await this.requireCdp().send<{ frameTree?: Tree }>('Page.getFrameTree', {}, { sessionId: cdpSessionId, timeoutMs: 2_000 })
      const find = (tree: Tree | undefined): string | undefined => {
        if (!tree) return undefined
        if (tree.frame?.id === frameId) return tree.frame?.url
        for (const child of tree.childFrames ?? []) {
          const url = find(child)
          if (url) return url
        }
        return undefined
      }
      return hostOf((frameId ? find(frameTree) : undefined) ?? frameTree?.frame?.url ?? tabUrl)
    } catch {
      return hostOf(tabUrl)
    }
  }

  /**
   * While a person holds the browser through a view, the tabs they took answer their file pickers through it
   * (`Page.fileChooserOpened`). Off again, a picker waiting is dropped.
   */
  async interceptChooser(cdpSessionIds: readonly string[], enabled: boolean, options: { strict?: boolean } = {}): Promise<void> {
    const cdp = this.host.cdp()
    if (!cdp) {
      if (options.strict) throw new Error('The browser is gone')
      return
    }
    for (const sessionId of cdpSessionIds) {
      if (!enabled) this.pageChooser(sessionId, undefined)
      const sent = cdp.send('Page.setInterceptFileChooserDialog', { enabled }, { sessionId, timeoutMs: MARK_ANSWER_MS })
      // `strict`: a switch Chromium did not confirm fails, so the caller can try it again.
      if (options.strict) await sent
      else await sent.catch(() => undefined)
    }
  }

  /**
   * One input of the person's on a tab. An input made on a picture (`spot`: its document and scroll) lands on what the
   * person saw: on another document it is refused (`page_changed`); scrolled since, its point moves by the scroll, and
   * is refused when that takes it out of view. While the page shows a dialog, only an answer to it is taken. Typed
   * text (`type`, `compose`, `paste`) sent with the focus generation it was meant for (`focus`) is refused whole
   * (`focus_changed`) once the field or the document has moved on since.
   */
  async one(tab: HumanInputTab, input: BrowserHumanInput, spot: BrowserPictureSpot | undefined, signal?: AbortSignal, focus?: number): Promise<BrowserHumanInputResult> {
    const cdp = this.requireCdp()
    if (focus !== undefined && (input.kind === 'type' || input.kind === 'compose' || input.kind === 'paste') && this.focusWatch.focus(tab.cdpSessionId)?.generation !== focus)
      return { applied: false, code: 'focus_changed', message: BROWSER_FOCUS_CHANGED }
    const pressed = this.pressed
    const dialog = this.dialogs.get(tab.cdpSessionId)
    if (input.kind === 'dialog') {
      if (!dialog) return { applied: false, code: 'dialog_open', message: 'The page has no dialog open' }
      await cdp.send('Page.handleJavaScriptDialog', { accept: input.accept, ...(input.text !== undefined && dialog.type === 'prompt' ? { promptText: input.text } : {}) }, { sessionId: tab.cdpSessionId, signal, timeoutMs: 5_000 })
      this.pageDialog(tab.cdpSessionId, undefined)
      return { applied: true }
    }
    // The page waits for its dialog and takes nothing else meanwhile (an event sent now would never complete).
    if (dialog && input.kind !== 'release') return { applied: false, code: 'dialog_open', message: 'Answer the page\'s dialog first' }
    switch (input.kind) {
      case 'navigate':
      case 'back':
      case 'forward':
      case 'reload': {
        // The person's own navigation answers once the page has committed: their view shows it loading from there.
        // A page that asks first (leave this page?) waits for the person's answer: the navigation is under way.
        const navigation = await this.untilDialog(tab, this.host.navigate(tab, input, signal))
        if (!navigation) return { applied: true }
        this.host.navigated?.(tab, navigation)
        return { applied: true, navigation }
      }
      case 'release':
        await this.release(tab)
        return { applied: true }
      case 'files': {
        const chooser = this.choosers.get(tab.cdpSessionId)
        if (!chooser) return { applied: false, code: 'no_chooser', message: 'The page is not asking for a file now' }
        // Files (or a cancel) for an earlier opening: the page asked again since. Refused, and the picker asking now stays.
        if (input.opening !== undefined && input.opening !== chooser.opening) return { applied: false, code: 'page_changed', message: 'The page asked for files again: choose them again' }
        this.pageChooser(tab.cdpSessionId, undefined)
        // None chosen: the picker was cancelled, and the page keeps what it had.
        if (!input.paths.length) return { applied: true }
        if (input.paths.length > 1 && chooser.mode !== 'selectMultiple') return { applied: false, code: 'too_large', message: 'The page takes one file here' }
        await cdp.send('DOM.setFileInputFiles', { files: input.paths, backendNodeId: chooser.backendNodeId }, { sessionId: tab.cdpSessionId, signal, timeoutMs: 10_000 })
        return { applied: true }
      }
      case 'pick': {
        const objectId = this.selects.get(tab.cdpSessionId)
        if (!objectId) return { applied: false, code: 'page_changed', message: 'The list is not open now' }
        this.selects.delete(tab.cdpSessionId)
        // A page that opens a dialog as it hears the choice (an alert on input) has it already: its answer comes next.
        const picked = await this.untilDialog(tab, pickOption(cdp, tab.cdpSessionId, objectId, input.index, input.label, signal))
        forgetSelect(cdp, tab.cdpSessionId, objectId)
        return picked !== false ? { applied: true } : { applied: false, code: 'page_changed', message: 'The list changed: open it again' }
      }
      case 'copy': {
        // The selection is read as plain text for the person's clipboard alone. The browser's own copy
        // never runs: its clipboard never holds what the person copied, for a page or the bot to read
        // back, and the page hears no copy. Cut then deletes the selection in an editable field.
        const frameId = await this.mainFrame(tab, signal)
        const copied = frameId ? await readSelectedText(cdp, tab.cdpSessionId, frameId, signal, input.cut === true) : ''
        return { applied: true, copied }
      }
      default:
        break
    }
    let sent: DispatchedHumanInput = input
    let shifted: { x: number; y: number } | undefined
    if ('x' in input && 'y' in input) {
      // A button the person holds is let go of where the pointer is, whatever the picture: nothing is left pressed.
      const letGo = input.kind === 'pointer' && input.type === 'up' && pressed.buttons.has(input.button as BrowserMouseButton)
      const fenced = spot
        ? await this.untilDialog(tab, this.fencePoint(tab, input, spot, signal, { wheel: input.kind === 'scroll', press: input.kind === 'click' || (input.kind === 'pointer' && input.type === 'down') }))
        : { ok: false as const, message: 'No picture places this input' }
      // A dialog opened while the point was checked: its answer goes first.
      if (!fenced) return { applied: false, code: 'dialog_open', message: 'Answer the page\'s dialog first' }
      if (!fenced.ok) {
        if (!letGo) return { applied: false, code: 'page_changed', message: fenced.message }
        const last = pressed.point ?? { x: input.x, y: input.y }
        sent = { ...input, x: last.x, y: last.y }
      } else if (fenced.dx || fenced.dy) {
        shifted = { x: fenced.dx, y: fenced.dy }
        sent = { ...input, x: input.x + fenced.dx, y: input.y + fenced.dy } as DispatchedHumanInput
      }
    }
    // An input that opens a dialog (a click on a button that alerts) is done once the dialog is open:
    // the page waits for its answer, which comes next.
    await this.untilDialog(tab, dispatchHumanInput(cdp, tab.cdpSessionId, sent, signal))
    this.notePressed(tab, sent)
    const picker = await this.openedSelect(tab, sent, signal)
    return { applied: true, ...(picker ? { picker } : {}), ...(shifted ? { shifted } : {}) }
  }

  private async mainFrame(tab: HumanInputTab, signal?: AbortSignal): Promise<string | undefined> {
    if (tab.frameId) return tab.frameId
    return (await this.requireCdp().send<{ frameTree?: { frame?: { id?: string } } }>('Page.getFrameTree', {}, { sessionId: tab.cdpSessionId, signal, timeoutMs: 5_000 })).frameTree?.frame?.id
  }

  /**
   * The dropdown a press or key of the person's opened, read once the input went to the page, for their view to
   * draw its list (a browser without a window never does). Any other press or key that could open one forgets
   * the last. Nothing while the page waits on its dialog.
   */
  private async openedSelect(tab: HumanInputTab, sent: DispatchedHumanInput, signal?: AbortSignal): Promise<BrowserSelectPicker | undefined> {
    const opener = pickerOpener(sent)
    if (!opener) return undefined
    const cdp = this.requireCdp()
    const last = this.selects.get(tab.cdpSessionId)
    if (last) {
      this.selects.delete(tab.cdpSessionId)
      forgetSelect(cdp, tab.cdpSessionId, last)
    }
    if (this.dialogs.has(tab.cdpSessionId)) return undefined
    const world = await this.hitWorld(tab, signal, 2_000)
    try {
      const opened = await this.untilDialog(tab, readOpenedSelect(cdp, tab.cdpSessionId, await world.contextId, opener, signal))
      if (!opened) return undefined
      this.selects.set(tab.cdpSessionId, opened.objectId)
      return opened.picker
    } catch (error) {
      // The page did not answer, or moved on: the press went to it all the same, and opens no list. A world
      // Chromium says is gone is made again next time.
      if ((error as { cdpCode?: unknown } | null)?.cdpCode !== undefined && this.hitWorlds.get(tab.cdpSessionId) === world) this.hitWorlds.delete(tab.cdpSessionId)
      return undefined
    }
  }

  /**
   * Waits for input the page takes, or until the page opens a dialog because of it: the page then
   * stops until the dialog is answered, so the input is under way (Chromium answers it after), and
   * the answer must not wait behind it. Undefined when a dialog opened.
   */
  async untilDialog<T>(tab: Pick<HumanInputTab, 'cdpSessionId'>, work: Promise<T>): Promise<T | undefined> {
    const sessionId = tab.cdpSessionId
    let wake!: () => void
    const opened = new Promise<typeof DIALOG_OPENED>((resolve) => { wake = () => resolve(DIALOG_OPENED) })
    const waiting = this.dialogWaiters.get(sessionId) ?? new Set<() => void>()
    waiting.add(wake)
    this.dialogWaiters.set(sessionId, waiting)
    try {
      const done = await Promise.race([work, opened])
      if (done !== DIALOG_OPENED) return done as T
      void work.catch(() => undefined)
      return undefined
    } finally {
      waiting.delete(wake)
      if (!waiting.size) this.dialogWaiters.delete(sessionId)
    }
  }

  /**
   * Checks a point the person picked on a picture against the page as it is now: the same document,
   * and how far it has scrolled since (the point moves with it, so it lands on what they saw). For a
   * press, what was on top at the picture's grid points around it must still be there, where it was
   * on the page (`pressChanged`): a modal, a shift of the layout or an inner scroll since is refused.
   */
  private async fencePoint(tab: HumanInputTab, input: { x: number; y: number }, spot: BrowserPictureSpot, signal: AbortSignal | undefined, options: { wheel: boolean; press: boolean }): Promise<{ ok: true; dx: number; dy: number } | { ok: false; message: string }> {
    if (spot.documentId !== tab.page) return { ok: false, message: 'The page changed since that picture' }
    // A picture from before the page was resized shows another layout: what was under the point is elsewhere now.
    // A wheel turn is never lost to it: it turns where the person pointed.
    if ((spot.sizeSeq ?? 0) !== this.host.sizeSeq()) return options.wheel ? { ok: true, dx: 0, dy: 0 } : { ok: false, message: 'The page was resized since that picture' }
    const metrics = await this.requireCdp().send<{ cssVisualViewport?: { pageX?: number; pageY?: number; clientWidth?: number; clientHeight?: number } }>('Page.getLayoutMetrics', {}, { sessionId: tab.cdpSessionId, signal, timeoutMs: 5_000 })
    const visual = metrics.cssVisualViewport ?? {}
    const dx = Math.round((spot.scrollX - (visual.pageX ?? 0)) * 100) / 100
    const dy = Math.round((spot.scrollY - (visual.pageY ?? 0)) * 100) / 100
    const width = visual.clientWidth ?? Number.POSITIVE_INFINITY
    const height = visual.clientHeight ?? Number.POSITIVE_INFINITY
    const x = input.x + dx
    const y = input.y + dy
    if ((dx || dy) && (x < 0 || y < 0 || x > width || y > height)) {
      // A wheel turn is never lost to a scroll it helped make: it turns where the person pointed.
      if (options.wheel) return { ok: true, dx: 0, dy: 0 }
      return { ok: false, message: 'What that picture showed there has scrolled out of view' }
    }
    if (options.press && spot.hits && await this.pressChanged(tab, input, spot.hits, dx, dy, { width, height }, signal)) {
      return { ok: false, message: 'What was there has changed since that picture' }
    }
    return { ok: true, dx, dy }
  }

  /**
   * Whether what was on top around a press, as the picture's grid read it, has changed: at each of the
   * (up to four) grid points around it that are still in view, the element on top now must be the same
   * one, where it was on the page (within `HIT_SLACK_PX`). Unknown (another reading world, a page that
   * does not answer) counts as unchanged: the scroll check alone stands then.
   */
  private async pressChanged(tab: HumanInputTab, point: { x: number; y: number }, hits: BrowserPictureHits, dx: number, dy: number, view: { width: number; height: number }, signal?: AbortSignal): Promise<boolean> {
    const { cols, rows, width, height, samples } = hits
    const column = Math.min(Math.max(0, Math.floor(point.x * cols / width - 0.5)), Math.max(0, cols - 2))
    const row = Math.min(Math.max(0, Math.floor(point.y * rows / height - 0.5)), Math.max(0, rows - 2))
    const around: Array<{ at: [number, number]; was: [number, number, number] }> = []
    for (const r of [row, Math.min(rows - 1, row + 1)]) {
      for (const c of [column, Math.min(cols - 1, column + 1)]) {
        const index = (r * cols + c) * 3
        const at: [number, number] = [(c + 0.5) * width / cols + dx, (r + 0.5) * height / rows + dy]
        if (at[0] < 0 || at[1] < 0 || at[0] >= view.width || at[1] >= view.height) continue
        if (!around.some((entry) => entry.at[0] === at[0] && entry.at[1] === at[1])) around.push({ at, was: [samples[index]!, samples[index + 1]!, samples[index + 2]!] })
      }
    }
    if (!around.length) return false
    const now = await this.inHitWorld(tab, `(${READ_HITS})(${JSON.stringify(around.map((entry) => entry.at))})`, signal).catch(() => undefined) as { world?: string; samples?: number[] } | undefined
    if (!now || now.world !== hits.world || !Array.isArray(now.samples) || now.samples.length !== around.length * 3) return false
    return around.some((entry, index) => {
      const [id, left, top] = now.samples!.slice(index * 3, index * 3 + 3) as [number, number, number]
      return id !== entry.was[0] || Math.abs(left - entry.was[1]) > HIT_SLACK_PX || Math.abs(top - entry.was[2]) > HIT_SLACK_PX
    })
  }

  /**
   * What is on top at a grid of points of a tab's page now (`BrowserPictureHits`), read with each
   * picture while a person holds the browser, in the tab's own isolated world (the page's scripts never
   * see it). Undefined while the agent has it, or when the page does not answer within a moment.
   */
  async readHits(tab: HumanInputTab | undefined): Promise<BrowserPictureHits | undefined> {
    if (!tab || !this.host.readsHits()) return undefined
    const read = await this.inHitWorld(tab, `(${READ_HITS})(null, ${HIT_COLS}, ${HIT_ROWS})`, undefined, 2_000).catch(() => undefined) as Partial<BrowserPictureHits> | undefined
    if (!read || typeof read.world !== 'string' || !Array.isArray(read.samples) || read.samples.length !== HIT_COLS * HIT_ROWS * 3 || !(Number(read.width) > 0) || !(Number(read.height) > 0)) return undefined
    return { world: read.world, width: Number(read.width), height: Number(read.height), cols: HIT_COLS, rows: HIT_ROWS, samples: read.samples.map((value) => Number(value) || 0) }
  }

  /** The tab's own isolated world for its current page: made once a page, and again once it went. */
  private async hitWorld(tab: HumanInputTab, signal?: AbortSignal, timeoutMs = 5_000): Promise<{ page: string; contextId: Promise<number> }> {
    const known = this.hitWorlds.get(tab.cdpSessionId)
    if (known && known.page === tab.page) return known
    const frameId = tab.frameId || tab.targetId || await this.mainFrame(tab, signal).catch(() => undefined) || ''
    const again = this.hitWorlds.get(tab.cdpSessionId)
    if (again && again.page === tab.page) return again
    const contextId = this.requireCdp().send<{ executionContextId: number }>('Page.createIsolatedWorld', { frameId, worldName: 'mousse-hits', grantUniveralAccess: false }, { sessionId: tab.cdpSessionId, signal, timeoutMs })
      .then((made) => made.executionContextId)
    const world = { page: tab.page, contextId }
    this.hitWorlds.set(tab.cdpSessionId, world)
    contextId.catch(() => { if (this.hitWorlds.get(tab.cdpSessionId) === world) this.hitWorlds.delete(tab.cdpSessionId) })
    return world
  }

  /** Runs `expression` in the tab's own isolated world for its current page (made once a page, and again if it went). */
  private async inHitWorld(tab: HumanInputTab, expression: string, signal?: AbortSignal, timeoutMs = 5_000): Promise<unknown> {
    const cdp = this.requireCdp()
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const world = await this.hitWorld(tab, signal, timeoutMs)
      try {
        const read = await cdp.send<{ result?: { value?: unknown }; exceptionDetails?: unknown }>('Runtime.evaluate', { contextId: await world.contextId, expression, returnByValue: true }, { sessionId: tab.cdpSessionId, signal, timeoutMs })
        if (read.exceptionDetails) throw new Error('the reading failed')
        return read.result?.value
      } catch (error) {
        // A page that does not answer in time keeps its world; one Chromium says is gone is made again, once.
        const gone = (error as { cdpCode?: unknown } | null)?.cdpCode !== undefined
        if (gone && this.hitWorlds.get(tab.cdpSessionId) === world) this.hitWorlds.delete(tab.cdpSessionId)
        if (attempt || !gone || signal?.aborted) throw error
      }
    }
    return undefined
  }

  /** Keeps what the person holds down (keys, buttons, a composition), so it is let go of when they leave. */
  private notePressed(tab: HumanInputTab, input: DispatchedHumanInput): void {
    const pressed = this.pressed
    pressed.tabSessionId = tab.cdpSessionId
    if (input.kind === 'pointer') {
      pressed.point = { x: input.x, y: input.y }
      if (input.type === 'down' && input.button !== 'none') pressed.buttons.add(input.button)
      if (input.type === 'up' && input.button !== 'none') pressed.buttons.delete(input.button)
    } else if (input.kind === 'keys') {
      if (input.type === 'down') pressed.keys.set(input.code || input.key, { key: input.key, code: input.code, keyCode: input.keyCode })
      else pressed.keys.delete(input.code || input.key)
    } else if (input.kind === 'compose') pressed.composing = input.text.length > 0
    else if (input.kind === 'type' || input.kind === 'paste') pressed.composing = false
  }

  /**
   * Lets go of everything the person left down: each key goes up, each button is released where the
   * pointer was, and a composition under way is dropped. Bounded: a page that does not answer does not
   * hold the browser up. A page that shows a dialog takes no input until it is answered: what was held
   * then is let go of as soon as the dialog closes (`owedRelease`), never forgotten.
   */
  async release(tab?: Pick<HumanInputTab, 'cdpSessionId'>): Promise<void> {
    const pressed = this.pressed
    this.pressed = { keys: new Map(), buttons: new Set(), composing: false }
    const sessionId = tab?.cdpSessionId ?? pressed.tabSessionId
    if (sessionId === undefined || !this.host.cdp()) return
    if (!pressed.keys.size && !pressed.buttons.size && !pressed.composing) return
    if (this.dialogs.has(sessionId)) {
      const owed = this.owedRelease.get(sessionId)
      this.owedRelease.set(sessionId, owed ? {
        keys: new Map([...owed.keys, ...pressed.keys]),
        buttons: new Set([...owed.buttons, ...pressed.buttons]),
        composing: owed.composing || pressed.composing,
        ...(pressed.point ?? owed.point ? { point: pressed.point ?? owed.point } : {})
      } : pressed)
      return
    }
    await this.sendRelease(sessionId, pressed)
  }

  /** Sends the key ups, button releases and the end of a composition for what was held. */
  private async sendRelease(sessionId: string, pressed: HumanPressed): Promise<void> {
    const cdp = this.host.cdp()
    if (!cdp) return
    const send = (method: string, params: Record<string, unknown>) => cdp.send(method, params, { sessionId, timeoutMs: MARK_ANSWER_MS }).catch(() => undefined)
    for (const key of pressed.keys.values()) await send('Input.dispatchKeyEvent', { type: 'keyUp', key: key.key, code: key.code, windowsVirtualKeyCode: key.keyCode })
    const at = pressed.point ?? { x: 0, y: 0 }
    for (const button of pressed.buttons) await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: at.x, y: at.y, button, buttons: 0, clickCount: 1 })
    if (pressed.composing) await send('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 })
  }
}
