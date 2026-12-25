/**
 * A bot's file read whole on the bulk lane (`mousse.blob` `{ t: 'botFile', botId, path }`): one stream of raw bytes
 * instead of a `bots.chat.file` call per 40 KiB of base64. The claim: the bytes, type and name are the file's; only a
 * device `bots.chat.file` would serve gets it, with the same folder and type checks; a device taken off the bot
 * meanwhile gets nothing more; a caller has at most two under way; a reader that stops taking bytes has its read ended.
 *
 * Real bots (`botFixture`), the real `bots.chat.file` gate (`remoteBotMethods` with a real reach), the Bridge's real
 * `botFile`, and a real `EngineHost` and `EngineClient` over a fake link.
 */
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { newId, type NodeId } from '../../../../src/shared/net'
import type { RpcCaller } from '../../../../src/mms/net/contracts'
import { remoteBotMethods } from '../../../../src/mms/bridge/remote/RemoteBots'
import { createBotReach } from '../../../../src/mms/bridge/remote/botReach'
import { BridgeProfileService } from '../../../../src/mms/bridge/BridgeProfileService'
import { BotDeviceAccessStore } from '../../../../src/mms/bots/definitions/BotDeviceAccessStore'
import { EngineClient } from '../../../../src/mms/netEngine/session/client'
import { EngineHost, type BotFileRead } from '../../../../src/mms/netEngine/session/host'
import { engineLimits } from '../../../../src/mms/netEngine/limits'
import { encodeMessage, MessageReader } from '../../../../src/mms/netEngine/session/frame'
import type { EngineStream } from '../../../../src/mms/netEngine/session/transport'
import { shownFileRef } from '../../../../src/shared/bots/personal/remoteFiles'
import type { BotReachPort } from '../../../../src/mms/protocol/botReachPort'
import { fakeLink, helloFirst, acceptHello } from '../../../netEngine/fakeLink'
import { botFixture, chatOf, createBot, type BotFixture } from '../../../bots/botFixture'

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
/** A picture of a few chunks: far more than one `bots.chat.file` page. */
const picture = Buffer.concat([PNG, Buffer.alloc(3 * engineLimits().blobChunkBytes + 1234, 9)])

let dir: string
let f: BotFixture
let store: BotDeviceAccessStore
let off: Set<string>
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bot-file-blob-'))
  store = new BotDeviceAccessStore(dir)
  store.snapshot([], [])
  f = botFixture({ deviceAccess: store })
  off = new Set()
})
afterEach(() => {
  f.close()
  rmSync(dir, { recursive: true, force: true })
})

/** The owner's computer with a bot the device reaches, serving `mousse.blob` through the Bridge's own `botFile`. */
async function owner(options: { reply?: string } = {}) {
  const device = newId('node') as NodeId
  const node = newId('node') as NodeId
  const { botId } = await createBot(f, { name: 'Penny', reply: options.reply ?? 'Hello.' })
  store.set(botId, { mode: 'chosen', nodes: [device] })
  const reach = createBotReach({
    access: (id) => store.get(id).access,
    choices: () => store.choices(),
    level: (who) => (off.has(who) ? 'off' : 'full'),
    devices: () => [device],
    owned: () => ({ devices: [device], complete: true }),
    changes: [(listener) => store.onChange(listener)]
  })
  const methods = remoteBotMethods({
    bots: () => f.bots.service,
    reach: { ...reach, devices: async () => [] } as BotReachPort,
    deviceLimit: () => 'full'
  })
  // The Bridge's `botFile` over what it reads: the dispatcher's method rows and the profile's bots.
  const bridge = Object.assign(
    Object.create(BridgeProfileService.prototype) as BridgeProfileService,
    {
      stopped: false,
      clock: { now: () => Date.now() },
      botFileReads: new Map(),
      options: {
        runtime: {
          rpc: {
            authorizedMethod: (name: string) => methods.find((method) => method.method === name)!
          }
        },
        services: { personalBots: f.bots }
      }
    }
  )
  const caller = { node: device, user: 'usr_x' } as unknown as RpcCaller
  const link = fakeLink({ ownerOnCaller: node, callerOnOwner: device, grant: '1', endpoint: 'e' })
  const reads: BotFileRead[] = []
  new EngineHost(link.inbound, {
    gate: () => undefined,
    allowed: () => ({ level: 'full', isMe: true }),
    check: () => undefined,
    caller: () => ({ node: device, grant: '1' }),
    revoked: () => new AbortController().signal,
    now: () => Date.now(),
    name: () => 'Owner',
    botFile: async (_who: unknown, request: { botId: string; path: string }) => {
      const read = await bridge.botFile(caller, request)
      reads.push(read)
      return read
    },
    rpc: { dispatch: async () => null, result: async () => null, cancel: async () => undefined }
  } as never)
  helloFirst(link.outbound)
  const session = new EngineClient(link.outbound, {})
  const folder = f.bots.service.filesFolderOf(botId)
  mkdirSync(folder, { recursive: true })
  return { botId, folder, session, bridge, caller, device, reads, link }
}

describe('a bot file read whole', () => {
  it('refuses what bots.chat.file refuses: outside the folder, SVG, a bot the device does not reach', async () => {
    const o = await owner()
    const outside = join(dir, 'secret.png')
    writeFileSync(outside, picture)
    symlinkSync(outside, join(o.folder, 'link.png'))
    await expect(o.session.getBotFile(o.botId, 'link.png')).rejects.toMatchObject({
      code: 'stream_unknown'
    })
    await expect(o.session.getBotFile(o.botId, '../secret.png')).rejects.toMatchObject({
      code: 'bad_request'
    })
    writeFileSync(join(o.folder, 'a.txt'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>')
    await expect(o.session.getBotFile(o.botId, 'a.txt')).rejects.toMatchObject({ code: 'conflict' })
    writeFileSync(join(o.folder, 'b.png'), picture)
    store.set(o.botId, { mode: 'this_computer' })
    await expect(o.session.getBotFile(o.botId, 'b.png')).rejects.toMatchObject({
      code: 'stream_unknown'
    })
    // Nothing stays counted against the device.
    expect((o.bridge as unknown as { botFileReads: Map<string, number> }).botFileReads.size).toBe(0)
  })

  it('reads a picture a message of the bot shows by its full path, only through that message, and no hard link', async () => {
    const shots = join(dir, 'shots')
    mkdirSync(shots, { recursive: true })
    const at = (name: string) => join(shots, name).replaceAll('\\', '/')
    writeFileSync(join(shots, 'shot.png'), picture)
    writeFileSync(join(shots, 'beside.png'), picture)
    const o = await owner({ reply: `Done:\n\n![shot](${at('shot.png')})` })
    const reply = chatOf(f, o.botId).find(
      (row) => row.author === 'bot' && row.text.startsWith('Done:')
    )!
    const got = await o.session.getBotFile(o.botId, shownFileRef(reply.id, at('shot.png'))!)
    expect(Buffer.from(got.bytes).equals(picture)).toBe(true)
    expect(got).toMatchObject({ mime: 'image/png', name: 'shot.png' })
    // A file the message does not show, and a file of the folder with another name, are not handed over.
    await expect(
      o.session.getBotFile(o.botId, shownFileRef(reply.id, at('beside.png'))!)
    ).rejects.toMatchObject({ code: 'stream_unknown' })
    writeFileSync(join(dir, 'secret.png'), picture)
    linkSync(join(dir, 'secret.png'), join(o.folder, 'hard.png'))
    await expect(o.session.getBotFile(o.botId, 'hard.png')).rejects.toMatchObject({
      code: 'conflict',
      details: { reason: 'linked' }
    })
  })

  it('a file cut short while it is read is refused, never sent short', async () => {
    const o = await owner()
    const path = join(o.folder, 'b.png')
    writeFileSync(path, picture)
    const read = await o.bridge.botFile(o.caller, { botId: o.botId, path: 'b.png' })
    writeFileSync(path, PNG)
    await expect(read.read(0, 1024)).rejects.toMatchObject({ code: 'conflict' })
    await read.release()
  })
})

/** An EngineHost serving one `botFile` read from `read`, and the message kinds it sends back. */
function hostServing(read: Omit<BotFileRead, 'release'> & { release: () => void | Promise<void> }) {
  let data: (bytes: Uint8Array) => void = () => undefined
  let end: (reason?: string) => void = () => undefined
  const reset = vi.fn()
  const reader = new MessageReader()
  const sent: string[] = []
  const stream: EngineStream = {
    label: 'mousse.blob',
    write: (bytes: Uint8Array) =>
      void sent.push(...reader.push(bytes).map((message) => String(message.header.t))),
    end: () => undefined,
    reset,
    ready: () => Promise.resolve(),
    onData: (listener) => void (data = listener),
    onEnd: (listener) => void (end = listener)
  }
  let accept: (stream: EngineStream) => void = () => undefined
  new EngineHost(
    {
      id: '1',
      peer: 'node',
      direction: 'inbound',
      onStream: (listener: typeof accept) => void (accept = listener),
      onClose: () => undefined
    } as never,
    {
      gate: () => undefined,
      allowed: () => ({ level: 'full', isMe: true }),
      caller: () => ({}) as never,
      name: () => 'Owner',
      botFile: async () => read
    } as never
  )
  acceptHello(accept)
  accept(stream)
  data(encodeMessage({ t: 'botFile', botId: 'bot-0123456789ab', path: 'a.png' }))
  // The reader cancels: the stream ends from its side.
  return { reset, sent, cancel: () => end('cancelled') }
}

describe('a device blocked while its bot file is opened or read', () => {
  const forbidden = () => Object.assign(new Error('forbidden'), { code: 'forbidden' })

  it('gets no header when it is blocked before the first message goes', async () => {
    const release = vi.fn()
    const { sent } = hostServing({
      bytes: 1024,
      mime: 'image/png',
      name: 'a.png',
      read: async (_at, length) => new Uint8Array(length),
      check: () => {
        throw forbidden()
      },
      release
    })
    await vi.waitFor(() => expect(release).toHaveBeenCalledOnce())
    expect(sent).not.toContain('blob')
    expect(sent).not.toContain('bytes')
  })

  it('gets no bytes when it is blocked while the first chunk is read', async () => {
    const release = vi.fn()
    let checks = 0
    const { sent } = hostServing({
      bytes: 1024,
      mime: 'image/png',
      name: 'a.png',
      read: async (_at, length) => new Uint8Array(length),
      check: () => {
        if (++checks > 1) throw forbidden()
      },
      release
    })
    await vi.waitFor(() => expect(release).toHaveBeenCalledOnce())
    expect(sent).not.toContain('bytes')
    expect(sent).not.toContain('done')
  })
})

describe('a reader that stops taking a bot file', () => {
  it('frees its place at once when the reader cancels while a chunk read never settles', async () => {
    vi.useFakeTimers()
    try {
      let freed = false
      const release = vi.fn(() => {
        freed = true
        return new Promise<void>(() => undefined)
      })
      let reading: () => void = () => undefined
      const started = new Promise<void>((resolve) => (reading = resolve))
      const { reset, cancel } = hostServing({
        bytes: 1024,
        mime: 'image/png',
        name: 'a.png',
        read: () => (reading(), new Promise<Uint8Array>(() => undefined)),
        check: () => undefined,
        release
      })
      await started
      cancel()
      // Well before the deadline: the cancel alone ends the wait.
      await vi.advanceTimersByTimeAsync(1)
      expect(release).toHaveBeenCalledOnce()
      expect(freed).toBe(true)
      expect(reset).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })
})
