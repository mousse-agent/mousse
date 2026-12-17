import { BROWSER_MODIFIERS, MAX_BROWSER_PASTE_CHARS, type BrowserAction, type BrowserHumanInput } from '../../shared/browser/types'
import {
  BROWSER_PROBLEM_CODES,
  browserProblemMessage,
  classifyNavigationFailure,
  classifyOpenedPage,
  hostOf,
  retryAfterSeconds,
  type BrowserNavigation,
  type BrowserNavigationResponse,
  type BrowserPageSigns,
  type BrowserProblem
} from '../../shared/browser/navigation'
import type { CdpTransport } from '../cdp/transport'
import { BrowserWorkerError, fail } from '../errors'
import { browserNavigationUrl } from '../../shared/browser/validation'
import type { ActionableTarget } from './actionability'
import { TRUSTED_HIT } from './actionability'
import { sleep } from '../util'
import { CHOOSER_WAIT_MS, type AgentChooserWatch } from './fileChooser'
import { macEditingCommands } from './macEditingCommands'
import { waitForStillPage } from './stillPage'

function mouseButton(button?: 'left' | 'right' | 'middle'): 'left' | 'right' | 'middle' {
  return button ?? 'left'
}

/** The `buttons` bit a pressed button sets, as in `MouseEvent.buttons`. */
const BUTTON_BITS = { left: 1, right: 2, middle: 4 } as const

/**
 * A click as a mouse makes one: the pointer arrives with no button held, the button goes down, then
 * up. A move that names a button reads as a drag that started before the press.
 */
async function mouseClick(
  cdp: CdpTransport,
  sessionId: string,
  x: number,
  y: number,
  button: 'left' | 'right' | 'middle',
  clickCount: number,
  signal?: AbortSignal
): Promise<void> {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 }, { sessionId, signal })
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, buttons: BUTTON_BITS[button], clickCount }, { sessionId, signal })
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, buttons: 0, clickCount }, { sessionId, signal })
}

/** The session pointer input for a target goes to (see `ActionableTarget.pointerSessionId`). */
function pointerSession(target: ActionableTarget, cdpSessionId: string): string {
  return target.pointerSessionId ?? cdpSessionId
}

async function focus(cdp: CdpTransport, sessionId: string, backendNodeId: number, signal?: AbortSignal): Promise<void> {
  await cdp.send('DOM.focus', { backendNodeId }, { sessionId, signal })
}

async function selectAll(cdp: CdpTransport, sessionId: string, signal?: AbortSignal): Promise<void> {
  await pressKey(cdp, sessionId, keyPress('ControlOrMeta+a'), signal)
}

/** The element itself when it is a field or rich editor, else the deepest focused element (inside shadow roots). Run on the target. */
const EDITABLE_OF = `const el = this && this.nodeType === 3 ? this.parentElement : this;
  const doc = el && el.ownerDocument;
  let active = doc ? doc.activeElement : null;
  while (active && active.shadowRoot && active.shadowRoot.activeElement) active = active.shadowRoot.activeElement;
  const isField = (node) => node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement;`

/**
 * Whether the target already has the keyboard: it, or the rich editor it is in, is its document's focused element, and
 * each frame above it (as far as this frame can see) holds the focus too.
 */
const HAS_KEYBOARD = `function() {
  ${EDITABLE_OF}
  if (!el || !active) return false;
  if (active !== el && !(el.isContentEditable && active.isContentEditable && active.contains(el))) return false;
  let view = doc.defaultView;
  try {
    while (view && view !== view.top) {
      const frame = view.frameElement;
      // A frame from another site: only its own document can say whether it holds the page's focus.
      if (!frame) return doc.hasFocus();
      if (frame.ownerDocument.activeElement !== frame) return false;
      view = view.parent;
    }
  } catch { return false; }
  return true;
}`

async function hasKeyboard(cdp: CdpTransport, sessionId: string, target: ActionableTarget, signal?: AbortSignal): Promise<boolean> {
  const read = await cdp.send<{ result?: { value?: unknown } }>('Runtime.callFunctionOn', { objectId: target.objectId, functionDeclaration: HAS_KEYBOARD, returnByValue: true }, { sessionId, signal })
  return read.result?.value === true
}

/**
 * Puts the caret after the field's text (the target, or what its click focused): a field by its selection, a rich
 * editor after its last text. A field with no selection to set (an email or number field) is answered `key`.
 */
const CARET_TO_END = `function() {
  ${EDITABLE_OF}
  const field = isField(el) || (el && el.isContentEditable) ? el : active;
  if (!field) return 'none';
  if (isField(field)) {
    try { const end = field.value.length; field.setSelectionRange(end, end); return 'set'; } catch { return 'key'; }
  }
  if (!field.isContentEditable) return 'none';
  let host = field;
  while (host.parentElement && host.parentElement.isContentEditable) host = host.parentElement;
  const walker = doc.createTreeWalker(host, NodeFilter.SHOW_TEXT, { acceptNode: (node) => /\\S/.test(node.data) && node.parentElement && node.parentElement.isContentEditable ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP });
  let last = null;
  while (walker.nextNode()) last = walker.currentNode;
  if (!last) return 'set';
  const range = doc.createRange();
  range.setStart(last, last.data.length);
  range.collapse(true);
  const selection = doc.getSelection();
  selection.removeAllRanges();
  selection.addRange(range);
  return 'set';
}`

/** Moves the caret after a field's text before typing, where a click may have left it inside the text. */
async function caretToEnd(cdp: CdpTransport, sessionId: string, target: ActionableTarget, signal?: AbortSignal): Promise<void> {
  const moved = await cdp.send<{ result?: { value?: unknown } }>('Runtime.callFunctionOn', { objectId: target.objectId, functionDeclaration: CARET_TO_END, returnByValue: true }, { sessionId, signal })
  // End goes to the end of the line; on a Mac it scrolls the page, and Command+Down goes to the end.
  if (moved.result?.value === 'key') await pressKey(cdp, sessionId, keyPress(process.platform === 'darwin' ? 'Meta+ArrowDown' : 'End'), signal)
}

/**
 * What a saved sign-in password's field is, read in a world of Mousse's own beside the page's (`Page.createIsolatedWorld`):
 * the page's scripts can redefine what its own world reads (a document's origin, a field's type, the focus), never this
 * one's. Returns the field there, for `guardSignInField`.
 */
async function signInField(cdp: CdpTransport, target: ActionableTarget, signInOrigin: string | undefined, signal: AbortSignal | undefined, options: { focused?: boolean } = {}): Promise<string> {
  if (!signInOrigin) fail('invalid_action', 'A saved password is typed only once Mousse has resolved it')
  if (!target.frameId) fail('not_actionable', 'A saved password goes only into a field of a page Mousse has read: read the page again and target its password box')
  const sessionId = target.cdpSessionId
  const world = await cdp.send<{ executionContextId: number }>('Page.createIsolatedWorld', { frameId: target.frameId, worldName: 'mousse-sign-in' }, { sessionId, signal })
  const resolved = await cdp.send<{ object: { objectId?: string } }>('DOM.resolveNode', { backendNodeId: target.backendNodeId, executionContextId: world.executionContextId }, { sessionId, signal })
  const objectId = resolved.object?.objectId
  if (!objectId) fail('stale_ref', 'Observed node is no longer attached')
  const read = await cdp.send<{ result: { value?: unknown } }>('Runtime.callFunctionOn', {
    objectId,
    functionDeclaration: 'function() { const doc = this.ownerDocument; return { password: this instanceof HTMLInputElement && this.type === "password", origin: doc ? String(doc.location.origin) : "", focused: !!doc && doc.activeElement === this }; }',
    returnByValue: true
  }, { sessionId, signal })
  const value = read.result?.value as { password?: unknown; origin?: unknown; focused?: unknown } | undefined
  if (value?.password !== true) fail('not_actionable', 'A saved password goes only into a password field: target the page\'s password box')
  const origin = typeof value.origin === 'string' ? value.origin : ''
  if (origin !== signInOrigin) fail('policy_denied', `This password is saved for signing in at ${hostOf(signInOrigin)}; the field is on ${hostOf(origin) || 'another page'}. It is typed only on its own site.`)
  if (options.focused && value.focused !== true) fail('not_actionable', 'The password field lost the focus before the password was typed; nothing was typed. Try again.')
  return objectId
}

/**
 * A field holding a saved password is cleared if the page turns it into a plain field (a "show password" button): the
 * password is never shown on the page, in a reading of it or in a screenshot. Watched from Mousse's own world.
 */
async function guardSignInField(cdp: CdpTransport, target: ActionableTarget, objectId: string, signal?: AbortSignal): Promise<void> {
  await cdp.send('Runtime.callFunctionOn', {
    objectId,
    functionDeclaration: `function() {
      const field = this;
      if (field.__mousseSignIn) return;
      field.__mousseSignIn = true;
      const hide = () => { if (field.type !== 'password' && field.value) { field.value = ''; field.dispatchEvent(new Event('input', { bubbles: true })); } };
      new MutationObserver(hide).observe(field, { attributes: true, attributeFilter: ['type'] });
    }`
  }, { sessionId: target.cdpSessionId, signal })
}

/** What a dispatched action learned of its own effect. */
export interface ActionDispatched {
  /** A `check` read the box in the state asked for (`false`: a control with no state to read). */
  stateRead?: boolean
}

export async function dispatchAction(
  cdp: CdpTransport,
  cdpSessionId: string,
  action: BrowserAction,
  target: ActionableTarget | { from: ActionableTarget; to: ActionableTarget } | undefined,
  signal?: AbortSignal,
  chooser?: AgentChooserWatch
): Promise<ActionDispatched | undefined> {
  switch (action.type) {
    case 'navigate':
      await cdp.send('Page.navigate', { url: browserNavigationUrl(action.url) }, { sessionId: cdpSessionId, timeoutMs: 30_000, signal })
      return
    case 'reload':
      await cdp.send('Page.reload', {}, { sessionId: cdpSessionId, signal })
      return
    case 'back':
    case 'forward': {
      const history = await cdp.send<{ currentIndex: number; entries: Array<{ id: number }> }>('Page.getNavigationHistory', {}, { sessionId: cdpSessionId, signal })
      const next = action.type === 'back' ? history.currentIndex - 1 : history.currentIndex + 1
      const entry = history.entries[next]
      if (!entry) fail('not_actionable', `No ${action.type} history entry`)
      await cdp.send('Page.navigateToHistoryEntry', { entryId: entry.id }, { sessionId: cdpSessionId, signal })
      return
    }
    case 'click':
    case 'double-click':
    case 'hover': {
      if (!target || 'from' in target) fail('invalid_action', 'Pointer action requires a target')
      if (target.disabled) fail('not_actionable', 'Target is disabled')
      if (action.type === 'hover') {
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: target.point.x, y: target.point.y }, { sessionId: pointerSession(target, cdpSessionId), signal })
        return
      }
      await mouseClick(cdp, pointerSession(target, cdpSessionId), target.point.x, target.point.y, mouseButton(action.button), action.type === 'double-click' ? 2 : 1, signal)
      return
    }
    case 'fill':
    case 'type': {
      if (!target || 'from' in target) fail('invalid_action', 'Text action requires a target')
      if (target.disabled || target.readOnly) fail('not_actionable', 'Target is not editable')
      // Typing into the field that has the keyboard goes where its caret or selection is (the agent's own click, key
      // or select all put it there); into any other field it goes after the text already there.
      const typingOn = action.type === 'type' && await hasKeyboard(cdp, cdpSessionId, target, signal)
      if (!typingOn) {
        try {
          await focus(cdp, cdpSessionId, target.backendNodeId, signal)
        } catch (error) {
          // A container (a search landmark, a form row) takes no focus: name what to target instead.
          if (!/not focusable/i.test(error instanceof Error ? error.message : String(error))) throw error
          const tag = (target.tag || 'element').toLowerCase()
          fail('not_actionable', `Target <${tag}> is not focusable or editable: target an input, textarea or contenteditable element inside it`)
        }
        if (action.type === 'fill' && 'secret' in action) await signInField(cdp, target, action.signInOrigin, signal)
        await mouseClick(cdp, pointerSession(target, cdpSessionId), target.point.x, target.point.y, 'left', 1, signal)
      }
      if (action.type === 'fill') {
        await cdp.send('Runtime.callFunctionOn', {
          objectId: target.objectId,
          functionDeclaration: 'function() { if (this.select) this.select(); }'
        }, { sessionId: cdpSessionId, signal })
        await selectAll(cdp, cdpSessionId, signal)
      } else if (!typingOn) await caretToEnd(cdp, cdpSessionId, target, signal)
      // The page had a click and a select to move the focus: a saved password goes in only while its field still has it.
      const guarded = action.type === 'fill' && 'secret' in action ? await signInField(cdp, target, action.signInOrigin, signal, { focused: true }) : undefined
      if (guarded) await guardSignInField(cdp, target, guarded, signal)

      if (!action.text) {
        // An empty fill clears the field: what select all chose goes, as with a person's Delete key.
        if (action.type === 'fill' && !('secret' in action)) await pressKey(cdp, cdpSessionId, keyPress('Delete'), signal)
        return
      }
      // A saved password goes in as one insert, as it always has: its field's guard watches for that.
      if ((action.type === 'fill' && 'secret' in action) || !typesAsKeys(action.text)) await cdp.send('Input.insertText', { text: action.text }, { sessionId: cdpSessionId, signal })
      else await typeKeys(cdp, cdpSessionId, action.text, signal)
      return
    }
    case 'key': {
      const press = keyPress(action.key)
      if (target && !('from' in target)) await focus(cdp, cdpSessionId, target.backendNodeId, signal)
      await pressKey(cdp, cdpSessionId, press, signal)
      return
    }
    case 'select': {
      if (!target || 'from' in target) fail('invalid_action', 'Select requires a target')
      if (target.disabled) fail('not_actionable', 'Target is disabled')
      const picked = await cdp.send<{ result?: { value?: SelectOutcome } }>('Runtime.callFunctionOn', {
        objectId: target.objectId,
        functionDeclaration: SELECT_OPTIONS,
        arguments: [{ value: action.values }],
        returnByValue: true
      }, { sessionId: cdpSessionId, signal })
      const outcome = picked.result?.value
      if (!outcome) fail('not_actionable', 'The select could not be read')
      if (outcome.notSelect) fail('not_actionable', `Select works on a <select> element; this is <${outcome.notSelect.toLowerCase()}>: click it to open its list, then click the option`)
      if (outcome.missing.length) {
        const listed = outcome.options.map((option) => option.label === option.value || !option.value ? JSON.stringify(option.label) : `${JSON.stringify(option.label)} (value ${JSON.stringify(option.value)})`)
        fail('not_actionable', `No option matches ${outcome.missing.map((value) => JSON.stringify(value)).join(', ')}. Options: ${listed.join(', ')}${outcome.more ? `, and ${outcome.more} more` : ''}`)
      }
      if (outcome.tooMany) fail('not_actionable', 'This select takes one option; give one value')
      return
    }
    case 'check': {
      if (!target || 'from' in target) fail('invalid_action', 'Check requires a target')
      if (target.disabled) fail('not_actionable', 'Target is disabled')
      return { stateRead: await setChecked(cdp, cdpSessionId, target, action.checked, signal) }
    }
    case 'scroll': {
      const one = target && !('from' in target) ? target : undefined
      const x = one?.point.x ?? 10
      const y = one?.point.y ?? 10
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: action.deltaX, deltaY: action.deltaY }, { sessionId: one ? pointerSession(one, cdpSessionId) : cdpSessionId, signal })
      // The page takes a wheel on its next frame, and a smooth scroll goes on for a few more: the step ends once it has
      // stopped, so its own reading and the next step's measuring see the page where the scroll left it.
      await waitForStillPage(cdp, cdpSessionId, SCROLL_SETTLE_MS, signal)
      return
    }
    case 'drag': {
      if (!target || !('from' in target)) fail('invalid_action', 'Drag requires two targets')
      if (target.from.disabled || target.to.disabled) fail('not_actionable', 'Drag target is disabled')
      // Both ends' points are in one viewport: the tab's (image points) or one frame's (refs), never one of each.
      const sessionId = pointerSession(target.from, cdpSessionId)
      if (pointerSession(target.to, cdpSessionId) !== sessionId) fail('unsupported', 'Cross-frame drag is not certified')
      const from = target.from.point
      const to = target.to.point
      const steps = Math.min(40, Math.max(4, Math.ceil(Math.hypot(to.x - from.x, to.y - from.y) / 24)))
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x, y: from.y, buttons: 0 }, { sessionId, signal })
      await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: from.x, y: from.y, button: 'left', buttons: 1, clickCount: 1 }, { sessionId, signal })
      for (let index = 1; index <= steps; index += 1) {
        if (signal?.aborted) fail('cancelled', 'Drag cancelled')
        const t = index / steps
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t, button: 'left', buttons: 1 }, { sessionId, signal })
      }
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: to.x, y: to.y, button: 'left', buttons: 0, clickCount: 1 }, { sessionId, signal })
      return
    }
    case 'upload': {
      if (!target || 'from' in target) fail('invalid_action', 'Upload requires a target')
      const resolved = action.resolvedArtifacts
      if (!resolved || resolved.length !== action.files.length) fail('artifact_denied', 'Upload requires an MMS-staged artifact grant')
      if (isFileInputTarget(target)) {
        await fillFileInput(cdp, cdpSessionId, target.objectId, target.backendNodeId, resolved, signal)
        return
      }
      // A button that opens the page's file chooser: it is clicked, and the chooser it opens takes the files.
      if (!chooser) fail('not_actionable', 'Upload target must be an input[type=file]')
      if (target.disabled) fail('not_actionable', 'Target is disabled')
      await mouseClick(cdp, pointerSession(target, cdpSessionId), target.point.x, target.point.y, 'left', 1, signal)
      const opened = await chooser.take(CHOOSER_WAIT_MS, signal)
      if (signal?.aborted) fail('cancelled', 'Upload cancelled')
      if (!opened) fail('not_actionable', 'Clicking the upload target opened no file chooser: target the input[type=file] or the button that opens the chooser')
      const node = await cdp.send<{ object?: { objectId?: string } }>('DOM.resolveNode', { backendNodeId: opened.backendNodeId }, { sessionId: opened.sessionId, signal })
      if (!node.object?.objectId) fail('not_actionable', 'The file chooser\'s input is gone')
      await fillFileInput(cdp, opened.sessionId, node.object.objectId, opened.backendNodeId, resolved, signal)
      return
    }
    case 'dialog':
      await cdp.send('Page.handleJavaScriptDialog', { accept: action.accept, ...(action.promptText === undefined ? {} : { promptText: action.promptText }) }, { sessionId: cdpSessionId, signal })
      return
    default:
      fail('unsupported', 'Unsupported action')
  }
}

/** How long a scroll waits for the page to stop moving, and a check for a click the page shows a moment late. */
const SCROLL_SETTLE_MS = 1_000
const CHECK_SETTLE_MS = 500

/** A checkbox's, radio button's or switch's state: checked, unchecked, mixed, or null when it has none to read. */
type CheckedState = boolean | 'mixed' | null

/**
 * What a control shows: a native checkbox or radio button's `checked`, the field a label (or a node inside one) names,
 * or the `aria-checked` of a control with a checkable role. Run on the target (a text node stands for its parent).
 */
const CHECKED_STATE = `function() {
  const el = this && this.nodeType === 3 ? this.parentElement : this;
  if (!el || el.nodeType !== 1) return null;
  const box = (node) => node instanceof HTMLInputElement && (node.type === 'checkbox' || node.type === 'radio');
  const label = el.closest('label');
  const input = box(el) ? el : label && box(label.control) ? label.control : null;
  if (input) return { state: input.checked, radio: input.type === 'radio' };
  const control = el.closest('[role=checkbox], [role=radio], [role=switch], [role=menuitemcheckbox], [role=menuitemradio]');
  const aria = control && control.getAttribute('aria-checked');
  const state = aria === 'true' ? true : aria === 'false' ? false : aria === 'mixed' ? 'mixed' : null;
  return { state, radio: !!control && /radio/.test(control.getAttribute('role')) };
}`

async function readChecked(cdp: CdpTransport, sessionId: string, objectId: string, signal?: AbortSignal): Promise<{ state: CheckedState; radio: boolean }> {
  const read = await cdp.send<{ result?: { value?: { state?: unknown; radio?: unknown } | null } }>('Runtime.callFunctionOn', {
    objectId, functionDeclaration: CHECKED_STATE, returnByValue: true
  }, { sessionId, signal })
  const value = read.result?.value
  const state = value?.state
  return { state: state === true || state === false || state === 'mixed' ? state : null, radio: value?.radio === true }
}

const stateWord = (state: CheckedState) => state === true ? 'checked' : state === 'mixed' ? 'partly checked' : 'unchecked'

/** Whether the target is still what a click at its point reaches (`TRUSTED_HIT`), in its own frame. */
async function stillAt(cdp: CdpTransport, sessionId: string, target: ActionableTarget, signal?: AbortSignal): Promise<boolean> {
  const point = target.framePoint ?? target.point
  const hit = await cdp.send<{ result?: { value?: { ok?: boolean } } }>('Runtime.callFunctionOn', {
    objectId: target.objectId, functionDeclaration: TRUSTED_HIT, arguments: [{ value: point.x }, { value: point.y }], returnByValue: true
  }, { sessionId, signal })
  return hit.result?.value?.ok === true
}

/**
 * Clicks a checkbox, radio button or switch into the state asked for, then reads that it took, as a person looks at
 * the box after clicking it. Fails, never reports success, while the box shows another state, and says whether the page
 * refused the click or the box had moved from under it. Never clicks a second time: the first click may have reached
 * the page. A control with no state to read is clicked once when asked to be checked, and not read again. Returns
 * whether the box was read in the state asked for: `false` for a control with no state to read.
 */
async function setChecked(cdp: CdpTransport, cdpSessionId: string, target: ActionableTarget, wanted: boolean, signal?: AbortSignal): Promise<boolean> {
  const read = async () => (await readChecked(cdp, cdpSessionId, target.objectId, signal)).state
  const before = await readChecked(cdp, cdpSessionId, target.objectId, signal)
  if (before.state === wanted) return true
  const click = () => mouseClick(cdp, pointerSession(target, cdpSessionId), target.point.x, target.point.y, 'left', 1, signal)
  if (before.state === null) {
    if (wanted) await click()
    return false
  }
  if (before.radio && !wanted) fail('not_actionable', 'A radio button is not unchecked by clicking it: choose another option in its group')
  await click()
  if (await read() === wanted) return true
  // A page may apply a click a frame later (it redraws the box, or answers the click in its own handler).
  await waitForStillPage(cdp, cdpSessionId, CHECK_SETTLE_MS, signal)
  const after = await read()
  if (after === wanted) return true
  // Still under the point it was clicked at: the click reached it, and the page did not take it.
  if (await stillAt(cdp, cdpSessionId, target, signal)) {
    fail('not_actionable', `The page did not take the click: the checkbox is still ${stateWord(after)}. Read the page again to see why before trying another way.`)
  }
  fail('not_actionable', `The checkbox moved as it was clicked, so the click missed it: it is still ${stateWord(after)}. Read the page again and check it where it is now.`)
}

/** An upload's target that takes its files directly: an `<input type=file>`. */
export function isFileInputTarget(target: Pick<ActionableTarget, 'tag' | 'type'>): boolean {
  return target.tag === 'INPUT' && target.type === 'file'
}

/**
 * Gives an enabled file input the staged copies it accepts, including when a button opened its chooser.
 */
async function fillFileInput(
  cdp: CdpTransport,
  cdpSessionId: string,
  objectId: string,
  backendNodeId: number,
  resolved: NonNullable<Extract<BrowserAction, { type: 'upload' }>['resolvedArtifacts']>,
  signal?: AbortSignal
): Promise<void> {
  const inputState = await cdp.send<{ result: { value?: { accept?: string; multiple?: boolean; disabled?: boolean } } }>('Runtime.callFunctionOn', {
    objectId,
    functionDeclaration: `function() {
      return { accept: String(this.accept || ''), multiple: !!this.multiple, disabled: this.matches(':disabled') };
    }`,
    returnByValue: true
  }, { sessionId: cdpSessionId, signal })
  if (inputState.result?.value?.disabled) fail('not_actionable', 'Target is disabled')
  const accept = inputState.result?.value?.accept?.trim() ?? ''
  if (resolved.length > 1 && !inputState.result?.value?.multiple) fail('not_actionable', 'Upload target does not accept multiple files')
  if (accept) {
    const rules = accept.split(',').map((rule) => rule.trim().toLowerCase()).filter(Boolean)
    for (const item of resolved) {
      const name = item.displayName.toLowerCase()
      const mediaType = (item.mediaType ?? '').toLowerCase()
      const accepted = rules.some((rule) => rule === '*/*' || (rule.endsWith('/*') && mediaType.startsWith(rule.slice(0, -1))) || (rule.startsWith('.') && name.endsWith(rule)) || rule === mediaType)
      if (!accepted) fail('not_actionable', `Upload artifact ${item.displayName} does not match the input accept filter`)
    }
  }
  await cdp.send('DOM.setFileInputFiles', { files: resolved.map((item) => item.path), backendNodeId }, { sessionId: cdpSessionId, signal })
}

/** What `SELECT_OPTIONS` did: the values no option matched (nothing is changed then), with the options there are. */
interface SelectOutcome {
  notSelect?: string
  tooMany?: boolean
  missing: string[]
  options: Array<{ value: string; label: string }>
  more: number
}

/**
 * Sets a select's options to those named (by value, then by label, then by label in any case and spacing) and fires
 * input and change as a person's pick would. When any name matches no option, nothing changes.
 */
const SELECT_OPTIONS = `function(values) {
  if (!(this instanceof HTMLSelectElement)) return { notSelect: this.tagName || 'node', missing: [], options: [], more: 0 };
  const options = [...this.options];
  const norm = (text) => String(text).replace(/\\s+/g, ' ').trim().toLowerCase();
  const label = (option) => String(option.label || option.text || '').replace(/\\s+/g, ' ').trim();
  const missing = [];
  const chosen = new Set();
  for (const value of values) {
    const found = options.find((option) => option.value === value)
      || options.find((option) => label(option) === value)
      || options.find((option) => norm(label(option)) === norm(value));
    if (found) chosen.add(found); else missing.push(value);
  }
  const listed = options.slice(0, 50).map((option) => ({ value: String(option.value), label: label(option) }));
  if (missing.length) return { missing, options: listed, more: Math.max(0, options.length - 50) };
  if (!this.multiple && chosen.size > 1) return { tooMany: true, missing: [], options: listed, more: 0 };
  for (const option of options) option.selected = chosen.has(option);
  this.dispatchEvent(new Event('input', { bubbles: true }));
  this.dispatchEvent(new Event('change', { bubbles: true }));
  return { missing: [], options: [], more: 0 };
}`

/** Text typed as key presses at most: longer text, several lines or other than plain ASCII go in as one insert. */
const MAX_KEYED_TEXT = 200
/** Key presses sent before the step checks it was not cancelled. */
const KEY_CHUNK = 64

/** Whether text is typed as key presses (`typeKeys`) rather than inserted at once. */
export function typesAsKeys(text: string): boolean {
  return text.length <= MAX_KEYED_TEXT && /^[\x20-\x7e]*$/.test(text)
}

/** The key a printable ASCII character is on, as a US keyboard has it (shifted characters with Shift). */
function characterKey(char: string): { key: string; code?: string; keyCode?: number; modifiers?: number } {
  if (/^[a-z]$/.test(char)) return { key: char, code: `Key${char.toUpperCase()}`, keyCode: char.toUpperCase().charCodeAt(0) }
  if (/^[A-Z]$/.test(char)) return { key: char, code: `Key${char}`, keyCode: char.charCodeAt(0), modifiers: BROWSER_MODIFIERS.shift }
  if (/^[0-9]$/.test(char)) return { key: char, code: `Digit${char}`, keyCode: char.charCodeAt(0) }
  if (char === ' ') return { key: ' ', code: 'Space', keyCode: 32 }
  return { key: char }
}

/** Types plain text as a person does, a key at a time (down, character, up), in chunks of `KEY_CHUNK`. */
async function typeKeys(cdp: CdpTransport, sessionId: string, text: string, signal?: AbortSignal): Promise<void> {
  const chars = [...text]
  for (let start = 0; start < chars.length; start += KEY_CHUNK) {
    if (signal?.aborted) fail('cancelled', 'Typing cancelled')
    for (const char of chars.slice(start, start + KEY_CHUNK)) {
      const { key, code, keyCode, modifiers } = characterKey(char)
      const common = { key, ...(code ? { code } : {}), ...(keyCode ? { windowsVirtualKeyCode: keyCode } : {}), ...(modifiers ? { modifiers } : {}) }
      // One after another: the debugger may wait before each key event (`beforeKeyboardDispatch`), so sends overlapping could reorder.
      await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...common }, { sessionId, signal })
      await cdp.send('Input.dispatchKeyEvent', { type: 'char', ...common, text: char, unmodifiedText: char }, { sessionId, signal })
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...common }, { sessionId, signal })
    }
  }
}

/** Keys a person may press in a managed tab, with the codes Chromium needs to act on them. */
const HUMAN_KEYS: Record<string, { key?: string; code: string; keyCode: number; text?: string }> = {
  Enter: { code: 'Enter', keyCode: 13, text: '\r' },
  Tab: { code: 'Tab', keyCode: 9 },
  Backspace: { code: 'Backspace', keyCode: 8 },
  Delete: { code: 'Delete', keyCode: 46 },
  Escape: { code: 'Escape', keyCode: 27 },
  ArrowUp: { code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { code: 'ArrowRight', keyCode: 39 },
  Home: { code: 'Home', keyCode: 36 },
  End: { code: 'End', keyCode: 35 },
  PageUp: { code: 'PageUp', keyCode: 33 },
  PageDown: { code: 'PageDown', keyCode: 34 }
}

/** Keys an agent may press: a person's, plus the space bar by its character or its name (`Space`). */
const ACTION_KEYS: typeof HUMAN_KEYS = {
  ...HUMAN_KEYS,
  ' ': { code: 'Space', keyCode: 32, text: ' ' },
  Space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' }
}

/** A single ASCII letter or digit, with the code and Windows key code a page's shortcuts read. */
function asciiKey(key: string): { code: string; keyCode: number; text: string } | undefined {
  if (/^[a-zA-Z]$/.test(key)) return { code: `Key${key.toUpperCase()}`, keyCode: key.toUpperCase().charCodeAt(0), text: key }
  if (/^[0-9]$/.test(key)) return { code: `Digit${key}`, keyCode: key.charCodeAt(0), text: key }
  return undefined
}

/** The modifier keys, with the key, code and Windows key code of their left-hand key and their bit in `modifiers`. */
const MODIFIER_KEYS = {
  alt: { key: 'Alt', code: 'AltLeft', keyCode: 18, bit: BROWSER_MODIFIERS.alt },
  ctrl: { key: 'Control', code: 'ControlLeft', keyCode: 17, bit: BROWSER_MODIFIERS.ctrl },
  meta: { key: 'Meta', code: 'MetaLeft', keyCode: 91, bit: BROWSER_MODIFIERS.meta },
  shift: { key: 'Shift', code: 'ShiftLeft', keyCode: 16, bit: BROWSER_MODIFIERS.shift }
} as const
type Modifier = keyof typeof MODIFIER_KEYS

/** A modifier by any of its usual names. `ControlOrMeta` (or `CmdOrCtrl`) is Command on a Mac, Control elsewhere. */
function modifierNamed(name: string, mac: boolean): Modifier | undefined {
  switch (name.toLowerCase()) {
    case 'alt': case 'option': return 'alt'
    case 'control': case 'ctrl': return 'ctrl'
    case 'meta': case 'cmd': case 'command': return 'meta'
    case 'shift': return 'shift'
    case 'controlormeta': case 'cmdorctrl': case 'commandorcontrol': return mac ? 'meta' : 'ctrl'
    default: return undefined
  }
}

/** The characters Shift puts on the digit keys of a US keyboard, 0 to 9. */
const SHIFTED_DIGITS = ')!@#$%^&*('

/** A key press as `pressKey` sends it: the modifiers held around it, the key, and the text it types. */
export interface KeyPress {
  /** Modifiers pressed first, in this order, and let go in the other. */
  held: Modifier[]
  /** The key pressed while they are held (none: the combination is modifiers only). */
  main?: { key: string; code?: string; keyCode?: number; text?: string }
  /** The editing commands a Mac shortcut stands for (`macCommandsFor`): there a page's key event alone does not run them. */
  commands?: string[]
}

/**
 * The key or combination an agent names: `Enter`, `a`, `Control+A`, `Shift+Tab`, `ControlOrMeta+Enter` (Command on a
 * Mac), `Control++`. Modifiers may come in any case and order; a combination types text only with Shift at most held.
 */
export function keyPress(name: string, mac = process.platform === 'darwin'): KeyPress {
  const parts = name === '+' ? ['+'] : name.endsWith('++') ? [...name.slice(0, -2).split('+'), '+'] : name.split('+')
  const last = parts.pop()!
  const combination = parts.length > 0
  const held: Modifier[] = []
  for (const part of parts) {
    const modifier = modifierNamed(part.trim(), mac)
    if (!modifier) fail('invalid_action', `"${name}" is not a key: name one key, such as Enter or a, or modifiers and a key, such as Control+A or Shift+Tab`)
    if (!held.includes(modifier)) held.push(modifier)
  }
  const keyName = combination && last.trim() ? last.trim() : last
  if (!keyName) fail('invalid_action', `"${name}" names no key after its modifiers`)
  const alone = modifierNamed(keyName, mac)
  if (alone) return { held: held.includes(alone) ? held : [...held, alone] }
  // A named key (Enter, Tab, ArrowDown) in any case, else a letter or digit.
  const namedAs = keyName in ACTION_KEYS ? keyName : Object.keys(ACTION_KEYS).find((entry) => entry.length > 1 && entry.toLowerCase() === keyName.toLowerCase())
  const named = namedAs === undefined ? undefined : { ...ACTION_KEYS[namedAs]!, key: ACTION_KEYS[namedAs]!.key ?? namedAs }
  const letter = named ? undefined : asciiKey(keyName)
  let key = named?.key ?? keyName
  let text = named ? named.text : keyName.length === 1 ? keyName : undefined
  // In a combination a letter is the one Shift gives or not (Control+A presses "a"), and a digit with Shift its symbol, as on a US keyboard.
  if (letter && combination) {
    const shift = held.includes('shift')
    key = /^[0-9]$/.test(keyName) ? shift ? SHIFTED_DIGITS[Number(keyName)]! : keyName : shift ? keyName.toUpperCase() : keyName.toLowerCase()
    text = key
  }
  const codes = named ?? letter
  if (clipboardShortcut(held, codes?.code ?? keyName, mac)) fail('policy_denied', `Not sent: ${name} is a clipboard key (copy, cut or paste), and it would read or change the person's clipboard. Text goes in with fill or type.`)
  // Control, Alt or Command held: a shortcut, which types nothing.
  const types = held.every((modifier) => modifier === 'shift')
  const main = { key, ...(codes ? { code: codes.code, keyCode: codes.keyCode } : {}), ...(text && types ? { text } : {}) }
  const commands = mac && codes ? macCommandsFor(held, codes.code) : []
  return { held, main, ...(commands.length ? { commands } : {}) }
}

/**
 * Copy, cut and paste by their shortcuts, as the platform reads them: Command with C, X or V on a Mac (where Control+V
 * is Page Down), Control with C, X or V elsewhere, Shift+Delete (cut) off a Mac, and Control, Command or Shift with
 * Insert. These reach the clipboard of the computer Mousse runs on, the person's, so an agent's key never sends them.
 */
function clipboardShortcut(held: Modifier[], code: string, mac: boolean): boolean {
  if (held.includes('alt')) return false
  if (/^Key[CXV]$/.test(code)) return held.includes(mac ? 'meta' : 'ctrl')
  if (code.toLowerCase() === 'insert') return held.some((modifier) => modifier === 'ctrl' || modifier === 'meta' || modifier === 'shift')
  return !mac && code === 'Delete' && held.length === 1 && held[0] === 'shift'
}

/**
 * The editing commands a key combination stands for on a Mac (`macEditingCommands`, read as Playwright reads it:
 * modifiers in the order Shift, Control, Alt, Meta, then the key's code), less those that insert text: the key's own
 * text does that.
 */
function macCommandsFor(held: Modifier[], code: string): string[] {
  const names = { shift: 'Shift', ctrl: 'Control', alt: 'Alt', meta: 'Meta' } as const
  const shortcut = [...(['shift', 'ctrl', 'alt', 'meta'] as const).filter((modifier) => held.includes(modifier)).map((modifier) => names[modifier]), code].join('+')
  const found = macEditingCommands[shortcut] ?? []
  return (typeof found === 'string' ? [found] : found).filter((command) => !command.startsWith('insert')).map((command) => command.replace(/:$/, ''))
}

/**
 * Presses a key as a keyboard does: each modifier goes down (the page reads it held from then on), then the key down
 * and up with the modifiers, its code and Windows key code, so a page's shortcut handlers see the combination; then the
 * modifiers come up in the other order.
 */
async function pressKey(cdp: CdpTransport, sessionId: string, press: KeyPress, signal?: AbortSignal): Promise<void> {
  const send = (params: Record<string, unknown>) => cdp.send('Input.dispatchKeyEvent', params, { sessionId, signal })
  let modifiers = 0
  for (const name of press.held) {
    const modifier = MODIFIER_KEYS[name]
    modifiers |= modifier.bit
    await send({ type: 'rawKeyDown', key: modifier.key, code: modifier.code, windowsVirtualKeyCode: modifier.keyCode, modifiers, location: 1 })
  }
  const main = press.main
  if (main) {
    const codes = main.code ? { code: main.code, windowsVirtualKeyCode: main.keyCode } : {}
    const held = modifiers ? { modifiers } : {}
    await send({ type: main.text ? 'keyDown' : 'rawKeyDown', key: main.key, ...codes, ...held, ...(main.text ? { text: main.text } : {}), ...(press.commands ? { commands: press.commands } : {}) })
    await send({ type: 'keyUp', key: main.key, ...codes, ...held })
  }
  for (const name of [...press.held].reverse()) {
    const modifier = MODIFIER_KEYS[name]
    modifiers &= ~modifier.bit
    await send({ type: 'keyUp', key: modifier.key, code: modifier.code, windowsVirtualKeyCode: modifier.keyCode, modifiers, location: 1 })
  }
}

/** The input `dispatchHumanInput` sends itself: pointer, wheel, keys and text (the session answers the rest). */
export type DispatchedHumanInput = Extract<BrowserHumanInput, { kind: 'click' | 'scroll' | 'type' | 'key' | 'pointer' | 'keys' | 'compose' | 'paste' }>

/** The text a key event types, as Chromium wants it (Enter types a carriage return). */
function keyText(input: Extract<BrowserHumanInput, { kind: 'keys' }>): string | undefined {
  if (input.type !== 'down') return undefined
  // A shortcut types nothing: Ctrl, Alt or Command held (AltGr characters arrive as text with no shortcut).
  if (input.modifiers & (BROWSER_MODIFIERS.ctrl | BROWSER_MODIFIERS.meta)) return undefined
  if (input.text !== undefined) return input.text
  return input.key === 'Enter' ? '\r' : undefined
}

/**
 * A person's pointer or keyboard input while they hold a managed tab (`BrowserHumanInput`), sent as
 * trusted input at viewport CSS pixels. Navigation is the session's: it waits for the page.
 *
 * Pointer events go as they came (a press, the moves with its button held, the release), so a drag,
 * a text selection, a double click (`clicks: 2`) and a right click work as with a mouse. Keys go down
 * and up with their modifiers, code and key code, so shortcuts reach the page's own handlers; a
 * shortcut for an editing command (select all, copy, cut, undo, redo) also runs that command, since a
 * browser without a window has no menu to run it. Composition text (an IME, a dead key's mark) is
 * set as it stands, and committed as text.
 */
export async function dispatchHumanInput(cdp: CdpTransport, cdpSessionId: string, input: DispatchedHumanInput, signal?: AbortSignal): Promise<void> {
  const send = (method: string, params: Record<string, unknown>) => cdp.send(method, params, { sessionId: cdpSessionId, signal })
  switch (input.kind) {
    case 'click':
      await mouseClick(cdp, cdpSessionId, input.x, input.y, 'left', 1, signal)
      return
    case 'scroll':
      await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: input.x, y: input.y, deltaX: input.deltaX, deltaY: input.deltaY, ...(input.modifiers ? { modifiers: input.modifiers } : {}) })
      return
    case 'type':
    case 'paste':
      await send('Input.insertText', { text: input.text })
      return
    case 'key': {
      const known = HUMAN_KEYS[input.key]
      const text = known?.text ?? (input.key.length === 1 ? input.key : undefined)
      // No native key code: it is the platform's own (on a Mac 73 is Volume Down), never the Windows one.
      const codes = known ? { code: known.code, windowsVirtualKeyCode: known.keyCode } : {}
      await send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', key: input.key, ...codes, ...(text ? { text } : {}) })
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key: input.key, ...codes })
      return
    }
    case 'pointer': {
      const type = input.type === 'down' ? 'mousePressed' : input.type === 'up' ? 'mouseReleased' : 'mouseMoved'
      // A move with a button held names that button, as a mouse's does: Chromium drags only then.
      const button = input.type === 'move' && input.button === 'none'
        ? input.buttons & 1 ? 'left' : input.buttons & 2 ? 'right' : input.buttons & 4 ? 'middle' : 'none'
        : input.button
      await send('Input.dispatchMouseEvent', {
        type, x: input.x, y: input.y, button, buttons: input.buttons,
        ...(input.type !== 'move' ? { clickCount: input.clicks ?? 1 } : {}),
        ...(input.modifiers ? { modifiers: input.modifiers } : {})
      })
      return
    }
    case 'keys': {
      const text = keyText(input)
      const known = HUMAN_KEYS[input.key]
      const keyCode = input.keyCode || known?.keyCode || 0
      await send('Input.dispatchKeyEvent', {
        type: input.type === 'up' ? 'keyUp' : text ? 'keyDown' : 'rawKeyDown',
        key: input.key,
        code: input.code || known?.code || '',
        // The key code is the Windows one, as a browser's key events carry it. No native key code: on a
        // Mac those are other numbers (73 is Volume Down there), and Chromium would press that key
        // instead, and repeat it.
        windowsVirtualKeyCode: keyCode,
        modifiers: input.modifiers,
        ...(text ? { text, unmodifiedText: text } : {}),
        ...(input.repeat ? { autoRepeat: true } : {}),
        ...(input.type === 'down' && input.command ? { commands: [input.command] } : {})
      })
      return
    }
    case 'compose':
      await send('Input.imeSetComposition', { text: input.text, selectionStart: input.selectionStart, selectionEnd: input.selectionEnd })
      return
  }
}

/**
 * The text a person selected on the page (in a field, or anywhere on it), as plain text, read in an
 * isolated world so the page's scripts never see it asked; bounded. No clipboard is touched. With
 * `cut`, a selection in an editable field (or editable content) is then deleted there, as a cut
 * removes it; anywhere else nothing changes.
 */
export async function readSelectedText(cdp: CdpTransport, cdpSessionId: string, frameId: string, signal?: AbortSignal, cut = false): Promise<string> {
  const world = await cdp.send<{ executionContextId: number }>('Page.createIsolatedWorld', { frameId, worldName: 'mousse-selection', grantUniveralAccess: false }, { sessionId: cdpSessionId, signal })
  const read = await cdp.send<{ result?: { value?: unknown } }>('Runtime.evaluate', {
    contextId: world.executionContextId,
    returnByValue: true,
    expression: `((cut) => {
      const field = document.activeElement
      if (field && (field instanceof HTMLTextAreaElement || (field instanceof HTMLInputElement && /^(text|search|url|tel|email|number)$/i.test(field.type))) && field.selectionStart !== null && field.selectionEnd !== null) {
        const text = field.value.slice(field.selectionStart, field.selectionEnd)
        if (cut && text && !field.readOnly && !field.disabled) document.execCommand('delete')
        return text
      }
      const selection = document.getSelection()
      const text = String(selection || '')
      const node = selection && selection.anchorNode
      const editable = node && (node.nodeType === 1 ? node : node.parentElement)
      if (cut && text && editable && editable.isContentEditable) document.execCommand('delete')
      return text
    })(${cut ? 'true' : 'false'})`
  }, { sessionId: cdpSessionId, signal })
  const value = read.result?.value
  return typeof value === 'string' ? value.slice(0, MAX_BROWSER_PASTE_CHARS) : ''
}

/**
 * How long this computer's recent navigations took to reach a ready document. The ceiling a
 * navigation call waits for its page scales with it: four times the median of the last 20 (the
 * slow ones of a slow computer or connection fit), never under 10 s nor over 45 s, and 15 s until
 * there are 5 to go by. Past the ceiling a page is reported as still loading, never as failed.
 */
export class NavigationPace {
  private readonly samples: number[] = []
  record(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) return
    this.samples.push(ms)
    if (this.samples.length > 20) this.samples.shift()
  }

  ceilingMs(): number {
    if (this.samples.length < 5) return 15_000
    const sorted = [...this.samples].sort((a, b) => a - b)
    const median = sorted[Math.floor(sorted.length / 2)]!
    return Math.min(45_000, Math.max(10_000, Math.round(median * 4)))
  }
}

/** The pace of this worker's navigations, across its sessions. */
export const navigationPace = new NavigationPace()

/** How long a ready page is given to finish loading before the call answers that it is still loading. */
export const LOAD_GRACE_MS = 1_500

export interface NavigationOptions {
  signal?: AbortSignal
  pace?: NavigationPace
  /** Overrides the pace's ceiling (tests). */
  ceilingMs?: number
  loadGraceMs?: number
  /** Reads what the opened page shows of a refusal or of needing a person (`readPageSigns`). */
  signs?: (frameId: string) => Promise<BrowserPageSigns | undefined>
  /** Answer at the commit (a person's own navigation: their view shows it loading from there). */
  untilCommit?: boolean
  /** `navigateTab` only: retry once a connection the site closed before answering (default on; tests turn it off). */
  retryTransient?: boolean
  /** The time (epoch ms) the navigation answers "still loading" by, however long its setup took; overrides `ceilingMs`. */
  deadline?: number
  /**
   * `navigateHistory` only: reloads the page itself instead of through the debugger. An in-app tab's debugger refuses
   * `Page.reload` (`debuggerFence.ts`): on a tab embedded in the Mousse window, it reloads the window and every tab in it.
   */
  reload?: () => void
}

/** Chromium's codes for a connection dropped before any answer: on a cold start, often gone a moment later. */
const TRANSIENT_CONNECTION_ERRORS = new Set(['net::ERR_CONNECTION_CLOSED', 'net::ERR_CONNECTION_RESET'])
/** How long `navigateTab` waits before its one retry of a dropped connection. */
const TRANSIENT_RETRY_DELAY_MS = 250
/** The least time under the ceiling the retry must have left to be worth it. */
const TRANSIENT_RETRY_MIN_LEFT_MS = 500

function isTransientConnectionFailure(error: unknown): boolean {
  return error instanceof BrowserWorkerError && error.problem?.kind === 'unreachable' && TRANSIENT_CONNECTION_ERRORS.has(error.problem.code ?? '')
}

/**
 * Navigates a tab and answers once its page has committed and its document is ready: `ready` when
 * it also loaded within a moment, `loading` when it did not, or when the site had not answered (or
 * the document was not ready) by the ceiling. Neither is a failure: the page goes on loading. A
 * failure Chromium reports (`net::ERR_…`) fails with its class (`site_unreachable`,
 * `site_blocked`), its plain message and Chromium's code in the problem's details. Only this
 * navigation is waited for, never a replay from about:blank or a child frame.
 */
export async function navigateTab(cdp: CdpTransport, cdpSessionId: string, url: string, options: NavigationOptions = {}): Promise<BrowserNavigation> {
  const targetUrl = browserNavigationUrl(url)
  // The command answers with this navigation's own loader: only that one counts.
  const attempt = (attemptOptions: NavigationOptions, before?: () => void) => followNavigation(cdp, cdpSessionId, targetUrl, attemptOptions, false, async () => {
    before?.()
    const result = await cdp.send<{ frameId: string; loaderId?: string; errorText?: string }>('Page.navigate', { url: targetUrl }, { sessionId: cdpSessionId, timeoutMs: 120_000, signal: options.signal })
    return result
  })
  if (options.retryTransient === false) return attempt(options)
  // On a cold start Chromium sometimes reports a connection closed or reset before any answer, and
  // the same address opens a moment later: that one failure is retried once, under one deadline for
  // both tries, and only while no other navigation has committed in the tab since this one started.
  const deadline = options.deadline ?? Date.now() + (options.ceilingMs ?? (options.pace ?? navigationPace).ceilingMs())
  let replacedBy: string | undefined
  const onCommit = (params: unknown, sessionId?: string) => {
    if (sessionId !== cdpSessionId) return
    const frame = (params as { frame?: { parentId?: string; url?: string; unreachableUrl?: string } })?.frame
    if (!frame || frame.parentId) return
    // Chromium's error page for this very address is this navigation's own failure, not another navigation.
    if (frame.unreachableUrl && sameAddress(frame.unreachableUrl, targetUrl)) return
    replacedBy ??= frame.url ?? ''
  }
  cdp.on('Page.frameNavigated', onCommit)
  try {
    try {
      return await attempt({ ...options, deadline })
    } catch (error) {
      if (!isTransientConnectionFailure(error) || options.signal?.aborted) throw error
      if (deadline - Date.now() - TRANSIENT_RETRY_DELAY_MS <= TRANSIENT_RETRY_MIN_LEFT_MS) throw error
      await sleep(TRANSIENT_RETRY_DELAY_MS, options.signal).catch(() => {
        throw new BrowserWorkerError('cancelled', 'Navigation cancelled')
      })
      if (replacedBy !== undefined) throw error
      // Checked again as the retry is sent: its setup may take a moment, and a navigation then is not replaced either.
      return await attempt({ ...options, deadline }, () => {
        if (replacedBy !== undefined) throw error
      })
    }
  } finally {
    cdp.off('Page.frameNavigated', onCommit)
  }
}

/** Whether two addresses are the same page (a fragment aside). */
function sameAddress(a: string, b: string): boolean {
  const strip = (value: string) => {
    const hash = value.indexOf('#')
    return hash >= 0 ? value.slice(0, hash) : value
  }
  try {
    return strip(new URL(a).href) === strip(new URL(b).href)
  } catch {
    return strip(a) === strip(b)
  }
}

/** Back, forward or reload in a tab, followed like `navigateTab` (`url` is where it was). */
export async function navigateHistory(cdp: CdpTransport, cdpSessionId: string, kind: 'back' | 'forward' | 'reload', url: string, options: NavigationOptions = {}): Promise<BrowserNavigation> {
  // No answer names the loader: the next commit of the tab's main frame is this one.
  return followNavigation(cdp, cdpSessionId, url, options, true, async () => {
    if (kind === 'reload' && options.reload) options.reload()
    else await dispatchAction(cdp, cdpSessionId, { type: kind }, undefined, options.signal)
    return undefined
  })
}

interface StartedNavigation { frameId: string; loaderId?: string; errorText?: string }

/** Sessions whose Network domain a navigation turned on, and how many navigations use it. */
const networkUsers = new WeakMap<CdpTransport, Map<string, number>>()

/**
 * The main document's answers while a navigation runs (its HTTP status and `Retry-After`, which an
 * error page with an empty body only shows here). The Network domain is on only for that time.
 */
async function watchResponses(cdp: CdpTransport, cdpSessionId: string, mainFrameId: () => string | undefined): Promise<{ byLoader: Map<string, BrowserNavigationResponse>; stop(): void }> {
  const byLoader = new Map<string, BrowserNavigationResponse>()
  const onResponse = (params: unknown, sessionId?: string) => {
    if (sessionId !== cdpSessionId) return
    const event = params as { type?: string; frameId?: string; loaderId?: string; response?: { status?: number; headers?: Record<string, string> } }
    const main = mainFrameId()
    if (event.type !== 'Document' || !event.loaderId || typeof event.response?.status !== 'number' || (main && event.frameId !== main)) return
    const headers = event.response.headers ?? {}
    const wait = retryAfterSeconds(Object.entries(headers).find(([name]) => name.toLowerCase() === 'retry-after')?.[1])
    byLoader.set(event.loaderId, { status: event.response.status, ...(wait !== undefined ? { retryAfterSeconds: wait } : {}) })
  }
  const users = networkUsers.get(cdp) ?? new Map<string, number>()
  networkUsers.set(cdp, users)
  const count = users.get(cdpSessionId) ?? 0
  users.set(cdpSessionId, count + 1)
  cdp.on('Network.responseReceived', onResponse)
  if (!count) await cdp.send('Network.enable', { maxTotalBufferSize: 0, maxResourceBufferSize: 0 }, { sessionId: cdpSessionId, timeoutMs: 5_000 }).catch(() => undefined)
  return {
    byLoader,
    stop: () => {
      cdp.off('Network.responseReceived', onResponse)
      const left = (users.get(cdpSessionId) ?? 1) - 1
      if (left > 0) {
        users.set(cdpSessionId, left)
        return
      }
      users.delete(cdpSessionId)
      void cdp.send('Network.disable', {}, { sessionId: cdpSessionId, timeoutMs: 5_000 }).catch(() => undefined)
    }
  }
}

/** The tab's main frame: its id, and the address it shows now. */
async function mainFrame(cdp: CdpTransport, cdpSessionId: string): Promise<{ id?: string; url?: string }> {
  const tree = await cdp.send<{ frameTree?: { frame?: { id?: string; url?: string; urlFragment?: string } } }>('Page.getFrameTree', {}, { sessionId: cdpSessionId, timeoutMs: 5_000 }).catch(() => undefined)
  const frame = tree?.frameTree?.frame
  return { ...(frame?.id ? { id: frame.id } : {}), ...(frame?.url ? { url: frame.url + (frame.urlFragment ?? '') } : {}) }
}

/** How long a navigation Chromium dropped (`net::ERR_ABORTED`) waits to hear whether it became a download. */
const DOWNLOAD_WAIT_MS = 600

async function followNavigation(cdp: CdpTransport, cdpSessionId: string, url: string, options: NavigationOptions, commitByEvent: boolean, start: () => Promise<StartedNavigation | undefined>): Promise<BrowserNavigation> {
  const pace = options.pace ?? navigationPace
  // One deadline from the call (or the caller's): the time setting up below is spent from it, not added to it.
  const deadline = options.deadline ?? Date.now() + (options.ceilingMs ?? pace.ceilingMs())
  const graceMs = options.loadGraceMs ?? LOAD_GRACE_MS
  const startedAt = Date.now()
  await cdp.send('Page.setLifecycleEventsEnabled', { enabled: true }, { sessionId: cdpSessionId, signal: options.signal })
  // Only the main frame's own events count, however many frames the page has.
  let mainFrameId = (await mainFrame(cdp, cdpSessionId)).id
  const responses = await watchResponses(cdp, cdpSessionId, () => mainFrameId)
  let download: string | undefined
  let onDownload: (() => void) | undefined
  const onPageDownload = (params: unknown, sessionId?: string) => {
    const event = params as { frameId?: string; suggestedFilename?: string }
    if (sessionId !== undefined && sessionId !== cdpSessionId) return
    if (sessionId === undefined && (!mainFrameId || event.frameId !== mainFrameId)) return
    download = event.suggestedFilename || 'download'
    onDownload?.()
  }
  cdp.on('Page.downloadWillBegin', onPageDownload)
  cdp.on('Browser.downloadWillBegin', onPageDownload)
  const outcome = await new Promise<BrowserNavigation & { frameId?: string; loaderId?: string }>((resolve, reject) => {
    /** The main frame's lifecycle events seen, by loader and name: one may come before the command's answer. */
    const seen = new Set<string>()
    let committed: { frameId: string; loaderId?: string; url: string } | undefined
    let ready = false
    let settled = false
    let grace: ReturnType<typeof setTimeout> | undefined
    const host = hostOf(url)
    const finish = (value?: BrowserNavigation & { frameId?: string; loaderId?: string }, error?: unknown) => {
      if (settled) return
      settled = true
      clearTimeout(ceiling)
      if (grace) clearTimeout(grace)
      cdp.off('Page.lifecycleEvent', onLifecycle)
      cdp.off('Page.frameNavigated', onNavigated)
      cdp.off('Page.navigatedWithinDocument', onWithinDocument)
      options.signal?.removeEventListener('abort', onAbort)
      if (error) reject(error)
      else resolve(value!)
    }
    /** Chromium dropped it: a download started, or another navigation replaced it. Either way, where the tab is. */
    const dropped = async () => {
      if (!download) {
        await new Promise<void>((resolveWait) => {
          const timer = setTimeout(resolveWait, DOWNLOAD_WAIT_MS)
          onDownload = () => { clearTimeout(timer); resolveWait() }
        })
      }
      const where = (await mainFrame(cdp, cdpSessionId)).url ?? url
      if (download) return finish({ url: where, state: 'ready', download: { name: download } })
      const state = await documentReadyState(cdp, cdpSessionId, mainFrameId).catch(() => undefined)
      finish({ url: where, state: state === 'complete' ? 'ready' : 'loading', replaced: { asked: url } })
    }
    const failure = async (errorText: string, loaderId?: string) => {
      const answer = () => loaderId ? responses.byLoader.get(loaderId) : [...responses.byLoader.values()].at(-1)
      // The site answered an error status with no page: its answer (the status) may reach us just after Chromium's.
      for (let waited = 0; errorText.trim() === 'net::ERR_HTTP_RESPONSE_CODE_FAILURE' && !answer() && waited < 500; waited += 25) await new Promise((resolveWait) => setTimeout(resolveWait, 25))
      if (settled) return
      const failed = classifyNavigationFailure(errorText, answer())
      if (failed.kind === 'aborted') return void dropped()
      // An error status with an empty body: the tab shows Chromium's page for it, and the note says what the site answered.
      if (failed.kind === 'status') return finish({ url, state: 'ready', notes: [failed.note] })
      const problem: BrowserProblem = { ...failed.problem, ...(host ? { host } : {}) }
      finish(undefined, new BrowserWorkerError(BROWSER_PROBLEM_CODES[problem.kind], browserProblemMessage(problem), problem))
    }
    const has = (name: string) => committed?.loaderId !== undefined && seen.has(`${committed.frameId}:${committed.loaderId}:${name}`)
    const done = (state: BrowserNavigation['state']) => finish({ url: committed!.url, state, frameId: committed!.frameId, ...(committed!.loaderId ? { loaderId: committed!.loaderId } : {}) })
    const advance = () => {
      if (settled || !committed) return
      if (!committed.loaderId) return done('ready')
      if (options.untilCommit) return finish({ url: committed.url, state: has('load') ? 'ready' : 'loading' })
      if (has('load')) {
        if (!ready) pace.record(Date.now() - startedAt)
        return done('ready')
      }
      if (!ready && has('DOMContentLoaded')) {
        ready = true
        pace.record(Date.now() - startedAt)
        // A moment for it to finish loading; past that it is still loading, and the call answers.
        grace = setTimeout(() => done('loading'), graceMs)
      }
    }
    const onLifecycle = (params: unknown, sessionId?: string) => {
      if (sessionId !== cdpSessionId) return
      const event = params as { name?: string; frameId?: string; loaderId?: string }
      if (!event.frameId || !event.loaderId || !event.name) return
      // The main frame's own events are always kept; a page's many frames never crowd them out.
      if (mainFrameId ? event.frameId !== mainFrameId : seen.size >= 512) return
      seen.add(`${event.frameId}:${event.loaderId}:${event.name}`)
      advance()
    }
    const onNavigated = (params: unknown, sessionId?: string) => {
      if (!commitByEvent || sessionId !== cdpSessionId || committed) return
      const frame = (params as { frame?: { id?: string; parentId?: string; loaderId?: string; url?: string; unreachableUrl?: string } })?.frame
      if (!frame?.id || frame.parentId) return
      mainFrameId ??= frame.id
      // Chromium's error page: the page the history step went to could not be loaded (or the site answered an error with no page).
      if (frame.unreachableUrl) {
        committed = { frameId: frame.id, url: frame.unreachableUrl }
        void (async () => {
          // The site's answer, when it gave one, may come a moment after the commit of Chromium's page.
          const answered = () => frame.loaderId ? responses.byLoader.get(frame.loaderId) : undefined
          for (let waited = 0; !answered() && waited < 500 && !settled; waited += 25) await new Promise((resolveWait) => setTimeout(resolveWait, 25))
          await failure((answered()?.status ?? 0) >= 400 ? 'net::ERR_HTTP_RESPONSE_CODE_FAILURE' : 'net::ERR_FAILED', frame.loaderId)
        })()
        return
      }
      committed = { frameId: frame.id, loaderId: frame.loaderId, url: frame.url ?? url }
      advance()
    }
    const onWithinDocument = (params: unknown, sessionId?: string) => {
      if (!commitByEvent || sessionId !== cdpSessionId || committed) return
      const event = params as { frameId?: string; url?: string }
      if (!event.frameId) return
      committed = { frameId: event.frameId, url: event.url ?? url }
      advance()
    }
    const onAbort = () => finish(undefined, new BrowserWorkerError('cancelled', 'Navigation cancelled'))
    // The site has not answered, or the document is not ready, by the ceiling: it is still loading.
    const ceiling = setTimeout(() => finish({ url: committed?.url ?? url, state: 'loading', ...(committed ? { frameId: committed.frameId } : {}) }), Math.max(0, deadline - Date.now()))
    cdp.on('Page.lifecycleEvent', onLifecycle)
    cdp.on('Page.frameNavigated', onNavigated)
    cdp.on('Page.navigatedWithinDocument', onWithinDocument)
    options.signal?.addEventListener('abort', onAbort, { once: true })
    if (options.signal?.aborted) { onAbort(); return }
    void start().then((result) => {
      if (settled || !result) return
      mainFrameId ??= result.frameId
      if (result.errorText) return failure(result.errorText, result.loaderId)
      // The command answers at the commit: same-document navigation has no new loader.
      committed = { frameId: result.frameId, url, ...(result.loaderId ? { loaderId: result.loaderId } : {}) }
      advance()
    }, (error) => {
      // A command that timed out on its own is a site that has not answered: still loading.
      if (error instanceof BrowserWorkerError) return finish(undefined, error)
      if (/timed out|timeout/i.test(String((error as Error)?.message ?? error))) return finish({ url, state: 'loading' })
      finish(undefined, error)
    })
  }).finally(() => {
    responses.stop()
    cdp.off('Page.downloadWillBegin', onPageDownload)
    cdp.off('Browser.downloadWillBegin', onPageDownload)
  })
  const { frameId, loaderId, ...navigation } = outcome
  // A page that opened is never a failure: what it shows (a check, a wall, an error status) comes as notes.
  if (frameId && options.signs) {
    const signs = await options.signs(frameId).catch(() => undefined)
    const response = loaderId ? responses.byLoader.get(loaderId) : undefined
    const opened = signs || response ? classifyOpenedPage({ ...signs, url: signs?.url ?? navigation.url }, response) : undefined
    if (opened?.notes.length) return { ...navigation, notes: [...(navigation.notes ?? []), ...opened.notes] }
  }
  return navigation
}

/** `document.readyState` of the tab's main frame, read where the page's scripts can't change it. */
async function documentReadyState(cdp: CdpTransport, cdpSessionId: string, frameId: string | undefined): Promise<string | undefined> {
  if (!frameId) return undefined
  const world = await cdp.send<{ executionContextId?: number }>('Page.createIsolatedWorld', { frameId, worldName: 'mousse-page-signs' }, { sessionId: cdpSessionId, timeoutMs: 2_000 })
  if (!world.executionContextId) return undefined
  const read = await cdp.send<{ result?: { value?: string } }>('Runtime.evaluate', { contextId: world.executionContextId, returnByValue: true, expression: 'document.readyState' }, { sessionId: cdpSessionId, timeoutMs: 2_000 })
  return read.result?.value
}

/**
 * What an opened page shows, read in a world of its own (the page's scripts can't see it or change
 * what it reads). Only what is visible counts: a box of some size, shown, not transparent, in the
 * viewport. A human check or a consent dialog is the whole page when it covers most of the viewport
 * and the page behind can't be reached through it (the points sampled across the viewport all land
 * in it), or, for a check, when the page around it is almost empty (little text, hardly a control).
 * Markers alone (a class, a title) decide nothing.
 */
export async function readPageSigns(cdp: CdpTransport, cdpSessionId: string, frameId: string): Promise<BrowserPageSigns | undefined> {
  const world = await cdp.send<{ executionContextId?: number }>('Page.createIsolatedWorld', { frameId, worldName: 'mousse-page-signs' }, { sessionId: cdpSessionId, timeoutMs: 2_000 })
  const contextId = world.executionContextId
  if (!contextId) return undefined
  const read = async (frames: string[]) => (await cdp.send<{ result?: { value?: BrowserPageSigns } }>('Runtime.callFunctionOn', {
    executionContextId: contextId,
    functionDeclaration: PAGE_SIGNS_FUNCTION,
    arguments: frames.map((objectId) => ({ objectId })),
    returnByValue: true
  }, { sessionId: cdpSessionId, timeoutMs: 2_000 })).result?.value
  let signs = await read([])
  // A challenge page builds its check inside a closed shadow root, which the page's own reading can't
  // enter: on a page that answered an error status, its check frames are found through the browser.
  if (signs && (signs.status ?? 0) >= 400 && signs.humanCheck !== 'page') {
    const hidden = await shadowCheckFrames(cdp, cdpSessionId, contextId).catch(() => [])
    if (hidden.length) signs = (await read(hidden)) ?? signs
  }
  return signs
}

/**
 * How long a page that answered an error status and runs scripts is given for a human check to
 * appear (a challenge page shows its check a moment after it loads, and may pass by itself).
 */
export const CHECK_APPEARS_MS = 5_000

/**
 * What a page that opened shows (`readPageSigns`), waiting on a page that answered an error status
 * with scripts of its own until a human check or a wall appears, or `CHECK_APPEARS_MS` pass, so its
 * notes say what it shows, not only its status. A page with no scripts (a plain refusal) is read at
 * once.
 */
export async function readOpenedPageSigns(cdp: CdpTransport, cdpSessionId: string, frameId: string, waitMs = CHECK_APPEARS_MS): Promise<BrowserPageSigns | undefined> {
  const until = Date.now() + waitMs
  for (;;) {
    const signs = await readPageSigns(cdp, cdpSessionId, frameId)
    const waiting = signs && (signs.status ?? 0) >= 400 && signs.scripted && signs.humanCheck !== 'page' && signs.consent !== 'wall'
    if (!waiting || Date.now() >= until) return signs
    await new Promise((resolve) => setTimeout(resolve, 400))
  }
}

const CHECK_FRAME_SOURCES = /challenges\.cloudflare\.com|google\.com\/recaptcha|recaptcha\.net|hcaptcha\.com|arkoselabs\.com/i

/** The check frames inside the page's shadow roots (closed ones too), as objects of the given world. */
async function shadowCheckFrames(cdp: CdpTransport, cdpSessionId: string, contextId: number): Promise<string[]> {
  interface DomNode { nodeName?: string; backendNodeId?: number; attributes?: string[]; children?: DomNode[]; shadowRoots?: DomNode[] }
  const { root } = await cdp.send<{ root: DomNode }>('DOM.getDocument', { depth: -1, pierce: true }, { sessionId: cdpSessionId, timeoutMs: 2_000 })
  const found: number[] = []
  // The page's own tree and its shadow roots, never the documents of its frames.
  const walk = (node: DomNode, inShadow: boolean) => {
    if (found.length >= 8) return
    if (inShadow && node.nodeName === 'IFRAME' && node.backendNodeId !== undefined) {
      const attributes = node.attributes ?? []
      const src = attributes[attributes.indexOf('src') + 1]
      if (attributes.includes('src') && src && CHECK_FRAME_SOURCES.test(src)) found.push(node.backendNodeId)
    }
    for (const child of node.children ?? []) walk(child, inShadow)
    for (const shadow of node.shadowRoots ?? []) walk(shadow, true)
  }
  walk(root, false)
  const objects: string[] = []
  for (const backendNodeId of found) {
    const resolved = await cdp.send<{ object?: { objectId?: string } }>('DOM.resolveNode', { backendNodeId, executionContextId: contextId }, { sessionId: cdpSessionId, timeoutMs: 2_000 }).catch(() => undefined)
    if (resolved?.object?.objectId) objects.push(resolved.object.objectId)
  }
  return objects
}

const PAGE_SIGNS_FUNCTION = `function (...shadowFrames) {
  const vw = innerWidth || 1, vh = innerHeight || 1
  const nav = performance.getEntriesByType('navigation')[0]
  const status = nav && typeof nav.responseStatus === 'number' ? nav.responseStatus : 0
  const box = (el) => el.getBoundingClientRect()
  /** Seen: shown, not transparent, at least min wide and high, and in the viewport. */
  const seen = (el, minW, minH) => {
    if (!el || (el.checkVisibility && !el.checkVisibility({ opacityProperty: true, visibilityProperty: true }))) return false
    const r = box(el)
    return r.width >= minW && r.height >= minH && r.right > 0 && r.bottom > 0 && r.left < vw && r.top < vh
  }
  const share = (el) => {
    const r = box(el)
    const w = Math.max(0, Math.min(vw, r.right) - Math.max(0, r.left)), h = Math.max(0, Math.min(vh, r.bottom) - Math.max(0, r.top))
    return (w * h) / (vw * vh)
  }
  const top = (node) => !node || node === document.body || node === document.documentElement
  /** A fixed or absolute layer over most of the viewport that holds almost nothing but \`el\` (a backdrop, an overlay). */
  const backdropOf = (hit, el) => {
    for (let node = hit; !top(node); node = node.parentElement) {
      const position = getComputedStyle(node).position
      if ((position !== 'fixed' && position !== 'absolute') || share(node) < 0.6) continue
      // It goes with el: holds it, or shares an ancestor with it below the page itself.
      let related = node.contains(el)
      for (let up = node.parentElement; !related && !top(up); up = up.parentElement) related = up.contains(el)
      const own = (node.innerText || '').length - (node.contains(el) ? (el.innerText || '').length : 0)
      return related && own < 200 ? node : undefined
    }
    return undefined
  }
  /** Whether a point's element is el or holds it (a point in a shadow root lands on its host). */
  const within = (el, hit) => {
    for (let node = el; node;) {
      if (node === hit || node.contains(hit)) return true
      const root = node.getRootNode()
      node = root && root.host ? root.host : null
    }
    return false
  }
  /** Every point sampled across the viewport lands in it, or in its backdrop: the page behind can't be reached. */
  const covers = (el) => [[0.5, 0.5], [0.15, 0.15], [0.85, 0.15], [0.15, 0.85], [0.85, 0.85]].every(([x, y]) => {
    const hit = document.elementFromPoint(vw * x, vh * y)
    return !!hit && (within(el, hit) || !!backdropOf(hit, el))
  })
  const CHECK_FRAMES = /challenges\\.cloudflare\\.com|google\\.com\\/recaptcha|recaptcha\\.net|hcaptcha\\.com|arkoselabs\\.com/i
  // The page's own frames, and those found inside its shadow roots (passed in: the page can't reach a closed one).
  const checkFrames = [...document.querySelectorAll('iframe'), ...shadowFrames].filter((frame) => CHECK_FRAMES.test(frame.src || '') && !/[?&]size=invisible/i.test(frame.src || '') && !frame.closest('.grecaptcha-badge'))
  const checkBoxes = [...document.querySelectorAll('#challenge-form, #challenge-running, #cf-challenge-running, #challenge-stage, .cf-turnstile, .g-recaptcha, .h-captcha')]
    .filter((el) => !el.closest('.grecaptcha-badge'))
  const checks = [...checkFrames, ...checkBoxes].filter((el) => seen(el, 100, 40))
  let humanCheck
  if (checks.length) {
    const inside = (node) => checks.some((check) => check.contains(node) || node.contains(check))
    const controls = [...document.querySelectorAll('a[href], button, input:not([type=hidden]), select, textarea')].filter((el) => !inside(el) && seen(el, 4, 4)).length
    const text = (document.body ? document.body.innerText : '').replace(/\\s+/g, ' ').trim().length
    humanCheck = checks.some(covers) || (text < 600 && controls < 3) ? 'page' : 'part'
  }
  const consentBoxes = [...document.querySelectorAll('#onetrust-banner-sdk, #onetrust-consent-sdk [role=dialog], #onetrust-pc-sdk, #didomi-popup, .didomi-popup-container, #didomi-notice, #qc-cmp2-container, #qc-cmp2-ui, iframe[id^="sp_message_iframe"], #CybotCookiebotDialog, #usercentrics-root, [aria-modal=true][role=dialog], [role=dialog][aria-label*=cookie i], [role=dialog][aria-label*=consent i]')]
    .filter((el) => seen(el, 40, 20) && (el.matches('[aria-modal=true][role=dialog]') ? /cookie|consent|privacy/i.test(el.innerText || el.getAttribute('aria-label') || '') : true))
  let consent
  if (consentBoxes.length) consent = consentBoxes.some(covers) ? 'wall' : 'banner'
  else if (/^consent\\./i.test(location.hostname) && document.querySelector('form')) consent = 'wall'
  const signInForm = [...document.querySelectorAll('input[type=password]')].some((el) => seen(el, 20, 8))
  // A page with scripts of its own may still show a check (a challenge page builds it a moment after it loads).
  const scripted = document.scripts.length > 0
  return { status, title: document.title, url: location.href, ...(humanCheck ? { humanCheck } : {}), ...(consent ? { consent } : {}), ...(signInForm ? { signInForm } : {}), ...(scripted ? { scripted } : {}) }
}`

/**
 * Waits for the page of `cdpSessionId` to load after a navigation. Resolves true when its main frame reported a load
 * (or a same-document navigation), false when nothing did within the wait (at most 8 s): the caller then cannot say
 * the page loaded.
 */
export async function waitForLoad(cdp: CdpTransport, cdpSessionId: string, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
  await cdp.send('Page.setLifecycleEventsEnabled', { enabled: true }, { sessionId: cdpSessionId })
  // Unknown (a transport with no frame tree): any lifecycle event or same-document navigation of this session counts.
  const mainFrameId = await mainFrame(cdp, cdpSessionId).then((frame) => frame.id, () => undefined)
  return await new Promise<boolean>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup()
      resolve(false)
    }, Math.min(timeoutMs, 8_000))
    const onEvent = (params: unknown, sessionId?: string) => {
      if (sessionId && sessionId !== cdpSessionId) return
      const event = params as { name?: string; frameId?: string } | undefined
      // A child frame's load is not this page's.
      if (mainFrameId && event?.frameId && event.frameId !== mainFrameId) return
      if (event?.name === 'DOMContentLoaded' || event?.name === 'load' || event?.name === 'networkIdle') {
        cleanup()
        resolve(true)
      }
    }
    const onAbort = () => {
      cleanup()
      reject(Object.assign(new Error('cancelled'), { code: 'cancelled' }))
    }
    // A same-document navigation (a hash change) fires no load events: it is done when it is reported.
    const onSameDocument = (params: unknown, sessionId?: string) => {
      if (sessionId && sessionId !== cdpSessionId) return
      // A child frame's hash change is not this page's.
      const frameId = (params as { frameId?: string } | undefined)?.frameId
      if (mainFrameId && frameId && frameId !== mainFrameId) return
      cleanup()
      resolve(true)
    }
    const cleanup = () => {
      clearTimeout(timer)
      cdp.off('Page.lifecycleEvent', onEvent)
      cdp.off('Page.navigatedWithinDocument', onSameDocument)
      signal?.removeEventListener('abort', onAbort)
    }
    cdp.on('Page.lifecycleEvent', onEvent)
    cdp.on('Page.navigatedWithinDocument', onSameDocument)
    if (signal) {
      if (signal.aborted) {
        cleanup()
        reject(Object.assign(new Error('cancelled'), { code: 'cancelled' }))
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }
  })
}
