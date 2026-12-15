/**
 * Copy link and a link click at the service, with networking off (`docs/plans/computer-ids.md`, slice 6): the link
 * names this computer by its id, and the same text opens the thread here, from a window and from the command line.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { MousseMainService } from '../../src/mms/MousseMainService'
import { dispatchMethod, type HandlerContext } from '../../src/mms/protocol/handlers'
import type { ProtocolClientType } from '../../src/mms/protocol/types'
import { parseThreadLink } from '../../src/shared/threadLink'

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

describe('a link copied with networking off', () => {
  let home: string
  let mms: MousseMainService

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'mousse-thread-refs-'))
    process.env.MOUSSE_HOME = home
    mms = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'test' })
    await mms.start()
  })

  afterEach(async () => {
    await mms.stop()
    rmSync(home, { recursive: true, force: true })
    delete process.env.MOUSSE_HOME
  })

  const as = (clientType: ProtocolClientType) => (method: string, params: Record<string, unknown>) =>
    dispatchMethod({ mms, globalSequence: () => 0, connection: { id: `c-${clientType}`, clientType } } as unknown as HandlerContext, method, params)

  it('pastes and opens on this computer, from a window and the command line', async () => {
    const window = as('gui')
    const thread = mms.threads.createThread('Copied', undefined, undefined, { started: true })
    const self = mms.computer.id()!
    expect(self).toMatch(/^cmp_/)
    const { link } = (await window('refs.threadLink', { thread: thread.id })) as { link: string }
    expect(link).toBe(`mousse://thread/${self}:${thread.id}`)

    // Pasted into a message and clicked: the window asks where it opens, then opens the thread here.
    const ref = parseThreadLink(link)!
    expect(await window('refs.openThread', { ref })).toEqual({ threadId: thread.id })
    // The command line reads it by the same reference, as any call that names a thread does.
    expect(await as('cli')('threads.get', { threadId: ref })).toMatchObject({ thread: { id: thread.id, name: 'Copied' } })
  }, 60_000)

  it('says a thread here was deleted, and that a computer it never paired with is not one it is connected to', async () => {
    const window = as('gui')
    const self = mms.computer.id()!
    expect(await window('refs.openThread', { ref: `${self}:never-here` })).toEqual({
      failed: { reason: 'deleted_here', sentence: 'This thread was deleted.' }
    })
    const other = `cmp_${'a'.repeat(26)}:thread-1`
    const notConnected = "This is on a computer this device isn't connected to."
    expect(await window('refs.openThread', { ref: other })).toEqual({ failed: { reason: 'unknown_computer', sentence: notConnected } })
    await expect(as('cli')('threads.get', { threadId: other })).rejects.toMatchObject({ code: 'unknown_computer', message: notConnected })
  }, 60_000)
})

describe('a reference to a thread another computer no longer shares', () => {
  let home: string
  let mms: MousseMainService

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'mousse-thread-refs-'))
    process.env.MOUSSE_HOME = home
    mms = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'test' })
    await mms.start()
  })

  afterEach(async () => {
    await mms.stop()
    rmSync(home, { recursive: true, force: true })
    delete process.env.MOUSSE_HOME
  })

  it('says resolve’s not-found sentence from the command line, not the bare "Thread not found"', async () => {
    const { three } = await import('./threeComputers')
    const { DomainRpcError } = await import('../../src/mms/protocol/domainRegistry')
    const { a, b } = await three()
    const routed: unknown[] = []
    // This service plays B: A is one of its paired computers, online, and A answers `not_found`.
    const overrides: Record<string, unknown> = {
      computer: { id: () => b.id },
      netEngine: { computers: () => b.computers },
      peers: { online: () => true },
      threadRouter: {
        dispatch: async (_ctx: unknown, _method: string, params: unknown) => {
          routed.push(params)
          throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId: 'missing' })
        }
      }
    }
    const asB = new Proxy(mms, {
      get(target, key, receiver) {
        if (typeof key === 'string' && key in overrides) return overrides[key]
        const value = Reflect.get(target, key, receiver)
        return typeof value === 'function' ? value.bind(target) : value
      }
    })
    const cli = { mms: asB, globalSequence: () => 0, connection: { id: 'c-cli', clientType: 'cli' } } as unknown as HandlerContext
    await expect(dispatchMethod(cli, 'threads.get', { threadId: `${a.id}:missing` })).rejects.toMatchObject({
      code: 'thread_not_found',
      message: "Deleted, or A desk doesn't share it with this device."
    })
    expect(routed).toEqual([{ threadId: `${b.rows.get('A')}:missing` }])
  }, 60_000)
})

describe('a call that names threads here by their references', () => {
  let f: ReturnType<typeof import('../fixtures/gitFoundation').gitFoundationFixture>
  let mms: MousseMainService

  beforeEach(async () => {
    const { git, gitFoundationFixture } = await import('../fixtures/gitFoundation')
    f = gitFoundationFixture()
    git(f.repo, 'config', 'core.hooksPath', join(f.root, 'no-hooks'))
    git(f.repo, 'config', 'commit.gpgsign', 'false')
    writeFileSync(join(f.repo, 'a.txt'), 'one\ntwo\n')
    git(f.repo, 'add', 'a.txt')
    git(f.repo, 'commit', '-qm', 'lines')
    mms = await MousseMainService.create({ homeDir: f.home, headless: true, ownerKind: 'test' })
    await mms.start()
  }, 30_000)

  afterEach(async () => {
    await mms.stop()
    f.dispose()
  })

  /** A window's call, with what it emits and what the service is asked to stop before a delete. */
  function window() {
    const events: Array<[string, unknown]> = []
    const stopped: string[] = []
    const real = mms as unknown as { stopThreadBeforeDelete?: (id: string, options: unknown) => Promise<void> }
    const service = new Proxy(mms, {
      get(target, key, receiver) {
        if (key === 'stopThreadBeforeDelete') return async (id: string, options: unknown) => { stopped.push(id); await real.stopThreadBeforeDelete?.(id, options) }
        const value = Reflect.get(target, key, receiver)
        return typeof value === 'function' ? value.bind(target) : value
      }
    })
    const ctx = { mms: service, globalSequence: () => 0, connection: { id: 'c-gui', clientType: 'gui' }, emitEvent: (type: string, data: unknown) => events.push([type, data]) } as unknown as HandlerContext
    return { call: (method: string, params: Record<string, unknown>) => dispatchMethod(ctx, method, params), events, stopped }
  }
  const refOf = (threadId: string) => `${mms.computer.id()}:${threadId}`

  it('Undo by reference undoes, and the project folder is told, by the thread’s id here', async () => {
    const project = mms.projects.openProject(f.repo)
    const thread = mms.threads.createThread('In the folder', project.id, undefined, { worktreeEnabled: false })
    const { call, events } = window()
    writeFileSync(join(f.repo, 'a.txt'), 'one\nTWO\n')
    const { files } = (await call('git.changes', { threadId: thread.id })) as { files: Array<{ path: string; version: string }> }
    await call('git.revert', { threadId: thread.id, path: 'a.txt', version: files.find((file) => file.path === 'a.txt')!.version })
    events.length = 0
    await expect(call('actions.undoLatest', { threadId: refOf(thread.id) })).resolves.toMatchObject({ actionId: expect.any(String) })
    expect(events).toContainEqual(['git.selectionChanged', { projectId: project.id, threadId: thread.id }])
  }, 60_000)

  it('Delete by reference stops the thread first, as Delete by its id does', async () => {
    const thread = mms.threads.createThread('Archived', undefined, undefined, { started: true })
    await window().call('threads.archive', { threadId: thread.id, archived: true })
    const { call, stopped } = window()
    await call('threads.delete', { threadId: refOf(thread.id) })
    expect(stopped).toEqual([thread.id])
  }, 60_000)

  it('reorders threads named by their references', async () => {
    const a = mms.threads.createThread('A', undefined, undefined, { started: true })
    const b = mms.threads.createThread('B', undefined, undefined, { started: true })
    const { call } = window()
    await call('threads.reorder', { threadIds: [refOf(b.id), refOf(a.id)] })
    const order = (id: string) => mms.threads.getThread(id)!.order
    expect(order(b.id)).toBeLessThan(order(a.id))
  }, 60_000)
})
