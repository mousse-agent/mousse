// The Automations mailbox in the window: what the daemon says (the automations, their runs, the Tuning notes, the
// project dots) and what the page shows (the automation and run it has open, the filter, Edit).
import { create } from 'zustand'
import type { AutomationIndex, AutomationItem } from '../../../../shared/automations'
import type { AutomationInbox, InboxCounts, InboxRun, RunAnswer, TuningNote } from '../../../../shared/automationInbox'
import { createAutomationsClient, type AutomationsClient } from '../../../services/automationsClient'
import { createPersonalBotsClient } from '../../../services/personalBotsClient'
import { useAppStore } from '../../../stores/appStore'
import { errorText } from '../../../lib/errorText'

/** What narrows the list: one project group, words. */
export interface InboxFilter {
  /** A project group of the Chats sidebar: its name and the ids of its projects (another computer's by qualified id). */
  project?: { name: string; projectIds: string[] }
  text?: string
}

interface InboxState {
  index: AutomationIndex | null
  inbox: AutomationInbox | null
  counts: InboxCounts | null
  loadError: string | null
  filter: InboxFilter
  /** The automation the page has open. */
  openId: string | null
  /** The run of it in front of the person; null follows the one its row shows. */
  runId: string | null
  /** Run now was pressed on the open automation: its first run after this number opens once it is listed. */
  startedAfter: number | null
  /** Its details are being edited. */
  editing: boolean
  actionError: string | null
}

export const EMPTY_INBOX: InboxState = {
  index: null, inbox: null, counts: null, loadError: null, filter: {}, openId: null, runId: null, startedAfter: null, editing: false, actionError: null
}

export const useInboxStore = create<InboxState>(() => EMPTY_INBOX)

let client: AutomationsClient | null = null
export function inboxClient(): AutomationsClient {
  client ??= createAutomationsClient(window.mousse.platformRequest)
  return client
}

/** For tests: a client that does not go through the window's bridge. */
export function setInboxClient(next: AutomationsClient | null): void {
  client = next
  answers.clear()
}

let reading: Promise<void> | null = null
let readAgain = false

/** Reads the automations, the runs and the dots again. Asked for while it reads, it reads once more: what changed may have come too late for the first. */
export function refreshInbox(): Promise<void> {
  if (reading) {
    readAgain = true
    return reading
  }
  const api = inboxClient()
  reading = Promise.all([api.list(), api.inbox(), api.counts()])
    .then(([index, inbox, counts]) => {
      useInboxStore.setState(({ openId, startedAfter }) => {
        const started = startedAfter === null ? undefined : inbox.runs.find((run) => run.jobId === openId && run.number > startedAfter)
        return { index, inbox, counts, loadError: null, ...(started ? { runId: started.id, startedAfter: null } : {}) }
      })
    })
    .catch((cause) => { useInboxStore.setState({ loadError: errorText(cause) }) })
    .finally(() => {
      reading = null
      if (!readAgain) return
      readAgain = false
      return refreshInbox()
    })
  return reading
}

/** Only the project dots: the Chats sidebar reads them without the rest. */
export async function refreshCounts(): Promise<void> {
  try {
    useInboxStore.setState({ counts: await inboxClient().counts() })
  } catch {
    // The dots keep their last numbers.
  }
}

async function act(work: () => Promise<unknown>): Promise<void> {
  useInboxStore.setState({ actionError: null })
  try {
    await work()
  } catch (cause) {
    useInboxStore.setState({ actionError: errorText(cause) })
  }
  await refreshInbox()
}

// ── What a run said ──────────────────────────────────────────────────────────────────────────────────

/** What each run said, by the run and when it ended (an answered run goes on and ends again). */
const answers = new Map<string, Promise<RunAnswer>>()

/** What an ended run said and made, read from its thread once. A read that failed is made again the next time. */
export function readAnswer(run: Pick<InboxRun, 'id' | 'endedAt'>): Promise<RunAnswer> {
  const key = `${run.id}\n${run.endedAt ?? ''}`
  let answer = answers.get(key)
  if (!answer) {
    answer = inboxClient().answer(run.id)
    answers.set(key, answer)
    answer.catch(() => answers.delete(key))
  }
  return answer
}

// ── What the page shows ──────────────────────────────────────────────────────────────────────────────

/** Opens an automation at one of its runs, which stays in front of the person whatever runs next; without one, at what its row shows. */
export function openAutomation(id: string, runId: string | null = null): void {
  useInboxStore.setState({ openId: id, runId, startedAfter: null, editing: false, actionError: null })
}

export function setInboxFilter(filter: InboxFilter): void {
  useInboxStore.setState({ filter })
}

/** Edit an automation or a draft: the full form, on the page. */
export function openEdit(id: string): void {
  useInboxStore.setState({ openId: id, runId: null, startedAfter: null, editing: true })
}

export function closeEdit(): void {
  useInboxStore.setState({ editing: false })
}

/** The Chats sidebar's project dot: the page, with only the project group's automations. */
export function openProjectRuns(project: { name: string; projectIds: string[] }): void {
  useInboxStore.setState({ filter: { project }, openId: null, runId: null, startedAfter: null, editing: false })
  useAppStore.getState().setScheduledOpen(true)
}

/** Opens the page at one automation (a chat card's Open). */
export function openAutomationRuns(jobId: string): void {
  useInboxStore.setState({ filter: {} })
  openAutomation(jobId)
  useAppStore.getState().setScheduledOpen(true)
}

// ── What the person does ─────────────────────────────────────────────────────────────────────────────

/** The person has this ended run in front of them: it and those before it are read, here at once. */
export async function markSeen(run: InboxRun): Promise<void> {
  const seenAt = new Date().toISOString()
  useInboxStore.setState(({ inbox }) => (inbox ? {
    inbox: { ...inbox, runs: inbox.runs.map((entry) => (entry.jobId === run.jobId && entry.number <= run.number && entry.endedAt && !entry.seenAt ? { ...entry, seenAt } : entry)) }
  } : {}))
  // The next read says whether it was taken: a run still unread then is marked again when it shows.
  await inboxClient().seen(run.id).catch(() => undefined)
}

/** Closes what a run asks without answering it. */
export const closeQuestion = (runId: string) => act(() => inboxClient().resolve(runId))
export const calibrateRun = (runId: string, kind: TuningNote['kind']) => act(() => inboxClient().calibrate(runId, kind))
export const removeTuning = (noteId: string) => act(() => inboxClient().removeTuning(noteId))

/** Starts an automation and shows that run, also when an earlier one still asks. The scheduler lists it some time after it took the start. */
export async function runNow(id: string): Promise<void> {
  const runs = useInboxStore.getState().inbox?.runs.filter((run) => run.jobId === id) ?? []
  openAutomation(id)
  useInboxStore.setState({ startedAfter: Math.max(0, ...runs.map((run) => run.number)) })
  await act(() => window.mousse.scheduled.run(id).catch((cause) => {
    useInboxStore.setState({ startedAfter: null })
    throw cause
  }))
}

/** Pauses an automation until the person resumes it, or resumes it (its bot, when that is what is paused). */
export function togglePause(item: AutomationItem): Promise<void> {
  return act(async () => {
    if (!item.paused) await window.mousse.scheduled.pause(item.id)
    else if (item.pausedBy === 'bot' && item.link.kind === 'job' && item.link.botId) await createPersonalBotsClient(window.mousse.platformRequest).resume(item.link.botId)
    else await window.mousse.scheduled.resume(item.id)
  })
}

/** A suggested answer the person pressed: their message in the run's thread, as if typed there. The run goes on with it. */
export function answerRun(run: InboxRun, text: string): Promise<void> {
  return act(async () => {
    const result = await window.mousse.orchestrator.sendToThread(run.threadId!, { content: text, await: 'ack' })
    if (result?.error && result.requestAcknowledged === false) throw new Error(errorText(result.error))
  })
}
