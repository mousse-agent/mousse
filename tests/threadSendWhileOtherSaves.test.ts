/**
 * A send to a thread whose session is not loaded reads that thread on the read worker, so a transcript save of another
 * thread that the write worker is still writing does not hold the send up. Each case holds thread A's save in the write
 * worker as the build ships it (another connection keeps A's database locked) and sends to thread B through the
 * registered handler. B loads its session, and its agents and tasks, and the Run Engine admits B's run before A's save
 * has answered. A's save finishes once released, and B's send keeps its receipt and its start.
 *
 * B's own save is different: B's load waits for it, whether it was only registered or the worker was writing it.
 */
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { build } from 'esbuild'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { getThreadDbWorkerBuildOptions } from '../scripts/build-cli.mjs'
import { MousseMainService } from '../src/mms/MousseMainService'
import { dispatchMethod, type HandlerContext } from '../src/mms/protocol/handlers'
import { ThreadDbClient, closeSharedThreadDbClient, type BackgroundWrite } from '../src/mms/data/threadDb/threadDbClient'
import { ThreadDbStore } from '../src/mms/data/threadDb/threadDbStore'
import { testHarness } from '../src/mms/run/testkit/harness'
import type { ChatMessage, Task } from '../src/shared/types'
import { piAdapter } from './run/phase6Fixture'

let out: string
let home: string
let mms: MousseMainService

beforeAll(async () => {
  out = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-send-other-save-')))
  const options = getThreadDbWorkerBuildOptions(resolve(__dirname, '..'), 'out/cli')
  await build({ ...options, outfile: join(out, 'threadDbWorker.js'), logLevel: 'silent' })
  writeFileSync(join(out, 'package.json'), JSON.stringify({ type: 'module' }))
  // The service's thread database client starts the read and write workers from this script.
  process.env.MOUSSE_THREAD_DB_WORKER = join(out, 'threadDbWorker.js')
}, 60_000)

afterAll(async () => {
  await closeSharedThreadDbClient()
  delete process.env.MOUSSE_THREAD_DB_WORKER
  try { rmSync(out, { recursive: true, force: true }) } catch { /* Windows may still hold the worker script a moment */ }
})

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'mousse-send-other-save-home-'))
  process.env.MOUSSE_HOME = home
  mms = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'test' })
  await mms.start()
  const provider = mms.providerAuth.models.getProviders().find((item) => mms.providerAuth.models.getModels(item.id).length)!
  const model = mms.providerAuth.models.getModels(provider.id)[0]
  vi.spyOn(mms.providerAuth, 'has').mockReturnValue(true)
  vi.spyOn(mms.providerAuth.models, 'getAuth').mockResolvedValue({ apiKey: 'synthetic' } as never)
  const settings = mms.settings.get()
  mms.settings.set({ provider: { llmProvider: provider.id, model: model.id }, integrations: {
    ...settings.integrations, tools: { enabled: false, enabledTools: [] },
    skills: { ...settings.integrations.skills, enabled: false }, mcp: { ...settings.integrations.mcp, enabled: false }
  } })
  mms.orchestrator.setHarness(testHarness({ adapters: [piAdapter(() => 'reply')], profileHome: mms.getProfileHomeDir() }))
}, 60_000)

afterEach(async () => {
  vi.restoreAllMocks()
  await mms.stop()
  try { rmSync(home, { recursive: true, force: true }) } catch { /* ignore */ }
  delete process.env.MOUSSE_HOME
})

const window = (method: string, params: Record<string, unknown>) =>
  dispatchMethod({ mms, globalSequence: () => 0, connection: { id: 'gui-1', clientType: 'gui', capabilities: new Set() } } as unknown as HandlerContext, method, params)

const message = (id: string): ChatMessage => ({ id, role: 'user', content: id, createdAt: '2026-12-01T00:00:00.000Z' }) as ChatMessage
const task: Task = { id: 't1', description: 'saved task', status: 'completed', createdAt: '2026-12-01T00:00:00.000Z' }
const ids = (messages: readonly ChatMessage[]) => messages.map((item) => item.id)

/** A started thread kept in thread.db with saved messages and a task, and no loaded session. */
function savedThread(name: string, messages: string[]): string {
  const id = mms.threads.createThread(name, undefined, undefined, { started: true }).id
  mms.threads.mutateThreadData(id, () => ({ messages: messages.map(message), tasks: [task] }))
  expect(mms.threads.usesThreadDb(id)).toBe(true)
  return id
}

/** Locks a thread's database from another connection: the write worker's save to it waits until released. */
function lockDatabase(threadId: string): () => void {
  const db = new DatabaseSync(join(mms.threads.getThreadDir(threadId), 'thread.db'))
  db.exec('BEGIN IMMEDIATE')
  let held = true
  return () => {
    if (!held) return
    held = false
    db.exec('COMMIT')
    db.close()
  }
}

/** The next background write's handle, once it was sent to the write worker. */
function nextBackgroundWrite(): Promise<BackgroundWrite<unknown>> {
  const send = ThreadDbClient.prototype.writeInBackground
  return new Promise((resolve) => {
    const spy = vi.spyOn(ThreadDbClient.prototype, 'writeInBackground').mockImplementation(function (this: ThreadDbClient, ...args) {
      spy.mockRestore()
      const write = send.apply(this, args as Parameters<typeof send>)
      resolve(write as BackgroundWrite<unknown>)
      return write
    })
  })
}

interface Admission { otherSaveAnswered: boolean; session: boolean; runtime: boolean; tasks: string[]; messages: string[]; receipt: string | undefined }

/** What holds when the Run Engine admitted B's send; `then` runs right after (releasing A's save). */
function onAdmission(threadId: string, then: () => void, isAnswered: () => boolean): { seen: () => Admission | undefined } {
  const dispatch = mms.runEngine.dispatch.bind(mms.runEngine)
  let seen: Admission | undefined
  vi.spyOn(mms.runEngine, 'dispatch').mockImplementation(async (command, options) => {
    const result = await dispatch(command, options)
    if (command.threadId === threadId && command.kind === 'send' && !seen) {
      const receipt = mms.runEngine.store.getReceipt((command as { clientRequestId: string }).clientRequestId)
      seen = {
        otherSaveAnswered: isAnswered(),
        session: mms.orchestrator.hasSession(threadId),
        runtime: mms.threadRuntimes.get(threadId)?.isHydrated === true,
        tasks: mms.threadRuntimes.get(threadId)?.tasks.list().map((item) => item.id) ?? [],
        messages: ids(mms.orchestrator.getMessagesForPersistence(threadId)),
        receipt: receipt?.status
      }
      then()
    }
    return result
  })
  return { seen: () => seen }
}

const cacheStates = [
  // A thread nobody opened since the daemon started.
  { cache: 'cold' },
  // A thread browsed earlier, then written by another process: the load reads what was committed since.
  { cache: 'warm, with a newer write by another process' }
] as const

for (const { cache } of cacheStates) {
  it(`admits a send to an unloaded thread while another thread's save is being written (${cache})`, async () => {
    const a = savedThread('Streaming', ['a0'])
    const b = savedThread('Opened', ['b0'])
    mms.threads.forgetThreadData(b)
    expect(mms.orchestrator.hasSession(b)).toBe(false)
    let expected = ['b0']
    if (cache !== 'cold') {
      await mms.threads.warmThread(b)
      expect(mms.threads.isThreadDataWarm(b)).toBe(true)
      const other = new ThreadDbStore(new ThreadDbClient({ script: null }))
      const dir = mms.threads.getThreadDir(b)
      other.save(dir, { messages: [...other.load(dir).messages, message('b1')] })
      await other.client.close()
      expected = ['b0', 'b1']
    }

    const release = lockDatabase(a)
    const sent = nextBackgroundWrite()
    const saving = mms.threads.mutateThreadDataInBackground(a, (current) => ({ messages: [...current.messages, message('a1')] }))
    const write = await sent
    const admission = onAdmission(b, release, () => write.settled() !== undefined)
    try {
      const clientRequestId = `send-${cache}`
      const result = await window('orchestrator.send', { threadId: b, content: 'hello', mode: 'agent', clientRequestId }) as { runId?: string }
      // When the run was admitted: B was loaded whole, from what was saved, and A's save was still being written.
      expect(admission.seen()).toEqual({ otherSaveAnswered: false, session: true, runtime: true, tasks: ['t1'], messages: expected, receipt: 'accepted' })
      // A's save was not lost or reordered.
      await saving
      expect(ids(mms.threads.loadThreadData(a).messages)).toEqual(['a0', 'a1'])
      // B's send kept its receipt and its start, and ran.
      expect(result.runId).toBeTruthy()
      expect(mms.runEngine.store.getReceipt(clientRequestId)).toMatchObject({ threadId: b, status: 'accepted' })
      expect(mms.runEngine.outbox.listForRun(result.runId!).map((effect) => effect.kind)).toContain('turn.start')
      expect(mms.orchestrator.getMessages(b).filter((item) => item.role === 'assistant').map((item) => item.content)).toContain('reply')
      // The same request again answers with the first send's run and adds nothing.
      const count = mms.orchestrator.getMessages(b).length
      const repeat = await window('orchestrator.send', { threadId: b, content: 'hello', mode: 'agent', clientRequestId }) as { runId?: string }
      expect(repeat.runId).toBe(result.runId)
      expect(mms.orchestrator.getMessages(b)).toHaveLength(count)
    } finally {
      release()
      await saving.catch(() => undefined)
    }
  }, 60_000)
}

const ownSaveStages = [
  // Registered, still asking the read worker whether another process moved the thread.
  { stage: 'registered, not sent yet' },
  // Sent: the write worker is writing it (held by a lock on B's database).
  { stage: 'being written' }
] as const

for (const { stage } of ownSaveStages) {
  it(`loads an unloaded thread after its own earlier save (${stage})`, async () => {
    const b = savedThread('Opened', ['b0'])
    mms.threads.forgetThreadData(b)
    let release = (): void => undefined
    let saved = false
    const sent = nextBackgroundWrite()
    const saving = mms.threads.mutateThreadDataInBackground(b, (current) => ({ messages: [...current.messages, message('b1')] }))
      .then(() => { saved = true })
    if (stage === 'being written') {
      // Locked before the write reaches the worker's transaction, which then waits for the lock.
      release = lockDatabase(b)
      await sent
    }
    const admission = onAdmission(b, () => undefined, () => saved)
    try {
      const sending = window('orchestrator.send', { threadId: b, content: 'hello', mode: 'agent', clientRequestId: `own-${stage}` })
      if (stage === 'being written') {
        // Not admitted while its own save is still being written.
        await new Promise((done) => setTimeout(done, 200))
        expect(admission.seen()).toBeUndefined()
        expect(saved).toBe(false)
        release()
      }
      await sending
      await saving
      expect(admission.seen()).toMatchObject({ otherSaveAnswered: true, session: true, runtime: true, messages: ['b0', 'b1'], receipt: 'accepted' })
    } finally {
      release()
      await saving.catch(() => undefined)
    }
  }, 60_000)
}

/** Runs `action` once, right after the read worker answered a read of the thread and before the answer is used. */
function whileRead(action: () => unknown): void {
  const call = ThreadDbClient.prototype.call
  let done = false
  vi.spyOn(ThreadDbClient.prototype, 'call').mockImplementation(function (this: ThreadDbClient, ...args) {
    const answer = call.apply(this, args as Parameters<typeof call>)
    if (done || !['info', 'load', 'changes'].includes(args[0] as string)) return answer
    done = true
    return answer.then(async (value) => { await action(); return value })
  })
}

it('opens an unloaded thread once for two sends made together, and both run in order', async () => {
  const b = savedThread('Opened', ['b0'])
  mms.threads.forgetThreadData(b)
  const [one, two] = await Promise.all([
    window('orchestrator.send', { threadId: b, content: 'one', mode: 'agent', clientRequestId: 'together-1' }),
    window('orchestrator.send', { threadId: b, content: 'two', mode: 'agent', clientRequestId: 'together-2' })
  ]) as Array<{ runId?: string }>
  expect(one.runId).toBeTruthy()
  expect(two.runId).toBeTruthy()
  expect(two.runId).not.toBe(one.runId)
  await vi.waitFor(() => expect(mms.orchestrator.getMessages(b).filter((item) => item.role === 'assistant')).toHaveLength(2), { timeout: 30_000 })
  const users = mms.orchestrator.getMessages(b).filter((item) => item.role === 'user').map((item) => item.content)
  expect(users).toEqual(['b0', 'one', 'two'])
}, 60_000)

it('sends to a loaded thread without reading it again', async () => {
  const b = savedThread('Open', ['b0'])
  await mms.orchestrator.ensureSessionLoaded(b)
  const reads = vi.spyOn(ThreadDbClient.prototype, 'call')
  const writerReads = vi.spyOn(ThreadDbClient.prototype, 'callSync')
  let before: string[] | undefined
  onAdmission(b, () => { before = [...reads.mock.calls, ...writerReads.mock.calls].map((args) => String(args[0])) }, () => false)
  await window('orchestrator.send', { threadId: b, content: 'hello', mode: 'agent', clientRequestId: 'loaded' })
  expect(before?.filter((op) => ['load', 'info', 'changes', 'state', 'getInfoValue'].includes(op))).toEqual([])
}, 60_000)

const at = '2026-12-01T00:00:00.000Z'
/** A command a previous daemon left running: it can never report back. */
const runningCommand = (status: 'running' | 'interrupted'): ChatMessage => ({
  id: 'cmd', role: 'system', kind: 'mcp_tool_call', content: '', timestamp: at,
  toolCall: { title: 'Bash', summary: '', details: [], status: status === 'running' ? 'processing' : 'complete' },
  activity: { id: 'cmd', callId: 'call-cmd', toolName: 'Bash', kind: 'command', command: 'npm test', status, startedAt: at, ...(status === 'running' ? {} : { endedAt: at, output: 'closed elsewhere' }) }
}) as unknown as ChatMessage

it('closes a command a previous daemon left running, on disk and in the session, when a send opens the thread', async () => {
  const b = mms.threads.createThread('Restarted', undefined, undefined, { started: true }).id
  mms.threads.mutateThreadData(b, () => ({ messages: [message('b0'), runningCommand('running')] }))
  mms.threads.forgetThreadData(b)
  await window('orchestrator.send', { threadId: b, content: 'hello', mode: 'agent', clientRequestId: 'stale' })
  const saved = mms.threads.loadThreadData(b).messages.find((item) => item.id === 'cmd')
  const inSession = mms.orchestrator.getMessagesForPersistence(b).find((item) => item.id === 'cmd')
  const repaired = { id: 'cmd', activity: { status: 'interrupted', interruptedBy: 'daemon_restart' } }
  expect(saved).toMatchObject(repaired)
  expect(inSession).toMatchObject(repaired)
}, 60_000)

it('hydrates the latest tasks if another writer updated them before a transcript repair', async () => {
  const b = mms.threads.createThread('Restarted', undefined, undefined, { started: true }).id
  mms.threads.mutateThreadData(b, () => ({ messages: [message('b0'), runningCommand('running')], tasks: [task] }))
  mms.threads.forgetThreadData(b)
  const dir = mms.threads.getThreadDir(b)
  const original = mms.threads.mutateThreadData.bind(mms.threads)
  const other = new ThreadDbStore(new ThreadDbClient({ script: null }))
  const latest = { ...task, id: 'updated-task' }
  const repair = vi.spyOn(mms.threads, 'mutateThreadData').mockImplementation((id, ...args) => {
    if (id === b) {
      repair.mockRestore()
      other.save(dir, { tasks: [latest] })
    }
    return original(id, ...args)
  })
  try {
    await window('orchestrator.send', { threadId: b, content: 'hello', mode: 'agent', clientRequestId: 'updated-task' })
    expect(mms.threadRuntimes.get(b)?.tasks.list().map((item) => item.id)).toEqual([latest.id])
  } finally {
    await other.client.close()
  }
}, 60_000)

it('takes the command as another process closed it while the thread was read, and writes nothing over it', async () => {
  const b = mms.threads.createThread('Restarted', undefined, undefined, { started: true }).id
  mms.threads.mutateThreadData(b, () => ({ messages: [message('b0'), runningCommand('running')] }))
  mms.threads.forgetThreadData(b)
  const dir = mms.threads.getThreadDir(b)
  whileRead(async () => {
    const other = new ThreadDbStore(new ThreadDbClient({ script: null }))
    other.save(dir, { messages: other.load(dir).messages.map((item) => (item.id === 'cmd' ? runningCommand('interrupted') : item)) })
    await other.client.close()
  })
  await window('orchestrator.send', { threadId: b, content: 'hello', mode: 'agent', clientRequestId: 'closed-elsewhere' })
  const output = (messages: readonly ChatMessage[]) => (messages.find((item) => item.id === 'cmd')?.activity as { output?: string } | undefined)?.output
  expect(output(mms.threads.loadThreadData(b).messages)).toBe('closed elsewhere')
  expect(output(mms.orchestrator.getMessagesForPersistence(b))).toBe('closed elsewhere')
}, 60_000)

it('brings back a thread archived while a send read it, and runs the message', async () => {
  const b = savedThread('Opened', ['b0'])
  mms.threads.forgetThreadData(b)
  whileRead(() => window('threads.archive', { threadId: b, archived: true }))
  const result = await window('orchestrator.send', { threadId: b, content: 'hello', mode: 'agent', clientRequestId: 'archived' }) as { runId?: string }
  expect(result.runId).toBeTruthy()
  expect(mms.threads.getThread(b)?.archivedAt).toBeUndefined()
  expect(mms.orchestrator.getMessages(b).map((item) => item.content)).toEqual(expect.arrayContaining(['b0', 'hello', 'reply']))
}, 60_000)

it('refuses to delete a thread while a send reads it, and the send runs', async () => {
  const b = savedThread('Opened', ['b0'])
  mms.threads.forgetThreadData(b)
  let deleted: unknown
  whileRead(async () => {
    await window('threads.archive', { threadId: b, archived: true })
    deleted = await window('threads.delete', { threadId: b }).catch((error: unknown) => error)
  })
  const result = await window('orchestrator.send', { threadId: b, content: 'hello', mode: 'agent', clientRequestId: 'delete-refused' }) as { runId?: string }
  // A thread's delete waits for no request in it: it is refused, as for any send in flight.
  expect(deleted).toMatchObject({ code: 'profile_busy' })
  expect(result.runId).toBeTruthy()
  expect(mms.threads.getThread(b)?.archivedAt).toBeUndefined()
  expect(mms.orchestrator.getMessages(b).map((item) => item.content)).toEqual(expect.arrayContaining(['b0', 'hello', 'reply']))
}, 60_000)
