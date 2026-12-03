import type { CommandContext, OverlayScope } from '../../shared/commands'
import { isRunningSubagent } from '../../shared/subagents'
import { hasStoppableWork } from '../../shared/backgroundWork'
import { isTurnStoppable } from '../../shared/types'
import { selectSubagents } from '../hooks/useSubagents'
import type { useAppStore } from '../stores/appStore'

type AppSnapshot = ReturnType<typeof useAppStore.getState>

/** The part of the store the command rules read. */
export type CommandStateSlice = Pick<AppSnapshot, 'activeThreadId' | 'turnStates' | 'subagentsByParent' | 'mainAreaOpen' | 'sidebarMode' | 'appInfo'> &
  Partial<Pick<AppSnapshot, 'backgroundWorkByThread'>>

/** Elements that take typed text. Monaco and xterm both focus a textarea, so this covers them too. */
export const TEXT_FIELD_SELECTOR = 'input, textarea, [contenteditable="true"]'

/** The open thread's composer. */
export const COMPOSER_SELECTOR = '.chat-input-area .composer-input'

/** What a `Node`-like target must answer: monaco and xterm both focus a textarea, so `closest` finds them. */
export interface ClosestTarget {
  closest(selector: string): unknown
}

export interface OverlayState {
  /** Whether a Modal dialog is open. A dialog always sits above the other overlays. */
  modalOpen: boolean
  /** Open overlays, last opened on top. */
  stack: readonly OverlayScope[]
  /** A scope to leave out, such as the palette when it runs a command of its own. */
  ignore?: OverlayScope
}

/**
 * The one place a `CommandContext` is built. Pure: it reads only what it is given. `target` is the
 * focused element of a key press, or null for a run that did not come from the keyboard.
 */
export function commandContextFromDom(
  target: ClosestTarget | null,
  state: CommandStateSlice,
  overlays: OverlayState
): CommandContext {
  const stack = overlays.ignore ? overlays.stack.filter((scope) => scope !== overlays.ignore) : overlays.stack
  const turn = state.activeThreadId ? state.turnStates[state.activeThreadId] : undefined
  return {
    platform: state.appInfo?.platform ?? '',
    inTextInput: Boolean(target?.closest(TEXT_FIELD_SELECTOR)),
    inTerminal: Boolean(target?.closest('.xterm')),
    overlay: overlays.modalOpen ? 'modal' : (stack[stack.length - 1] ?? null),
    threadOpen: state.activeThreadId !== null,
    // A thread waiting for its subagents or its background work (monitors, commands, holds, the provider's own) can be
    // stopped too: Stop then stops them. Its scheduled jobs alone are not: they outlive its Stop.
    runActive: isTurnStoppable(turn) || selectSubagents(state, state.activeThreadId).some(isRunningSubagent) ||
      Boolean(state.activeThreadId && hasStoppableWork(state.backgroundWorkByThread?.[state.activeThreadId])),
    mainAreaOpen: state.mainAreaOpen,
    projectsMode: state.sidebarMode === 'projects',
    inFilesPanel: Boolean(target?.closest('.files-panel')),
    inComposer: Boolean(target?.closest(COMPOSER_SELECTOR))
  }
}
