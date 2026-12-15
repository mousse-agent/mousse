/**
 * The agent tools take a thread reference (`cmp_<computer>:<thread>`, what Copy reference writes) as a window does
 * (`docs/plans/computer-ids.md`, slice 6): one naming this computer is the thread here, one naming another computer is
 * that computer's thread through this one's pairing with it, and one that can't open is refused with `resolve`'s
 * sentence. One edge (`declaredThreadArgs`) reads it for every tool and every argument that names a thread.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { MousseMainService } from '../../src/mms/MousseMainService'
import { dispatchMethod, type HandlerContext } from '../../src/mms/protocol/handlers'
import type { AppToolHost } from '../../src/mms/run/mcp/appTools'
import { declaredThreadArgs, type ThreadHomes } from '../../src/mms/run/mcp/appTools/threadHomes'
import { parseThreadLink } from '../../src/shared/threadLink'
import type { Ref } from '../../src/shared/ref'
import { appToolRegistry, appTurn, refusalOf } from '../run/appToolsFixture'

// The services started here make no outside fetches (a model catalog, package versions): refused at once, so none is
// left open when a test ends (#3201). Calls to this computer go through.
const realFetch = globalThis.fetch
beforeAll(() => {
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url)
    if (url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '::1') return realFetch(input, init)
    return Promise.reject(new TypeError(`No outside fetches in this test: ${url.hostname}`))
  })
})
afterAll(() => vi.unstubAllGlobals())

const PAIRING = `nod_${'p'.repeat(26)}`
const THERE = `cmp_${'b'.repeat(26)}`
const UNKNOWN = `cmp_${'c'.repeat(26)}`

describe('a copied reference in an agent tool', () => {
  let home: string
  let mms: MousseMainService

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'mousse-thread-ref-tools-'))
    process.env.MOUSSE_HOME = home
    mms = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'test' })
    await mms.start()
  })

  afterEach(async () => {
    await mms.stop()
    rmSync(home, { recursive: true, force: true })
    delete process.env.MOUSSE_HOME
  })

  it('reads the thread here by the reference and the link Copy reference wrote, in every tool that names a thread', async () => {
    const services = mms as unknown as { orchestrator: { mcpToolHost(): AppToolHost }; runEngine: Parameters<typeof appToolRegistry>[0] }
    const caller = mms.threads.createThread('Caller', undefined, undefined, { started: true })
    const target = mms.threads.createThread('Design notes', undefined, undefined, { started: true })
    const sent = await services.runEngine.dispatch({ kind: 'send', threadId: caller.id, clientRequestId: 'caller-send', source: 'gui' })
    if (sent.status !== 'accepted') throw new Error('caller run not accepted')
    services.runEngine.markStarting(sent.runId)
    services.runEngine.markRunning(sent.runId)
    const { registry, turns, request } = appToolRegistry(services.runEngine, services.orchestrator.mcpToolHost())
    turns.register(appTurn({ threadId: caller.id, runId: sent.runId }))
    const tool = (name: string, args: Record<string, unknown>) => registry.call(name, args, request({ threadId: caller.id, runId: sent.runId }))

    // What Copy reference puts on the clipboard.
    const window = { mms, globalSequence: () => 0, connection: { id: 'c-gui', clientType: 'gui' } } as unknown as HandlerContext
    const { link } = (await dispatchMethod(window, 'refs.threadLink', { thread: target.id })) as { link: string }
    const ref = parseThreadLink(link)!
    expect(ref).toMatch(/^cmp_/)

    for (const given of [ref, link]) {
      const read = await tool('thread_read', { threadId: given, view: 'summary' })
      expect(refusalOf(read), read.text).toBeUndefined()
      expect(JSON.parse(read.text)).toMatchObject({ threadId: target.id, view: 'summary' })
    }
    const queue = await tool("queue_list", { threadId: ref })
    expect(refusalOf(queue), queue.text).toBeUndefined()

    // One that can't open says why, in `resolve`'s words.
    const unknown = await tool('thread_read', { threadId: `${UNKNOWN}:t1` })
    expect(refusalOf(unknown)?.message).toBe("This is on a computer this device isn't connected to.")
    const deleted = await tool('thread_read', { threadId: `${ref.split(':')[0]}:never-here` })
    expect(refusalOf(deleted)?.message).toBe('This thread was deleted.')
  }, 60_000)
})

describe('the edge every tool call passes', () => {
  const homes: ThreadHomes = {
    self: () => undefined,
    paired: () => true,
    here: () => false,
    localOnly: () => false,
    elsewhere: () => [],
    ref: (ref: Ref) => (ref.computer === THERE ? { threadId: `${PAIRING}:${ref.id}`, notFound: 'Deleted, or Laptop doesn’t share it with this device.' } : { failed: { reason: 'unknown_computer', sentence: 'x' } })
  }

  it('names another computer’s thread through this computer’s pairing, in any argument that names a thread', () => {
    expect(declaredThreadArgs('thread_read', { threadId: `mousse://thread/${THERE}:t1` }, homes)).toEqual({ args: { threadId: `${PAIRING}:t1` }, here: false })
    expect(declaredThreadArgs('thread_send', { thread: `${THERE}:t1`, content: 'hi' }, homes).args).toEqual({ thread: `${PAIRING}:t1`, content: 'hi' })
    expect(declaredThreadArgs('thread_create', { parentThreadId: `${THERE}:t1` }, homes).args).toEqual({ parentThreadId: `${PAIRING}:t1` })
    // A title or any other text is not a reference, and stays as it is.
    expect(declaredThreadArgs('thread_send', { thread: 'Design notes', content: `${THERE}:t1` }, homes).args).toEqual({ thread: 'Design notes', content: `${THERE}:t1` })
  })
})
