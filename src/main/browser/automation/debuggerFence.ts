import { BrowserWorkerError } from '../../../browser-worker/errors'

/**
 * What an in-app tab's debugger may send. Electron's debugger of a tab sets no limit on what its connection reaches:
 * through it alone, `Target.getTargets` lists the Mousse window around the tab, `Target.attachToTarget` opens a session
 * on that window that reads and changes its page, `Browser.*` and `Storage.*` answer for the whole app, a cross-site
 * frame's session does the same, and `Page.reload` reloads the window with every tab in it. So every command to a tab
 * passes `checkTabCommand` first (`ElectronDebuggerAdapter.sendCommand`, the one way to a tab's debugger), and one that
 * fails it never reaches Chromium:
 *
 * - its method is one Mousse sends to its tabs (`TAB_CDP_METHODS`); nothing of `Target`, `Browser` or `Storage`;
 * - it goes to the tab's own page (no session id): Mousse opens no other session on a tab's debugger, so a frame's
 *   session, or one on another target, is refused;
 * - its arguments stay in the tab (`ARGUMENT_CHECKS`).
 *
 * A refusal throws `policy_denied` naming what was refused and why, to whoever sent it: nothing is dropped quietly.
 * A new command for tabs goes on the list here, with what sends it.
 */

/** Every method Mousse sends to an in-app tab, by what sends it. */
const TAB_CDP_METHODS: ReadonlySet<string> = new Set([
  // Turning on the domains a session reads and acts through (`AttachedPageSession.attach`, `collectStructuredObservation`).
  'Accessibility.enable', 'DOM.enable', 'Page.enable', 'Runtime.enable', 'Page.setLifecycleEventsEnabled',
  // Reading the page: its tree, layout, frames and fields (`collectStructuredObservation`, `readViewportScroll`,
  // `prepareActionableTarget`, `selectPicker`, page signs, the person's view of what is under a press).
  'Accessibility.getFullAXTree', 'Accessibility.getPartialAXTree',
  'DOM.describeNode', 'DOM.getContentQuads', 'DOM.getDocument', 'DOM.getNodeForLocation', 'DOM.resolveNode',
  'DOMSnapshot.enable', 'DOMSnapshot.captureSnapshot', 'DOMSnapshot.disable',
  'Page.getFrameTree', 'Page.getLayoutMetrics', 'Page.createIsolatedWorld',
  'Runtime.evaluate', 'Runtime.callFunctionOn', 'Runtime.getProperties', 'Runtime.releaseObject', 'Runtime.releaseObjectGroup',
  // Acting: clicks, keys, typing, focus, uploads, dialogs and file choosers (`dispatchAction`, `dispatchHumanInput`).
  'Input.dispatchMouseEvent', 'Input.dispatchKeyEvent', 'Input.insertText', 'Input.imeSetComposition',
  'DOM.focus', 'DOM.scrollIntoViewIfNeeded', 'DOM.setFileInputFiles', 'Emulation.setFocusEmulationEnabled',
  'Page.handleJavaScriptDialog', 'Page.setInterceptFileChooserDialog',
  // Navigating (`navigateTab`, `navigateHistory`); `Network` only while a navigation reads its document's answer.
  'Page.navigate', 'Page.getNavigationHistory', 'Page.navigateToHistoryEntry', 'Network.enable', 'Network.disable',
  // Pictures: screenshots, the tab's thumbnail and a person's live view (`captureViewportScreenshot`, `ViewerCaptures`).
  'Page.captureScreenshot', 'Page.startScreencast', 'Page.screencastFrameAck', 'Page.stopScreencast',
  // A person's view: which kind of field has the keyboard (`FocusWatch`).
  'Runtime.addBinding', 'Page.addScriptToEvaluateOnNewDocument'
])

/** An argument that would take an allowed method outside the tab: the reason it is refused, or nothing. */
const ARGUMENT_CHECKS: ReadonlyMap<string, (params: Record<string, unknown>) => string | undefined> = new Map([
  // Only the address: a `frameId`, `referrer` or transition is never Mousse's. Only the web: `file:` reads the
  // disk, and `chrome:`, `devtools:` or `javascript:` pages are not the agent's to open.
  ['Page.navigate', (params) => {
    const extra = Object.keys(params).filter((key) => key !== 'url')
    if (extra.length) return `only its url is accepted, not ${extra.join(', ')}`
    let url: URL
    try { url = new URL(String(params.url)) } catch { return 'its url is not an address' }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return `it leads to a ${url.protocol} address, not the web`
    if (url.username || url.password) return 'its url carries a name or password'
    return undefined
  }],
  // A world with universal access (Chromium spells it `grantUniveralAccess`) reads every origin and file; Mousse's
  // worlds read their own page only.
  ['Page.createIsolatedWorld', (params) => (params.grantUniveralAccess === true ? 'grantUniveralAccess is set' : undefined)]
])

function refuse(message: string): never {
  throw new BrowserWorkerError('policy_denied', message)
}

/** Refuses a command an in-app tab's debugger must not send (`policy_denied`); returns when it may go. */
export function checkTabCommand(method: string, params: Record<string, unknown> | undefined, sessionId: string | undefined): void {
  if (!TAB_CDP_METHODS.has(method)) refuse(`${method} is refused on an in-app tab's debugger: it is not a command Mousse sends to its tabs`)
  if (sessionId) refuse(`${method} to session ${sessionId} is refused on an in-app tab's debugger: only the tab's own page takes commands`)
  const problem = ARGUMENT_CHECKS.get(method)?.(params ?? {})
  if (problem) refuse(`${method} is refused on an in-app tab's debugger: ${problem}`)
}
