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
import { build } from 'esbuild'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { getThreadDbWorkerBuildOptions } from '../scripts/build-cli.mjs'
import { MousseMainService } from '../src/mms/MousseMainService'
import { dispatchMethod, type HandlerContext } from '../src/mms/protocol/handlers'
import { ThreadDbClient, closeSharedThreadDbClient } from '../src/mms/data/threadDb/threadDbClient'
import { ThreadDbStore } from '../src/mms/data/threadDb/threadDbStore'
import { testHarness } from '../src/mms/run/testkit/harness'
import type { ChatMessage, Task } from '../src/shared/types'
import { createNativeContext, userMessage } from '../src/mms/orchestrator/nativeContext'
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
  mms.settings.set({ provider: { instanceId: `pi:${provider.id}`, llmProvider: provider.id, model: model.id }, integrations: {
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

/** A started thread kept in thread.db with saved messages, their model history and a task, and no loaded session. */
function savedThread(name: string, messages: string[]): string {
  const id = mms.threads.createThread(name, undefined, undefined, { started: true }).id
  mms.threads.mutateThreadData(id, () => ({
    messages: messages.map(message), tasks: [task], llmContext: createNativeContext(messages.map((text) => userMessage(text)))
  }))
  return id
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

const at = '2026-12-01T00:00:00.000Z'
/** A command a previous daemon left running: it can never report back. */
const runningCommand = (status: 'running' | 'interrupted'): ChatMessage => ({
  id: 'cmd', role: 'system', kind: 'mcp_tool_call', content: '', timestamp: at,
  toolCall: { title: 'Bash', summary: '', details: [], status: status === 'running' ? 'processing' : 'complete' },
  activity: { id: 'cmd', callId: 'call-cmd', toolName: 'Bash', kind: 'command', command: 'npm test', status, startedAt: at, ...(status === 'running' ? {} : { endedAt: at, output: 'closed elsewhere' }) }
}) as unknown as ChatMessage

it('takes the command as another process closed it while the thread was read, and writes nothing over it', async () => {
  const b = mms.threads.createThread('Restarted', undefined, undefined, { started: true }).id
  mms.threads.mutateThreadData(b, () => ({
    messages: [message('b0'), runningCommand('running')], llmContext: createNativeContext([userMessage('b0')])
  }))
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
