import type { ExecutionContext } from '../execution/types'
import type { BrowserAutomationTool, BrowserToolContext, BrowserToolOutput } from './automation'

/** Trusted host injection. Never deserialize an execution context from model arguments. */
export interface BrowserRuntimePort {
  capabilities?(context: ExecutionContext): import('./capabilities').BrowserBackendCapabilities | undefined
  /** The screenshot's picture; `note` is a line the model is told with it (a bot: where it was saved, and that its owner sees it). */
  readScreenshot?(context: BrowserToolContext, sessionId: string, artifactId: string): Promise<{ data: string; mimeType: 'image/png'; note?: string }>
  /** Where the screenshot's PNG is saved on this computer, for a model told its picture could not be delivered. */
  screenshotPath?(context: BrowserToolContext, sessionId: string, artifactId: string): string | undefined
  /** Readies the browser for the call (a thread agent at the window waits for a tab of its thread). It asks nobody. */
  requestAccess?(context: ExecutionContext, signal?: AbortSignal): Promise<'already-allowed'>
  resolveTarget(context: ExecutionContext): BrowserToolContext['target']
  /**
   * The target of a call a subagent makes on its parent's session (`browser_tabs` take or hand_back, or any call naming
   * a session lent to it): the session's own. Undefined for every other call. When defined, the call asks for no tab of
   * the caller's own (`requestAccess`) and needs no `resolveTarget`.
   */
  borrowedTarget?(context: ExecutionContext, name: BrowserAutomationTool, args: unknown): BrowserToolContext['target']
  dispatch(context: BrowserToolContext, name: BrowserAutomationTool, args: unknown): Promise<BrowserToolOutput>
}
