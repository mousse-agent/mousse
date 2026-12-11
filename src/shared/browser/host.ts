/**
 * Daemon browser host contract for root composition.
 * GUI methods are the public GUI allowlist: Resume agent for an in-app tab the agent handed to the person, and a
 * session's screenshot. The person takes an in-app tab over just by using it. A browser without a window is watched and taken over through its view
 * (`threadView.ts`). Attachment methods are main-only (GuiMmsController / trusted did-attach-webview),
 * never a renderer platform API.
 */

import type { ArtifactReference } from '../execution/types'
import type { BrowserLifecycle, BrowserSessionRecord } from './types'
import type { BrowserViewerHumanAction, BrowserViewerSnapshot } from './viewer'

export const BROWSER_VIEWER_CAPABILITY = 'browser.viewer.v1' as const

export const BROWSER_GUI_METHODS = [
  'browser.sessions.resume',
  'browser.artifacts.read'
] as const

export const BROWSER_ATTACHMENT_METHODS = [
  'browser.attachments.register',
  'browser.attachments.unregister',
  'browser.attachments.acknowledgeClosed',
  'browser.attachments.select',
  'browser.attachments.owner',
  'browser.attachments.botTab'
] as const

export type BrowserGuiMethod = (typeof BROWSER_GUI_METHODS)[number]
export type BrowserAttachmentMethod = (typeof BROWSER_ATTACHMENT_METHODS)[number]
export type BrowserHostMethod = BrowserGuiMethod | BrowserAttachmentMethod

export const MAX_BROWSER_ATTACHMENTS_PER_CONNECTION = 128
export const MAX_BROWSER_ATTACHMENTS_PER_PROFILE = 512
/** PNG transfer bound for `browser.artifacts.read` (under the 4 MiB frame). */
export const MAX_BROWSER_ARTIFACT_READ_BYTES = 1_500_000

export interface BrowserAttachmentRegisterParams {
  registrationId: string
  registrationEpoch: number
  /** Main-generated before dispatch so ambiguous responses retain close proof. */
  closureToken: string
  uiTabId: string
  threadId?: string
  /** Main read the tab's real session as this bot's own (`botTabs.ts`): it must be registered in that thread. */
  botHomeThreadId?: string
}

export interface BrowserAttachmentUnregisterParams {
  registrationId: string
  registrationEpoch: number
}

export interface BrowserAttachmentAcknowledgeClosedParams extends BrowserAttachmentUnregisterParams {
  closureToken: string
}

export interface BrowserAttachmentSelectParams {
  uiTabId: string
  threadId: string
}

/** The window moved an in-app tab to a thread (`threadId`), or kept it in every thread (none). */
export interface BrowserAttachmentOwnerParams {
  uiTabId: string
  threadId?: string
}

/**
 * What a bot's in-app tab shows and who has it, as its window says: `blank`, no page yet; `kept`, its owner took it back
 * from the bot (the bot's runs leave it alone until it is shared again).
 */
export interface BrowserAttachmentBotTabParams {
  uiTabId: string
  blank?: boolean
  kept?: boolean
}

export interface BrowserAttachmentRegisterResult {
  uiTabId: string
  registrationId: string
  registrationEpoch: number
  profileId: string
  profileEpoch: number
  /** Opaque one-use guest-close proof. Main-only; never expose to renderer/model/logs. */
  closureToken: string
  /** Private worker staging root. Main-only; never copy into viewer/model DTOs. */
  artifactRoot: string
}

export interface BrowserSessionPublicRecord {
  id: string
  profileId: string
  threadId?: string
  runId?: string
  workspaceId?: string
  persistent: boolean
  backend: BrowserSessionRecord['backend']
  browserVersion: string
  generation: number
  lifecycle: BrowserLifecycle
  createdAt: string
  updatedAt: string
}

export interface BrowserSelectedTarget {
  backend: 'electron-attached'
  uiTabId: string
}

export interface BrowserArtifactReadResult {
  artifact: ArtifactReference
  mediaType: string
  byteLength: number
  bytesBase64: string
}

export type { BrowserViewerHumanAction, BrowserViewerSnapshot }
