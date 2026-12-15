/**
 * A long video another device sends a bot or a thread: its bytes go from the sender's disk to the owner's on the bulk
 * lane (`stage.put` on `mousse.put`), a bounded range at a time, and the bot's copy (or the thread's, its type checked
 * from its start) is linked to the file that arrived. So
 * neither side holds the file in memory, the owner never reads it back, and the memory it uses stays the same however
 * large the file is.
 *
 * CI sends one file over the 64 MiB a device could hold staged before. Run the large sizes locally:
 *
 *   MOUSSE_LARGE_SEND_MIB=100,500 npx vitest run tests/netEngine/largeSend.test.ts
 *
 * Each size prints the memory it saw. `MOUSSE_LARGE_SEND_DIR` keeps the files on another disk (the default is the
 * system's temporary folder, which may be memory itself, as tmpfs is).
 */
import { createHash } from 'node:crypto'
import { closeSync, mkdirSync, mkdtempSync, openSync, readSync, rmSync, statSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { afterEach, describe, expect, it } from 'vitest'
import { newId, type NodeId } from '../../src/shared/net'
import { NetDatabase } from '../../src/mms/net/store/database'
import { RoutedStaging } from '../../src/mms/bridge/routed/staging'
import { EngineClient } from '../../src/mms/netEngine/session/client'
import { EngineHost, type EngineHostPort } from '../../src/mms/netEngine/session/host'
import { engineLimits } from '../../src/mms/netEngine/limits'
import type { EngineConnection, EngineLabel, EngineStream } from '../../src/mms/netEngine/session/transport'
import { helloFirst } from './fakeLink'
import { SEND_READ_BYTES, sendWithValues, valueOfFile, type SendDeps } from '../../src/mms/bridge/routed/sendUpload'
import { botSendMethod } from '../../src/mms/bridge/remote/RemoteBots'
import { copyBotAttachments } from '../../src/mms/bots/chat/attachments'
import { REMOTE_BOT_SENT_FILE_BYTES } from '../../src/shared/bots/personal/remoteFiles'
import { keepSentThreadFiles } from '../../src/mms/bridge/routed/threadFiles'
import { THREAD_SENT_FILE_BYTES } from '../../src/shared/bridge/threadFiles'

const MiB = 1024 * 1024
/** Over the 64 MiB one device could hold staged on a computer before. */
const CI_SIZE_MIB = 70
const SIZES_MIB = (process.env.MOUSSE_LARGE_SEND_MIB ?? String(CI_SIZE_MIB)).split(',').map(Number).filter((size) => size > 0)
/**
 * Memory the transfer holds, whatever the file's size: a few ranges, chunks, the link's window and what waits for the
 * disk (4 MiB). Looked at every `LOOK_EVERY` bytes the owner saves. The middle of what was seen must stay within
 * `TYPICAL_BOUND` (a file held in memory would put it at half the file, growing with it), and the most seen within
 * `PEAK_BOUND` (freed buffers can still count for a moment after a collection).
 */
const LOOK_EVERY = 4 * MiB
const TYPICAL_BOUND = 8 * MiB
const PEAK_BOUND = 64 * MiB

// A collection on demand, so what is measured is what is still held, not garbage waiting to be collected.
setFlagsFromString('--expose-gc')
const gc = runInNewContext('gc') as () => void
const held = (): number => {
  gc()
  const used = process.memoryUsage()
  return used.heapUsed + used.arrayBuffers
}

const cleanups: Array<() => void> = []
const limits = { ...engineLimits() }
afterEach(() => {
  Object.assign(engineLimits(), limits)
  while (cleanups.length) cleanups.pop()!()
})

/**
 * An MP4 of `size` bytes, written a mebibyte at a time: its `ftyp` box, then one media box to its end (a 64-bit size, as
 * a file this large has), each mebibyte of media its own.
 */
function makeFile(path: string, size: number): void {
  const block = Buffer.alloc(MiB)
  const out = openSync(path, 'w')
  try {
    for (let at = 0, n = 0; at < size; at += MiB, n += 1) {
      for (let i = 0; i < block.length; i += 4) block.writeUInt32LE((i * 2654435761 + n) >>> 0, i)
      if (at === 0) {
        block.writeUInt32BE(20, 0)
        block.write('ftypisom\0\0\0\0isom', 4, 'latin1')
        block.writeUInt32BE(1, 20)
        block.write('mdat', 24, 'latin1')
        block.writeBigUInt64BE(BigInt(size - 20), 28)
      }
      writeSync(out, block, 0, Math.min(MiB, size - at), at)
    }
  } finally {
    closeSync(out)
  }
}

/** A file's digest, read a mebibyte at a time. */
function digestOfFile(path: string): string {
  const hash = createHash('sha256')
  const chunk = Buffer.alloc(MiB)
  const fd = openSync(path, 'r')
  try {
    for (let read; (read = readSync(fd, chunk, 0, chunk.length, null)) > 0; ) hash.update(chunk.subarray(0, read))
  } finally {
    closeSync(fd)
  }
  return `blb_${hash.digest('hex')}`
}

type Arrival = { bytes: Uint8Array } | { end: true; reason?: string }

/**
 * One side of a stream over a link that carries bytes as the helper does: a sender may have `window` bytes out that the
 * reader has not taken (its credit), and waits (`ready`) past that; a reader that pauses takes no more until it resumes,
 * so its sender waits for it. Nothing that crosses is kept.
 */
class CreditStream implements EngineStream {
  other!: CreditStream
  private readonly dataListeners: Array<(bytes: Uint8Array) => void> = []
  private readonly endListeners: Array<(reason?: string) => void> = []
  /** What came and is not taken yet: the reader is paused, or not listening yet. */
  private readonly inbox: Arrival[] = []
  private readonly waiting: Array<() => void> = []
  private paused = false
  private writable = true
  private ended = false
  /** Bytes this side sent that the other side has not taken yet. */
  private out = 0
  constructor(
    readonly label: EngineLabel,
    private readonly window: number
  ) {}
  write(bytes: Uint8Array): void {
    if (!this.writable) throw new Error('written after its end')
    const copy = Uint8Array.from(bytes)
    this.out += copy.byteLength
    setImmediate(() => this.other.arrive({ bytes: copy }))
  }
  ready(): Promise<void> {
    return this.out <= this.window || !this.writable ? Promise.resolve() : new Promise((resolve) => this.waiting.push(resolve))
  }
  end(): void {
    if (!this.writable) return
    this.writable = false
    setImmediate(() => this.other.arrive({ end: true }))
  }
  reset(reason = 'reset'): void {
    this.writable = false
    this.other.writable = false
    this.wake()
    setImmediate(() => {
      this.other.arrive({ end: true, reason })
      this.arrive({ end: true, reason })
    })
  }
  pause(): void {
    this.paused = true
  }
  resume(): void {
    this.paused = false
    this.pump()
  }
  onData(listener: (bytes: Uint8Array) => void): void {
    this.dataListeners.push(listener)
    this.pump()
  }
  onEnd(listener: (reason?: string) => void): void {
    this.endListeners.push(listener)
    this.pump()
  }
  private arrive(arrival: Arrival): void {
    this.inbox.push(arrival)
    this.pump()
  }
  private pump(): void {
    while (this.inbox.length && !this.paused && !this.ended && this.dataListeners.length) {
      const arrival = this.inbox.shift()!
      if ('bytes' in arrival) {
        for (const listener of this.dataListeners) listener(arrival.bytes)
        this.other.taken(arrival.bytes.byteLength)
      } else {
        this.ended = true
        for (const listener of this.endListeners) listener(arrival.reason)
      }
    }
  }
  private taken(bytes: number): void {
    this.out -= bytes
    if (this.out <= this.window) this.wake()
  }
  private wake(): void {
    for (const go of this.waiting.splice(0)) go()
  }
}

class CreditConnection implements EngineConnection {
  other!: CreditConnection
  private readonly streamListeners: Array<(stream: EngineStream) => void> = []
  private readonly arrived: EngineStream[] = []
  private open_ = true
  constructor(
    readonly id: string,
    readonly peer: NodeId,
    readonly direction: 'inbound' | 'outbound',
    private readonly window: number,
    readonly grant?: string,
    readonly endpoint?: string
  ) {}
  open(label: EngineLabel): EngineStream {
    const mine = new CreditStream(label, this.window)
    const theirs = new CreditStream(label, this.window)
    mine.other = theirs
    theirs.other = mine
    setImmediate(() => this.other.arrive(theirs))
    return mine
  }
  private arrive(stream: EngineStream): void {
    if (!this.streamListeners.length) this.arrived.push(stream)
    for (const listener of this.streamListeners) listener(stream)
  }
  onStream(listener: (stream: EngineStream) => void): void {
    this.streamListeners.push(listener)
    for (const stream of this.arrived.splice(0)) listener(stream)
  }
  onClose(): void {}
  close(): void {
    this.open_ = false
    this.other.open_ = false
  }
  isOpen(): boolean {
    return this.open_
  }
}

/** A caller's connection to the owner and the owner's from it, each stream with a window of `window` bytes. */
function creditLink(caller: NodeId, window = 256 * 1024): { outbound: EngineConnection; inbound: EngineConnection } {
  const outbound = new CreditConnection('link-large', newId('node') as NodeId, 'outbound', window)
  const inbound = new CreditConnection('link-large', caller, 'inbound', window, '1', 'e')
  outbound.other = inbound
  inbound.other = outbound
  return { outbound, inbound }
}

/** A caller and an owner over an in-memory link with credit; the owner holds sends in a real `RoutedStaging` on disk. */
function owner(dir: string) {
  const caller = newId('node') as NodeId
  mkdirSync(join(dir, 'profile'))
  const db = new NetDatabase({ profileDir: join(dir, 'profile') })
  cleanups.push(() => db.close())
  const staging = new RoutedStaging({
    db,
    blobs: {} as never,
    store: {} as never,
    clock: { now: () => Date.now() },
    readInput: () => new Uint8Array(),
    folder: join(dir, 'staging')
  })
  const link = creditLink(caller)
  const port: Partial<EngineHostPort> = {
    caller: () => ({ node: caller, grant: '1' }),
    revoked: () => new AbortController().signal,
    now: () => Date.now(),
    name: () => 'Owner',
    stagedWrite: (who, request, events) => staging.beginWrite(who.node, request.stage, request.offset, request.bytes, undefined, events)
  }
  new EngineHost(link.inbound, port as EngineHostPort)
  helloFirst(link.outbound)
  const client = new EngineClient(link.outbound, { store: {} as never, verify: () => undefined })
  return { staging, client, caller }
}

/** Where a send's files go once they are all in: a bot's chat (`bots.chat.send`) or a thread (`sentFiles`). */
const TARGETS = {
  bot: {
    method: botSendMethod('bot-1'),
    item: REMOTE_BOT_SENT_FILE_BYTES,
    // As `bots.chat.send` takes a send's files: claimed where they are, linked into the bot's files.
    take: async (dir: string, path: string): Promise<string> => (await copyBotAttachments(join(dir, 'bot-files'), [{ name: 'clip.mp4', path, held: true }], Date.now()))[0]!.path
  },
  thread: {
    method: 'orchestrator.send',
    item: THREAD_SENT_FILE_BYTES,
    // As a thread message's `sentFiles`: its type checked from its start, linked into the thread's own folder.
    take: async (dir: string, path: string): Promise<string> => (await keepSentThreadFiles('thread-1', join(dir, 'thread'), [{ name: 'clip.mp4', path }])).entries[0]!.path
  }
} as const

describe('a long video sent from another device', () => {
  for (const target of ['bot', 'thread'] as const)
    for (const mib of SIZES_MIB) {
      it(`arrives whole at ${mib} MiB for a ${target} and is linked where it goes, with memory that does not grow with the file`, async () => {
        const dir = mkdtempSync(join(process.env.MOUSSE_LARGE_SEND_DIR ?? tmpdir(), 'large-send-'))
        cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
        const path = join(dir, 'clip.mp4')
        const size = mib * MiB + 4321
        makeFile(path, size)
        const { staging, client, caller } = owner(dir)
        const { method, item, take } = TARGETS[target]

        const value = await valueOfFile(path, () => new Error('changed'))
        const range = value.range!
        let largestRead = 0
        const observed = { ...value, range: (start: number, end: number) => ((largestRead = Math.max(largestRead, end - start)), range(start, end)), read: () => Promise.reject(new Error('read whole')) }
        const before = held()
        const seen: number[] = []
        let nextLook = 0
        let copy: string | undefined
        let arrived: number | undefined
        const deps: SendDeps = {
          open: async (manifest) => staging.openSend({ ...manifest, item }, caller),
          put: (stage, offset, bytes, onHeld, signal) =>
            client.putStaged(stage, offset, bytes, {
              signal,
              onHeld: (received) => {
                // What is still held, looked at as the owner saves.
                if (received >= nextLook) {
                  nextLook = received + LOOK_EVERY
                  seen.push(held() - before)
                }
                onHeld(received)
              }
            }),
          reconnected: async () => undefined,
          call: async (stages) => {
            const paths = await staging.claimFiles(caller, stages, method)
            arrived = statSync(paths.get(stages[0]!)!).ino
            copy = await take(dir, paths.get(stages[0]!)!)
            staging.consume(stages)
            return { ok: true, result: { message: 'kept' } }
          },
          stallMs: 60_000,
          stalled: () => new Error('stalled'),
          explain: (error) => error
        }
        const started = Date.now()
        await expect(sendWithValues([observed], { send: `snd_${'c'.repeat(32)}`, method }, deps, new AbortController().signal, { item })).resolves.toEqual({
          ok: true,
          result: { message: 'kept' }
        })
        seen.push(held() - before)
        const typical = [...seen].sort((a, b) => a - b)[Math.floor(seen.length / 2)]!
        const peak = Math.max(...seen)
        const shown = (bytes: number) => `${(bytes / MiB).toFixed(1)} MiB`
        console.log(`large send to a ${target}: ${mib} MiB in ${Date.now() - started} ms; memory held over the start: typically ${shown(typical)}, at most ${shown(peak)} (${seen.length} looks)`)

        // Whole, and where it went is the file that arrived: the owner never read it back to check or copy it.
        expect(statSync(copy!).size).toBe(size)
        expect(statSync(copy!).ino).toBe(arrived)
        expect(digestOfFile(copy!)).toBe(value.blob)
        expect(staging.prefixReads).toBe(0)
        expect(staging.used(caller)).toBe(0)
        // The sender read it a bounded range at a time, never whole.
        expect(largestRead).toBeLessThanOrEqual(SEND_READ_BYTES)
        // What both sides held at once stayed the same however far the file had come, far under its size.
        expect(typical).toBeLessThan(TYPICAL_BOUND)
        expect(peak).toBeLessThan(PEAK_BOUND)
      }, 30 * 60_000)
    }
})
