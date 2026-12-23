import { outdatedComputerName } from '../../../shared/bridge/computerErrors'
import type { ReviewScope } from '../../../shared/review'
import { parseQualifiedId } from '../../../shared/threadRef'
import type { TurnFileRead, TurnFileResult } from '../../../shared/turnFiles'
import { useComputersStore } from '../../lib/computers'
import { openSettingsSection } from '../../lib/settingsNavigation'
import { openSurface } from '../../lib/surfaces'
import { useAppStore } from '../../stores/appStore'
import { useChangesStore } from '../../stores/changesStore'
import { openFileInPanel } from '../../utils/chatLinks'
import { pathInside, pathPlatform } from '../../utils/filesBrowse'
import { showToast } from '../ui/Toast'
import { readWorkspaceAvailability } from '../review/reviewData'
import { listedFile } from './changesModel'
import { handOverTurnFile } from './turnFileHandoff'
import { readScopeList } from './scopeList'

/** Where a click on a file in a turn's changed-files summary takes it. */
export type TurnFileOpen =
  | { kind: 'changes' }
  | { kind: 'diff'; path: string }
  | { kind: 'file'; path: string }
  | { kind: 'missing'; path: string }
  /**
   * A file of a thread on another computer, outside the thread's folder, with no change for Git to show: the Files tab
   * reads only inside the folder there, so its content is read through `review.turnFile` and shown here, read-only.
   */
  | { kind: 'content'; path: string }
  /** The thread's computer runs a Mousse from before files could be looked up from here. */
  | { kind: 'outdated'; computer: string }

/** What looking the file up said: where it stands, that its computer is too old to say, or null when it could not. */
export type TurnFileLookup = TurnFileResult | { outdated: string } | null

/**
 * The rule, in order:
 * 1. the Changes tab, when its list (the turn's, or Uncommitted for a thread without its own worktree) has the file;
 * 2. a read-only diff against the last commit of the file's own repository, when Git has a change to show there;
 * 3. the file in the Files tab, when it is there but in no repository, ignored, or unchanged; for a thread on another
 *    computer only when it is inside the thread's folder (`inFolder`), else its content, read-only, in the Documents tab;
 * 4. one line saying it is gone, when nothing is at its path.
 * `located` is null when the file could not be looked up (an older Mousse service, a computer that is offline, a path
 * the thread's calls do not name): the Changes tab opens, as it always did. A thread's computer that is too old to look
 * it up is named, so it can be updated.
 */
export function turnFileOpen(input: { listed: boolean; located: TurnFileLookup; remote?: boolean; inFolder?: boolean }): TurnFileOpen {
  const { listed, located } = input
  if (listed || !located) return { kind: 'changes' }
  if ('outdated' in located) return { kind: 'outdated', computer: located.outdated }
  if (located.kind === 'missing') return { kind: 'missing', path: located.path }
  if (located.kind === 'diff') return { kind: 'diff', path: located.path }
  if (input.remote && !input.inFolder) return { kind: 'content', path: located.path }
  return { kind: 'file', path: located.path }
}

/** The file looked up where the thread runs; a computer too old for it is named instead of failing quietly. */
async function lookUp(threadId: string, file: string, read?: Exclude<TurnFileRead, 'exists'>): Promise<TurnFileLookup> {
  try {
    return await window.mousse.review.turnFile({ threadId, path: file, ...(read ? { read } : {}) })
  } catch (error) {
    const computer = outdatedComputerName(error)
    return computer ? { outdated: computer } : null
  }
}

/** The computer that runs `threadId`, as a person knows it; undefined for a thread of this computer. */
function computerOf(threadId: string): string | undefined {
  const node = useAppStore.getState().threads.find((thread) => thread.id === threadId)?.node ?? parseQualifiedId(threadId)?.node
  if (!node) return undefined
  return useComputersStore.getState().byNode[node]?.name ?? 'the computer that runs the thread'
}

function fileName(path: string): string {
  return path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path
}

/** The Changes tab on the turn (or the thread, or Uncommitted for a thread without its own worktree), at `file`. */
function openInChanges(threadId: string, turnId: string | undefined, own: boolean, file: string): void {
  const store = useChangesStore.getState()
  if (!own) store.openUncommitted(threadId, file)
  else if (turnId) store.openTurn(threadId, turnId, file)
  else store.openThread(threadId, file)
  openSurface('git')
}

/**
 * Opens a file from a turn's changed-files summary where it can be seen (see `turnFileOpen`). `file` is the path as the
 * agent wrote it: absolute, or relative to the thread's folder. `threadId` is the open thread, whose panel shows it;
 * `writer` is the thread whose agent wrote it, when that is a side chat of it. Only the writer can look the file up.
 */
export async function openTurnFile(threadId: string, turnId: string | undefined, file: string, writer = threadId): Promise<void> {
  const own = (await readWorkspaceAvailability(threadId)) === 'own'
  const scope: ReviewScope = !own ? { kind: 'worktree' } : turnId ? { kind: 'turn', turnId } : { kind: 'thread' }
  const [list, located] = await Promise.all([readScopeList({ threadId }, scope).catch(() => null), lookUp(writer, file)])
  const computer = computerOf(threadId)
  // File names compare as the thread's computer compares them, which for another computer its paths tell.
  const platform = pathPlatform(list?.result.root || file, useAppStore.getState().appInfo?.platform ?? '', computer !== undefined)
  const listed = list !== null && !list.result.unavailable && listedFile(list.result, file, platform) !== null
  const inFolder = list !== null && located !== null && 'path' in located && pathInside(located.path, list.result.root) !== null
  const target = turnFileOpen({ listed, located, remote: computer !== undefined, inFolder })
  // The person may have moved to another thread while the lists were read; the file opens in its own thread only.
  if (useAppStore.getState().activeThreadId !== threadId) return
  switch (target.kind) {
    case 'changes':
      openInChanges(threadId, turnId, own, file)
      return
    case 'diff':
      if (located && 'kind' in located && located.kind === 'diff') handOverTurnFile(writer, target.path, located)
      useAppStore.getState().openTurnFileDiff(writer, target.path, fileName(target.path))
      return
    case 'content':
      await openContent(threadId, writer, target.path)
      return
    case 'file':
      openFileInPanel({ path: target.path, threadId })
      return
    case 'missing':
      showToast({ key: 'turn-file-missing', message: `${fileName(target.path)} no longer exists`, detail: target.path })
      return
    case 'outdated':
      outdated(target.computer)
  }
}

function outdated(computer: string): void {
  showToast({
    key: 'turn-file-outdated',
    message: `Update Mousse on ${computer} to open this file`,
    action: { label: `Update ${computer}…`, run: () => openSettingsSection('connections') }
  })
}

/**
 * A file of another computer outside its thread's folder: its content is read there (`read: 'file'`) and shown in the
 * Documents tab. A computer too old to send it is named; a read that failed opens the tab, which says so and retries.
 */
async function openContent(threadId: string, writer: string, path: string): Promise<void> {
  const found = await lookUp(writer, path, 'file')
  if (useAppStore.getState().activeThreadId !== threadId) return
  if (found && 'outdated' in found) return outdated(found.outdated)
  if (found?.kind === 'missing') {
    showToast({ key: 'turn-file-missing', message: `${fileName(path)} no longer exists`, detail: path })
    return
  }
  if (found) handOverTurnFile(writer, path, found)
  useAppStore.getState().openTurnFileDiff(writer, path, fileName(path))
}
