import { createHash, randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { StagedFiles } from '../../../src/mms/groups/files/stagedFiles'
import { GroupService } from '../../../src/mms/groups/GroupService'
import { registerGroupWatch } from '../../../src/mms/groups/registerMethods'
import { UnsentMessages } from '../../../src/mms/groups/unsentMessages'
import { jsonFrame } from '../../../src/mms/netEngine/helper/appChannel'
import { DomainHandlerRegistry } from '../../../src/mms/protocol/domainRegistry'
import type { HandlerContext } from '../../../src/mms/protocol/handlers'
import { CHAT_CAPABILITY } from '../../../src/shared/chats'
import { GROUP_FILE_CHUNK, GROUP_FILE_OPS, type GroupDraftFile, type GroupFileCalls } from '../../../src/shared/groupFiles'
import type { GroupReceipt, GroupUnsentCalls } from '../../../src/shared/groups'
import { osVault } from './sealedFolder'

// What decides whether the files of a message arrive whole, once, and to nobody else:
// - the file: empty, smaller than a piece, exactly a piece, larger; named or typed badly
// - when it breaks: while it is added, between two pieces, at the last one, at the send, after the send but before its answer
// - what goes: the window, Mousse itself, the account, access to the channel, the upload on the server
// - the disk: no vault, a changed or swapped file
const hex = (n: number) => n.toString(16).padStart(32, '0')
const G = hex(0xa1), GENERAL = hex(0xc1), DESIGN = hex(0xc2), ME = hex(0xe1)
const MINA = 'a'.repeat(32), SAM = 'b'.repeat(32)
const refused = (code: string) => expect.objectContaining({ code })
const large = randomBytes(2 * GROUP_FILE_CHUNK + 5)

let home: string
let state: { protected: boolean }
let vault: ReturnType<typeof osVault>
let owner: string | undefined
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'group-files-'))
  state = { protected: true }
  vault = osVault('me', state)
  owner = MINA
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})
afterEach(() => {
  vi.restoreAllMocks()
  rmSync(home, { recursive: true, force: true })
})

/** The Group's client and server: uploads outlive the client, and a message takes its files or is not there. */
function service() {
  const server = {
    offers: true,
    /** The code the next operation of that name is refused with, once. `lost`: it was done all the same. */
    fail: new Map<string, { code: string; lost?: true }>(),
    uploads: new Map<string, { sha256: string; size: number; bytes: Buffer }>(),
    sent: [] as { clientMessageId: string; text: string; files: Buffer[] }[],
    parts: 0,
    reads: true,
    /** The uploads this run of the client began: it knows no other by its ID. */
    begun: new Set<string>(),
    /** Ends the client by itself. Mousse goes on. */
    stopClient: () => {}
  }
  const answer = (op: string, input: any): object => {
    switch (op) {
      case 'hello':
        return { result: { version: input.version, capabilities: ['groups.list', 'groups.info', 'groups.channels.info', 'groups.open', 'groups.send', 'groups.send.recoverable', 'groups.features', ...GROUP_FILE_OPS] } }
      case 'groups.list':
        return { result: { groups: [{ groupId: G, name: 'Atlas', revision: '1', myMemberId: ME, role: 'owner', membersCanAddChannels: true, membersCanInvite: true, channels: [{ channelId: GENERAL, name: 'general', isGeneral: true, unread: 0, unreadReplies: 0 }] }] } }
      case 'groups.features':
        return { result: { methods: server.offers ? [...GROUP_FILE_OPS] : [] } }
      case 'groups.files.begin': {
        const uploadId = createHash('sha256').update([input.channelId, input.sha256, input.size, input.name, input.type].join('\0')).digest('hex').slice(0, 32)
        const upload = server.uploads.get(uploadId) ?? { sha256: input.sha256, size: Number(input.size), bytes: Buffer.alloc(0) }
        server.uploads.set(uploadId, upload)
        server.begun.add(uploadId)
        // As mousse-spaces answers: another name or type is another upload, and the same file again is the same one.
        return { result: { uploadId, offset: String(upload.bytes.length), complete: upload.bytes.length === upload.size } }
      }
      case 'groups.files.part': {
        const upload = server.uploads.get(input.uploadId)
        if (!upload) return { error: 'gone' }
        if (Number(input.offset) !== upload.bytes.length) return { error: 'invalid_request' }
        server.parts++
        upload.bytes = Buffer.concat([upload.bytes, Buffer.from(input.data, 'base64')])
        return { result: { uploadId: input.uploadId, offset: String(upload.bytes.length), complete: upload.bytes.length === upload.size } }
      }
      case 'groups.send': {
        let at = server.sent.findIndex((one) => one.clientMessageId === input.clientMessageId)
        if (at < 0) {
          const uploads = ((input.files ?? []) as string[]).map((id) => (server.begun.has(id) ? server.uploads.get(id) : undefined))
          if (uploads.some((one) => !one || createHash('sha256').update(one.bytes).digest('hex') !== one.sha256)) return { error: 'invalid_request' }
          at = server.sent.push({ clientMessageId: input.clientMessageId, text: input.text, files: uploads.map((one) => one!.bytes) }) - 1
          for (const id of input.files ?? []) server.uploads.delete(id)
        }
        return { result: { groupId: input.groupId, channelId: input.channelId, clientMessageId: input.clientMessageId, messageId: hex(0xf00 + at), sequence: String(at + 1), created: at, committed: at } }
      }
      case 'groups.files.read': {
        if (!server.reads) return { error: 'access_denied' }
        const at = Number(input.offset)
        const data = large.subarray(at, at + GROUP_FILE_CHUNK)
        return { result: { offset: input.offset, size: String(large.length), sha256: createHash('sha256').update(large).digest('hex'), data: data.toString('base64'), more: at + data.length < large.length } }
      }
    }
    return { error: 'unknown_operation' }
  }
  const spawn = () => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stdin: undefined as never as Writable, kill: vi.fn(() => queueMicrotask(() => child.emit('close'))) })
    server.begun = new Set()
    server.stopClient = () => void child.stdout.emit('end')
    child.stdin = new Writable({
      write(bytes: Buffer, _encoding, done) {
        const { id, op, input } = JSON.parse(bytes.subarray(5).toString())
        done()
        const failing = server.fail.get(op)
        server.fail.delete(op)
        const result = failing && !failing.lost ? undefined : answer(op, input)
        queueMicrotask(() => child.stdout.emit('data', Buffer.from(jsonFrame({ re: id, ...(failing ? { error: failing.code } : result) }))))
      }
    })
    return child as never
  }
  /** One run of Mousse. */
  const start = () => {
    const groups = new GroupService('p', home, vi.fn(), spawn, () => true, () => true)
    const unsent = new UnsentMessages(join(home, 'unsent'), 'p', () => owner, () => vault as never)
    const files = new StagedFiles(join(home, 'files'), 'p', () => owner, () => unsent.files(), () => vault as never)
    unsent.onFilesDone = (ids) => files.remove(ids)
    groups.unsent = unsent
    groups.files = files
    const domains = new DomainHandlerRegistry()
    registerGroupWatch(domains, async () => groups)
    const window = (id: string) => {
      const closed = new AbortController()
      const context = { connection: { id, clientType: 'gui', capabilities: new Set([CHAT_CAPABILITY]), binding: { profileId: 'p', epoch: 1 }, lifetime: closed.signal, emitConnectionEvent: async () => undefined } } as never as HandlerContext
      type All = GroupFileCalls & GroupUnsentCalls
      const ask = <M extends keyof All>(method: M, input: All[M][0]) => domains.dispatch(context, method, input) as Promise<All[M][1]>
      const add = async (bytes: Buffer, name = 'plan.pdf', type = 'application/pdf'): Promise<GroupDraftFile> => {
        const info = { name, type, size: String(bytes.length) }
        const { fileId } = await ask('groups.files.stage', { groupId: G, channelId: GENERAL, owner: MINA, ...info })
        for (let at = 0; at < bytes.length; at += GROUP_FILE_CHUNK)
          await ask('groups.files.write', { fileId, offset: String(at), data: bytes.subarray(at, at + GROUP_FILE_CHUNK).toString('base64') })
        return { fileId, ...info }
      }
      const save = (n: number, files: GroupDraftFile[], more: { text?: string; channelId?: string } = {}) =>
        ask('groups.unsent.save', { input: { groupId: G, channelId: GENERAL, clientMessageId: hex(n), createdAt: 1_790_000_000_000 + n, text: '', mentions: [], files, ...more }, owner: MINA, myMemberId: ME, groupName: 'Atlas', channelName: 'general' })
      const upload = (n: number) => ask('groups.files.upload', { clientMessageId: hex(n) })
      const send = async (n: number): Promise<GroupReceipt> => {
        while (!(await upload(n)).done);
        return ask('groups.unsent.send', { clientMessageId: hex(n) })
      }
      return { ask, add, save, upload, send, list: () => groups.call('groups.list', {}, closed.signal), close: () => closed.abort() }
    }
    return { groups, window, stop: () => groups.close() }
  }
  return { server, start }
}
const kept = () => (existsSync(join(home, 'files')) ? readdirSync(join(home, 'files')) : [])

it.each([['empty', 0], ['one byte', 1], ['exactly one piece', GROUP_FILE_CHUNK], ['a few pieces', large.length]])('delivers a file of %s whole, and keeps nothing of it after', async (_, length) => {
  const { server, start } = service()
  const run = start()
  const window = run.window('w')
  await window.list()
  const bytes = large.subarray(0, length)
  await window.save(1, [await window.add(bytes), await window.add(Buffer.from('second'), 'b.txt', 'text/plain')])
  await window.send(1)
  expect(server.sent).toHaveLength(1)
  expect(server.sent[0]!.files.map((file) => file.equals(bytes) || file.toString())).toEqual([true, 'second'])
  expect(kept()).toEqual([])
  await run.stop()
})

it('sends the same file twice, and the same bytes under another name, each in its place and uploaded no more than needed', async () => {
  const { server, start } = service()
  const run = start()
  const window = run.window('w')
  await window.list()
  const twice = [await window.add(large), await window.add(large), await window.add(large, 'copy.pdf')]
  await window.save(1, twice)
  server.fail.set('groups.send', { code: 'unavailable', lost: true })
  await expect(window.send(1)).rejects.toEqual(refused('unavailable'))
  await window.send(1)
  expect(server.sent.map((one) => one.files.map((file) => file.equals(large)))).toEqual([[true, true, true]])
  expect(server.parts).toBe(6)
  expect(kept()).toEqual([])
  await run.stop()
})

it('keeps a file only encrypted, without its name', async () => {
  const run = service().start()
  const secret = Buffer.from('The harbour plans. '.repeat(20))
  await run.window('w').add(secret, 'harbour.txt', 'text/plain')
  expect(kept()).toHaveLength(2)
  for (const name of kept()) expect(name + readFileSync(join(home, 'files', name)).toString('latin1')).not.toMatch(/harbour|Atlas/)
  await run.stop()
})

it('goes on with an upload where it stopped, after a lost connection and after a restart, and sends once', async () => {
  const { server, start } = service()
  let run = start()
  let window = run.window('w')
  await window.list()
  await window.save(1, [await window.add(large)])
  await window.upload(1)
  const upload = [...server.uploads.values()][0]!
  upload.bytes = upload.bytes.subarray(0, GROUP_FILE_CHUNK)
  server.parts = 0
  await run.stop()
  run = start()
  window = run.window('w')
  await window.list()
  const { messages } = await window.ask('groups.unsent.list', { owner: MINA })
  expect(messages[0]!.input.files).toMatchObject([{ name: 'plan.pdf' }])
  server.fail.set('groups.files.part', { code: 'unavailable' })
  await expect(window.send(1)).rejects.toEqual(refused('unavailable'))
  // The message itself never went out: nothing says that it may have arrived.
  expect((await window.ask('groups.unsent.list', { owner: MINA })).messages[0]).toMatchObject({ state: 'queued', maybe: false })
  await window.send(1)
  expect(server.parts).toBe(2)
  expect(server.sent.map((one) => one.files[0]!.equals(large))).toEqual([true])
  await run.stop()
})

it('sends once when the answer to the send is lost, and keeps the files until it is confirmed', async () => {
  const { server, start } = service()
  const run = start()
  const window = run.window('w')
  await window.list()
  await window.save(1, [await window.add(large)])
  server.fail.set('groups.send', { code: 'unavailable', lost: true })
  await expect(window.send(1)).rejects.toEqual(refused('unavailable'))
  expect(kept()).toHaveLength(2)
  await window.send(1)
  expect(server.sent).toHaveLength(1)
  expect(kept()).toEqual([])
  await run.stop()
})

it('sends a message whose client ended between its upload and its send, without anyone asking for it again', async () => {
  const { server, start } = service()
  const run = start()
  const window = run.window('w')
  await window.list()
  await window.save(1, [await window.add(large)])
  expect((await window.upload(1)).done).toBe(true)
  server.stopClient()
  await expect(window.ask('groups.unsent.send', { clientMessageId: hex(1) })).rejects.toEqual(refused('unavailable'))
  expect((await window.ask('groups.unsent.list', { owner: MINA })).messages[0]).toMatchObject({ state: 'queued', maybe: false })
  server.parts = 0
  await window.send(1)
  expect(server.sent[0]!.files[0]!.equals(large)).toBe(true)
  // The server had all of it.
  expect(server.parts).toBe(0)
  await run.stop()
})

it('uploads again what the server let go of', async () => {
  const { server, start } = service()
  const run = start()
  const window = run.window('w')
  await window.list()
  await window.save(1, [await window.add(large)])
  await window.upload(1)
  server.uploads.clear()
  await expect(window.ask('groups.unsent.send', { clientMessageId: hex(1) })).rejects.toEqual(refused('invalid_request'))
  expect(server.sent).toEqual([])
  await window.ask('groups.unsent.mark', { clientMessageId: hex(1), state: 'queued', maybe: false })
  await window.send(1)
  expect(server.sent[0]!.files[0]!.equals(large)).toBe(true)
  await run.stop()
})

it('holds a message whose upload was refused, and never sends one without its files', async () => {
  const { server, start } = service()
  const run = start()
  const window = run.window('w')
  await window.list()
  await window.save(1, [await window.add(large)], { text: 'See this' })
  await expect(window.ask('groups.unsent.send', { clientMessageId: hex(1) })).rejects.toEqual(refused('unavailable'))
  server.fail.set('groups.files.begin', { code: 'access_denied' })
  await expect(window.send(1)).rejects.toEqual(refused('access_denied'))
  expect((await window.ask('groups.unsent.list', { owner: MINA })).messages[0]).toMatchObject({ state: 'failed', maybe: false })
  expect(server.sent).toEqual([])
  await run.stop()
})

it('takes no file that is not whole, of another channel, account or window, and leaves none behind', async () => {
  const run = service().start()
  const window = run.window('w')
  const file = await window.add(large)
  await expect(window.save(1, [file], { channelId: DESIGN })).rejects.toEqual(refused('invalid_request'))
  await expect(window.save(1, [{ ...file, name: 'other.pdf' }])).rejects.toEqual(refused('invalid_request'))
  const { fileId } = await window.ask('groups.files.stage', { groupId: G, channelId: GENERAL, owner: MINA, name: 'a', type: 'text/plain', size: '10' })
  await expect(window.save(1, [{ fileId, name: 'a', type: 'text/plain', size: '10' }])).rejects.toEqual(refused('invalid_request'))
  await expect(run.window('other').ask('groups.files.write', { fileId, offset: '0', data: Buffer.alloc(10).toString('base64') })).rejects.toEqual(refused('not_found'))
  // The answer to a piece was lost: the same one again changes nothing.
  const piece = { fileId, offset: '0', data: Buffer.alloc(10).toString('base64') }
  expect(await window.ask('groups.files.write', piece)).toEqual(await window.ask('groups.files.write', piece))
  owner = SAM
  await expect(window.save(1, [file])).rejects.toEqual(refused('stale_revision'))
  owner = MINA
  // One message is kept, and goes on after the window closed. What was only in a box ends with it.
  await window.save(1, [file])
  window.close()
  expect(kept().every((name) => name.startsWith(file.fileId))).toBe(true)
  await run.stop()
})

it('forgets at the next start what was in no message, and keeps what is in one', async () => {
  const { start } = service()
  let run = start()
  const window = run.window('w')
  const file = await window.add(large)
  await window.add(Buffer.from('left in the box'))
  await window.save(1, [file])
  // Mousse was killed: no window said goodbye.
  run = start()
  await run.window('w').add(Buffer.from('new'))
  expect(new Set(kept().map((name) => name.slice(0, 32))).size).toBe(2)
  expect(kept().some((name) => name.startsWith(file.fileId))).toBe(true)
  await run.stop()
})

it('sends nothing of a file that was changed on the disk', async () => {
  const { server, start } = service()
  const run = start()
  const window = run.window('w')
  await window.list()
  const file = await window.add(large)
  await window.save(1, [file])
  const path = join(home, 'files', `${file.fileId}.data`)
  const bytes = readFileSync(path)
  bytes[GROUP_FILE_CHUNK + 100]! ^= 1
  writeFileSync(path, bytes)
  await expect(window.send(1)).rejects.toEqual(refused('storage_unavailable'))
  expect(server.sent).toEqual([])
  await run.stop()
})

it('takes no file without an OS vault, and offers none where the server knows none', async () => {
  const { server, start } = service()
  const run = start()
  const window = run.window('w')
  expect(await window.ask('groups.files.offered', { groupId: G })).toEqual({ offered: true })
  server.offers = false
  expect(await window.ask('groups.files.offered', { groupId: G })).toEqual({ offered: false })
  state.protected = false
  await expect(window.add(large)).rejects.toEqual(refused('unprotected'))
  expect(kept()).toEqual([])
  await run.stop()
})

it('asks the server for each piece, so a download ends when access is lost', async () => {
  const { server, start } = service()
  const run = start()
  const window = run.window('w')
  const read = (offset: number) => window.ask('groups.files.read', { groupId: G, channelId: GENERAL, messageId: hex(5), index: 0, offset: String(offset) })
  expect(await read(0)).toMatchObject({ offset: '0', more: true })
  server.reads = false
  await expect(read(GROUP_FILE_CHUNK)).rejects.toEqual(refused('access_denied'))
  await run.stop()
})
