/**
 * The split between the conversation and the panel area on its right. The panel area keeps a width in
 * pixels and the conversation takes the rest. Each pane has a minimum width.
 */

/** The panel area's width before the user drags the divider. */
export const DEFAULT_MAIN_AREA_WIDTH = 440
/** Keep in sync with `--conversation-min-width` in app.css. */
export const MIN_CONVERSATION_WIDTH = 280
/** The narrowest panel area when the row can fit both panes' minimums. */
const MIN_MAIN_AREA_WIDTH = 160
/** The gutter right of the conversation pane (its margin, frameless-shell.css). */
const CONVERSATION_GUTTER = 8
/** The threads sidebar's widest share of the window (App.tsx). */
export const THREADS_SIDEBAR_MAX_SHARE = 0.4

/** The conversation plus the panel area (`width`), and the panel area's right edge. */
export type ConversationRow = { width: number; right: number }

/**
 * The conversation's narrowest width beside a panel: `floor`, or the threads sidebar's width when that is wider, so a
 * panel never squeezes the conversation thinner than the list beside it. Like the sidebar, it is capped at 40% of the
 * window, so a sidebar widened in a wider window still leaves a narrow one room. Keep in sync with
 * `--conversation-min-width` in app.css and `.bot-side-slide` in bots.css.
 */
export function conversationMinWidth(threadsSidebarWidth: number, viewportWidth: number, floor = MIN_CONVERSATION_WIDTH): number {
  const sidebar = Number.isFinite(threadsSidebarWidth) ? threadsSidebarWidth : 0
  const cap = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth * THREADS_SIDEBAR_MAX_SHARE : sidebar
  return Math.round(Math.max(floor, Math.min(sidebar, cap)))
}

/** A saved width, or null to use the default. Anything that is not a positive finite number is dropped. */
export function savedMainAreaWidth(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : null
}

export function mainAreaWidthBounds(row: Pick<ConversationRow, 'width'>, conversationMin = MIN_CONVERSATION_WIDTH): { min: number; max: number } {
  const max = Math.max(0, row.width - conversationMin)
  return { min: Math.min(MIN_MAIN_AREA_WIDTH, max), max }
}

/** The panel area's width while the divider is dragged to `clientX`: from the pointer to the row's right edge. */
export function mainAreaWidthAtPointer(clientX: number, row: ConversationRow, conversationMin = MIN_CONVERSATION_WIDTH): number {
  const { min, max } = mainAreaWidthBounds(row, conversationMin)
  return Math.round(Math.min(max, Math.max(min, row.right - clientX)))
}

/**
 * The panel area's CSS width and minimum. A saved width wider than the window cannot overflow it: the
 * conversation keeps its minimum (`--conversation-min-width`, app.css) and the panel area shrinks (flex).
 * If space is tight, the minimum also shrinks. `100%` is the workspace, which includes the threads
 * sidebar and dividers (`besideWidth` pixels) and the conversation's gutter.
 */
export function mainAreaStyle(width: number | null, besideWidth: number): { width: string; minWidth: string } {
  const beside = Math.max(0, Math.round(besideWidth))
  return {
    width: `${width ?? DEFAULT_MAIN_AREA_WIDTH}px`,
    minWidth: `min(${MIN_MAIN_AREA_WIDTH}px, max(0px, 100% - ${beside + CONVERSATION_GUTTER}px - var(--conversation-min-width, ${MIN_CONVERSATION_WIDTH}px)))`
  }
}
