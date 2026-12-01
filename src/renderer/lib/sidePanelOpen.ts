import { useAppStore } from '../stores/appStore'
import { getOpenBotThreadsInSidePanel, getOpenSubagentsInSidePanel } from './sidePanelSettings'

/** Minimum available horizontal space (px) to comfortably show two panes side by side. */
export const SIDE_PANEL_MIN_ROW_WIDTH = 540
/** Viewport width at or below which `.chat-workspace` stacks vertically (styles/chats.css). */
export const BOT_CHAT_STACK_BREAKPOINT = 850
/** Width of the left navigation rail (px) used when the DOM container has not laid out. */
const NAV_RAIL_WIDTH = 48

export interface ClickModifiers {
  metaKey?: boolean
  ctrlKey?: boolean
  shiftKey?: boolean
  altKey?: boolean
  button?: number
}

/** Modifier-click (Ctrl/Cmd/Shift/Alt) or middle-click bypasses the side panel and opens in the main view. */
export function wantsMainView(event?: ClickModifiers | null): boolean {
  if (!event) return false
  return Boolean(event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button === 1)
}

export interface SidePanelFitMetrics {
  viewportWidth?: number
  rowWidth?: number
}

/**
 * Whether the window has enough room to show the conversation and a thread side panel side by side.
 * In environments without layout (such as jsdom with zero-sized rects and viewport), returns true unless
 * explicit narrow metrics are supplied.
 */
export function canFitSidePanel(kind: 'bot' | 'thread', metrics?: SidePanelFitMetrics): boolean {
  const viewportWidth = metrics?.viewportWidth ?? (typeof window !== 'undefined' ? window.innerWidth : 0)
  if (kind === 'bot' && viewportWidth > 0 && viewportWidth <= BOT_CHAT_STACK_BREAKPOINT) return false

  let rowWidth = metrics?.rowWidth
  if (rowWidth === undefined && typeof document !== 'undefined') {
    if (kind === 'bot') {
      const workspace = document.querySelector<HTMLElement>('.chat-workspace')
      const measured = workspace?.getBoundingClientRect().width ?? 0
      if (measured > 0) rowWidth = measured
    } else {
      const workspace = document.querySelector<HTMLElement>('.app-workspace')
      const measured = workspace?.getBoundingClientRect().width ?? 0
      if (measured > 0) {
        const state = useAppStore.getState()
        const sidebarWidth = state.threadsSidebarOpen && !state.scheduledOpen ? state.threadsSidebarWidth : 0
        rowWidth = Math.max(0, measured - sidebarWidth)
      }
    }
  }
  if (rowWidth === undefined && viewportWidth > 0) {
    const state = useAppStore.getState()
    const sidebarWidth = state.threadsSidebarOpen && !state.scheduledOpen ? state.threadsSidebarWidth : 0
    rowWidth = Math.max(0, viewportWidth - NAV_RAIL_WIDTH - sidebarWidth)
  }
  if (rowWidth !== undefined && rowWidth > 0 && rowWidth < SIDE_PANEL_MIN_ROW_WIDTH) return false
  return true
}

/** Whether opening a thread from a bot chat should use the bot's side panel rather than replacing the chat. */
export function shouldOpenBotThreadInSidePanel(event?: ClickModifiers | null, metrics?: SidePanelFitMetrics): boolean {
  return getOpenBotThreadsInSidePanel() && !wantsMainView(event) && canFitSidePanel('bot', metrics)
}

/** Whether opening a subagent from an agent thread should use the right-hand side panel rather than switching threads. */
export function shouldOpenSubagentInSidePanel(event?: ClickModifiers | null, metrics?: SidePanelFitMetrics): boolean {
  return getOpenSubagentsInSidePanel() && !wantsMainView(event) && canFitSidePanel('thread', metrics)
}
