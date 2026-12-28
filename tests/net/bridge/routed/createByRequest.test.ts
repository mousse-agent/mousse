/**
 * A window names the create request of its new chat, never the chat: the chat's id follows from it (`threadIdOfRequest`),
 * so the window shows the chat before it is made, and asking again after a lost answer makes no second one. Over two real
 * daemons linked by Bridge, `owner` with a window of its own and `caller`, whose window makes chats on the owner.
 *
 * Inputs: the same request again, here and from the other computer; a request with another place, from the other
 * computer, or whose chat was deleted or is in the trash; what is no window or no UUID; a create whose answer is lost on
 * the way; a computer without access, or too old; and a private chat, by what the other computer is sent.
 */
import { execFileSync } from 'node:child_process'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { dispatchMethod } from '../../../../src/mms/protocol/handlers'
import { threadIdOfRequest } from '../../../../src/shared/newThreadId'
import type { Thread } from '../../../../src/shared/types'
import { repo } from './routedFixture'
import { cleanupAll, linked, scriptTurns, type ClientType } from './routerFixture'

let t: Awaited<ReturnType<typeof linked>>
beforeAll(async () => {
  t = await linked({ startDaemons: true })
  scriptTurns(t.owner, () => 'Done')
}, 120_000)
afterAll(cleanupAll)

/** A call of a window of the owner itself. */
const here = (method: string, params: Record<string, unknown>, clientType: ClientType = 'gui') => dispatchMethod({
  mms: t.owner,
  connection: { id: 'owner-window', clientType, capabilities: new Set(), binding: { profileId: t.owner.profileId, epoch: 1 } },
  globalSequence: () => t.owner.protocolSequence(),
  emitEvent: (type, data) => { if (type === 'threads.updated') t.owner.events.emit({ channel: 'threads:updated', data }) }
}, method, params) as Promise<any>
/** A new chat of a window on the owner: of its own window, or of the caller's. */
const make = (requestId: string, from: 'here' | 'afar' = 'here', params: Record<string, unknown> = {}): Promise<{ thread: Thread }> => from === 'here'
  ? here('threads.create', { name: 'New Chat', requestId, started: true, ...params })
  : t.dispatch('threads.create', { name: 'New Chat', requestId, node: t.node, ...params })
const all = () => t.owner.threads.listAllThreads()
const USED = { code: 'create_request_used', message: 'This chat could not be started. Send it again.' }

describe('a window’s create request', () => {
  it.each(['here', 'afar'] as const)('makes one chat, under the id the window works out, however often it is asked (%s)', async (from) => {
    const requestId = crypto.randomUUID()
    const id = await threadIdOfRequest(requestId)
    const before = all().length
    const [first, again] = await Promise.all([make(requestId, from), make(requestId, from)])
    const later = await make(requestId, from)
    expect([first, again, later].map(({ thread }) => thread.id)).toEqual(Array(3).fill(from === 'here' ? id : t.qualified(id)))
    expect(all()).toHaveLength(before + 1)
  })

  it('is refused for a chat made any other way: base branch, worktree, expiry and private are part of what it asks for', async () => {
    const path = repo()
    execFileSync('git', ['branch', 'next'], { cwd: path })
    const project = t.owner.projects.openProject(path)
    const asked = { projectId: project.id, worktreeEnabled: true, baseBranch: 'next', expiryMs: 3_600_000 }
    const requestId = crypto.randomUUID()
    const { thread } = await make(requestId, 'here', asked)
    const before = all().length
    for (const other of [{ worktreeEnabled: false, baseBranch: undefined }, { baseBranch: undefined }, { expiryMs: undefined }, { expiryMs: 86_400_000 }, { expiryStopsRun: true }, { localOnly: true }])
      await expect(make(requestId, 'here', { ...asked, ...other })).rejects.toMatchObject(USED)
    expect((await make(requestId, 'here', asked)).thread).toMatchObject({ id: thread.id, expiresAt: thread.expiresAt })
    expect(all()).toHaveLength(before)
  })

  it('is refused for another place, from another computer, and once its chat was deleted, also from the trash', async () => {
    const requestId = crypto.randomUUID()
    const { thread } = await make(requestId)
    const before = all().length
    const project = t.owner.projects.openProject(t.owner.getProfileHomeDir())
    for (const other of [{ projectId: project.id }, { localOnly: true }]) await expect(make(requestId, 'here', other)).rejects.toMatchObject(USED)
    expect(await t.refused(make(requestId, 'afar'))).toMatchObject(USED)
    await here('threads.archive', { threadId: thread.id, archived: true })
    await here('threads.delete', { threadId: thread.id })
    expect(await t.refused(make(requestId))).toMatchObject(USED)
    expect(all().filter(({ id }) => id !== thread.id)).toHaveLength(before - 1)
    expect(all().find(({ id }) => id === thread.id)?.deletedAt ?? 'gone').toBeTruthy()
  })

  it('is over when making its chat broke off half way: it is refused from then on, and another request makes one', async () => {
    const requestId = crypto.randomUUID()
    const id = await threadIdOfRequest(requestId)
    const { lifecycleStore } = t.owner.threads
    const register = lifecycleStore.registerTask.bind(lifecycleStore)
    const broken = vi.spyOn(lifecycleStore, 'registerTask').mockImplementation((task) => { register(task); throw new Error('The disk is full.') })
    await expect(make(requestId)).rejects.toThrow('The disk is full.')
    broken.mockRestore()
    expect(lifecycleStore.get(id)).toBeDefined()
    await expect(make(requestId)).rejects.toMatchObject(USED)
    expect((await make(crypto.randomUUID())).thread.id).not.toBe(id)
    expect(all().some((thread) => thread.id === id)).toBe(false)
  })

  it('never reaches a chat it did not make: one already there under its id is refused, and answers nothing of it', async () => {
    const requestId = crypto.randomUUID()
    t.owner.threads.createThread('Kept to itself', undefined, undefined, { id: await threadIdOfRequest(requestId), localOnly: true })
    for (const from of ['here', 'afar'] as const) {
      const refusal = await t.refused(make(requestId, from))
      expect(refusal).toMatchObject(USED)
      expect(JSON.stringify(refusal)).not.toContain('Kept to itself')
    }
  })

  it('is a window’s new UUID: any other value, and any other client, is refused with nothing made', async () => {
    const before = all().length
    const chat = t.thread()
    for (const requestId of [chat.id.slice(0, 8), 'x'.repeat(36), '']) await expect(make(requestId)).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(here('threads.create', { name: 'New Chat', requestId: crypto.randomUUID() }, 'cli')).rejects.toMatchObject({ code: 'invalid_params' })
    expect(all()).toHaveLength(before + 1)
  })
})

describe('on another computer', () => {
  it('a create whose answer is lost is the same chat when it is asked for again', async () => {
    const requestId = crypto.randomUUID()
    const before = all().length
    let lost = false
    const calls = t.watchCalls((method, _params, go) => {
      if (method !== 'threads.create' || lost) return undefined
      lost = true
      return go().then(() => { throw Object.assign(new Error('No answer came'), { code: 'outcome_uncertain' }) })
    })
    await expect(make(requestId, 'afar')).rejects.toMatchObject({ code: 'outcome_uncertain' })
    expect(all()).toHaveLength(before + 1)
    expect((await make(requestId, 'afar')).thread.id).toBe(t.qualified(await threadIdOfRequest(requestId)))
    expect(all()).toHaveLength(before + 1)
    calls.mockRestore()
  })

  it('makes nothing without access there, and says the same of a request it made as of a new one', async () => {
    const made = crypto.randomUUID()
    await make(made, 'afar')
    const before = all().length
    t.may('read')
    const [again, fresh] = [await t.refused(make(made, 'afar')), await t.refused(make(crypto.randomUUID(), 'afar'))]
    t.may('full')
    expect(again.code).not.toBe(USED.code)
    expect([again.code, again.message]).toEqual([fresh.code, fresh.message])
    expect(all()).toHaveLength(before)
  })

  it('is asked to update when it is too old to take the request, with nothing made there', async () => {
    const client = t.client()
    const versions = client.versions.bind(client)
    const older = vi.spyOn(client, 'versions').mockImplementation(async (node, session) => ({ ...await versions(node, session), 'threads.create': 10 }))
    const before = all().length
    await expect(make(crypto.randomUUID(), 'afar')).rejects.toMatchObject({ code: 'computer_outdated' })
    expect(all()).toHaveLength(before)
    older.mockRestore()
  })
})

describe('a private chat', () => {
  it('is private from its one create on: nothing the other computer is sent, or its windows hear, names it', async () => {
    const from = t.fabric.crossed.length
    const heard = t.events.length
    const requestId = crypto.randomUUID()
    const { thread } = await make(requestId, 'here', { localOnly: true })
    expect(thread).toMatchObject({ id: await threadIdOfRequest(requestId), localOnly: true })
    await here('orchestrator.send', { threadId: thread.id, content: 'The surprise party', requestId: 'private-send', source: 'gui', expect: { permissionMode: 'accept_edits' } })
    // An ordinary chat made and sent to after it does arrive, so what came before it would have too.
    const ordinary = (await make(crypto.randomUUID())).thread
    await here('orchestrator.send', { threadId: ordinary.id, content: 'The release notes', requestId: 'ordinary-send', source: 'gui', expect: { permissionMode: 'accept_edits' } })
    const sent = () => t.fabric.crossed.slice(from).map((row) => JSON.stringify(row.header) + row.parts.map((part) => Buffer.from(part).toString('utf8')).join('')).join('\n')
    const listed = async () => ((await t.dispatch('threads.list', {})) as { threads: Thread[] }).threads.map(({ id }) => id)
    await vi.waitFor(async () => {
      expect(await listed()).toContain(t.qualified(ordinary.id))
      expect(sent()).toContain(ordinary.id)
      expect(JSON.stringify(t.events.slice(heard))).toContain(ordinary.id)
    }, { timeout: 20_000 })
    for (const secret of [thread.id, requestId, 'surprise party']) {
      expect(sent()).not.toContain(secret)
      expect(JSON.stringify(t.events.slice(heard))).not.toContain(secret)
    }
    expect(await listed()).not.toContain(t.qualified(thread.id))
  }, 60_000)
})
