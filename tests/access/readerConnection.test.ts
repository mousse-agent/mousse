/**
 * What somebody with Read-only gets over a real connection between two services (`docs/plans/access-by-person.md`, rules
 * 5 and 9): every message this computer sends them is kept, whatever they ask, and nothing in it is of a thread that
 * isn't shared, nor a field a reader has no use for. What it looks like is recorded in `reader.test.ts`.
 */
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { checkHandedFiles } from '../../src/mms/handedFiles/attach'
import { Channel } from '../../src/mms/netEngine/session/transport'
import { keepAttachedFile } from '../../src/mms/threadFiles/keepCopy'
import { READER_APPLET_MIME, type ReaderLists, type ReaderMessages, type ReaderThreadState } from '../../src/shared/accessByPerson'
import { formatAttachedFilesMarker } from '../../src/shared/attachedFilesMarker'
import { routedNetMethod, type RoutedPagedReply } from '../../src/shared/bridge/routed'
import { newId, type NodeId, type RpcId } from '../../src/shared/net'
import type { ChatMessage } from '../../src/shared/types'
import recording from '../fixtures/reader-view/recording.json'
import { eventually, Fabric, type Computer } from '../netEngine/checks/harness'
import { readView, watchView } from '../netEngine/watchedView'
import { give, letGo, own } from './people'

const SECRET = 'SECRET'
const fabric = new Fabric()
let owner: Computer, reader: Computer, node: NodeId, host: NodeId
/** The project shared with them, the one that isn't, and a thread in each. */
let shared: string, other: string, fix: string, hidden: string
let applet: string

const at = (minute: number): string => new Date(Date.UTC(2026, 11, 25, 12, minute)).toISOString()
const client = () => reader.mms.netEngine.client(host)
const ask = <T = any>(method: string, params: Record<string, unknown> = {}): Promise<T> =>
  client().rpc(routedNetMethod(method), params, { id: newId('rpc') as RpcId, deadlineMs: 10_000 }).then((reply) => {
    const { ok, result, error } = reply as { ok?: boolean; result?: T; error?: unknown }
    if (ok === false) throw error
    return (result ?? reply) as T
  })
const refusal = (work: Promise<unknown>) => work.then(() => 'opened', (error: { code: string }) => error.code)

beforeAll(async () => {
  owner = await fabric.computer('reader-owner')
  reader = await fabric.computer('reader-guest')
  ;({ callerOnOwner: node, ownerOnCaller: host } = await fabric.pair(owner, reader))
  const { mms } = owner
  const folder = (name: string) => {
    const path = join(realpathSync(owner.home), name)
    mkdirSync(path)
    return path
  }
  const project = async (name: string): Promise<string> => {
    const answer = await owner.dispatch('projects.open', { path: folder(name) }, true)
    return (answer.project ?? answer).id
  }
  ;[shared, other] = [await project('Shared'), await project(`${SECRET} other`)]
  const thread = (name: string, projectId: string): string => mms.threads.createThread(name, projectId, undefined, { started: true }).id
  ;[fix, hidden] = [thread('Fix the login', shared), thread(`${SECRET} thread`, other)]
  const files = folder(`${SECRET}-files`)
  for (const [name, text] of [['trace.pdf', 'the trace'], ['report.md', 'the report']] as const) writeFileSync(join(files, name), text)
  const threadDir = mms.threads.getThreadDir(fix)
  const trace = await keepAttachedFile({ threadId: fix, threadDir, path: join(files, 'trace.pdf') })
  const handed = await checkHandedFiles({ files: [{ path: join(files, 'report.md') }] }, { held: [], threadDir, newId: () => 'hf_1' })
  const source = { schemaVersion: 1, title: 'Logins per day', description: 'A chart', html: '<p>chart</p>', css: '', js: '' }
  const { appletId, revisionId } = mms.applets.publish({ threadId: fix, messageId: 'm2', turnId: 't1', submission: source })
  applet = `applet:${appletId}:${revisionId}`
  mms.orchestrator.getOrCreateSession(fix).messages = [
    {
      id: 'm1', role: 'user', timestamp: at(0),
      content: `The login fails.\n\n${formatAttachedFilesMarker([{ name: 'trace.pdf', path: trace }])}`,
      images: [{ name: 'login.png', mimeType: 'image/png', data: Buffer.from('a picture').toString('base64') }]
    },
    { id: 'call', role: 'assistant', kind: 'tool_call', timestamp: at(1), content: `${SECRET} command` },
    {
      id: 'm2', role: 'assistant', timestamp: at(2), content: 'It was spelled wrong.',
      handedFiles: handed.files,
      presentationParts: [{ type: 'applet', reference: { appletId, revisionId, title: source.title, sourceHash: SECRET } }]
    },
    { id: 'm3', role: 'user', timestamp: at(3), content: `${SECRET} context`, hidden: true },
    // An approval answered, one answered before answers were marked, and one dismissed.
    { id: 'a1', role: 'user', timestamp: at(3), content: `Q: Allow Pi to run this command?\n${SECRET} login\nA: Allow once`, questionAnswers: [{ prompt: `${SECRET} login`, chosen: ['Allow once'] }] },
    { id: 'a2', role: 'user', timestamp: at(3), content: `Q: Allow Pi to run this command?\n${SECRET} login\nA: Allow once` },
    { id: 'a3', role: 'user', timestamp: at(3), content: `Dismissed question: Allow Pi to run this command?\n${SECRET} login` }
  ] as ChatMessage[]
  mms.orchestrator.getOrCreateSession(hidden).messages = [{ id: 'h1', role: 'user', timestamp: at(0), content: `${SECRET} login` }] as ChatMessage[]
  give(owner, node, 'read', [shared])
  await fabric.connect(reader, host)
}, 120_000)
afterAll(() => fabric.close(), 60_000)

/** Every field in `value`, whatever it is in. */
function fieldsOf(value: unknown, found = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const each of value) fieldsOf(each, found)
  else if (value && typeof value === 'object') for (const [key, each] of Object.entries(value)) fieldsOf(each, found.add(key))
  return found
}

it('gets the shared project and its thread, and nothing else in any message sent to them', async () => {
  const from = fabric.crossed.length
  const lists: ReaderLists = await readView(client(), { kind: 'lists' })
  const state: ReaderThreadState = await readView(client(), { kind: 'thread', threadId: fix })
  const older: ReaderMessages = await ask('thread.messages', { threadId: fix, before: 'm2', limit: 5 })
  const answers = {
    lists,
    state,
    older,
    projects: await ask('projects.list'),
    threads: await ask('threads.list'),
    thread: await ask('threads.get', { threadId: fix }),
    found: await ask('threads.search', { query: 'login' }),
    runs: await ask('runs.list', { threadId: fix }),
    below: await ask('subagents.list', { threadId: fix }),
    tasks: await ask('tasks.list', { threadId: fix })
  }
  expect(lists.projects.map(({ id }) => id)).toEqual([shared])
  expect(lists.threads.map(({ id }) => id)).toEqual([fix])
  expect(state.messages.map(({ id }) => id)).toEqual(['m1', 'm2'])
  expect(older.messages.map(({ id }) => id)).toEqual(['m1'])
  expect(state.messages.flatMap(({ attachments = [] }) => attachments.map(({ id }) => id))).toEqual(['image:0', 'file:0', 'hf_1', applet])
  // Nothing is sent that the recording, which every field was looked at for, has no place for.
  const known = fieldsOf(recording)
  expect([...fieldsOf([lists, state, older])].filter((field) => !known.has(field))).toEqual([])
  expect(JSON.stringify(answers)).toContain('Fix the login')
  const sent = fabric.crossed.slice(from).filter((row) => row.from === owner.endpoint)
  expect(sent.length).toBeGreaterThan(5)
  for (const row of sent) {
    const text = `${JSON.stringify(row)}${Buffer.concat((row.parts ?? []).map((part) => Buffer.from(part))).toString('latin1')}`
    expect(text.includes(SECRET), `${row.label} ${row.header.t}`).toBe(false)
    for (const id of [other, hidden]) expect(text.includes(id), `${row.label} ${row.header.t}`).toBe(false)
  }
}, 60_000)

it('reads each kind of attachment a message was shown with, a part at a time, and no other', async () => {
  const read = async (messageId: string, fileId: string, length = 4) => {
    let bytes = Buffer.alloc(0)
    for (;;) {
      const page = await ask('thread.handedFile', { threadId: fix, messageId, fileId, offset: bytes.length, length })
      const part = Buffer.from(String(page.dataB64 ?? page.data ?? ''), 'base64')
      bytes = Buffer.concat([bytes, part])
      if (!part.length || bytes.length >= page.size) return bytes.toString()
    }
  }
  expect(await read('m1', 'image:0')).toBe('a picture')
  expect(await read('m1', 'file:0')).toBe('the trace')
  expect(await read('m2', 'hf_1')).toBe('the report')
  expect(await ask('thread.handedFile', { threadId: fix, messageId: 'm2', fileId: applet })).toMatchObject({ applet: { title: 'Logins per day', html: '<p>chart</p>' } })
  expect(READER_APPLET_MIME).toBe('application/x-mousse-applet')
  for (const [messageId, fileId] of [['m1', 'file:1'], ['m2', 'image:0'], ['call', 'file:0'], ['m3', 'file:0']])
    expect(await refusal(ask('thread.handedFile', { threadId: fix, messageId, fileId, offset: 0, length: 4 })), `${messageId} ${fileId}`).toBe('stream_unknown')
}, 60_000)

it('finds a thread that isn’t shared no more than one that isn’t there', async () => {
  for (const threadId of [hidden, 'no-such-thread']) {
    await expect(readView(client(), { kind: 'thread', threadId })).rejects.toMatchObject({ code: 'stream_unknown' })
    for (const method of ['threads.get', 'runs.list', 'subagents.list', 'tasks.list'])
      expect(await refusal(ask(method, { threadId })), method).toBe('stream_unknown')
    expect(await refusal(ask('thread.messages', { threadId, before: 'h1' }))).toBe('stream_unknown')
  }
}, 60_000)

it('says what they may do in the hello, and at once after every change; what they may no longer read ends', async () => {
  const watch = new Channel(client().connection.open('mousse.hello'))
  const heard: Array<Record<string, unknown>> = []
  watch.onMessage(({ header }) => heard.push({ level: header.level, isMe: header.isMe }))
  watch.send({ t: 'access.watch' })
  await eventually(() => expect(heard).toEqual([{ level: 'read', isMe: false }]))
  const lists = watchView(client(), { kind: 'lists' })
  const thread = watchView(client(), { kind: 'thread', threadId: fix })
  await eventually(() => expect([lists.full, thread.full].every(Boolean)).toBe(true))

  // Another project instead: told, with the same level.
  give(owner, node, 'read', [other])
  await eventually(() => expect(heard).toHaveLength(2))
  expect(heard[1]).toEqual({ level: 'read', isMe: false })
  await eventually(() => expect([lists.error?.code, thread.error?.code]).toEqual(['cancelled', 'stream_unknown']))
  expect((await readView(client(), { kind: 'lists' })).threads.map(({ id }: { id: string }) => id)).toEqual([hidden])

  own(owner, node)
  await letGo(owner, node)
  give(owner, node, 'off')
  await eventually(() => expect(heard.slice(2)).toEqual([{ level: 'full', isMe: true }, { level: 'off', isMe: false }]))
  await expect(readView(client(), { kind: 'lists' })).rejects.toMatchObject({ code: 'forbidden' })
  give(owner, node, 'read', [shared])
  await eventually(() => expect(heard.at(-1)).toEqual({ level: 'read', isMe: false }))
  watch.end()

  const from = fabric.crossed.length
  await fabric.restartEngine(reader)
  await fabric.connect(reader, host)
  const answered = fabric.crossed.slice(from).find((row) => row.from === owner.endpoint && row.label === 'mousse.hello' && row.header.t === 'hello')
  expect(answered?.header).toMatchObject({ access: { level: 'read', isMe: false } })
}, 90_000)

it('gives nobody a page of an answer from before the change', async () => {
  const { messages } = owner.mms.orchestrator.getOrCreateSession(fix)
  // Too long for one answer: the rest is fetched page by page.
  for (let n = 0; n < 40; n++) messages.push({ id: `long-${n}`, role: 'assistant', timestamp: at(10 + n), content: 'word '.repeat(20_000) } as ChatMessage)
  const reply = (await client().rpc(routedNetMethod('thread.messages'), { threadId: fix, before: 'long-39', limit: 39 }, { id: newId('rpc') as RpcId, deadlineMs: 20_000 })) as RoutedPagedReply
  const page = (index: number) => client().rpc(routedNetMethod('page'), { id: reply.paged.id, index }, { id: newId('rpc') as RpcId, deadlineMs: 10_000 })
  expect(await page(0)).toMatchObject({ ok: true })
  give(owner, node, 'read', [shared, null])
  expect(await page(1)).toMatchObject({ ok: false })
}, 60_000)
