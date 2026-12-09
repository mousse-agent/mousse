import { readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import type { SessionEntry } from '@earendil-works/pi-coding-agent'

/**
 * What a compaction puts back after its checkpoint (`compaction.ts`), so the thread keeps its working state: the
 * thread's task list, what still runs (background commands, servers, subagents), and the files it used last.
 *
 * - **Files:** the five files most recently read, edited or written by Pi's file tools, newest first, each with its
 *   current content when it fits (at most 5K tokens a file, at most 8% of the window and 25K tokens together);
 *   otherwise its path, to read again. Only files inside the thread's folder are read; elsewhere, or on a bot's turn,
 *   only paths are given.
 * - **Tasks and running work:** Mousse's `task_list`, `running_list` and `list_subagents`, called for the live turn.
 *   Between turns there is no live turn and they are left out; the next turn's "Running now" note says what runs.
 *
 * Project instructions need nothing: they are part of the system prompt, which a compaction keeps.
 */

const FILE_TOOLS: Record<string, 'read' | 'edited'> = { read: 'read', edit: 'edited', write: 'edited' }
export const RESTORED_FILES = 5
const FILE_TOKENS = 5_000
const MOUSSE_TOOL_TOKENS = 1_500

/** The files restored together: 8% of the window, at most 25K tokens. */
export function restoredFileTokens(window: number): number {
  return Math.min(25_000, Math.floor(window * 0.08))
}

export interface RecentFile {
  /** As the tool was given it. */
  path: string
  /** Resolved against the thread's folder. */
  absolute: string
  use: 'read' | 'edited'
}

/** The files Pi's file tools used last on the branch (calls that failed left out), newest first, each once. */
export function recentFiles(branch: readonly SessionEntry[], cwd: string, limit = RESTORED_FILES): RecentFile[] {
  const failed = new Set<string>()
  const files: RecentFile[] = []
  const seen = new Set<string>()
  for (let index = branch.length - 1; index >= 0 && files.length < limit; index -= 1) {
    const entry = branch[index]
    if (entry.type !== 'message') continue
    const message = entry.message
    if (message.role === 'toolResult') {
      if (message.isError) failed.add(message.toolCallId)
      continue
    }
    if (message.role !== 'assistant') continue
    for (let block = message.content.length - 1; block >= 0 && files.length < limit; block -= 1) {
      const part = message.content[block]
      if (part.type !== 'toolCall' || !(part.name in FILE_TOOLS) || failed.has(part.id)) continue
      const path = (part.arguments as { path?: unknown } | undefined)?.path
      if (typeof path !== 'string' || !path.trim()) continue
      const absolute = resolve(cwd, path.replace(/^@/, ''))
      if (seen.has(absolute)) continue
      seen.add(absolute)
      files.push({ path, absolute, use: FILE_TOOLS[part.name] })
    }
  }
  return files
}

/** Whether `path` is inside `folder` once links are followed. */
function inside(folder: string, path: string): boolean {
  try {
    const rel = relative(realpathSync(folder), realpathSync(path))
    return rel !== '' && !rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel)
  } catch {
    return false
  }
}

export interface RehydrationSources {
  cwd: string
  /** Files may be read (not on a bot's turn). */
  readFiles: boolean
  /** A Mousse tool's text for the live turn, or undefined when there is none or it failed. */
  mousseTool?(name: string): Promise<string | undefined>
}

function cut(text: string, maxTokens: number): string {
  const max = maxTokens * 4
  return text.length <= max ? text : `${text.slice(0, max)}\n[… cut to fit; call the tool again for the rest …]`
}

/** The section that follows the checkpoint, or '' when there is nothing to restore. */
export async function rehydrationSection(branch: readonly SessionEntry[], window: number, sources: RehydrationSources): Promise<string> {
  const parts: string[] = []
  if (sources.mousseTool) {
    const [tasks, running, subagents] = await Promise.all(['task_list', 'running_list', 'list_subagents'].map((name) => sources.mousseTool!(name).catch(() => undefined)))
    if (tasks?.trim() && tasks.trim() !== '[]') parts.push(`### The thread's tasks (task_list)\n${cut(tasks.trim(), MOUSSE_TOOL_TOKENS)}`)
    if (running?.trim()) parts.push(`### Running now (running_list)\n${cut(running.trim(), MOUSSE_TOOL_TOKENS)}`)
    if (subagents?.trim() && subagents.trim() !== '[]') parts.push(`### Your subagents, one row each (thread_list with scope "family" lists them with the rest of your family)\n${cut(subagents.trim(), MOUSSE_TOOL_TOKENS)}`)
  }

  const files = recentFiles(branch, sources.cwd)
  if (files.length) {
    let budget = restoredFileTokens(window)
    const restored: string[] = []
    const named: string[] = []
    for (const file of files) {
      const content = sources.readFiles && budget > 0 && inside(sources.cwd, file.absolute) ? readSmall(file.absolute, Math.min(FILE_TOKENS, budget)) : undefined
      if (content === undefined) {
        named.push(`- ${file.path} (${file.use}): read it again if you need it`)
        continue
      }
      budget -= Math.ceil(content.length / 4)
      restored.push(`<file path="${file.path}" last="${file.use}">\n${content}\n</file>`)
    }
    parts.push([`### Files used last (${restored.length ? 'current content' : 'paths only'})`, ...restored, ...named].join('\n'))
  }
  return parts.length ? ['## Restored after compaction', ...parts].join('\n\n') : ''
}

/** A text file's content when it is at most `maxTokens` (four characters a token), else undefined. */
function readSmall(path: string, maxTokens: number): string | undefined {
  try {
    const stats = statSync(path)
    if (!stats.isFile() || stats.size > maxTokens * 4) return undefined
    const text = readFileSync(path, 'utf8')
    return text.includes('\u0000') || text.length > maxTokens * 4 ? undefined : text
  } catch {
    return undefined
  }
}
