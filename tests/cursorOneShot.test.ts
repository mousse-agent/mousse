/**
 * `cursor:sdk`'s transport (`harness/cursor/oneShot.ts`) on the real host entry, started in its place by the real
 * driver, with a fake `@cursor/sdk` that scripts the run: the agent it asks for, the answer, a tool the run reports, a
 * refused key, a reply that is only a transport error, and an entry that changed before the request left.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { cursorEntryEnv } from '../src/mms/harness/cursor/oneShot'
import { cursorDriver } from '../src/mms/harness/drivers/cursor'
import type { DriverContext, DriverRuntime } from '../src/mms/harness/driver'
import { instanceEnv } from '../src/mms/harness/env'
import { classifyOneShotFailure } from '../src/mms/harness/oneShot/runner'
import { InstanceVault } from '../src/mms/harness/vault'
import { UserQuestionService } from '../src/mms/orchestrator/UserQuestionService'
import { placesLeft, recordingEvents } from './harness/realOpencode'
import { cursorHostScript } from './harness/realCursor'

const FAKE_SDK = join(__dirname, 'harness', 'fakeCursorSdk.cjs')
let hostScript: string
beforeAll(async () => {
  hostScript = await cursorHostScript()
}, 60_000)

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

function setup(key: string | null = 'entry-key') {
  const profile = mkdtempSync(join(tmpdir(), 'mousse-cursor-one-shot-'))
  const log = join(profile, 'sdk-calls.ndjson')
  const stateDir = join(profile, 'harness', 'cursor-work')
  if (key) new InstanceVault(join(stateDir, 'secrets.json')).set('apiKey', key)
  const context: DriverContext = {
    instanceId: 'cursor:work',
    builtIn: false,
    config: { home: 'default', displayName: 'Work' },
    env: instanceEnv({ instanceId: 'cursor:work', driver: 'cursor', configRevision: 0, searchPath: [], base: { ...process.env, CURSOR_API_KEY: 'ambient-key' } }),
    profileHome: profile,
    installationHome: profile,
    stateDir,
    questions: new UserQuestionService(),
    findBinary: () => undefined,
    changed: () => {}
  }
  const runtime: DriverRuntime = cursorDriver({ hostScript, hostEnv: { MOUSSE_CURSOR_SDK_MODULE: FAKE_SDK, MOUSSE_FAKE_CURSOR_LOG: log } }).create(context)
  cleanups.push(() => {
    runtime.stop()
    rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  })
  const calls = (): Array<Record<string, unknown>> => {
    try {
      return readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>)
    } catch {
      return []
    }
  }
  /** One request whose whole text is `prompt` (the fake SDK scripts its run by it). */
  const send = (prompt: string, model = 'default', sending?: () => void) => {
    const { seen, events } = recordingEvents()
    const sent = runtime.oneShotTransport!({ model }).send({ model, system: '', prompt }, { ...events, sending: () => { sending?.(); events.sending() } }, AbortSignal.timeout(30_000))
    return { seen, sent }
  }
  return { profile, calls, send }
}

const failureOf = (sent: Promise<string>) => sent.then(() => undefined, (error: unknown) => error)

describe('cursor:sdk on a host of its own', () => {
  it('sends nothing when the entry changed before the request left, and leaves no place', async () => {
    const { profile, calls, send } = setup()
    const stale = Object.assign(new Error('changed'), { code: 'binding_stale' })
    const { seen, sent } = send('name this', 'default', () => { throw stale })
    expect(await failureOf(sent)).toBe(stale)
    expect(seen.sent).toBe(0)
    expect(calls().filter((call) => call.call === 'create' || call.call === 'send')).toEqual([])
    expect(placesLeft(profile)).toEqual([])
  }, 60_000)

  it('does not start without a key', async () => {
    const { profile, send } = setup(null)
    const { seen, sent } = send('name this')
    expect(classifyOneShotFailure(await failureOf(sent))).toBe('signed_out')
    expect(seen.launched).toEqual([])
    expect(placesLeft(profile)).toEqual([])
  })

  it('keeps none of the entry’s Cursor, host or Electron variables', () => {
    expect(cursorEntryEnv({ CURSOR_API_KEY: 'k', cursor_backend_url: 'u', MOUSSE_CURSOR_SDK_MODULE: 'm', ELECTRON_RUN_AS_NODE: '0', HTTPS_PROXY: 'p' })).toEqual({ HTTPS_PROXY: 'p' })
  })
})
