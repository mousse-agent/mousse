/**
 * What an Archive of a thread would stop (`OrchestratorService.archiveBlockers`), and the words for it. Archiving is a
 * Stop of the thread and its subagents: a running or queued turn, a subagent still working, a background command or
 * monitor, a wake-up, a question or approval waiting for the person, the provider's own background work. The person's
 * Archive refuses while any is left (`thread_busy`, Stop and archive goes ahead), an agent's `thread_archive` names them,
 * and a thread its agent asked to archive at the end of its turn stays, saying why (`Thread.archiveKept`).
 */

export type ArchiveBlockerKind = 'turn' | 'queued' | 'subagent' | 'command' | 'monitor' | 'wake' | 'question' | 'approval' | 'provider'

export interface ArchiveBlocker {
  kind: ArchiveBlockerKind
  /**
   * What it is, as a person reads it: a background command's command line or a monitor's description (cut to one
   * line), a subagent's title, "1 queued message", "A turn is running". A wake-up's says only "Wake-up": its time is `at`.
   */
  label: string
  /** The id a background command, monitor or wake-up is stopped by (`background_stop`, `reminder_cancel`). */
  itemId?: string
  /** A wake-up's time (ISO): when it is due, or when it gives up waiting for its event. */
  at?: string
  /** What a wake-up will do then (its brief), cut to one line. */
  brief?: string
  /** How many queued messages `queued` stands for. */
  count?: number
}

/** A thread its agent asked to archive at the end of its turn that stayed open, and why (`Thread.archiveKept`). */
export interface ThreadArchiveKept {
  at: string
  blockers: ArchiveBlocker[]
}

/** The person's Archive refused (`threads.archive` answered `thread_busy`), as a window gets it: what it would stop. */
export interface ThreadArchiveRefusal {
  ok: false
  code: 'thread_busy'
  message: string
  blockers: ArchiveBlocker[]
}

/** Whether what `threads.archive` answered a window is a refusal rather than the thread. */
export function isArchiveRefusal(value: unknown): value is ThreadArchiveRefusal {
  return !!value && typeof value === 'object' && (value as { ok?: unknown }).ok === false && (value as { code?: unknown }).code === 'thread_busy'
}

/** The longest label a command or monitor keeps, in characters. */
export const ARCHIVE_BLOCKER_LABEL_CHARS = 80

/** `text` on one line, cut to `max` characters with an ellipsis. */
export function oneLineLabel(text: string, max = ARCHIVE_BLOCKER_LABEL_CHARS): string {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line
}

/** How a time reads in a sentence; without one, a wake-up is named without its time. */
export type ArchiveTimeFormat = (iso: string) => string

/** The noun a sentence names a blocker by, and how it stands ("is still running", "is still set"). */
function phrase(blocker: ArchiveBlocker, time?: ArchiveTimeFormat): { thing: string; state: 'running' | 'set' | 'waiting'; plural: boolean } {
  switch (blocker.kind) {
    case 'turn':
      return { thing: 'a turn', state: 'running', plural: false }
    case 'provider':
      return { thing: 'background work', state: 'running', plural: false }
    case 'wake':
      return { thing: blocker.at && time ? `a wake-up at ${time(blocker.at)}` : 'a wake-up', state: 'set', plural: false }
    case 'queued':
      return { thing: blocker.label, state: 'waiting', plural: (blocker.count ?? 1) > 1 }
    case 'question':
      return { thing: 'a question for you', state: 'waiting', plural: false }
    case 'approval':
      return { thing: 'an approval for you', state: 'waiting', plural: false }
    default:
      return { thing: blocker.label, state: 'running', plural: false }
  }
}

/** "Not archived: npm test is still running": the first blocker, as a notice's title and a row's tooltip say it. */
export function archiveKeptTitle(blockers: readonly ArchiveBlocker[], time?: ArchiveTimeFormat): string {
  const first = blockers[0]
  if (!first) return 'Not archived'
  const { thing, state, plural } = phrase(first, time)
  return `Not archived: ${thing} ${plural ? 'are' : 'is'} still ${state}`
}

/** "Not archived · npm test running": the first blocker, as a sidebar row's status line says it. */
export function archiveKeptLine(blockers: readonly ArchiveBlocker[], time?: ArchiveTimeFormat): string {
  const first = blockers[0]
  if (!first) return 'Not archived'
  const { thing, state } = phrase(first, time)
  return `Not archived · ${thing} ${state}`
}

/** "and 1 more": what follows the first blocker; empty with one. */
export function archiveMoreText(blockers: readonly ArchiveBlocker[]): string {
  return blockers.length > 1 ? `and ${blockers.length - 1} more` : ''
}

/** "Not archived: npm run dev is still running, and 1 more": the whole refusal in one line. */
export function archiveBusyMessage(blockers: readonly ArchiveBlocker[], time?: ArchiveTimeFormat): string {
  const more = archiveMoreText(blockers)
  return `${archiveKeptTitle(blockers, time)}${more ? `, ${more}` : ''}`
}

/** One blocker as a line of a list a person reads: "npm run dev", "Wake-up at 3:00 PM", "A turn is running". */
export function archiveBlockerText(blocker: ArchiveBlocker, time?: ArchiveTimeFormat): string {
  if (blocker.kind === 'wake') return blocker.at && time ? `Wake-up at ${time(blocker.at)}` : 'Wake-up'
  return blocker.label
}

/** One blocker as a line of the list an agent reads: what it is and how it is stopped. */
function agentLine(blocker: ArchiveBlocker): string {
  const id = blocker.itemId ? ` ${blocker.itemId}` : ''
  switch (blocker.kind) {
    case 'command':
      return `${blocker.label} (background command${id})`
    case 'monitor':
      return `${blocker.label} (monitor${id})`
    case 'wake':
      return `wake-up${blocker.at ? ` at ${blocker.at}` : ''}${blocker.brief ? `: ${blocker.brief}` : ''}${id ? ` (${id.trim()})` : ''}`
    case 'subagent':
      return `${blocker.label} (subagent still working)`
    case 'turn':
      return 'a turn that is running'
    case 'queued':
      return `${blocker.label} waiting to run`
    case 'question':
      return 'a question waiting for the user'
    case 'approval':
      return 'an approval waiting for the user'
    case 'provider':
      return 'background agents or shells the provider still runs'
  }
}

/** "- npm run dev (background command bg-1)\n- wake-up at …": the blockers as the lines of an agent's refusal. */
export function archiveBlockersForAgent(blockers: readonly ArchiveBlocker[]): string {
  return blockers.map((blocker) => `- ${agentLine(blocker)}`).join('\n')
}
