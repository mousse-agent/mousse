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
import type { ThreadRefPlaces } from '../../src/mms/refs/threadRefs'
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

  it('returns a thread’s link naming this computer by its computer id while it has others, so a bot’s link opens on each of them', async () => {
    const services = mms as unknown as { orchestrator: { mcpToolHost(): AppToolHost }; runEngine: Parameters<typeof appToolRegistry>[0] }
    const caller = mms.threads.createThread('Caller', undefined, undefined, { started: true })
    const target = mms.threads.createThread('CEO 2-page PDF', undefined, undefined, { started: true })
    const sent = await services.runEngine.dispatch({ kind: 'send', threadId: caller.id, clientRequestId: 'caller-send', source: 'gui' })
    if (sent.status !== 'accepted') throw new Error('caller run not accepted')
    services.runEngine.markStarting(sent.runId)
    services.runEngine.markRunning(sent.runId)
    const window = { mms, globalSequence: () => 0, connection: { id: 'c-gui', clientType: 'gui' } } as unknown as HandlerContext
    const { link: copied } = (await dispatchMethod(window, 'refs.threadLink', { thread: target.id })) as { link: string }
    const self = parseThreadLink(copied)!.split(':')[0]!
    expect(self).toMatch(/^cmp_/)

    // This computer with another of the user's computers, paired on the new networking (a pairing whose computer
    // proved its id): its thread links carry it, by the old networking's id for itself (`homeId`), which that computer
    // doesn't know it by (it names this one by an id of its own).
    const orchestrator = services.orchestrator as unknown as { remoteComputers?: unknown; threadRefPlaces: ThreadRefPlaces; setThreadRefPlaces(places: ThreadRefPlaces): void }
    orchestrator.remoteComputers = { computers: () => [{ node: PAIRING, name: 'Laptop', status: 'online' }] }
    const places = orchestrator.threadRefPlaces
    orchestrator.setThreadRefPlaces({ ...places, computers: () => ({ ...places.computers?.(), computerOf: (node: string) => (node === PAIRING ? THERE : undefined) }) as never })
    const host = services.orchestrator.mcpToolHost()
    const OLD_SELF = `nod_${'s'.repeat(26)}`
    let paired = true
    host.remoteThreads = {
      self: () => OLD_SELF,
      paired: () => paired,
      homeId: (id: string) => (paired && !id.includes(':') ? `${OLD_SELF}:${id}` : id),
      homes: () => [],
      reach: () => ({ local: true })
    } as unknown as AppToolHost['remoteThreads']
    const { registry, turns, request } = appToolRegistry(services.runEngine, host)
    turns.register(appTurn({ threadId: caller.id, runId: sent.runId }))
    const tool = (name: string, args: Record<string, unknown>) => registry.call(name, args, request({ threadId: caller.id, runId: sent.runId }))

    const read = await tool('thread_read', { threadId: target.id, view: 'summary' })
    expect(refusalOf(read), read.text).toBeUndefined()
    expect(JSON.parse(read.text).link).toBe(`mousse://thread/${self}:${target.id}`)
    // An agent passes that link back, as its guidance says: it is the same thread.
    const again = await tool('thread_read', { threadId: JSON.parse(read.text).link, view: 'summary' })
    expect(JSON.parse(again.text)).toMatchObject({ threadId: target.id })

    // With only computers of the old networking, which all name this one by its node, the link keeps it.
    orchestrator.remoteComputers = { computers: () => [{ node: `nod_${'v'.repeat(26)}`, name: 'Old desk', status: 'online' }] }
    const old = await tool('thread_read', { threadId: target.id, view: 'summary' })
    expect(JSON.parse(old.text).link).toBe(`mousse://thread/${OLD_SELF}:${target.id}`)

    // A computer with no other computer keeps the plain link.
    paired = false
    const alone = await tool('thread_read', { threadId: target.id, view: 'summary' })
    expect(JSON.parse(alone.text).link).toBe(`mousse://thread/${target.id}`)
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
