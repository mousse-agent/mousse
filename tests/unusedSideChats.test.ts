/**
 * Side chats nobody wrote in, in the service. Older versions made one with every press of New side chat; a window has
 * the leftovers deleted as it starts (`threads.discardUnusedSideChats`), and names those it holds a draft for.
 *
 * What a side chat can be, and whether it goes: untouched (goes, whether or not it still has `firstSendPending`, which
 * the first ones never had); with a message of its own, with a turn, named by the person, kept by the window, shown in
 * a window, or made moments ago (stays). Any thread that is not a side chat stays. All stay while another device works
 * with this computer: its window may hold a draft for one.
 *
 * Also the id a window gives a side chat it already shows (`thread.fork` `forkId`).
 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MousseMainService } from '../src/mms/MousseMainService'
import { dispatchMethod, type HandlerContext } from '../src/mms/protocol/handlers'

let home: string
let mms: MousseMainService

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'mousse-side-chats-'))
  process.env.MOUSSE_HOME = home
  mms = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'test' })
  await mms.start()
}, 60_000)

afterEach(async () => {
  vi.restoreAllMocks()
  await mms.stop()
  rmSync(home, { recursive: true, force: true })
  delete process.env.MOUSSE_HOME
}, 60_000)

const ask = (method: string, params: Record<string, unknown> = {}, clientType = 'gui') =>
  dispatchMethod({ mms, globalSequence: () => 0, connection: { id: `c-${clientType}`, clientType } } as unknown as HandlerContext, method, params)

async function finishRun(threadId: string) {
  const sent = await mms.runEngine.dispatch({ kind: 'send', starter: 'local', threadId, clientRequestId: `run:${threadId}`, source: 'gui' })
  if (sent.status !== 'accepted') throw new Error('send rejected')
  mms.runEngine.markStarting(sent.runId)
  mms.runEngine.markRunning(sent.runId)
  mms.runEngine.markTerminal(sent.runId, 'completed')
}

/** A thread with a finished turn: a prompt and its answer, which a side chat of it carries. */
async function parentThread() {
  const parent = mms.threads.createThread('Fix the build')
  const at = new Date().toISOString()
  mms.threads.saveThreadData(parent.id, { ...mms.threads.loadThreadData(parent.id), messages: [
    { id: 'u1', role: 'user', content: 'Fix the build', timestamp: at },
    { id: 'a1', role: 'assistant', content: 'Fixed.', timestamp: at }
  ] })
  await finishRun(parent.id)
  return parent.id
}

const sideChat = async (parentId: string, params: Record<string, unknown> = {}) =>
  ((await ask('thread.fork', { sourceThreadId: parentId, atRunOrdinal: 'latest_stable', sideChat: true, clientRequestId: randomUUID(), ...params })) as { threadId: string }).threadId

const listed = () => new Set(mms.threads.listAllThreads().map((thread) => thread.id))
const realNow = Date.now
const later = (minutes: number) => vi.spyOn(Date, 'now').mockImplementation(() => realNow() + minutes * 60_000)

describe('unused side chats', () => {
  it('go for good, and nothing a person wrote, named, runs or shows goes with them', async () => {
    const parent = await parentThread()
    const untouched = await sideChat(parent)
    const older = await sideChat(parent)
    mms.threads.updateThreadMeta(older, { firstSendPending: undefined })
    const written = await sideChat(parent)
    const data = mms.threads.loadThreadData(written)
    mms.threads.saveThreadData(written, { ...data, messages: [...data.messages, { id: 'own', role: 'user', content: 'Why?', timestamp: new Date().toISOString() }] })
    const ran = await sideChat(parent)
    await finishRun(ran)
    const named = await sideChat(parent)
    mms.threads.updateThreadMeta(named, { name: 'Ideas', titleSource: 'user' })
    const drafted = await sideChat(parent)
    const shown = await sideChat(parent)
    await ask('threads.focus', { threadId: shown, focused: true })
    const plainFork = ((await ask('thread.fork', { sourceThreadId: parent, atRunOrdinal: 'latest_stable', clientRequestId: randomUUID() })) as { threadId: string }).threadId
    const folder = mms.threads.getThreadDir(untouched)
    const keep = [written, ran, named, drafted, shown, plainFork, parent]

    // Made moments ago: its first message may be on its way.
    await ask('threads.discardUnusedSideChats', { keep: [drafted] })
    expect([...listed()].sort()).toEqual([...keep, untouched, older].sort())

    later(11)
    await ask('threads.discardUnusedSideChats', { keep: [drafted] })
    expect([...listed()].sort()).toEqual([...keep].sort())
    await mms.deletesSettled()
    expect(existsSync(folder)).toBe(false)
  }, 60_000)

  it('all stay while another device works with this computer, or while that is not known yet', async () => {
    const parent = await parentThread()
    const untouched = await sideChat(parent)
    later(11)
    const peers = vi.spyOn(mms.netEngine, 'peerRows').mockReturnValue([{}] as unknown as ReturnType<typeof mms.netEngine.peerRows>)
    await ask('threads.discardUnusedSideChats', { keep: [] })
    peers.mockReturnValue([])
    const known = vi.spyOn(mms.netEngine, 'settled').mockReturnValue(false)
    await ask('threads.discardUnusedSideChats', { keep: [] })
    expect(listed().has(untouched)).toBe(true)
    known.mockReturnValue(true)
    await ask('threads.discardUnusedSideChats', { keep: [] })
    expect(listed().has(untouched)).toBe(false)
  }, 60_000)

  it('go only when a window of this computer asks', async () => {
    const parent = await parentThread()
    const untouched = await sideChat(parent)
    later(11)
    for (const caller of ['cli', 'bridge', 'test']) await expect(ask('threads.discardUnusedSideChats', { keep: [] }, caller)).rejects.toMatchObject({ code: 'forbidden' })
    expect(listed().has(untouched)).toBe(true)
  }, 60_000)
})

describe('a side chat made under the id its window shows it by', () => {
  it('is that one chat however often it is asked for, and never takes the id of a thread there is', async () => {
    const parent = await parentThread()
    const forkId = randomUUID()
    expect(await sideChat(parent, { forkId, clientRequestId: forkId })).toBe(forkId)
    expect(await sideChat(parent, { forkId, clientRequestId: forkId })).toBe(forkId)
    expect(mms.threads.listAllThreads().filter((thread) => thread.lineage?.parentThreadId === parent)).toHaveLength(1)

    await expect(sideChat(parent, { forkId: parent })).rejects.toThrow('already exists')
    expect(mms.threads.loadThreadData(parent).messages.map((message) => message.content)).toEqual(['Fix the build', 'Fixed.'])
    // It names a folder: only the UUID of a side chat is taken.
    for (const params of [{ forkId: '../escape' }, { forkId: randomUUID(), sideChat: false }])
      await expect(sideChat(parent, params)).rejects.toMatchObject({ code: 'invalid_params' })
  }, 60_000)
})
