/**
 * The native browser host as the layer for phones and other computers (`legacyBotBrowser.ts`) sees it, for its tests:
 * a bot's tabs (and another bot's), pictures, focus and input, with a gate that holds a capture on its way.
 */
import { vi } from 'vitest'
import { BrowserHostTransportError, type BrowserHostFocus, type BrowserHostInput, type BrowserHostLiveTab } from '../../../../src/shared/browserHostTransport'
import { TabControls } from '../../../../src/mms/browser/TabControl'
import type { LegacyBotBrowserSource } from '../../../../src/mms/bridge/remote/legacyBotBrowser'

export const BOT = 'bot-0123456789ab'
export const OTHER_BOT = 'bot-ba9876543210'

export interface Page extends BrowserHostLiveTab {
  picture: string
  focus: BrowserHostFocus
}

/** The native host as the layer sees it: the bot's tabs (and another bot's), pictures, focus and input. */
export function nativeHost() {
  const pages: Page[] = [
    { id: 'tab-a', threadId: 'home', url: 'https://example.org/a', title: 'A', loading: false, canGoBack: false, canGoForward: false, documentVersion: 3, openedBy: 'agent', pageCount: 1, picture: 'first', focus: { kind: 'none', generation: 7 } },
    { id: 'tab-x', threadId: 'other-bot', url: 'https://example.org/x', title: 'X', loading: false, canGoBack: false, canGoForward: false, documentVersion: 1, openedBy: 'agent', pageCount: 1, picture: 'other', focus: { kind: 'none', generation: 1 } }
  ]
  const controls = new TabControls()
  const typed: Array<{ tabId: string; version: number; input: BrowserHostInput; focus?: number }> = []
  const captures = vi.fn()
  /** A capture held until released, and whether one is on its way (input meets it as busy, as Electron main does). */
  const gate: { held?: Promise<void>; release?: () => void; inFlight: number; inPage?: boolean } = { inFlight: 0 }
  /** The tabs the host closed, in order. */
  const done: string[] = []
  const source: LegacyBotBrowserSource = {
    controls,
    close: async (threadId, tabId) => {
      const at = pages.findIndex((page) => page.id === tabId && page.threadId === threadId)
      if (at >= 0) pages.splice(at, 1)
      done.push(`close ${tabId}`)
    },
    list: async () => {
      const live = pages.map(({ picture: _picture, focus: _focus, ...tab }) => ({ ...tab }))
      controls.reconcile(live)
      return live
    },
    owns: (botId, threadId) => (botId === BOT && threadId === 'home') || (botId === OTHER_BOT && threadId === 'other-bot'),
    capture: async (threadId, tabId) => {
      captures(tabId)
      const page = pages.find((tab) => tab.id === tabId && tab.threadId === threadId)
      if (!page) throw new BrowserHostTransportError('unauthorized_thread', 'No such tab')
      gate.inFlight += 1
      try {
        if (gate.held) await gate.held
      } finally {
        gate.inFlight -= 1
      }
      return {
        tabId, threadId, documentVersion: page.documentVersion, mimeType: 'image/jpeg', width: 800, height: 600,
        data: Buffer.from(page.picture.repeat(30_000)).toString('base64'), viewport: { width: 400, height: 300 }, focus: page.focus
      }
    },
    input: async (threadId, tabId, version, input, signal, focus) => {
      const page = pages.find((tab) => tab.id === tabId && tab.threadId === threadId)!
      if (version !== page.documentVersion) throw new BrowserHostTransportError('stale_document', 'Document changed')
      if (focus !== undefined && focus !== page.focus.generation) throw new BrowserHostTransportError('focus_changed', 'The focused field changed')
      if (gate.inFlight > 0) throw new BrowserHostTransportError('busy', 'Capture in progress')
      typed.push({ tabId, version, input, ...(focus !== undefined ? { focus } : {}) })
      // A single-page app's link: the page's version moves while main still reads the focus, and the view's own list
      // sees it meanwhile. As the transport does, a cancelled request never answers.
      if (gate.inPage) {
        page.documentVersion += 1
        await source.list(new AbortController().signal)
        await new Promise((resolve) => setTimeout(resolve, 5))
        if (signal.aborted) throw new BrowserHostTransportError('cancelled', 'Browser host request was cancelled')
        return { documentVersion: page.documentVersion - 1, focus: page.focus }
      }
      return { documentVersion: page.documentVersion, focus: page.focus }
    }
  }
  const hold = () => { gate.held = new Promise((resolve) => { gate.release = () => { gate.held = undefined; resolve() } }) }
  return { pages, controls, typed, captures, source, gate, hold, done }
}

