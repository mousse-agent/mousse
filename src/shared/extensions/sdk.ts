/**
 * The Panel SDK contract: what an extension's side-panel guest sees as `window.mousseExtension`. The guest preload
 * (`src/preload/extensionPanelGuest.ts`) exposes exactly this, frozen, and nothing else (no `window.mousse`, no Node,
 * no raw IPC). The published `@mousse/extension-sdk` package re-exports these types.
 *
 * Browser-safe: types and constants only.
 */
import type { ExtensionMediaAssetRef, ExtensionPanelOwnerKind, ExtensionPanelScope } from './types'

/** The global the guest preload defines. */
export const MOUSSE_EXTENSION_GLOBAL = 'mousseExtension'

/** Version of this contract; the guest can feature-check against it. */
export const MOUSSE_EXTENSION_SDK_VERSION = 1

/** The host's current look, so a panel can match it. Colors are CSS color strings. */
export interface MousseExtensionAppearance {
  colorScheme: 'light' | 'dark'
  accent: string
  /** Mousse's CSS custom properties (`--bg-primary`, `--text-primary`, …) and their values. */
  tokens: Record<string, string>
  fontFamily: string
  fontSize: number
  reducedMotion: boolean
}

/** Who this mounted view belongs to. */
export interface MousseExtensionSessionInfo {
  extensionId: string
  panelId: string
  /** Opaque; the same key the extension's MCP server receives in `_meta["mousse/session"]`. */
  sessionKey: string
  scope: ExtensionPanelScope
  ownerKind: ExtensionPanelOwnerKind
  ownerId: string
  /** The last summon payload, when an agent opened the panel with one. */
  initialPayload?: unknown
}

/** A file the user chose with `media.pickFiles`. */
export type MousseExtensionMediaPickResult = ExtensionMediaAssetRef

export interface MousseExtensionMediaPickOptions {
  /** MIME types or extensions, e.g. `['video/*', '.srt']`. */
  accept?: string[]
  multiple?: boolean
}

/** A live event pushed by the extension's MCP server for this session. */
export interface MousseExtensionPanelEventMessage {
  seq: number
  event: string
  payload?: unknown
}

/** Returned by every subscription; call `dispose()` to stop listening. */
export interface MousseExtensionEventSubscription {
  dispose(): void
}

/** The result of a tool call made from the panel. */
export interface MousseExtensionToolResult {
  isError: boolean
  /** MCP `content` blocks as the server returned them. */
  content: unknown[]
  structuredContent?: unknown
}

/** `window.mousseExtension`. */
export interface MousseExtensionPanelApi {
  readonly sdkVersion: number
  readonly session: MousseExtensionSessionInfo

  readonly appearance: {
    get(): MousseExtensionAppearance
    onChange(listener: (appearance: MousseExtensionAppearance) => void): MousseExtensionEventSubscription
  }

  readonly icons: {
    /** A Mousse icon as an SVG string, for names Mousse ships. */
    svg(name: string, options?: { size?: number }): string | undefined
  }

  /** Small per-session view state the panel keeps across remounts (bounded by MMS). */
  readonly state: {
    getState<T = unknown>(): Promise<T | undefined>
    setState(value: unknown): Promise<void>
  }

  /** Live events and canonical snapshots from the extension's MCP server, for this session only. */
  readonly events: {
    onEvent(listener: (event: MousseExtensionPanelEventMessage) => void): MousseExtensionEventSubscription
    /** Called with the latest snapshot on subscribe (when there is one) and after each new one. */
    onSnapshot(listener: (snapshot: unknown, seq: number) => void): MousseExtensionEventSubscription
  }

  /**
   * Calls one of this extension's own MCP tools under the owner's authority (the same checks as an agent's call).
   * Mutating tools need a recent user gesture.
   */
  invokeTool(serverId: string, toolName: string, args?: Record<string, unknown>): Promise<MousseExtensionToolResult>

  readonly media: {
    /** A streamable URL for an asset this session holds. */
    resolveUrl(assetId: string): Promise<string | undefined>
    /** Opens the native file dialog (needs a user gesture and the `sidePanel:media` permission). Empty when cancelled. */
    pickFiles(options?: MousseExtensionMediaPickOptions): Promise<MousseExtensionMediaPickResult[]>
  }

  readonly conversation: {
    /** Offers text for the owner's composer; the user decides whether to send it. */
    requestConversationInput(text: string): Promise<{ accepted: boolean }>
  }
}

declare global {
  interface Window {
    readonly mousseExtension?: MousseExtensionPanelApi
  }
}
