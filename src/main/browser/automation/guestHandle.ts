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
export type GuestNavigatedListener = (url: string) => void

export interface GuestKeyboardFocusScope {
  focus(): Promise<void>
  release(restore: boolean): Promise<void>
}

/** One encoded picture of a guest's own surface, already scaled to fit the caller's limits. */
export interface GuestCapturedImage {
  readonly mediaType: 'image/jpeg'
  readonly bytes: Uint8Array
  readonly width: number
  readonly height: number
}

/** The owning main process's native picture of a guest (`guestCapture.ts`); never the agent's debugger. */
export interface GuestCaptureHandle {
  /** The page as it is painted, without showing or focusing any window; `null` when the picture is empty. */
  captureHidden(limits: { maxWidth: number; maxHeight: number; quality: number }): Promise<GuestCapturedImage | null>
  getBackgroundThrottling(): boolean
  setBackgroundThrottling(allowed: boolean): void
  /**
   * Keeps the guest painted while its window hides the tab (the window's inactive-tab rule exempts a watched tab) or
   * hides itself (the window keeps compositing, still hidden). Resolves to the release, which puts both back.
   */
  holdResidency(): Promise<() => Promise<void>>
  /** The main frame started or committed another document, or its renderer went away: earlier pictures are stale. */
  onDocumentChanged(listener: () => void): () => void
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
  /** Trusted embedder routing only; never focuses or shows an OS window. */
  acquireKeyboardFocus(signal: AbortSignal): Promise<GuestKeyboardFocusScope>
  /** Native pictures for a watched tab; absent on guests that cannot be captured. */
  readonly capture?: GuestCaptureHandle
  /** Test/fixture inspection only. Production automation never uses this as a model API. */
  executeJavaScript?<T = unknown>(code: string): Promise<T>
}
