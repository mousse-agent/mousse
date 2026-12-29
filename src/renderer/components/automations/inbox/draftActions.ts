// What a draft card does, wherever it shows (the mailbox, or inline in the chat whose agent wrote it). Each reads the
// mailbox again afterwards.
import { managerMessage, type AutomationItem } from '../../../../shared/automations'
import type { JobSchedule } from '../../../../shared/types'
import type { AutomationWhoPick } from '../../../services/automationsClient'
import { createPersonalBotsClient } from '../../../services/personalBotsClient'
import { useAppStore } from '../../../stores/appStore'
import { inboxClient, openEdit, refreshInbox, useInboxStore } from './inboxStore'

/** The Who chip's value as the daemon reads it. */
export function pickOf(key: string): AutomationWhoPick {
  return key.startsWith('bot:') ? { kind: 'bot', botId: key.slice('bot:'.length) } : { kind: 'default' }
}

async function andRefresh<T>(work: Promise<T>): Promise<T> {
  try {
    return await work
  } finally {
    void refreshInbox()
  }
}

export const turnOnDraft = (draftId: string) => andRefresh(inboxClient().turnOn(draftId)).then(() => undefined)
export const discardDraft = (draftId: string) => andRefresh(inboxClient().discard(draftId))
export const setDraftWho = (draftId: string, key: string) => andRefresh(inboxClient().setWho(draftId, pickOf(key)))
export const setDraftWhen = (draftId: string, schedule: JobSchedule) => andRefresh(window.mousse.scheduled.update(draftId, { schedule })).then(() => undefined)
export const setDraftProject = (draftId: string, projectId: string) => andRefresh(window.mousse.scheduled.update(draftId, { projectId })).then(() => undefined)

/** Edit details: the full form, in the Automations page. */
export function editDetails(jobId: string): void {
  openEdit(jobId)
  useAppStore.getState().setScheduledOpen(true)
}

/** The thread a draft was written in: the ordinary chat it was made from, else its writer's own. */
export function draftThreadId(item: AutomationItem): string | undefined {
  return item.draft?.originThreadId ?? useInboxStore.getState().inbox?.meta.find((meta) => meta.jobId === item.id)?.originThreadId ?? item.draft?.managerThreadId
}

/** A quick answer to the question under a draft: the question closes, and the answer goes to who wrote the draft. */
export async function answerDraft(item: AutomationItem, answer: string): Promise<void> {
  const text = managerMessage({ text: answer, ...(item.where ? { project: { id: item.where.projectId, name: item.where.name } } : {}), draftId: item.id })
  const threadId = draftThreadId(item)
  await andRefresh((async () => {
    await inboxClient().answered(item.id)
    if (item.draft?.botId) await createPersonalBotsClient(window.mousse.platformRequest).send(item.draft.botId, text, crypto.randomUUID())
    else if (threadId) await window.mousse.orchestrator.sendToThread(threadId, { content: text, await: 'ack' })
  })())
}
