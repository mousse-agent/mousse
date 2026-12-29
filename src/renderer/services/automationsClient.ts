import type { AutomationIndex } from '../../shared/automations'
import type { AutomationInbox, InboxCounts, RunAnswer, TuningNote } from '../../shared/automationInbox'
import type { PlatformRequestApi } from '../../shared/platform'
import type { ScheduledJob } from '../../shared/types'

export interface AutomationsClient {
  /** Every automation of the bound profile in one read-only list (`automations.list`). */
  list(): Promise<AutomationIndex>
  /** Keep: an agent-added automation loses only its end (`automations.keep`). */
  keep(jobId: string): Promise<ScheduledJob>
  /** Resend: runs a request automation again with a delivery's stored payload (`automations.request.resend`). */
  resend(jobId: string, occurrenceId: string): Promise<void>
  /** The saved keys' names in the profile's secret store (`automations.keys.list`); never their values. */
  listKeys(): Promise<string[]>
  /** Stores a key typed into a masked field (`automations.keys.set`). */
  setKey(name: string, value: string): Promise<void>
  /** Turn on: the draft becomes the person's own automation (`automations.drafts.turnOn`). */
  turnOn(draftId: string): Promise<ScheduledJob>
  /** Discard: the draft is deleted (`automations.drafts.discard`). */
  discard(draftId: string): Promise<void>
  /** A blank draft to set up by hand (`automations.drafts.create`). */
  createDraft(projectId?: string): Promise<ScheduledJob>
  /** The person answered the draft's question; its answer goes to the manager as a message (`automations.drafts.answered`). */
  answered(draftId: string): Promise<void>
  /** The person changed Who on a draft (`automations.drafts.setWho`). */
  setWho(draftId: string, who: AutomationWhoPick): Promise<void>
  /**
   * The inbox: runs, the Needs you queue, Tuning notes and this month's usage (`automations.inbox.list`), with the other
   * computers' runs by qualified id. Resolve, calibrate and remove a note by such an id to act on that computer.
   */
  inbox(): Promise<AutomationInbox>
  /** Unresolved Needs you items assigned to the person, by project (`automations.inbox.counts`). */
  counts(): Promise<InboxCounts>
  /** What an ended run said and made, read from its thread (`automations.inbox.answer`). */
  answer(runId: string): Promise<RunAnswer>
  /** The person has an ended run in front of them: it and those before it are no longer new (`automations.inbox.seen`). */
  seen(runId: string): Promise<void>
  /** Resolve every open item of a run (`automations.inbox.resolve`). */
  resolve(runId: string): Promise<void>
  /** Too noisy / Should have told me (`automations.inbox.calibrate`); undefined when it was taken back. */
  calibrate(runId: string, kind: TuningNote['kind']): Promise<TuningNote | undefined>
  /** Remove a Tuning note (`automations.tuning.remove`). */
  removeTuning(noteId: string): Promise<void>
}

/** Who does it, as the person picks it: the default agent or a bot. */
export type AutomationWhoPick = { kind: 'default' } | { kind: 'bot'; botId: string }

/** Uses the host's profile-bound bridge. */
export function createAutomationsClient(transport: PlatformRequestApi): AutomationsClient {
  return {
    list: () => transport.request<AutomationIndex>('automations.list', {}),
    keep: async (jobId) => (await transport.request<{ job: ScheduledJob }>('automations.keep', { jobId })).job,
    resend: async (jobId, occurrenceId) => { await transport.request('automations.request.resend', { jobId, occurrenceId }) },
    listKeys: async () => (await transport.request<{ keys: Array<{ name: string }> }>('automations.keys.list', {})).keys.map((key) => key.name),
    setKey: async (name, value) => { await transport.request('automations.keys.set', { name, value }) },
    turnOn: async (draftId) => (await transport.request<{ job: ScheduledJob }>('automations.drafts.turnOn', { draftId })).job,
    discard: async (draftId) => { await transport.request('automations.drafts.discard', { draftId }) },
    createDraft: async (projectId) => (await transport.request<{ job: ScheduledJob }>('automations.drafts.create', projectId ? { projectId } : {})).job,
    answered: async (draftId) => { await transport.request('automations.drafts.answered', { draftId }) },
    setWho: async (draftId, who) => { await transport.request('automations.drafts.setWho', { draftId, who }) },
    inbox: () => transport.request<AutomationInbox>('automations.inbox.list', {}),
    counts: () => transport.request<InboxCounts>('automations.inbox.counts', {}),
    answer: (runId) => transport.request<RunAnswer>('automations.inbox.answer', { runId }),
    seen: async (runId) => { await transport.request('automations.inbox.seen', { runId }) },
    resolve: async (runId) => { await transport.request('automations.inbox.resolve', { runId }) },
    calibrate: async (runId, kind) => (await transport.request<{ note?: TuningNote }>('automations.inbox.calibrate', { runId, kind })).note,
    removeTuning: async (noteId) => { await transport.request('automations.tuning.remove', { noteId }) }
  }
}
