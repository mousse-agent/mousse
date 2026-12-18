import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ProjectManager } from '../src/mms/data/ProjectManager'
import { ThreadDataStore } from '../src/mms/data/ThreadDataStore'
import { OrchestratorService } from '../src/mms/orchestrator/OrchestratorService'
import { createOrchestrator } from './run/testOrchestrator'
import { UserQuestionService } from '../src/mms/orchestrator/UserQuestionService'

const QUICK_ACTION_APPROVAL = {
  id: 'approval',
  prompt: 'Create quick action "X" (send here)? Content: hi',
  options: [
    { id: 'approve', label: 'Approve and create' },
    { id: 'reject', label: 'Reject' }
  ]
}
const SCOPE_QUESTION = {
  id: 'scope',
  prompt: 'Which scope?',
  options: [
    { id: 'frontend', label: 'Frontend only' },
    { id: 'backend', label: 'Backend only' }
  ]
}

describe('a message never answers a question or approval the turn waits on', () => {
  let home: string
  let store: ThreadDataStore
  let orch: OrchestratorService
  let questions: UserQuestionService

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'mousse-preempt-'))
    process.env.MOUSSE_HOME = home
    store = new ThreadDataStore(new ProjectManager())
    questions = new UserQuestionService()
    orch = createOrchestrator(home, store, [], undefined, questions)
  })

  afterEach(() => {
    questions.shutdown()
    vi.restoreAllMocks()
    rmSync(home, { recursive: true, force: true })
    delete process.env.MOUSSE_HOME
  })

  // Whatever the words say: "no" is not a Reject, and an option's own label is not a choice.
  it.each([
    ['a quick action\'s approval, and a message that reads like a no', QUICK_ACTION_APPROVAL, 'no, don\'t'],
    ['an agent\'s question, and a message that names an option', SCOPE_QUESTION, 'Frontend only'],
    ['an agent\'s question, and a steer', SCOPE_QUESTION, 'go ahead', { steer: true }]
  ] as const)('%s: it stays pending, the turn goes on, and the message waits', async (_name, question, text, extra = {}) => {
    const thread = store.createThread('Asking')
    orch.bindThread(thread.id, [], undefined, [])
    const session = orch.getOrCreateSession(thread.id)
    session.activeTurn = { abort: new AbortController(), pendingSteer: [] }
    let settled = false
    const waiter = questions.requestAnswers([question], thread.id).finally(() => { settled = true })
    waiter.catch(() => undefined)
    const abort = vi.spyOn(orch, 'abortActiveTurn')

    const result = await orch.send(text, false, { threadId: thread.id, ...extra })

    expect(result.queued).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(settled).toBe(false)
    expect(questions.listPendingForThread(thread.id)).toHaveLength(1)
    expect(abort).not.toHaveBeenCalled()
    expect(session.activeTurn?.abort.signal.aborted).toBe(false)
  })

  it('still queues while busy when no question is pending', async () => {
    const thread = store.createThread('Busy')
    orch.bindThread(thread.id, [], undefined, [])
    const session = orch.getOrCreateSession(thread.id)
    session.activeTurn = { abort: new AbortController(), pendingSteer: [] }

    const result = await orch.send('hello while busy', false, { threadId: thread.id })
    expect(result.queued).toBe(true)
    expect(orch.listQueue(thread.id)).toHaveLength(1)
  })
})

describe('a Stop of an ACP agent\'s turn rejects what it asks (autoRejectPendingForThread)', () => {
  it('answers a quick action\'s approval with its reject option', async () => {
    const questions = new UserQuestionService()
    const waiter = questions.requestAnswers([QUICK_ACTION_APPROVAL], 'thread-qa')
    expect(questions.autoRejectPendingForThread('thread-qa')).toEqual({ answered: 1, dismissed: 0, refused: 0 })
    await expect(waiter).resolves.toEqual({ approval: 'reject' })
    expect(questions.listPendingForThread('thread-qa')).toHaveLength(0)
  })

  it('dismisses a question with no reject-like option', async () => {
    const questions = new UserQuestionService()
    const waiter = questions.requestAnswers([SCOPE_QUESTION], 'thread-ask')
    const failed = expect(waiter).rejects.toThrow(/dismiss/i)
    expect(questions.autoRejectPendingForThread('thread-ask')).toEqual({ answered: 0, dismissed: 1, refused: 0 })
    await failed
    expect(questions.listPendingForThread('thread-ask')).toHaveLength(0)
  })
})

describe('question answers as visible user messages', () => {
  it('records the response as a visible user message without touching model context', () => {
    const home = mkdtempSync(join(tmpdir(), 'mousse-qvisible-'))
    process.env.MOUSSE_HOME = home
    try {
      const localStore = new ThreadDataStore(new ProjectManager())
      const localOrch = createOrchestrator(home, localStore)
      const thread = localStore.createThread('Visible')
      const seen: Array<{ threadId: string }> = []
      localOrch.on('thread-message', (payload) => seen.push(payload))

      const msg = localOrch.recordQuestionResponseMessage(
        thread.id,
        'Q: Which scope?\nA: Backend only'
      )
      expect(msg?.role).toBe('user')
      expect(msg?.content).toBe('Q: Which scope?\nA: Backend only')

      // Visible in the transcript...
      const visible = localOrch.getMessages(thread.id).filter((m) => m.role === 'user')
      expect(visible.map((m) => m.content)).toEqual(['Q: Which scope?\nA: Backend only'])
      // ...broadcast to subscribers...
      expect(seen.map((s) => s.threadId)).toEqual([thread.id])
      // ...but never injected into the model's native context mid-turn.
      const session = localOrch.getOrCreateSession(thread.id)
      expect(session.nativeContext.messages).toHaveLength(0)
    } finally {
      rmSync(home, { recursive: true, force: true })
      delete process.env.MOUSSE_HOME
    }
  })
})
