/**
 * An error thrown from a timer reaches the service's handler for unexpected errors, which stops the service and every
 * profile. A question's deadline and the automations list keep theirs, and finish the job later.
 *
 * Inputs: a plain question and a saved approval; a listener that fails, a database that fails once, a stop while it is
 * tried again; an automations list another process holds. Fake timers throw what a timer throws from `advance`.
 */
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MousseMainService } from '../../src/mms/MousseMainService'
import type { AutomationRuns } from '../../src/mms/automations/AutomationRuns'
import { UserQuestionService } from '../../src/mms/orchestrator/UserQuestionService'
import { delegationFixture, type DelegationFixture } from './delegationFixture'

const MINUTE = 60_000
beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => undefined) })
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const advance = async (ms: number): Promise<void> => { await vi.advanceTimersByTimeAsync(ms) }
/** How a question ended so far: `open`, or the reason its asker was given. */
const track = (question: Promise<unknown>): { end: string } => {
  const state = { end: 'open' }
  question.then(() => { state.end = 'answered' }, (error: Error) => { state.end = error.message })
  return state
}

describe('a question that runs out of time', () => {
  it('a plain one: its asker is told even when a listener fails', async () => {
    vi.useFakeTimers()
    const questions = new UserQuestionService()
    questions.on('cleared', () => { throw new Error('Profile database is closed.') })
    const asked = track(questions.requestAnswers([{ id: 'q', prompt: 'Which one?' }], 't', { timeoutMs: MINUTE }))
    await advance(MINUTE)
    expect(asked.end).toBe('User did not answer in time.')
    expect(questions.listAllPending()).toEqual([])
  })

  describe('a saved approval', () => {
    let f: DelegationFixture
    let questions: UserQuestionService
    beforeEach(() => {
      f = delegationFixture()
      questions = new UserQuestionService()
      questions.setApprovalStore({ store: f.engine.approvals, context: () => null, continuationDue: () => undefined })
      vi.useFakeTimers()
    })
    afterEach(() => { f.dispose() })
    const ask = (): { end: string } => track(questions.requestAnswers(
      [{ id: 'approval', prompt: 'Run it?', options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }] }],
      't',
      { timeoutMs: MINUTE, approval: { action: 'command', permissionKey: 'Bash', options: [{ id: 'yes', decision: 'allow' }, { id: 'no', decision: 'reject' }] } as never }
    ))

    it('is closed a minute later when the database failed at its deadline', async () => {
      const cancel = vi.spyOn(f.engine.approvals, 'cancel').mockImplementationOnce(() => { throw new Error('disk I/O error') })
      const asked = ask()
      expect(questions.listAllPending()).toHaveLength(1)
      await advance(MINUTE)
      expect(asked.end).toBe('open')
      await advance(MINUTE)
      expect(asked.end).toBe('User did not answer in time.')
      expect(cancel).toHaveBeenCalledTimes(2)
      expect(questions.listAllPending()).toEqual([])
    })

    it('is left alone once the profile stopped', async () => {
      const cancel = vi.spyOn(f.engine.approvals, 'cancel').mockImplementation(() => { throw new Error('Profile database is closed.') })
      const asked = ask()
      await advance(MINUTE)
      questions.shutdown()
      await advance(10 * MINUTE)
      expect(asked.end).toBe('Profile shutdown interrupted the question')
      expect(cancel).toHaveBeenCalledTimes(1)
    })
  })
})

describe('the automations list after a run changed', () => {
  let root: string
  let main: MousseMainService
  beforeEach(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-timers-')))
    main = await MousseMainService.create({ homeDir: join(root, 'home'), repoRoot: root, headless: true, ownerKind: 'test' })
    await main.start()
  }, 30_000)
  afterEach(async () => {
    vi.useRealTimers()
    await main.stop()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  }, 30_000)

  it('is sent a little later when another process holds it', async () => {
    const sent: unknown[] = []
    main.events.on('scheduled:updated', (jobs: unknown) => { sent.push(jobs) })
    const lock = join(main.homeDir, 'scheduled', '.jobs.lock')
    // Held by a process that runs: the one that started this one.
    writeFileSync(lock, JSON.stringify({ pid: process.ppid, processInstanceId: 'another', token: 'held', acquiredAt: new Date().toISOString() }))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    ;(main as unknown as { automationRuns: AutomationRuns }).automationRuns.setMeta('job', { context: 'builds' })
    await advance(300)
    expect(sent).toEqual([])
    rmSync(lock)
    await advance(5_000)
    expect(sent).toEqual([[]])
  }, 30_000)
})
