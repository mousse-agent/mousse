import { create } from 'zustand'
import type { BotBrowserScope } from './botNativeBrowser'
import type { WatchedBrowserFullScreen } from '../components/browser/WatchedBrowserPane'

/**
 * Where the one Browser panel shows. The panel itself stays mounted in the workspace (`BrowserPanelDock`): moving an
 * Electron `<webview>` to another parent reloads its page, so a place that shows the browser (the Projects panel's
 * Browser tab, a bot's side panel) only claims the dock with an element, and the panel is laid over that element.
 * Each claim has its own token: a slot that unmounts after another claimed only releases its own claim.
 */
export interface BrowserDockClaim {
  token: number
  element: HTMLElement
  /** A bot's own browser: only its home thread's tabs show. Null: the thread on screen's. */
  botBrowser: BotBrowserScope | null
  fullScreen?: WatchedBrowserFullScreen
}

export const useBrowserDock = create<{ claim: BrowserDockClaim | null }>(() => ({ claim: null }))

let nextToken = 1

export function claimBrowserDock(claim: Omit<BrowserDockClaim, 'token'>): number {
  const token = nextToken++
  useBrowserDock.setState({ claim: { ...claim, token } })
  return token
}

/** Clears the claim only while it is still this token's. */
export function releaseBrowserDock(token: number): void {
  if (useBrowserDock.getState().claim?.token === token) useBrowserDock.setState({ claim: null })
}
