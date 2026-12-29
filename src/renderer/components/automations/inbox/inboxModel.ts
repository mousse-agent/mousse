// The Automations mailbox worked out from the daemon's lists: one row per automation, the run each row shows, and the
// words a run says. Pure functions; the page and the tests share them.
import type { AutomationItem } from '../../../../shared/automations'
import { isLiveRunState, type InboxCounts, type InboxRun, type RunStep } from '../../../../shared/automationInbox'
import { ownedWhenText, viewerTimeZone } from '../automationTime'
import type { InboxFilter } from './inboxStore'

export type GroupKey = 'running' | 'new' | 'earlier'

/** How a run stands, as its mark says it: it needs an answer, it works, it waits to go on, it went wrong, or it is over. */
export type RunMark = 'ask' | 'run' | 'wait' | 'bad' | 'ok'

const DELETED_KEPT_DAYS = 7

/** One automation in the list, with the run it shows; a draft or one that never ran has none. */
export interface MailRow {
  id: string
  name: string
  item?: AutomationItem
  run?: InboxRun
  /** Its runs, newest first. */
  runs: InboxRun[]
  group: GroupKey
  /** It ended and the person has not opened it. */
  unread: boolean
}

/** What a run waits for the person to answer: a question, or a permission. */
export function asks(run: Pick<InboxRun, 'items'>): boolean {
  return run.items.some((item) => !item.resolvedAt && item.assignee.kind === 'person' && item.kind !== 'failed' && item.kind !== 'look')
}

/**
 * The answers to press for a question of `run`, each sent to its thread as the person's words. None when a later run
 * in that thread asks too, of any automation (`runs`: all of them): words written there answer that one.
 */
export function answersOf(run: InboxRun, runs: readonly InboxRun[]): readonly string[] {
  const later = runs.some((other) => other.threadId === run.threadId && other.startedAt > run.startedAt && asks(other))
  return run.endedAt && !run.botId && !later ? run.options ?? [] : []
}

export function markOf(run: InboxRun): RunMark {
  if (asks(run)) return 'ask'
  if (run.state === 'running') return 'run'
  if (isLiveRunState(run.state)) return 'wait'
  // A run that got to its end with a step gone wrong went wrong too, whatever it says of itself.
  return run.state === 'failed' || wrongStep(run) ? 'bad' : 'ok'
}

const wrongStep = (run: InboxRun): RunStep | undefined => run.steps?.find((step) => step.state === 'failed')

/** An ended run the person has not opened, unless it had nothing to say. */
export const unread = (run: InboxRun): boolean => Boolean(run.endedAt) && !run.seenAt && run.level !== 'quiet'

/**
 * The run a row shows: one that waits for an answer (it stays until it has one, whatever ran since), else the one going
 * on, else the newest the person has not read (a quiet one after it does not hide it), else the newest. `kept`: runs
 * read since the page opened, which stay shown.
 */
export function shownRun(runs: readonly InboxRun[], kept: ReadonlySet<string>): InboxRun | undefined {
  return runs.find(asks) ?? runs.find((run) => isLiveRunState(run.state)) ?? runs.find((run) => unread(run) || kept.has(run.id)) ?? runs[0]
}

/**
 * The rows, newest first in each group. New: a draft, a question, and what ended since the person last looked. A run in
 * `kept` was new while the page is open: its row stays where it is once it is read.
 */
export function mailRows(items: readonly AutomationItem[], runs: readonly InboxRun[], filter: InboxFilter, kept: ReadonlySet<string>, now = new Date()): MailRow[] {
  const jobs = new Map(items.filter((item) => item.kind === 'job').map((item) => [item.id, item]))
  const byJob = new Map<string, InboxRun[]>([...jobs.keys()].map((id) => [id, []]))
  for (const run of runs) byJob.set(run.jobId, [...(byJob.get(run.jobId) ?? []), run])
  const rows = [...byJob].map(([id, own]): MailRow => {
    const item = jobs.get(id)
    const run = shownRun(own, kept)
    const isNew = item?.draft || (run && (asks(run) || unread(run) || kept.has(run.id)))
    return {
      id, name: item?.name ?? run?.jobName ?? '', ...(item ? { item } : {}), ...(run ? { run } : {}), runs: own,
      group: run && !asks(run) && isLiveRunState(run.state) ? 'running' : isNew ? 'new' : 'earlier',
      unread: Boolean(run && unread(run))
    }
  })
  // A deleted automation's last result stays a while (one made to run once deletes itself when it has), then its row goes.
  const goneBefore = new Date(now.getTime() - DELETED_KEPT_DAYS * 86_400_000).toISOString()
  const at = (row: MailRow) => (row.item?.draft ? '~' : row.run?.startedAt ?? '')
  return rows.filter((row) => (row.item || row.group !== 'earlier' || at(row) > goneBefore) && matches(row, filter)).sort((a, b) => at(b).localeCompare(at(a)) || a.name.localeCompare(b.name))
}

function matches(row: MailRow, filter: InboxFilter): boolean {
  if (filter.project) {
    const projectId = row.run?.projectId ?? row.item?.where?.projectId
    if (!projectId || !filter.project.projectIds.includes(projectId)) return false
  }
  const text = filter.text?.trim().toLowerCase()
  return !text || `${row.name} ${row.run ? runLine(row.run) : ''} ${row.item?.where?.name ?? ''}`.toLowerCase().includes(text)
}

export const GROUPS: ReadonlyArray<[GroupKey, string]> = [['running', 'Running'], ['new', 'New'], ['earlier', 'Earlier']]

/** The rows as the list shows them, group by group: what the arrow keys walk. */
export const inOrder = (rows: readonly MailRow[]): MailRow[] => GROUPS.flatMap(([key]) => rows.filter((row) => row.group === key))

/** What a run says in one line: the step it is on, then its result, or why it went wrong. */
export function runLine(run: InboxRun): string {
  if (run.state === 'queued') return 'Waiting to start'
  if (run.state === 'waiting_computer') return 'Waiting for its computer'
  if (run.state === 'paused_usage') return 'Waiting for the usage limit'
  if (run.state === 'running') return run.steps?.find((step) => step.state === 'doing')?.text ?? 'Working'
  if (run.state === 'failed') return run.error ?? 'It stopped'
  return run.summary ?? wrongStep(run)?.text ?? (run.level === 'quiet' ? 'Nothing new' : 'Finished')
}

/** One line of the checklist the page draws. */
export interface ShownStep {
  text: string
  state: RunStep['state'] | 'ask'
  at?: string
}

/**
 * The checklist of a run: its own steps, and where it waits for the person, a step that says so. A run going on that
 * named none has one, for what it does now; an ended one has none.
 */
export function shownSteps(run: InboxRun): ShownStep[] {
  const steps: ShownStep[] = [...(run.steps ?? [])]
  const doing = steps.findIndex((step) => step.state === 'doing')
  if (asks(run)) {
    if (doing >= 0) steps[doing] = { ...steps[doing]!, state: 'ask' }
    else if (steps.length || !run.endedAt) steps.splice(reached(steps) + 1, 0, { text: 'Waiting for you', state: 'ask' })
  } else if (!run.endedAt && doing < 0) {
    steps.splice(reached(steps) + 1, 0, { text: runLine(run), state: 'doing' })
  }
  return steps
}

/** The last step the run came to: what it said and made belongs there. -1 when it came to none. */
export function reached(steps: readonly ShownStep[]): number {
  return steps.reduce((last, step, index) => (step.state === 'todo' ? last : index), -1)
}

/** The project dot of a project group: runs that need the person in its projects, on every computer that holds them. */
export function projectDotCount(counts: InboxCounts | null | undefined, projectIds: readonly string[]): number {
  if (!counts) return 0
  return projectIds.reduce((sum, id) => sum + (counts.byProject[id] ?? 0), 0)
}

export function dotLabel(count: number): string {
  return `${count} run${count === 1 ? '' : 's'} need${count === 1 ? 's' : ''} you`
}

/** When it runs next, to stand after "Next": "tomorrow 9:00". */
export const nextText = (item: AutomationItem, now: Date): string | undefined =>
  item.next && !item.paused ? ownedWhenText(item.next.at, now, item.computer, viewerTimeZone()).replace(/^To/, 'to') : undefined

export const clock = (at: string): string => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })

/** When a run ran: its time today, with the weekday this week, else with the date. */
export function runTime(at: string, now: Date, today = ''): string {
  const date = new Date(at)
  if (Number.isNaN(date.getTime())) return ''
  const day = (value: Date) => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime()
  const days = Math.round((day(now) - day(date)) / 86_400_000)
  const which = days <= 0 ? today : date.toLocaleDateString([], days < 7 ? { weekday: 'short' } : { day: 'numeric', month: 'short' })
  return which ? `${which} ${clock(at)}` : clock(at)
}
