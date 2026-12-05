import { normalizeToolName } from './agentActivity'
import type { ReviewFileResult, ReviewFileSide } from './review'
import type { ChatMessage } from './types'

/**
 * A file a thread's agent wrote, as the changed-files summary under a turn lists it, located on this computer
 * (`review.turnFile`). The daemon answers only for paths the thread's own Edit and Write calls name.
 *
 * - `missing`: nothing is at the path any more.
 * - `plain`: the file is there, but Git has no change to show for it: it is in no repository, Git ignores it, it
 *   matches the repository's last commit, or Git could not read it. Asked with `read: 'file'`, `file` is what it holds
 *   now, as the review reads a file (bounded; binary or too large said instead; null when it is not a file).
 * - `diff`: the file is in a Git repository (its own, which need not be the thread's) and differs from that
 *   repository's last commit. `version` holds both sides, as `review.file` returns them.
 */
export type TurnFileResult =
  | { kind: 'missing'; path: string }
  | { kind: 'plain'; path: string; file?: ReviewFileSide }
  | { kind: 'diff'; path: string; version: ReviewFileResult }

/** Only whether something is at the path: the answer to `read: 'exists'`. Git is not asked. */
export interface TurnFilePresence {
  kind: 'missing' | 'present'
  path: string
}

/**
 * How much `review.turnFile` returns. Without it, where the file stands and a `diff`'s two sides. `exists`: only
 * whether the file is still there, without Git, so another computer can tell that a file is gone cheaply. `file`: as
 * without it, and a `plain` file's content, so a file outside the thread's folder on another computer can be read
 * from here (the Files tab there reads only inside the folder). An owner older than these refuses the key.
 */
export type TurnFileRead = 'exists' | 'file'
export const TURN_FILE_READS: readonly TurnFileRead[] = ['exists', 'file']

export interface TurnFileParams<R extends TurnFileRead | undefined = TurnFileRead | undefined> {
  threadId: string
  /** The path as the agent wrote it: absolute, or relative to the thread's folder. */
  path: string
  read?: R
}

/** What `review.turnFile` answers for `read`. */
export type TurnFileReply<R extends TurnFileRead | undefined> = R extends 'exists' ? TurnFilePresence : TurnFileResult

const WRITING_TOOLS = new Set(['edit', 'multiedit', 'notebookedit', 'write', 'writefile', 'declarefiles'])

function filePathOf(input: Record<string, unknown> | undefined): string | undefined {
  const raw = input?.file_path ?? input?.path ?? input?.filePath ?? input?.file
  return typeof raw === 'string' && raw.length > 0 ? raw : undefined
}

/**
 * The paths a thread's Edit and Write calls wrote, as they were written (absolute, or relative to the thread's
 * folder). A typed file change lists every file it touched, without those whose change failed; an untyped call names
 * its file in its input, or on a "File:" line of its details.
 */
export function writtenFilePaths(messages: readonly ChatMessage[]): string[] {
  const paths = new Set<string>()
  for (const message of messages) {
    const activity = message.activity
    if (activity?.kind === 'file_change') {
      for (const change of activity.changes) if (change.path && !change.error) paths.add(change.path)
      continue
    }
    const call = message.toolCall
    if (!call) continue
    const name = normalizeToolName(call.toolName ?? activity?.toolName, message.kind).toLowerCase().replace(/[^a-z]/g, '')
    if (!WRITING_TOOLS.has(name)) continue
    const path = filePathOf(call.input) ?? call.details.find((line) => line.startsWith('File:'))?.slice('File:'.length).trim()
    if (path) paths.add(path)
  }
  return [...paths]
}
