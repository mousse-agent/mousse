/**
 * A bot's turn in a chat Group on OpenCode (`TurnInput.unwritten`): the life of the server it runs on, and of the user's
 * sign-in there. The driver is the real one; the server is a stand-in (`fakeOpencodeServer`). What the real OpenCode
 * leaves on disk is checked in `tests/live/opencodeServer.test.ts`.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it } from 'vitest'
import type { DriverRuntime } from '../../src/mms/harness/driver'
import { opencodeDriver } from '../../src/mms/harness/drivers/opencode'
import { instanceEnv } from '../../src/mms/harness/env'
import { noDelivery } from '../../src/mms/orchestrator/DeliveryController'
import { UserQuestionService } from '../../src/mms/orchestrator/UserQuestionService'
import { fakeOpencodeServer, type FakeOpencode } from './fakeOpencodeServer'

let root: string
let database: string
let fake: FakeOpencode
let runtime: DriverRuntime
/** Servers up now. */
let up: number
/** Holds a server's start until it resolves. */
let starting: Promise<void> | undefined
const signIn = (n: number, expires = Date.now() + 30_000) => ({ type: 'oauth', methodID: 'm', access: `access-${n}`, refresh: `refresh-${n}`, expires })
const theirs = () => { const db = new DatabaseSync(database, { readOnly: true }); try { return JSON.parse(String(db.prepare('SELECT value FROM credential').get()!.value)) as unknown } finally { db.close() } }

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'mousse-opencode-unwritten-'))
  for (const name of ['state', 'files']) mkdirSync(join(root, name))
  database = join(root, 'opencode.db')
  const db = new DatabaseSync(database)
  db.exec('CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, value TEXT NOT NULL, active INTEGER, time_created INTEGER, time_updated INTEGER)')
  db.prepare("INSERT INTO credential VALUES ('theirs', 'anthropic', ?, 1, 1, 1)").run(JSON.stringify(signIn(1)))
  db.close()
  const binary = join(root, process.platform === 'win32' ? 'opencode.exe' : 'opencode')
  writeFileSync(binary, '', { mode: 0o755 })
  fake = await fakeOpencodeServer()
  up = 0
  starting = undefined
  const driver = opencodeDriver({
    startServer: async (launch, signal) => {
      await starting
      const started = await fake.start(launch, signal)
      up += 1
      return { ...started, close: () => { up -= 1; started.close() } }
    }
  })
  runtime = driver.create({
    instanceId: 'opencode:opencode', builtIn: false, config: driver.decodeConfig({ binaryPath: binary, env: { OPENCODE_DB: database } }),
    env: instanceEnv({ instanceId: 'opencode:opencode', driver: 'opencode', configRevision: 0, searchPath: [], base: { PATH: '' } }),
    profileHome: join(root, 'state'), installationHome: join(root, 'state'), stateDir: join(root, 'state'), questions: new UserQuestionService(),
    findBinary: () => undefined, changed: () => {}, signedOut: () => false, saveLaunch: async () => {}
  })
})
afterEach(async () => { await runtime.stop(); await fake.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) })

const turn = (threadId = 'groups') => runtime.adapter.startTurn(
  { runId: 'r', attemptId: 'a', threadId, instanceId: 'opencode:opencode', llmProvider: '', model: 'anthropic/claude-haiku-5-5', modelPinned: true, mode: 'agent', permissionMode: 'ask', prompt: 'hi', unwritten: true, messages: [], cwd: join(root, 'files'), headEntryId: null, signal: new AbortController().signal } as never,
  { text: () => {}, thinking: () => {}, tool: () => {}, progress: () => {}, providerRef: () => {}, usage: () => {}, providerMetrics: () => {}, status: () => {}, toolAwaiting: () => {} } as never,
  { delivery: noDelivery(), heartbeat: () => {} } as never,
  { tools: {}, bot: { check: () => ({ ok: true }) }, context: { headEntryIdAfterTurn: (text: string) => text } } as never
)
const prompts = () => fake.calls.filter((call) => call.path.endsWith('/prompt'))
const later = <T>(work: Promise<T>) => { work.catch(() => undefined); return work }

it('runs each turn on a server of its own with nothing on disk, which ends with it, and keeps no session', async () => {
  expect((await turn()).text).toBe('ok')
  expect(up).toBe(0)
  expect((await turn()).text).toBe('ok')
  expect(up).toBe(0)
  expect(fake.launches.map((launch) => launch.env?.OPENCODE_DB)).toEqual([':memory:', ':memory:'])
  const saved = readdirSync(join(root, 'state'), { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => readFileSync(join(entry.parentPath, entry.name), 'utf8')).join()
  expect(saved).not.toMatch(/ses_|groups/)
})

it.each(['the server starts', 'it is handed the sign-in'] as const)('starts nothing any more when Mousse stops while %s', async (when) => {
  let go!: () => void
  const gate = new Promise<void>((resolve) => { go = resolve })
  if (when === 'the server starts') starting = gate
  else fake.credentialGate = gate
  const running = later(turn())
  await new Promise((resolve) => setTimeout(resolve, 100))
  const stopped = runtime.stop()
  await new Promise((resolve) => setTimeout(resolve, 50))
  go()
  await stopped
  await expect(running).rejects.toThrow()
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(up).toBe(0)
  expect(prompts()).toEqual([])
  expect(fake.launches.length).toBeLessThanOrEqual(1)
})

it.each(['its turn ends', 'Mousse stops'] as const)('saves a renewed sign-in when %s, though their database is busy just then', async (when) => {
  const renewed = signIn(2, Date.now() + 3_600_000)
  const busy = new DatabaseSync(database)
  let free: Promise<void> | undefined
  fake.onPrompt = (session) => {
    fake.credentials[0]!.value = renewed
    busy.exec('BEGIN IMMEDIATE')
    // Longer than one try waits (`SIGN_IN_BUSY_MS`).
    free = new Promise((resolve) => setTimeout(() => { busy.exec('ROLLBACK'); busy.close(); resolve() }, 3_000))
    if (when === 'its turn ends') fake.reply(session.id, 'ok')
    else void runtime.stop()
  }
  const running = later(turn())
  if (when === 'its turn ends') expect((await running).text).toBe('ok')
  else await expect(running).rejects.toThrow()
  await free
  expect(theirs()).toEqual(renewed)
  expect(up).toBe(0)
}, 30_000)
