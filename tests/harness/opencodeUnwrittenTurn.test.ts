/**
 * A bot's turn in a chat Group on OpenCode (`TurnInput.unwritten`): the life of the server it runs on, and of the user's
 * sign-in there. The driver is the real one; the server is a stand-in (`fakeOpencodeServer`). What the real OpenCode
 * leaves on disk is checked in `tests/live/opencodeServer.test.ts`.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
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
/** Asked at each server's start: what it waits for. */
let hold: (() => Promise<void> | undefined) | undefined
/** Holds a server's start until it resolves. */
let starting: Promise<void> | undefined
const signIn = (n: number, expires = Date.now() + 3_600_000) => ({ type: 'oauth', methodID: 'm', access: `access-${n}`, refresh: `refresh-${n}`, expires })
const sign = (value: unknown) => { const db = new DatabaseSync(database); db.prepare('UPDATE credential SET value = ?').run(JSON.stringify(value)); db.close() }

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
  starting = hold = undefined
  const driver = opencodeDriver({
    startServer: async (launch, signal) => {
      await starting
      await hold?.()
      const started = await fake.start(launch, signal)
      up += 1
      // The stand-in is one server for all: closing one must not end the others.
      let exit!: () => void
      const exited = new Promise<void>((resolve) => { exit = resolve })
      return { ...started, exited, close: () => { up -= 1; exit() } }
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

const turn = (threadId = 'groups', signal = new AbortController().signal) => runtime.adapter.startTurn(
  { runId: 'r', attemptId: 'a', threadId, instanceId: 'opencode:opencode', llmProvider: '', model: 'anthropic/claude-haiku-5-5', modelPinned: true, mode: 'agent', permissionMode: 'ask', prompt: 'hi', unwritten: true, messages: [], cwd: join(root, 'files'), headEntryId: null, signal } as never,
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
  const unhandled: unknown[] = []
  const heard = (error: unknown) => unhandled.push(error)
  process.on('unhandledRejection', heard)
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
  process.off('unhandledRejection', heard)
  expect(unhandled).toEqual([])
})

it('lets their own server renew a sign-in that is about to end, once for turns at the same time, and asks it nothing of the Group', async () => {
  sign(signIn(1, Date.now() + 30_000))
  fake.onGenerate = () => sign(signIn(2, Date.now() + 3_600_000))
  expect((await Promise.all([turn('one'), turn('two')])).map((result) => result.text)).toEqual(['ok', 'ok'])
  const generated = fake.calls.filter((call) => call.path.endsWith('/generate'))
  expect(generated.map((call) => call.body)).toEqual([{ prompt: 'Reply with OK.' }])
  const session = generated[0]!.path.split('/')[3]
  expect(fake.calls.some((call) => call.method === 'DELETE' && call.path.endsWith(`/${session}`))).toBe(true)
  expect(fake.calls.filter((call) => call.method === 'POST' && call.path === '/api/credential').map((call) => (call.body!.value as { access: string }).access)).toEqual(['access-2', 'access-2'])
  expect(fake.launches.filter((launch) => launch.env?.OPENCODE_DB !== ':memory:')).toHaveLength(1)
  // Only their own server is still up.
  expect(up).toBe(1)
})

it.each(['the turn is stopped', 'Mousse stops'] as const)('asks their own server for nothing any more once %s, though that was still starting', async (how) => {
  sign(signIn(1, Date.now() + 30_000))
  await runtime.stop()
  let go!: () => void
  // The first server is the turn's own; theirs is held.
  let servers = 0
  hold = () => (++servers === 2 ? new Promise<void>((resolve) => { go = resolve }) : undefined)
  const stop = new AbortController()
  const running = later(turn('groups', stop.signal))
  await vi.waitFor(() => expect(go).toBeTruthy())
  if (how === 'Mousse stops') await runtime.stop()
  else stop.abort()
  await running.catch(() => undefined)
  go()
  await new Promise((resolve) => setTimeout(resolve, 200))
  expect(fake.calls.filter((call) => call.path === '/api/session' || call.path.endsWith('/generate'))).toEqual([])
  if (how === 'Mousse stops') expect(up).toBe(0)
})

it('asks nothing of their server when they changed accounts while it started, and keeps the turn on its own', async () => {
  sign(signIn(1, Date.now() + 30_000))
  let servers = 0
  hold = () => {
    if (++servers !== 2) return undefined
    const db = new DatabaseSync(database)
    db.prepare("INSERT INTO credential VALUES ('other', 'anthropic', ?, 1, 2, 2)").run(JSON.stringify(signIn(9)))
    db.prepare("UPDATE credential SET active = 0 WHERE id = 'theirs'").run()
    db.close()
    return undefined
  }
  expect((await turn()).text).toBe('ok')
  expect(fake.calls.some((call) => call.path.endsWith('/generate'))).toBe(false)
  expect(fake.calls.filter((call) => call.method === 'POST' && call.path === '/api/credential').map((call) => (call.body!.value as { access: string }).access)).toEqual(['access-1'])
})

it('is an error, not an empty answer, when its server is stopped while the bot answers', async () => {
  fake.onPrompt = () => void runtime.stop()
  await expect(turn()).rejects.toThrow('stopped while the bot answered')
  expect(up).toBe(0)
})
