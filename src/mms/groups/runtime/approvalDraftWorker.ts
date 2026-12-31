import { emptyAnswer, prepareAnswer, type Answer } from '../approvals/answer'
import type { approvalDraftModel, ApprovalDraftInput } from './approvalDraftModel'
import { approvalDraftSource } from './approvalDraftSource'

type Job = {
  signal: AbortSignal
  source: ReturnType<typeof approvalDraftSource>
  // The native queue must check the guard again when the write reaches its head.
  supply(answer: Answer, guard: () => boolean): Promise<void>
  uncapped?: () => boolean
}

type SourceArgs = Parameters<typeof approvalDraftSource>
type NativeJob = Omit<Job, 'source'> & { verify: SourceArgs[2] }

/** Bind memory to the profile. The native session gets a fresh job map and
 * can supply authorization, never a replacement memory store or model. */
export function profileDrafts(profileId: string, memory: SourceArgs[1],
  ...providers: Parameters<typeof approvalDraftWorker>) {
  return () => {
    const run = approvalDraftWorker(...providers)
    return (id: string, { signal, verify, supply, uncapped }: NativeJob) =>
      run(id, { signal, supply, uncapped, source: approvalDraftSource(profileId, memory, verify) })
  }
}

/** One worker per native session. Native owns the durable claim and expiry.
 * Never retry an uncertain supply, even with an empty answer. */
export function approvalDraftWorker(
  route: (localBotId: string) => ApprovalDraftInput['selection'] | undefined,
  model: ReturnType<typeof approvalDraftModel>
) {
  const pending = new Map<string, Promise<void>>()

  async function run({ signal, source, supply, uncapped }: Job) {
    if (signal.aborted) return
    let answer = emptyAnswer('failed')
    let guard = () => !signal.aborted
    try {
      const selected = await source(signal)
      const { question, notes, localBotId, lifetime } = selected
      if (signal.aborted || lifetime.aborted || !selected.still()) return
      const choice = route(localBotId)
      const selection = choice && { ...choice }
      let valid = true
      const still = () => {
        if (!valid || signal.aborted || lifetime.aborted || !selected.still()) return (valid = false)
        const now = route(localBotId)
        valid = now?.instanceId === selection?.instanceId && now?.model === selection?.model
        return valid
      }
      if (selection && notes.length && still()) {
        const allowLong = uncapped?.() === true
        const result = await model({ selection, question, notes, still, ...(allowLong ? { uncapped: true } : {}) }, lifetime)
        if (!still()) return
        answer = result === 'not_found' ? emptyAnswer('not_found') : await prepareAnswer(result.text, [], allowLong && uncapped?.() === true)
      } else if (!notes.length) answer = emptyAnswer('not_found')
      await selected.recheck()
      if (!still()) return
      guard = still
    } catch {
      // Memory, model and permission errors can include private data.
      answer = emptyAnswer('failed')
    }
    if (guard()) await supply(answer, guard)
  }

  return (id: string, job: Job) => {
    const existing = pending.get(id)
    if (existing) return existing
    const task = Promise.resolve().then(() => run(job)).catch(() => {}).finally(() => pending.delete(id))
    pending.set(id, task)
    return task
  }
}
