/**
 * A side chat as the service makes it (`thread.fork` with `sideChat`), as its window counts on: it has the id the window
 * already shows it by (`forkId`), and its list row tells whether a message of its own was ever saved.
 */
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { MousseMainService } from '../src/mms/MousseMainService'
import { dispatchMethod, type HandlerContext } from '../src/mms/protocol/handlers'

let home: string
let mms: MousseMainService

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'mousse-side-chat-'))
  process.env.MOUSSE_HOME = home
  mms = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'test' })
  await mms.start()
}, 60_000)

afterEach(async () => {
  await mms.stop()
  rmSync(home, { recursive: true, force: true })
  delete process.env.MOUSSE_HOME
}, 60_000)

/** A thread with a finished turn: a prompt and its answer, which a side chat of it carries. */
async function parentThread() {
  const parent = mms.threads.createThread('Fix the build')
  const timestamp = new Date().toISOString()
  mms.threads.saveThreadData(parent.id, { ...mms.threads.loadThreadData(parent.id), messages: [
    { id: 'u1', role: 'user', content: 'Fix the build', timestamp },
    { id: 'a1', role: 'assistant', content: 'Fixed.', timestamp }
  ] })
  const sent = await mms.runEngine.dispatch({ kind: 'send', starter: 'local', threadId: parent.id, clientRequestId: 'run', source: 'gui' })
  if (sent.status !== 'accepted') throw new Error('send rejected')
  mms.runEngine.markStarting(sent.runId)
  mms.runEngine.markRunning(sent.runId)
  mms.runEngine.markTerminal(sent.runId, 'completed')
  return parent.id
}

const sideChat = async (sourceThreadId: string, params: Record<string, unknown> = {}) =>
  ((await dispatchMethod({ mms, globalSequence: () => 0, connection: { id: 'c', clientType: 'gui' } } as unknown as HandlerContext, 'thread.fork',
    { sourceThreadId, atRunOrdinal: 'latest_stable', sideChat: true, clientRequestId: randomUUID(), ...params })) as { threadId: string }).threadId
const row = (id: string) => mms.threads.listAllThreads().find((thread) => thread.id === id)!

it('is one chat under the id its window gave it however often it is asked for, and never takes the id of a thread there is', async () => {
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

it('keeps the time it was made on its row until a message of its own is saved, even one with no words', async () => {
  const id = await sideChat(await parentThread())
  expect(row(id)).toMatchObject({ firstSendPending: true, updatedAt: row(id).createdAt })
  await new Promise((resolve) => setTimeout(resolve, 5))
  const data = mms.threads.loadThreadData(id)
  mms.threads.saveThreadData(id, { ...data, messages: [...data.messages, { id: 'own', role: 'user', content: '', timestamp: new Date().toISOString() }] })
  expect(row(id).firstSendPending).toBeUndefined()
  expect(row(id).updatedAt > row(id).createdAt).toBe(true)
}, 60_000)
