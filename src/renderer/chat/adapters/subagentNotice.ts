import type { UIMessage } from 'ai'
import type { SubagentNoticeItem } from '../../../shared/subagents'
import type { MonitorEnd } from '../../../shared/backgroundWork'

/**
 * What a message delivers about subagents (results, a question, a stop), read from the structured payload the daemon attached to it
 * (`ChatMessage.subagentNotice`, carried on the UI message's metadata). The message text is what the
 * model reads and is never parsed here.
 */
export function readSubagentNotice(message: Pick<UIMessage, 'metadata'> | undefined): SubagentNoticeItem[] | null {
  const raw = (message?.metadata as { subagentNotice?: unknown } | undefined)?.subagentNotice
  if (!Array.isArray(raw)) return null
  const items = raw.filter(isNoticeItem)
  return items.length > 0 ? items : null
}

function isNoticeItem(value: unknown): value is SubagentNoticeItem {
  if (!value || typeof value !== 'object') return false
  const item = value as Record<string, unknown>
  return typeof item.delegationId === 'string' && typeof item.childThreadId === 'string' && typeof item.runStatus === 'string'
}

export type SubagentNoticeTone = 'done' | 'failed' | 'stopped' | 'asking'

/** How a notice item reads: what it reports as a verb and a tone for the row. */
export function noticeOutcome(item: Pick<SubagentNoticeItem, 'runStatus' | 'event'>): { verb: string; tone: SubagentNoticeTone } {
  if (item.event === 'question') return { verb: 'asked a question', tone: 'asking' }
  if (item.event === 'stopped') return { verb: 'was stopped', tone: 'stopped' }
  switch (item.runStatus) {
    case 'completed':
      return { verb: 'finished', tone: 'done' }
    case 'failed':
    case 'uncertain':
      return { verb: 'failed', tone: 'failed' }
    case 'cancelled':
      return { verb: 'was stopped', tone: 'stopped' }
    case 'interrupted':
      return { verb: 'was interrupted', tone: 'stopped' }
    default:
      return { verb: `ended (${item.runStatus})`, tone: 'stopped' }
  }
}

/** The name a notice item gives its subagent; a subagent without a title is just "Subagent". */
export function noticeItemName(item: Pick<SubagentNoticeItem, 'title'>): string {
  return item.title?.replace(/\s+/g, ' ').trim() || 'Subagent'
}

/** One line for a notice: "API reviewer finished", or a count when it reports several. */
export function noticeSummary(items: readonly SubagentNoticeItem[]): string {
  if (items.length === 0) return 'Subagent result'
  if (items.length === 1) return `${noticeItemName(items[0]!)} ${noticeOutcome(items[0]!).verb}`
  const verbs = new Set(items.map((item) => noticeOutcome(item).verb))
  return verbs.size === 1 ? `${items.length} subagents ${[...verbs][0]!.replace(/^was /, 'were ')}` : `${items.length} subagent results`
}

const MONITOR_KIND_WORDS = { command: 'Monitor', url: 'Monitor', background: 'Command', keep_working: 'Waiting' } as const

const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`

/** How a monitor's end reads for the person: "finished", "exited with code 3", "timed out after 10 min". */
export function monitorEndWords(end: MonitorEnd): { words: string; tone: SubagentNoticeTone } {
  switch (end.reason) {
    case 'exit':
      if (end.signal) return { words: `ended by ${end.signal}`, tone: 'stopped' }
      return end.code === 0 ? { words: 'finished', tone: 'done' } : { words: `exited with code ${end.code ?? 'unknown'}`, tone: 'failed' }
    case 'closed':
      return { words: `connection closed (${end.code}${end.detail ? `, ${end.detail}` : ''})`, tone: end.code === 1000 ? 'done' : 'stopped' }
    case 'failed':
      return { words: 'could not run', tone: 'failed' }
    case 'timeout':
      return { words: `timed out after ${end.minutes} min`, tone: 'stopped' }
    case 'chatty':
      return { words: 'stopped: too much output', tone: 'failed' }
    case 'stopped':
      return { words: 'stopped by you', tone: 'stopped' }
    case 'thread_stopped':
      return { words: 'stopped with the thread', tone: 'stopped' }
    case 'restart':
      return { words: 'ended when Mousse restarted', tone: 'stopped' }
  }
}

/** A monitor notice's row: its name ("Monitor “Build log”") and what it says ("3 new lines", "finished"). */
export function monitorNoticeLine(item: Pick<SubagentNoticeItem, 'title' | 'monitor'>): { name: string; detail: string; tone: SubagentNoticeTone } {
  const monitor = item.monitor
  const kind = monitor ? MONITOR_KIND_WORDS[monitor.kind] : 'Monitor'
  const title = item.title?.replace(/\s+/g, ' ').trim()
  const name = title ? `${kind} “${title}”` : kind
  const count = (monitor?.lines.length ?? 0) + (monitor?.dropped ?? 0)
  const lines = count ? plural(count, 'new line', 'new lines') : ''
  if (!monitor?.end) return { name, detail: monitor?.minutesLeft !== undefined ? `has about ${monitor.minutesLeft} min left` : lines || 'reported', tone: 'done' }
  const { words, tone } = monitorEndWords(monitor.end)
  return { name, detail: lines ? `${lines} · ${words}` : words, tone }
}

/**
 * A notice that only reports this thread's monitors and background commands (lines they printed, how they ended).
 * It is the work's own bookkeeping, like a tool call: a finished turn folds it behind "Worked for" instead of keeping it
 * in view, and the composer shows what still runs.
 */
export function isMonitorOnlyNotice(items: readonly SubagentNoticeItem[]): boolean {
  return items.length > 0 && items.every((item) => item.event === 'monitor')
}

/**
 * A notice that only carries notes sent between agents (`event: 'note'`).
 * Like monitor reports, it is the turn's own bookkeeping: a finished turn folds it behind
 * "Worked for" / "Interrupted after", and consecutive notes collapse into one row when shown.
 */
export function isNoteOnlyNotice(items: readonly SubagentNoticeItem[]): boolean {
  return items.length > 0 && items.every((item) => item.event === 'note')
}

/** A notice item as a row draws it: `repeats` counts identical rows it stands for (`collapseMonitorRepeats`). */
export type ShownNoticeItem = SubagentNoticeItem & { repeats?: number }

/**
 * Collapse identical monitor rows across a turn's monitor-only notices ("Command “Watch nightly” finished" ten times)
 * into one: the last of them, carrying the count. Returns, per notice, the items it still draws (empty: nothing).
 * Notices that also report anything else are left as they are.
 */
export function collapseMonitorRepeats(notices: ReadonlyArray<readonly SubagentNoticeItem[] | null>): Array<ShownNoticeItem[] | null> {
  const key = (item: SubagentNoticeItem) => {
    const line = monitorNoticeLine(item)
    return JSON.stringify([line.name, line.detail, line.tone])
  }
  const counts = new Map<string, number>()
  const last = new Map<string, string>()
  notices.forEach((items, index) => {
    if (!items || !isMonitorOnlyNotice(items)) return
    items.forEach((item, at) => {
      const k = key(item)
      counts.set(k, (counts.get(k) ?? 0) + 1)
      last.set(k, `${index}:${at}`)
    })
  })
  return notices.map((items, index) => {
    if (!items || !isMonitorOnlyNotice(items)) return items ? [...items] : null
    const kept: ShownNoticeItem[] = []
    items.forEach((item, at) => {
      const k = key(item)
      if (last.get(k) !== `${index}:${at}`) return
      const repeats = counts.get(k) ?? 1
      kept.push(repeats > 1 ? { ...item, repeats } : item)
    })
    return kept
  })
}

/**
 * Keep one row per thread across a turn's notices: the latest thing that thread reported, carrying how many of its
 * reports said the same (`outcomeOf`): "Reviewer finished ×3" instead of three rows, while an earlier "asked a question"
 * is dropped without adding to the count. `threadOf` names an item's thread, or undefined for an item that is not about
 * one (a note, a monitor), which stays as it is. Returns, per notice, the items it still draws (empty: nothing).
 */
export function collapseThreadRepeats<T extends { repeats?: number }>(
  notices: ReadonlyArray<readonly T[] | null>,
  threadOf: (item: T) => string | undefined,
  outcomeOf: (item: T) => string,
): Array<T[] | null> {
  const last = new Map<string, { at: string; item: T }>()
  notices.forEach((items, index) => items?.forEach((item, at) => {
    const thread = threadOf(item)
    if (thread !== undefined) last.set(thread, { at: `${index}:${at}`, item })
  }))
  const counts = new Map<string, number>()
  notices.forEach((items) => items?.forEach((item) => {
    const thread = threadOf(item)
    if (thread === undefined || outcomeOf(item) !== outcomeOf(last.get(thread)!.item)) return
    counts.set(thread, (counts.get(thread) ?? 0) + (item.repeats ?? 1))
  }))
  return notices.map((items, index) => items && items.flatMap((item, at) => {
    const thread = threadOf(item)
    if (thread === undefined) return [item]
    if (last.get(thread)!.at !== `${index}:${at}`) return []
    const repeats = counts.get(thread) ?? 1
    return [repeats > 1 ? { ...item, repeats } : item]
  }))
}

/** The subagent a notice item reports on: a result, a question or a stop; notes, monitors, wake-ups and answers stay. */
export function noticeItemThread(item: SubagentNoticeItem): string | undefined {
  return item.event === undefined || item.event === 'question' || item.event === 'stopped' ? item.childThreadId : undefined
}

// `relay`: Mousse's own quiet note, such as what became of a held message.
const NOTE_FROM_WORDS = { parent: 'Parent', ancestor: 'Agent above', subagent: 'Subagent', sibling: 'Sibling subagent', bot: 'Bot', relay: 'Mousse' } as const

/** A note's row: who sent it ("Subagent “Reviewer”"). */
export function noteNoticeName(item: Pick<SubagentNoticeItem, 'title' | 'note'>): string {
  // A note saved by an older build may name a sender no longer listed (a relayed correction).
  const who = (item.note && NOTE_FROM_WORDS[item.note.from]) || 'Agent'
  const title = item.title?.replace(/\s+/g, ' ').trim()
  return title ? `${who} “${title}”` : who
}

/**
 * A wake-up's row: "Wake-up" and what happened ("Following up · acme/app#12 merged" reads "acme/app#12 merged"). It
 * opens on what the agent wrote for itself.
 */
export function wakeNoticeLine(item: Pick<SubagentNoticeItem, 'title'>): { name: string; detail: string; tone: SubagentNoticeTone } {
  const what = item.title?.replace(/\s+/g, ' ').trim().replace(/^Following up(?: · )?/, '') ?? ''
  return { name: 'Wake-up', detail: what || 'due', tone: 'done' }
}
