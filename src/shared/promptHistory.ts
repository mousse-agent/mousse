import type { ThreadAction } from './threadActions'

/** `actions.list` with this `view` answers {@link PromptHistory} instead of the whole history. */
export const PROMPT_HISTORY_VIEW = 'prompts'

/** The turn Undo takes back now, with the files it changed: Undo shows them before it puts them back. */
export interface UndoTarget {
  actionId: string
  turnId: string
  messageId: string
  journalGeneration: number
  /** At most {@link UNDO_FILES_SHOWN}; `moreFiles` counts the rest. Empty when the turn changed no file. */
  files: Array<{ path: string; change: 'added' | 'changed' | 'deleted' }>
  moreFiles?: number
}

const UNDO_FILES_SHOWN = 200

/** The files of an {@link UndoTarget}, from the changes its action recorded. */
export function undoFilesOf(changedPaths: ThreadAction['changedPaths']): Pick<UndoTarget, 'files' | 'moreFiles'> {
  const files = changedPaths.slice(0, UNDO_FILES_SHOWN).map(({ path, beforeHash, afterHash }) => ({ path, change: !beforeHash ? 'added' as const : !afterHash ? 'deleted' as const : 'changed' as const }))
  return { files, ...(changedPaths.length > files.length ? { moreFiles: changedPaths.length - files.length } : {}) }
}

/**
 * What a thread's prompts show: the Undo and Redo targets, which prompts can be edited and each edited prompt's
 * versions. A window keeps this for an idle thread instead of the whole history (every action and receipt), and reads
 * it again only when the history changes (`actions.updated`), a turn ends or the transcript changes.
 */
export interface PromptHistory {
  view: typeof PROMPT_HISTORY_VIEW
  journalGeneration: number
  activeBranchId?: string
  undoTarget?: UndoTarget
  redoTarget?: { actionId: string; turnId: string; journalGeneration: number }
  undoUnavailableReason?: string
  /** The versions of each edited prompt the conversation shows (`turnId`), oldest first; `current` is the shown one. */
  promptVersions?: Array<{ turnId: string; versions: string[]; current: number }>
  /** The turns on the active conversation branch whose prompt can be edited ({@link editablePromptAction}). */
  editableTurnIds: string[]
}

/** The whole history, as much of it as a {@link PromptHistory} is made from. */
export interface PromptHistorySource {
  actions: ThreadAction[]
  journalGeneration: number
  activeBranchId?: string
  undoTarget?: PromptHistory['undoTarget']
  redoTarget?: PromptHistory['redoTarget']
  undoUnavailableReason?: string
  promptVersions?: PromptHistory['promptVersions']
  /**
   * Set when no prompt of the thread can be edited: an edit needs the thread's Git worktree, which a thread whose folder
   * has no Git of its own (or that has no project) does not have; its files are recorded in a hidden snapshot store.
   */
  editsUnavailable?: true
}

/**
 * The action that lets the prompt of turn `turnId` be edited: the turn finished on the active conversation branch and
 * recorded the files and conversation before it began. A fork's copies of its source name no turn.
 */
export function editablePromptAction(actions: readonly ThreadAction[], activeBranchId: string | undefined, turnId: string | undefined): ThreadAction | undefined {
  if (!turnId) return undefined
  const branchId = activeBranchId ?? 'main'
  const action = actions.find((item) => item.turnId === turnId && item.conversationBranchId === branchId)
  return action && editable(action) ? action : undefined
}

function editable(action: ThreadAction): boolean {
  return action.scope !== 'conversation' && action.state !== 'running' && action.conversationStartBoundary !== undefined
}

/** The prompts' part of a whole history. A history from a service that does not answer the view is summarized here. */
export function promptHistoryOf(history: PromptHistorySource): PromptHistory {
  const branchId = history.activeBranchId ?? 'main'
  // The first action of a turn on the branch decides, as `editablePromptAction` finds it.
  const seen = new Set<string>()
  const editableTurnIds: string[] = []
  for (const action of history.editsUnavailable ? [] : history.actions ?? []) {
    if (action.conversationBranchId !== branchId || seen.has(action.turnId)) continue
    seen.add(action.turnId)
    if (editable(action)) editableTurnIds.push(action.turnId)
  }
  return {
    view: PROMPT_HISTORY_VIEW,
    journalGeneration: history.journalGeneration,
    ...(history.activeBranchId !== undefined ? { activeBranchId: history.activeBranchId } : {}),
    ...(history.undoTarget ? { undoTarget: history.undoTarget } : {}),
    ...(history.redoTarget ? { redoTarget: history.redoTarget } : {}),
    ...(history.undoUnavailableReason !== undefined ? { undoUnavailableReason: history.undoUnavailableReason } : {}),
    ...(history.promptVersions?.length ? { promptVersions: history.promptVersions } : {}),
    editableTurnIds
  }
}

/** True when `value` is already the prompts' view rather than a whole history. */
export function isPromptHistory(value: unknown): value is PromptHistory {
  return Boolean(value) && typeof value === 'object' && (value as { view?: unknown }).view === PROMPT_HISTORY_VIEW
    && Array.isArray((value as { editableTurnIds?: unknown }).editableTurnIds)
}
