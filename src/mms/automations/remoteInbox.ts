import type { AutomationInbox, InboxCounts, InboxRun } from '../../shared/automationInbox'
import type { RemoteInboxPart } from '../protocol/remoteAutomationsPort'

/** When the person last resolved this run themselves; '' when they did not. */
function resolvedByPersonAt(run: InboxRun | undefined): string {
  let at = ''
  for (const item of run?.items ?? []) if (item.resolvedBy === 'person' && item.resolvedAt && item.resolvedAt > at) at = item.resolvedAt
  return at
}

/**
 * A window's inbox: this computer's runs and the other computers' in one list, newest first. Each computer keeps its
 * own runs; the merged list only shows them (each remote run carries its computer, every id qualified). Undo offers
 * the newest Resolve of any computer, which is then undone there. Month usage is keyed by qualified job id.
 */
export function mergeRemoteInboxes(local: AutomationInbox, parts: readonly RemoteInboxPart[]): AutomationInbox {
  if (!parts.length) return local
  const inboxes = [local, ...parts.flatMap((part) => ('inbox' in part ? [part.inbox] : []))]
  const unavailable = parts.flatMap((part) => ('unavailable' in part ? [part.unavailable] : []))
  const runs = inboxes.flatMap((inbox) => inbox.runs).sort((a, b) => b.startedAt.localeCompare(a.startedAt))
  let undo: AutomationInbox['undo']
  let undoAt = ''
  for (const inbox of inboxes) {
    if (!inbox.undo) continue
    const runId = inbox.undo.runId
    // When it was resolved comes with the offer: its run may be older than the runs the list carries.
    const at = inbox.undo.at ?? resolvedByPersonAt(inbox.runs.find((run) => run.id === runId))
    if (!undo || at > undoAt) {
      undo = inbox.undo
      undoAt = at
    }
  }
  return {
    ...local,
    runs,
    tuning: inboxes.flatMap((inbox) => inbox.tuning).sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    meta: inboxes.flatMap((inbox) => inbox.meta),
    month: { ...local.month, byJob: Object.assign({}, ...inboxes.map((inbox) => inbox.month.byJob)) as AutomationInbox['month']['byJob'] },
    ...(undo ? { undo } : {}),
    ...(unavailable.length ? { unavailable } : {})
  }
}

/**
 * A window's project dots: this computer's and those of each other computer that answered (keyed by qualified project
 * id, so they never add up with this computer's). `linked`: there are other computers, whose changes this computer is
 * not told of, so the window reads the dots again now and then.
 */
export function mergeRemoteCounts(local: InboxCounts, parts: readonly InboxCounts[], linked: boolean): InboxCounts {
  if (!linked) return local
  const byProject = { ...local.byProject }
  let total = local.total
  for (const part of parts) {
    total += part.total
    for (const [projectId, count] of Object.entries(part.byProject)) byProject[projectId] = (byProject[projectId] ?? 0) + count
  }
  return { byProject, total, remote: true }
}
