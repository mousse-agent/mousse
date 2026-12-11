import type { UserInputKind } from './tabActivity'

export interface GuestSessionHandle {
  matchesPartition(expected: string): boolean
}

export interface GuestDebuggerHandle {
  attach(protocolVersion?: string): void
  detach(): void
  isAttached(): boolean
  sendCommand(method: string, commandParams?: Record<string, unknown>, sessionId?: string): Promise<unknown>
  on(event: 'message', listener: (event: unknown, method: string, params: unknown, sessionId: string) => void): void
  on(event: 'detach', listener: (event: unknown, reason: string) => void): void
  off(event: 'message', listener: (event: unknown, method: string, params: unknown, sessionId: string) => void): void
  off(event: 'detach', listener: (event: unknown, reason: string) => void): void
}

export type GuestDestroyedListener = () => void
/** `inPage`: a same-document navigation (a hash or history change); the document and its elements stay. */
export type GuestNavigatedListener = (url: string, inPage?: boolean) => void

export interface GuestKeyboardFocusScope {
  focus(): Promise<void>
  release(restore: boolean): Promise<void>
}

/**
 * Main-process-only handle. Never serialized into shared DTOs.
 * Tests inject fakes; production wraps Electron WebContents.
 */
export interface GuestWebContentsHandle {
  readonly nativeId: number
  isDestroyed(): boolean
  getURL(): string
  getTitle(): string
  hostWebContents(): GuestWebContentsHandle | null
  readonly session: GuestSessionHandle
  readonly debugger: GuestDebuggerHandle
  onDestroyed(listener: GuestDestroyedListener): () => void
  onNavigated(listener: GuestNavigatedListener): () => void
  /** The person's click, wheel or key in the page (the agent's debugger input raises these too). */
  onUserInput?(listener: (kind: UserInputKind) => void): () => void
  /** A main-frame navigation no page started: the address bar, back, forward or reload (or the agent's debugger). */
  onUserNavigation?(listener: () => void): () => void
  /** Whether the window around the tab is on screen (not minimized, not hidden): Chromium paints the tab only then. */
  windowVisible?(): boolean
  /**
   * Reloads the page from the main process. Never through the debugger: for a page embedded in the window, the
   * debugger's `Page.reload` reloads the window around it, and every tab with it.
   */
  reload?(): void
  /**
   * Keeps the page running and painting at full rate while it is out of sight (background throttling off) until the
   * returned release is called. Holds are counted per page: throttling comes back once the last one is released.
   */
  holdBackgroundPainting?(): () => void
  /** Asks the page for a new frame now (before a screenshot of a page out of sight). */
  invalidate?(): void
  /** Trusted embedder routing only; never focuses or shows an OS window. */
  acquireKeyboardFocus(signal: AbortSignal): Promise<GuestKeyboardFocusScope>
  /** Test/fixture inspection only. Production automation never uses this as a model API. */
  executeJavaScript?<T = unknown>(code: string): Promise<T>
}
