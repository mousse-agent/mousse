import { BOT_TELLING_CAPABILITY, type BotTelling } from '../src/shared/bots/personal/telling'
import { createConnection, type Socket } from 'net'
import { mkdirSync, mkdtempSync, rmdirSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MousseMainService } from '../src/mms/MousseMainService'
import { MmsProtocolServer } from '../src/mms/protocol/server'
import { LocalMmsClient } from '../src/mms/protocol/client'
import { EventSequenceRing } from '../src/mms/protocol/eventRing'
import { encodeFrame, FrameDecoder } from '../src/mms/protocol/framing'
import { FIRST_SEND_BINDING_CAPABILITY, MMS_PROTOCOL_VERSION, type ProtocolEventType } from '../src/mms/protocol/types'
import { MMS_PROTOCOL_MAX_COMPLETED_REQUEST_IDS, MMS_PROTOCOL_MAX_COMPLETED_RESPONSE_BYTES, NON_REPLAYED_METHODS, keepsResponseForReplay } from '../src/mms/protocol/replayCache'
import { ROUTED_METHODS } from '../src/shared/bridge/routed'
import { parseEnvelope, asChatMode, asChatImages, asStringArray } from '../src/mms/protocol/validators'
import { scriptTurns } from './run/scriptTurns'
import { qualifyId } from '../src/shared/threadRef'

/** Turns run on a scripted pi adapter that answers with `chatImpl` (or a short default reply). */
function mockLlm(mms: MousseMainService, chatImpl?: () => Promise<string>): void {
  mms.settings.set({ provider: { instanceId: 'pi:openai', llmProvider: 'openai', model: 'test' } })
  scriptTurns(mms, async () => {
    if (chatImpl) return chatImpl()
    await new Promise((r) => setTimeout(r, 20))
    return 'assistant-ok'
  })
}

describe('MmsProtocolServer + LocalMmsClient', () => {
  let home: string
  let mms: MousseMainService
  let server: MmsProtocolServer
  let ownerToken: string
  let endpoint: string

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'mousse-proto-'))
    process.env.MOUSSE_HOME = home
    mms = await MousseMainService.create({
      homeDir: home,
      headless: true,
      ownerKind: 'test'
    })
    await mms.start()
    ownerToken = mms.getOwnerLease()!.owner.token
    server = new MmsProtocolServer({ mms, ownerToken, version: 'test' })
    endpoint = await server.start()
  })

  afterEach(async () => {
    await server.stop()
    await mms.stop()
    rmSync(home, { recursive: true, force: true })
    delete process.env.MOUSSE_HOME
  })

  it.each([
    ['pill recorder', { recorder: true }],
    ['local client without a recorder flag', {}]
  ])('publishes meeting state when a %s starts and disconnects', async (_name, options) => {
    const client = new LocalMmsClient({ homeDir: home, ownerToken, endpoint, clientType: 'gui' })
    const recorder = new LocalMmsClient({ homeDir: home, ownerToken, endpoint, clientType: 'gui' })
    try {
      await client.connect()
      await recorder.connect()
      const changes: unknown[] = []
      client.onEvent(event => {
        if (event.type === 'meetings.activeChanged' && event.profileId === mms.profileId) changes.push(event.data)
      })
      await client.subscribe(0)
      await client.request('settings.set', { partial: { pill: { enabled: true } } })
      const { id } = await recorder.request<{ id: string }>('meetings.start', { sources: ['microphone'], ...options })
      await vi.waitFor(() => expect(changes).toEqual([{ active: true }]))
      await expect(client.request('meetings.active')).resolves.toEqual({ active: true })

      await recorder.close()
      await vi.waitFor(() => expect(changes).toEqual([{ active: true }, { active: false }]))
      await expect(client.request('meetings.active')).resolves.toEqual({ active: false })
      await expect(client.request('meetings.get', { id })).resolves.toMatchObject({ state: 'interrupted' })
      await expect(client.request('settings.set', { partial: { pill: { enabled: false } } }))
        .resolves.toMatchObject({ settings: { pill: { enabled: false } } })
    } finally {
      await recorder.close()
      await client.close()
    }
  })

  it('tells a window at once when a run of an automation moves on, though its job did not change', async () => {
    const client = new LocalMmsClient({ homeDir: home, ownerToken, endpoint, clientType: 'gui' })
    try {
      await client.connect()
      let told = 0
      client.onEvent((event) => { if (event.type === 'scheduled.updated') told += 1 })
      await client.subscribe(0)
      const runs = (mms as unknown as { automationRuns: import('../src/mms/automations/AutomationRuns').AutomationRuns }).automationRuns
      runs.begin({ jobId: 'job', jobName: 'Disk cleanup', occurrenceKey: 'o1', threadId: 't1', state: 'running' })
      await vi.waitFor(() => expect(told).toBe(1))
      runs.report({ threadId: 't1' }, { steps: [{ text: 'Check free space', state: 'doing' }] })
      await vi.waitFor(() => expect(told).toBe(2))
      // The scheduler tells of a run's end itself: once, not again for the run.
      const { scheduled } = mms as unknown as { scheduled: { emitUpdated(): void } }
      runs.finish({ jobId: 'job', occurrenceKey: 'o1', failed: false })
      scheduled.emitUpdated()
      await new Promise((resolve) => setTimeout(resolve, 400))
      expect(told).toBe(3)
    } finally {
      await client.close()
    }
  })

  it('a stop that arrives while start is still running leaves nothing listening', async () => {
    await server.stop()
    const late = new MmsProtocolServer({ mms, ownerToken, version: 'test' })
    const starting = late.start()
    try {
      await late.stop()
      await starting.catch(() => undefined)
      const accepted = await new Promise<boolean>((resolve) => {
        const socket = createConnection(endpoint)
        socket.once('connect', () => {
          socket.destroy()
          resolve(true)
        })
        socket.once('error', () => resolve(false))
      })
      expect(accepted).toBe(false)
    } finally {
      await late.stop()
    }
  })

  it('rejects wrong owner token and protocol version', async () => {
    const badToken = new LocalMmsClient({
      homeDir: home,
      ownerToken: 'wrong-token',
      endpoint,
      clientType: 'test'
    })
    await expect(badToken.connect()).rejects.toThrow(/Hello rejected|auth/i)
    await badToken.close()
  })

  it('rejects wrong protocol version via raw hello frame', async () => {
    const result = await new Promise<{ kind: string; code?: string }>((resolve, reject) => {
      const socket = createConnection(endpoint)
      const dec = new FrameDecoder()
      const timer = setTimeout(() => {
        socket.destroy()
        reject(new Error('timeout'))
      }, 5_000)
      socket.on('connect', () => {
        socket.write(
          encodeFrame({
            kind: 'hello',
            protocolVersion: 999,
            ownerToken,
            clientType: 'test'
          })
        )
      })
      socket.on('data', (chunk) => {
        dec.push(chunk)
        for (const frame of dec.shiftAll()) {
          const env = parseEnvelope(frame)
          if (env?.kind === 'hello_err') {
            clearTimeout(timer)
            resolve({ kind: env.kind, code: env.code })
            socket.destroy()
            return
          }
        }
      })
      socket.on('error', reject)
    })
    expect(result.kind).toBe('hello_err')
    expect(result.code).toBe('protocol_version')
  })

  it('answers requests coalesced in one chunk in stream order', async () => {
    const rawOrder: string[] = []
    await new Promise<void>((resolve, reject) => {
      const socket = createConnection(endpoint)
      const dec = new FrameDecoder()
      let sent = false
      const timer = setTimeout(() => {
        socket.destroy()
        reject(new Error('timeout'))
      }, 10_000)
      socket.on('connect', () => {
        socket.write(
          encodeFrame({
            kind: 'hello',
            protocolVersion: MMS_PROTOCOL_VERSION,
            ownerToken,
            clientType: 'test'
          })
        )
      })
      socket.on('data', (chunk) => {
        dec.push(chunk)
        for (const frame of dec.shiftAll()) {
          const env = parseEnvelope(frame)
          if (env?.kind === 'hello_ok' && !sent) {
            sent = true
            socket.write(
              Buffer.concat([
                encodeFrame({ kind: 'req', id: 'a', method: 'health' }),
                encodeFrame({ kind: 'req', id: 'b', method: 'health' })
              ])
            )
          }
          if (env?.kind === 'res') {
            rawOrder.push(env.id)
            if (rawOrder.length === 2) {
              clearTimeout(timer)
              socket.destroy()
              resolve()
            }
          }
        }
      })
      socket.on('error', reject)
    })
    expect(rawOrder).toEqual(['a', 'b'])
  })

  it('same connection steer/abort complete while long send is still in flight', async () => {
    let releaseChat: (() => void) | null = null
    let chatEntered!: () => void
    const entered = new Promise<void>((r) => {
      chatEntered = r
    })
    mockLlm(mms, async () => {
      chatEntered()
      await new Promise<void>((r) => {
        releaseChat = r
      })
      return 'long-send-done'
    })

    const client = new LocalMmsClient({
      homeDir: home,
      ownerToken,
      endpoint,
      clientType: 'test'
    })
    await client.connect()
    const thread = mms.threads.createThread('ConcurrentCtl')

    const sendP = client.request('orchestrator.send', {
      threadId: thread.id,
      content: 'long running'
    })
    await entered

    // These must not wait for send to finish (admission allows concurrent execution).
    const steerStart = Date.now()
    const steered = await client.request<{ ok: boolean }>('orchestrator.steer', {
      threadId: thread.id,
      text: 'prefer tests'
    })
    const steerMs = Date.now() - steerStart
    expect(steered.ok).toBe(true)
    expect(steerMs).toBeLessThan(2_000)

    const abortStart = Date.now()
    const aborted = await client.request<{ ok: boolean }>('orchestrator.abort', {
      threadId: thread.id
    })
    const abortMs = Date.now() - abortStart
    expect(aborted.ok).toBe(true)
    expect(abortMs).toBeLessThan(2_000)

    // Send may settle as interrupted/stopped after abort — either way it must resolve.
    releaseChat?.()
    await expect(sendP).resolves.toBeTruthy()
    await client.close()
  })

  it('duplicate request id does not double-execute', async () => {
    let executions = 0
    let releaseChat: (() => void) | null = null
    let chatEntered!: () => void
    const chatGate = new Promise<void>((r) => {
      chatEntered = r
    })
    mockLlm(mms, async () => {
      executions += 1
      chatEntered()
      await new Promise<void>((r) => {
        releaseChat = r
      })
      return 'dup-ok'
    })

    const thread = mms.threads.createThread('Dup')
    const responses = await new Promise<
      Array<{ id: string; ok: boolean; code?: string }>
    >((resolve, reject) => {
      const socket = createConnection(endpoint)
      const dec = new FrameDecoder()
      const out: Array<{ id: string; ok: boolean; code?: string }> = []
      const timer = setTimeout(() => {
        socket.destroy()
        reject(new Error('timeout'))
      }, 10_000)
      let helloDone = false
      let replayed = false
      socket.on('connect', () => {
        socket.write(
          encodeFrame({
            kind: 'hello',
            protocolVersion: MMS_PROTOCOL_VERSION,
            ownerToken,
            clientType: 'test'
          })
        )
      })
      socket.on('data', (chunk) => {
        dec.push(chunk)
        for (const frame of dec.shiftAll()) {
          const env = parseEnvelope(frame)
          if (env?.kind === 'hello_ok' && !helloDone) {
            helloDone = true
            socket.write(
              encodeFrame({
                kind: 'req',
                id: 'dup-1',
                method: 'orchestrator.send',
                params: { threadId: thread.id, content: 'first' }
              })
            )
          }
          if (env?.kind === 'res' && env.id === 'dup-1') {
            out.push({
              id: env.id,
              ok: env.ok,
              code: env.error?.code
            })
            if (env.ok && !replayed) {
              // Replay same id after completion — completed-response cache, no re-execute. The in-flight duplicate's
              // answer may come before or after the first send's, which ends once its turn's saves are on disk.
              replayed = true
              socket.write(
                encodeFrame({
                  kind: 'req',
                  id: 'dup-1',
                  method: 'orchestrator.send',
                  params: { threadId: thread.id, content: 'second' }
                })
              )
            }
            // The first send, its in-flight duplicate and the replay are each answered once.
            if (out.length >= 3) {
              clearTimeout(timer)
              socket.destroy()
              resolve(out)
            }
          }
        }
      })
      socket.on('error', reject)

      void chatGate.then(() => {
        // In-flight same-id while first send is still running (queued on chain until first finishes
        // OR rejected as duplicate if processed while inFlightIds still holds the id).
        socket.write(
          encodeFrame({
            kind: 'req',
            id: 'dup-1',
            method: 'orchestrator.send',
            params: { threadId: thread.id, content: 'inflight-dup' }
          })
        )
        releaseChat?.()
      })
    })

    // Exactly one LLM execution regardless of duplicate frames.
    expect(executions).toBe(1)
    expect(responses.length).toBeGreaterThanOrEqual(2)
    expect(responses[0].ok || responses.some((r) => r.ok)).toBe(true)
  })

  it('request write failure cleans up pending immediately', async () => {
    const client = new LocalMmsClient({
      homeDir: home,
      ownerToken,
      endpoint,
      clientType: 'test',
      requestTimeoutMs: 30_000
    })
    await client.connect()
    // Force the request's write to throw after pending is registered.
    const writeSpy = vi
      .spyOn(client as unknown as { writeRequest: (v: unknown) => void }, 'writeRequest')
      .mockImplementation(() => {
        throw new Error('write failed')
      })
    const start = Date.now()
    await expect(client.request('health')).rejects.toThrow(/write failed/)
    expect(Date.now() - start).toBeLessThan(2_000)
    expect((client as unknown as { pending: Map<string, unknown> }).pending.size).toBe(0)
    writeSpy.mockRestore()
    await client.close()
  })

  it('subscribe boundary race: replay before live events from same batch', async () => {
    const client = new LocalMmsClient({
      homeDir: home,
      ownerToken,
      endpoint,
      clientType: 'test'
    })
    await client.connect()
    const delivered: Array<{ type: string; seq: number; replay: boolean | undefined }> = []
    client.onEvent((e, delivery) => {
      delivered.push({ type: e.type, seq: e.sequence, replay: delivery?.replay })
    })

    // Pre-emit an event into the ring before subscribe.
    const thread = mms.threads.createThread('SubRace')
    mms.orchestrator.bindThread(thread.id, [], undefined, [])
    mms.orchestrator.enqueueForThread(thread.id, 'before-sub', { starter: 'local' })

    await vi.waitFor(() => {
      // Wait until server has sequenced at least one event (via ring) — subscribe will replay.
      expect(server.globalSequence).toBeGreaterThan(0)
    })

    // Subscribe and simultaneously enqueue during/after — client must not deliver live
    // before replay for the handshake.
    const subP = client.subscribe(0)
    // Event emitted around subscribe response boundary.
    mms.orchestrator.enqueueForThread(thread.id, 'around-sub', { starter: 'local' })
    const sub = await subP
    expect(typeof sub.sequence).toBe('number')
    expect(delivered.some((event) => event.replay === true)).toBe(true)

    // Consumers must distinguish profile history from new events so replay does
    // not repeat completion sounds and notifications on every profile switch.
    mms.orchestrator.enqueueForThread(thread.id, 'after-sub', { starter: 'local' })
    await vi.waitFor(() => {
      expect(delivered.some((event) => event.replay === false && event.seq > sub.sequence)).toBe(true)
    })

    // Wait for live event after subscribe
    await vi.waitFor(() => {
      expect(delivered.length).toBeGreaterThan(0)
    })

    // Sequences must be non-decreasing
    for (let i = 1; i < delivered.length; i++) {
      expect(delivered[i].seq).toBeGreaterThanOrEqual(delivered[i - 1].seq)
    }
    // lastSequence must never go backwards after live
    expect(client.lastKnownSequence).toBeGreaterThanOrEqual(sub.sequence)
    await client.close()
  })

  it('keeps one message list per thread and about 8 MB in all; a window that fell behind it takes a snapshot', async () => {
    const first = new LocalMmsClient({ homeDir: home, ownerToken, endpoint, clientType: 'test' })
    await first.connect()
    const { sequence: seen } = await first.subscribe(0)
    await first.close()
    const internal = server as unknown as { ringFor(profileId: string): EventSequenceRing }
    const ring = internal.ringFor(mms.profileId)
    const listsOf = (threadId: string) =>
      ring.replayAfter(seen).events.filter((event) => event.type === 'thread.messages' && event.threadId === threadId)
    const transcript = (length: number) => [{ id: 'm1', role: 'assistant', content: 'x'.repeat(length) }]

    // While the window is away, ten long threads are opened and closed; each sends its whole list twice.
    for (let i = 0; i < 10; i++) {
      mms.orchestrator.emit('thread-messages', { threadId: `t${i}`, messages: transcript(1_000_000) })
      mms.orchestrator.emit('thread-messages', { threadId: `t${i}`, messages: transcript(1_000_000) })
    }
    expect(listsOf('t9')).toHaveLength(1)
    expect(server.replayBytes()).toBeLessThanOrEqual(8 * 1024 * 1024)
    expect(listsOf('t0')).toHaveLength(0)
    // The threads that remain send small lists; what the window would replay now fits a subscribe answer.
    for (let i = 0; i < 10; i++) mms.orchestrator.emit('thread-messages', { threadId: `t${i}`, messages: transcript(10) })
    expect(server.replayBytes()).toBeLessThan(10_000)

    const back = new LocalMmsClient({ homeDir: home, ownerToken, endpoint, clientType: 'test' })
    await back.connect()
    try {
      const sub = await back.subscribe(seen)
      expect(sub.gap).toBe(true)
      expect(back.requiresResnapshot).toBe(true)
      expect(back.connected).toBe(true)
    } finally {
      await back.close()
    }
  })

  it("sends a long thread's whole transcript as its newest page, and a turn's changed rows whole, each kept for replay", async () => {
    const internal = server as unknown as { ringFor(profileId: string): EventSequenceRing }
    const ring = internal.ringFor(mms.profileId)
    const from = ring.currentSequence
    const listsOf = (threadId: string) =>
      ring.replayAfter(from).events.filter((event) => event.type === 'thread.messages' && event.threadId === threadId)
    const all = Array.from({ length: 937 }, (_, index) => ({ id: `m${index}`, role: 'assistant', content: `${index}` }))
    const ids = (event: { data: unknown } | undefined) => ((event?.data as { messages: Array<{ id: string }> }).messages).map((row) => row.id)

    // An undo: the whole transcript, replacing. Windows are sent the newest 200, told where the older ones begin.
    mms.orchestrator.emit('thread-messages', { threadId: 'long', messages: all, replace: true })
    const [replaced] = listsOf('long')
    expect(ids(replaced)).toEqual(all.slice(737).map((row) => row.id))
    expect(replaced!.data).toMatchObject({ replace: true, earlier: { before: 'm737', count: 737 } })

    // A turn ends: its two rows, whole, merged. They replace nothing, so the replacement before them stays for replay.
    mms.orchestrator.emit('thread-messages', { threadId: 'long', messages: all.slice(-2), partial: true })
    mms.orchestrator.emit('thread-messages', { threadId: 'long', messages: all.slice(-1), partial: true })
    const lists = listsOf('long')
    expect(lists).toHaveLength(3)
    expect(ids(lists[1])).toEqual(['m935', 'm936'])
    expect(lists[1]!.data).toEqual({ messages: all.slice(-2), partial: true })

    // A short thread's whole transcript is all of it.
    mms.orchestrator.emit('thread-messages', { threadId: 'short', messages: all.slice(0, 3) })
    expect(listsOf('short')[0]!.data).toEqual({ messages: all.slice(0, 3) })
  })

  it('oversized subscribe replay requests a snapshot without closing the connection', async () => {
    const client = new LocalMmsClient({ homeDir: home, ownerToken, endpoint, clientType: 'test' })
    await client.connect()
    try {
      // Each event fits the wire limits, but their combined UTF-8 history does
      // not. Seed only this temporary service's profile audience.
      const internal = server as unknown as {
        ringFor(profileId: string): EventSequenceRing
        emitToSubscribers(event: ReturnType<EventSequenceRing['push']>, profileId: string): void
      }
      const ring = internal.ringFor(mms.profileId)
      ring.push(named('large.update'), { text: '界'.repeat(240_000) })
      ring.push(named('large.update'), { text: '界'.repeat(240_000) })
      const boundary = ring.currentSequence
      const received: number[] = []
      client.onEvent(event => received.push(event.sequence))
      const sub = await client.subscribe(0)
      expect(sub).toEqual({ sequence: boundary, gap: true, replay: [] })
      expect(client.requiresResnapshot).toBe(true)
      expect(client.connected).toBe(true)
      await expect(client.request('health')).resolves.toBeDefined()
      const next = ring.push(named('small.update'), { complete: true })
      internal.emitToSubscribers(next, mms.profileId)
      await vi.waitFor(() => expect(received).toHaveLength(1))
      expect(received[0]).toBeGreaterThan(sub.sequence)
    } finally {
      await client.close()
    }
  })

  it('a window that stops reading gets the latest message once, sees the gap and stays connected', async () => {
    const client = new LocalMmsClient({ homeDir: home, ownerToken, endpoint, clientType: 'test' })
    await client.connect()
    try {
      await client.subscribe(0)
      const internal = server as unknown as {
        ringFor(profileId: string): EventSequenceRing
        emitToSubscribers(event: ReturnType<EventSequenceRing['push']>, profileId: string): void
      }
      const contents: string[] = []
      client.onEvent((event) => {
        if (event.type === 'thread.message-updated') contents.push((event.data as { message: { content: string } }).message.content)
      })
      const update = (content: string): void =>
        internal.emitToSubscribers(internal.ringFor(mms.profileId).push('thread.message-updated', { message: { id: 'reply', content } }, 'thread-1'), mms.profileId)
      // The reply has started and the window is up to date.
      update('start')
      await vi.waitFor(() => expect(contents).toEqual(['start']))
      expect(client.requiresResnapshot).toBe(false)
      // The window stops reading while the reply streams: 60 updates of about 100 KB, one per turn of the event loop.
      const socket = (client as unknown as { socket: Socket }).socket
      socket.pause()
      const steps = 60
      for (let step = 0; step < steps; step++) {
        update(`${'x'.repeat(100_000)}${step}`)
        await new Promise((resolve) => setImmediate(resolve))
      }
      await new Promise((resolve) => setTimeout(resolve, 200))
      socket.resume()
      await vi.waitFor(() => expect(contents.at(-1)?.endsWith(String(steps - 1))).toBe(true))
      // The updates still waiting were replaced by the latest one.
      expect(contents.length).toBeLessThan(steps + 1)
      // The skipped sequences are a gap, which makes the window refresh its open thread.
      expect(client.requiresResnapshot).toBe(true)
      expect(client.connected).toBe(true)
      await expect(client.request('health')).resolves.toBeDefined()
    } finally {
      await client.close()
    }
  })

  it('new instance forces resnapshot (sequence regression)', async () => {
    const client = new LocalMmsClient({
      homeDir: home,
      ownerToken,
      endpoint,
      clientType: 'test'
    })
    const hello1 = await client.connect()
    await client.subscribe(0)
    // Bump sequence
    const thread = mms.threads.createThread('Inst')
    mms.orchestrator.bindThread(thread.id, [], undefined, [])
    mms.orchestrator.enqueueForThread(thread.id, 'bump', { starter: 'local' })
    await vi.waitFor(() => expect(client.lastKnownSequence).toBeGreaterThan(0))
    const seqBefore = client.lastKnownSequence
    await client.close()

    // Simulate new server instance with fresh ring (sequence restarts).
    await server.stop()
    // New server object = new EventSequenceRing (sequence 0).
    server = new MmsProtocolServer({
      mms,
      ownerToken,
      version: 'test',
      build: 'rebuild-2'
    })
    endpoint = await server.start()

    // Force prior connection comparison: reconnect.
    // instanceId may be same process — but sequence regresses, which must require resnapshot.
    const hello2 = await client.connect()
    expect(hello2.globalSequence).toBeLessThan(seqBefore)
    expect(client.requiresResnapshot).toBe(true)
    expect(hello1.instanceId).toBeTruthy()
    await client.close()
  })

  it('slow client disconnect under outbound backpressure does not affect MMS', async () => {
    // Use a raw socket that never reads, flooding events, then verify MMS still works.
    const flood = await new Promise<Socket>((resolve, reject) => {
      const socket = createConnection(endpoint)
      socket.on('connect', () => {
        socket.write(
          encodeFrame({
            kind: 'hello',
            protocolVersion: MMS_PROTOCOL_VERSION,
            ownerToken,
            clientType: 'test'
          })
        )
      })
      const dec = new FrameDecoder()
      socket.on('data', (chunk) => {
        // Consume hello only, then stop reading by pausing.
        dec.push(chunk)
        for (const frame of dec.shiftAll()) {
          const env = parseEnvelope(frame)
          if (env?.kind === 'hello_ok') {
            socket.write(
              encodeFrame({
                kind: 'req',
                id: 'sub',
                method: 'events.subscribe',
                params: { afterSequence: 0 }
              })
            )
            // Pause so OS buffers fill — server should disconnect on backlog.
            socket.pause()
            resolve(socket)
          }
        }
      })
      socket.on('error', () => {
        /* may close */
      })
      setTimeout(() => reject(new Error('flood setup timeout')), 5_000)
    })

    // Generate many events
    const thread = mms.threads.createThread('Flood')
    mms.orchestrator.bindThread(thread.id, [], undefined, [])
    for (let i = 0; i < 200; i++) {
      mms.orchestrator.enqueueForThread(thread.id, `flood-${i}`, { starter: 'local' })
    }

    // MMS still serves a healthy client
    const client = new LocalMmsClient({
      homeDir: home,
      ownerToken,
      endpoint,
      clientType: 'test'
    })
    await client.connect()
    await expect(client.request('health')).resolves.toMatchObject({ ok: true })
    await client.close()
    try {
      flood.destroy()
    } catch {
      /* ignore */
    }
  }, 15_000)

  it.skipIf(process.platform === 'win32')('a start that cannot listen leaves no listeners, and the next one serves', async () => {
    await server.stop()
    const orch = mms.orchestrator
    const listenerCountBefore = orch.listenerCount('thread-message')
    // A folder in the socket's place: it cannot be cleared away or listened on.
    mkdirSync(endpoint)
    const bad = new MmsProtocolServer({ mms, ownerToken, version: 'fail' })
    await expect(bad.start()).rejects.toThrow()
    expect(orch.listenerCount('thread-message')).toBe(listenerCountBefore)
    // Stopping a server that never started is idempotent.
    await bad.stop()
    await bad.stop()

    rmdirSync(endpoint)
    server = new MmsProtocolServer({ mms, ownerToken, version: 'test' })
    await server.start()
    const client = new LocalMmsClient({ homeDir: home, ownerToken, endpoint, clientType: 'test' })
    await client.connect()
    await expect(client.request('health')).resolves.toMatchObject({ ok: true })
    await client.close()
  })

  it('strict invalid payload rejection (mode/images/orderedIds/booleans)', async () => {
    const client = new LocalMmsClient({
      homeDir: home,
      ownerToken,
      endpoint,
      clientType: 'test'
    })
    await client.connect()
    const thread = mms.threads.createThread('Val')

    await expect(
      client.request('orchestrator.send', {
        threadId: thread.id,
        content: 'x',
        mode: 'not-a-mode'
      })
    ).rejects.toThrow(/mode/i)

    await expect(
      client.request('orchestrator.send', {
        threadId: thread.id,
        content: 'x',
        images: [{ name: 'a', mimeType: 'image/png' }] // missing data
      })
    ).rejects.toThrow(/images|data/i)

    await expect(
      client.request('queue.reorder', {
        threadId: thread.id,
        orderedIds: ['a', 'a']
      })
    ).rejects.toThrow(/duplicate/i)

    await expect(
      client.request('orchestrator.abort', {
        threadId: thread.id,
        clearQueue: 'yes'
      })
    ).rejects.toThrow(/boolean/i)

    await expect(client.request('health')).resolves.toMatchObject({ ok: true })
    await client.close()
  })

  it('disconnect client during active LLM turn; turn completes and persists', async () => {
    let resolveChat: (() => void) | null = null
    const chatStarted = new Promise<void>((r) => {
      // released when chat is entered
      const prev = r
      resolveChat = () => prev()
    })
    let chatEntered: () => void
    const entered = new Promise<void>((r) => {
      chatEntered = r
    })

    mockLlm(mms, async () => {
      chatEntered!()
      await new Promise<void>((r) => {
        resolveChat = r
      })
      return 'completed-after-disconnect'
    })

    const client = new LocalMmsClient({
      homeDir: home,
      ownerToken,
      endpoint,
      clientType: 'test'
    })
    await client.connect()
    const thread = mms.threads.createThread('DiscTurn')

    const lifecycle: string[] = []
    mms.orchestrator.on('turn-started', () => lifecycle.push('started'))
    mms.orchestrator.on('turn-completed', () => lifecycle.push('completed'))
    mms.orchestrator.on('turn-interrupted', () => lifecycle.push('interrupted'))

    const sendP = client.request('orchestrator.send', {
      threadId: thread.id,
      content: 'survive disconnect'
    })
    await entered
    // Disconnect client mid-turn
    await client.close()
    // send request may reject due to disconnect
    await sendP.catch(() => undefined)

    // Complete the LLM turn
    resolveChat?.()
    await vi.waitFor(() => {
      expect(lifecycle).toContain('started')
      expect(lifecycle).toContain('completed')
    })
    // Messages persisted on session
    const messages = mms.orchestrator.getMessages(thread.id)
    expect(
      messages.some((m) => m.content === 'survive disconnect') ||
        messages.some((m) => m.content === 'completed-after-disconnect')
    ).toBe(true)
    void chatStarted
  })

  it('delivers large snapshots and live Unicode message collections without disconnecting', async () => {
    const client = new LocalMmsClient({ homeDir: home, ownerToken, endpoint, clientType: 'test', requestedCapabilities: ['health'] })
    await client.connect()
    await client.subscribe(0)
    const thread = mms.threads.createThread('Large snapshot')
    mms.orchestrator.bindThread(thread.id, [], undefined, [])
    const messages = [{ id: 'large', role: 'assistant', content: '🫧漢字'.repeat(550_000) }]
    vi.spyOn(mms.orchestrator, 'getMessages').mockReturnValue(messages as never)
    const snapshot = await client.request<{ messages: unknown[] }>('thread.snapshot', { threadId: thread.id })
    expect(snapshot.messages).toEqual(messages)
    const events: string[] = []
    const delivered = new Promise<void>(resolve => client.onEvent(event => {
      if (event.threadId !== thread.id) return
      events.push(event.type)
      if (event.type === 'thread.messages') {
        expect(event.data).toEqual({ messages })
      }
      if (event.type === 'turn.started') resolve()
    }))
    mms.orchestrator.emit('thread-messages', { threadId: thread.id, messages })
    mms.orchestrator.emit('turn-started', { threadId: thread.id })
    await delivered
    expect(events.filter(type => type === 'thread.messages' || type === 'turn.started')).toEqual(['thread.messages', 'turn.started'])
    expect(await client.request('health')).toBeTruthy()
    await client.close()
  })

  it('reports oversized responses and events to legacy clients while retaining their connection', async () => {
    const thread = mms.threads.createThread('Legacy large')
    mms.orchestrator.bindThread(thread.id, [], undefined, [])
    vi.spyOn(mms.orchestrator, 'getMessages').mockReturnValue([{ content: 'x'.repeat(2_200_000) }] as never)
    const result = await new Promise<unknown>((resolve, reject) => {
      const socket = createConnection(endpoint)
      const decoder = new FrameDecoder()
      const timer = setTimeout(() => { socket.destroy(); reject(new Error('legacy timeout')) }, 5000)
      socket.on('error', reject)
      socket.on('connect', () => socket.write(encodeFrame({ kind: 'hello', protocolVersion: MMS_PROTOCOL_VERSION, ownerToken, clientType: 'test' })))
      socket.on('data', bytes => {
        decoder.push(bytes)
        for (const raw of decoder.shiftAll()) {
          const env = parseEnvelope(raw)
          if (env?.kind === 'hello_ok') socket.write(encodeFrame({ kind: 'req', id: 'large', method: 'thread.snapshot', params: { threadId: thread.id } }))
          if (env?.kind === 'res' && env.id === 'large') {
            expect(env.ok).toBe(false)
            expect(env.error?.code).toBe('response_too_large')
            socket.write(encodeFrame({ kind: 'req', id: 'health', method: 'health' }))
          }
          if (env?.kind === 'res' && env.id === 'health') {
            socket.write(encodeFrame({ kind: 'req', id: 'sub-large', method: 'events.subscribe', params: { afterSequence: 0 } }))
          }
          if (env?.kind === 'res' && env.id === 'sub-large') {
            mms.orchestrator.emit('thread-messages', { threadId: thread.id, messages: [{ content: 'x'.repeat(2_200_000) }] })
          }
          if (env?.kind === 'error') {
            expect(env.code).toBe('event_too_large')
            socket.write(encodeFrame({ kind: 'req', id: 'still-alive', method: 'health' }))
          }
          if (env?.kind === 'res' && env.id === 'still-alive') {
            clearTimeout(timer)
            socket.destroy()
            resolve(env.result)
          }
        }
      })
    })
    expect(result).toBeTruthy()
  })

  it('forces recovery when a live event exceeds the supported logical transfer limit', async () => {
    const client = new LocalMmsClient({ homeDir: home, ownerToken, endpoint, clientType: 'test' })
    await client.connect()
    const closed = new Promise<Error>(resolve => client.onConnectionClosed(resolve))
    ;(client as unknown as { handleEnvelope: (envelope: unknown) => void }).handleEnvelope({ kind: 'error', code: 'event_too_large', message: 'Thread update exceeds the supported transfer limit.' })
    const error = await closed
    expect(error.message).toMatch(/supported transfer limit/)
    expect((error as { errorInfo?: unknown }).errorInfo).toEqual({ category: 'unsupported', retryable: false })
    expect(client.connected).toBe(false)
    expect(client.requiresResnapshot).toBe(true)
    await client.close()
  })

  it('keeps answers of changes for replay, but not reads or large bodies', () => {
    const cache = { completedResponses: new Map(), completedResponseSizes: new Map(), completedResponseBytes: 0, completedIds: new Set<string>() }
    const cacheCompleted = (server as unknown as { cacheCompleted: (session: typeof cache, response: unknown, method: string) => void }).cacheCompleted.bind(server)
    const image = 'x'.repeat(2 * 1024 * 1024)
    for (let index = 0; index < 30; index++) cacheCompleted(cache, { kind: 'res', id: `img-${index}`, ok: true, result: { data: image } }, 'thread.messageImage')
    cacheCompleted(cache, { kind: 'res', id: 'get', ok: true, result: { id: 't' } }, 'threads.get')
    expect(cache.completedResponses.size).toBe(0)
    expect(cache.completedIds.size).toBe(0)

    cacheCompleted(cache, { kind: 'res', id: 'send', ok: true, result: { queued: true } }, 'orchestrator.send')
    expect(cache.completedResponses.get('send')).toEqual({ kind: 'res', id: 'send', ok: true, result: { queued: true } })

    cacheCompleted(cache, { kind: 'res', id: 'big', ok: true, result: image }, 'orchestrator.send')
    expect(cache.completedResponses.has('big')).toBe(false)
    expect(cache.completedIds.has('big')).toBe(true)

    for (let index = 0; index < 200; index++) cacheCompleted(cache, { kind: 'res', id: `w-${index}`, ok: true, result: 'y'.repeat(200 * 1024) }, 'threads.rename')
    expect(cache.completedResponses.size).toBeLessThanOrEqual(MMS_PROTOCOL_MAX_COMPLETED_REQUEST_IDS)
    expect(cache.completedResponseBytes).toBeLessThanOrEqual(MMS_PROTOCOL_MAX_COMPLETED_RESPONSE_BYTES)
    expect(cache.completedResponseSizes.size).toBe(cache.completedResponses.size)
    expect(cache.completedResponses.has('w-199')).toBe(true)
    // Answers pushed out of the cache still leave their ids behind.
    expect(cache.completedResponses.has('w-0')).toBe(false)
    expect(cache.completedIds.has('w-0')).toBe(true)
  })

  it('refuses a change sent again after 100 later changes pushed its answer out', async () => {
    const before = mms.threads.listAllThreads().length
    const resend = await new Promise<{ ok: boolean; code?: string }>((resolve, reject) => {
      const socket = createConnection(endpoint)
      const dec = new FrameDecoder()
      let sent = 0
      let done = 0
      const finish = (error: Error | null, value?: { ok: boolean; code?: string }) => {
        clearTimeout(timer); socket.destroy()
        if (error) reject(error)
        else resolve(value!)
      }
      const timer = setTimeout(() => finish(new Error(`timeout after ${done} changes`)), 50_000)
      const create = () => { const index = sent++; socket.write(encodeFrame({ kind: 'req', id: `m-${index}`, method: 'threads.create', params: { name: `replay-${index}` } })) }
      socket.on('connect', () => socket.write(encodeFrame({ kind: 'hello', protocolVersion: MMS_PROTOCOL_VERSION, ownerToken, clientType: 'test' })))
      socket.on('data', (chunk) => {
        dec.push(chunk)
        for (const frame of dec.shiftAll()) {
          const env = parseEnvelope(frame)
          if (env?.kind === 'hello_ok') { create(); continue }
          if (env?.kind !== 'res') continue
          if (done > 100) { finish(null, { ok: env.ok, code: env.error?.code }); return }
          if (!env.ok) { finish(new Error(`${env.id} failed: ${env.error?.message}`)); return }
          done++
          if (done === 1) {
            // m-0 is done; 100 later changes (32 at a time) push its answer out of the cache.
            while (sent < 33) create()
          } else if (sent < 101) {
            create()
          } else if (done === 101) {
            socket.write(encodeFrame({ kind: 'req', id: 'm-0', method: 'threads.create', params: { name: 'replay-0' } }))
          }
        }
      })
      socket.on('error', reject)
    })
    expect(resend).toEqual({ ok: false, code: 'duplicate_request' })
    expect(mms.threads.listAllThreads().length - before).toBe(101)
    expect(mms.threads.listAllThreads().filter((thread) => thread.name === 'replay-0')).toHaveLength(1)
  }, 60_000)

  it('keeps every routed change for replay and skips only reads', () => {
    for (const [method, row] of Object.entries(ROUTED_METHODS)) {
      expect(keepsResponseForReplay(method), method).toBe(row.capability !== 'read')
    }
    for (const method of NON_REPLAYED_METHODS) {
      const row = ROUTED_METHODS[method]
      if (row) expect(row.capability, method).toBe('read')
    }
    // A part of a Group's list belongs to one profile, which a replay would not check.
    expect(keepsResponseForReplay('groups.reply.part')).toBe(false)
    // A method nobody listed is treated as a change.
    expect(keepsResponseForReplay('someDomain.newMutation')).toBe(true)
    expect(keepsResponseForReplay('events.subscribe')).toBe(true)
  })

  it('runs a read sent again with the same id', async () => {
    const results = await new Promise<Array<{ ok: boolean }>>((resolve, reject) => {
      const socket = createConnection(endpoint)
      const dec = new FrameDecoder()
      const out: Array<{ ok: boolean }> = []
      const timer = setTimeout(() => { socket.destroy(); reject(new Error('timeout')) }, 10_000)
      socket.on('connect', () => socket.write(encodeFrame({ kind: 'hello', protocolVersion: MMS_PROTOCOL_VERSION, ownerToken, clientType: 'test' })))
      socket.on('data', (chunk) => {
        dec.push(chunk)
        for (const frame of dec.shiftAll()) {
          const env = parseEnvelope(frame)
          if (env?.kind === 'hello_ok') socket.write(encodeFrame({ kind: 'req', id: 'h', method: 'health' }))
          if (env?.kind === 'res' && env.id === 'h') {
            out.push({ ok: env.ok })
            if (out.length === 1) socket.write(encodeFrame({ kind: 'req', id: 'h', method: 'health' }))
            else { clearTimeout(timer); socket.destroy(); resolve(out) }
          }
        }
      })
      socket.on('error', reject)
    })
    expect(results).toEqual([{ ok: true }, { ok: true }])
    const sessions = [...(server as unknown as { clients: Map<string, { completedResponses: Map<string, unknown> }> }).clients.values()]
    for (const session of sessions) expect(session.completedResponses.has('h')).toBe(false)
  })

  it('snapshot includes claimed, connectionFailed, and lifecycle turn state', async () => {
    const client = new LocalMmsClient({
      homeDir: home,
      ownerToken,
      endpoint,
      clientType: 'test'
    })
    await client.connect()
    const thread = mms.threads.createThread('Snap')
    mms.orchestrator.bindThread(thread.id, [], undefined, [])

    const snap = await client.request<{
      activeTurn: { active: boolean; running: boolean }
      connectionFailed: boolean
      queue: unknown[]
      claimed: unknown[]
    }>('thread.snapshot', { threadId: thread.id })

    expect(snap.activeTurn).toEqual({ active: false, running: false })
    expect(snap.connectionFailed).toBe(false)
    expect(Array.isArray(snap.queue)).toBe(true)
    expect(Array.isArray(snap.claimed)).toBe(true)

    // Active turn while mocked LLM runs — use a second client for snapshot so
    // per-connection request serialization does not deadlock behind send.
    let release: (() => void) | null = null
    let entered: () => void
    const waitEnter = new Promise<void>((r) => {
      entered = r
    })
    mockLlm(mms, async () => {
      entered!()
      await new Promise<void>((r) => {
        release = r
      })
      return 'snap-ok'
    })

    const client2 = new LocalMmsClient({
      homeDir: home,
      ownerToken,
      endpoint,
      clientType: 'test'
    })
    await client2.connect()

    const sendP = client.request('orchestrator.send', {
      threadId: thread.id,
      content: 'during-snap'
    })
    await waitEnter
    const mid = await client2.request<{
      activeTurn: { active: boolean; running: boolean }
      connectionFailed: boolean
      claimed: unknown[]
    }>('thread.snapshot', { threadId: thread.id })
    expect(mid.activeTurn.running).toBe(true)
    expect(mid.connectionFailed).toBe(false)
    expect(Array.isArray(mid.claimed)).toBe(true)
    release?.()
    await sendP
    await client.close()
    await client2.close()
  })

  it('stop is idempotent and does not hang', async () => {
    const t0 = Date.now()
    await server.stop()
    await server.stop()
    await server.stop()
    expect(Date.now() - t0).toBeLessThan(5_000)
    // Restart for afterEach
    server = new MmsProtocolServer({ mms, ownerToken, version: 'test' })
    endpoint = await server.start()
  })

  it('health and capabilities over authenticated connection', async () => {
    const client = new LocalMmsClient({
      homeDir: home,
      ownerToken,
      endpoint,
      clientType: 'test'
    })
    const hello = await client.connect()
    expect(hello.protocolVersion).toBe(MMS_PROTOCOL_VERSION)
    expect(hello.instanceId).toBeTruthy()
    expect(hello.capabilities.length).toBeGreaterThan(0)

    const health = await client.request<{ ok: boolean }>('health')
    expect(health.ok).toBe(true)

    const caps = await client.request<{ methods: string[] }>('capabilities')
    expect(caps.methods).toContain('orchestrator.send')

    await client.close()
  })

  it('sends bot tellings to opted-in windows and chat rows to all subscribers', async () => {
    const clients = [
      new LocalMmsClient({ homeDir: home, ownerToken, endpoint, clientType: 'gui', requestedCapabilities: [BOT_TELLING_CAPABILITY] }),
      new LocalMmsClient({ homeDir: home, ownerToken, endpoint, clientType: 'gui' }),
      new LocalMmsClient({ homeDir: home, ownerToken, endpoint, clientType: 'cli', requestedCapabilities: [BOT_TELLING_CAPABILITY] })
    ]
    const received: string[][] = [[], [], []]
    try {
      for (const [i, client] of clients.entries()) {
        const hello = await client.connect()
        expect(hello.capabilities).toContain(BOT_TELLING_CAPABILITY)
        client.onEvent(e => received[i]!.push(e.type))
        await client.subscribe(0)
      }
      const services = await mms.getProfileServices(mms.profileId)
      services.personalBots!.events.emit('message', { botId: 'b', message: { id: 'm' } })
      services.personalBots!.events.emit('tell', { id: 'telling', rows: [], title: 'Scout', body: 'Report', sound: false })
      // A response fences the writes on each socket; no sleeps.
      for (const client of clients) await client.request('capabilities')
      expect(received[0]).toContain('bots.tell')
      expect(received[1]).not.toContain('bots.tell')
      expect(received[2]).not.toContain('bots.tell')
      expect(received.every(events => events.includes('bots.message'))).toBe(true)
      received[0] = []
      await clients[0]!.subscribe(0)
      expect(received[0]).not.toContain('bots.tell')
    } finally { await Promise.all(clients.map(c => c.close())) }
  })

  it('delivers voice.ask live to subscribed windows and never replays it on subscribe', async () => {
    const gui = new LocalMmsClient({ homeDir: home, ownerToken, endpoint, clientType: 'gui' })
    const received: string[] = []
    try {
      await gui.connect()
      gui.onEvent((event) => received.push(event.type))
      await gui.subscribe(0)
      const services = await mms.getProfileServices(mms.profileId)
      services.events.emit({ channel: 'protocol:event', data: { type: 'voice.ask', data: { threadId: 't-voice', askId: 'ask-1' } } })
      await gui.request('capabilities')
      expect(received).toContain('voice.ask')

      received.length = 0
      await gui.subscribe(0)
      expect(received).not.toContain('voice.ask')
    } finally { await gui.close() }
  })

  it('delivers an attributed local bot reply before the window has received a bot summary', async () => {
    const services = await mms.getProfileServices(mms.profileId)
    const source = { botId: 'receiving-bot', botMessageActivationId: 'act_notice' }
    const lookup = vi.spyOn(services.personalBots!, 'botMessageReplySource').mockImplementation((threadId, runId) =>
      threadId === 'notices' && runId === 'run_notice' ? source : undefined)
    const gui = new LocalMmsClient({ homeDir: home, ownerToken, endpoint, clientType: 'gui' })
    try {
      const replies: unknown[] = []
      await gui.connect()
      gui.onEvent((event) => { if (event.type === 'bots.reply') replies.push(event.data) })
      await gui.subscribe(0)
      const message = { id: 'msg', role: 'assistant', content: 'Starting my reply.', turnId: 'run_notice' }
      services.orchestrator.emit('thread-message-updated', { threadId: 'notices', message })
      services.orchestrator.emit('thread-message-updated', { threadId: 'notices', message: { ...message, turnId: 'run_wake' } })
      await gui.request('capabilities')
      expect(replies).toEqual([{ ...source, messageId: 'msg', role: 'assistant', text: 'Starting my reply.', added: false }])
    } finally {
      lookup.mockRestore()
      await gui.close()
    }
  })

  it('replays a chat with a bot of another computer to a window only, as it is delivered live', async () => {
    const services = await mms.getProfileServices(mms.profileId)
    const botId = qualifyId('nod_6h8qvnjq3drmygp263madh9dv7', 'bot_remote')
    for (const type of ['bots.message', 'bots.changed', 'bots.activity'] as const)
      services.events.emit({ channel: 'protocol:event', data: { type, data: { botId, message: { id: 'm', text: 'away' } } } })
    const cli = new LocalMmsClient({ homeDir: home, ownerToken, endpoint, clientType: 'cli' })
    const gui = new LocalMmsClient({ homeDir: home, ownerToken, endpoint, clientType: 'gui' })
    try {
      await cli.connect()
      await gui.connect()
      const ofBot = (replay: Array<{ type: string; data?: unknown }>) =>
        replay.filter((event) => (event.data as { botId?: unknown } | undefined)?.botId === botId).map((event) => event.type)
      expect(ofBot((await cli.subscribe(0)).replay)).toEqual([])
      expect(ofBot((await gui.subscribe(0)).replay)).toEqual(['bots.message', 'bots.changed', 'bots.activity'])
    } finally {
      await Promise.all([cli.close(), gui.close()])
    }
  })

  it('tells an unread row once when a notification window joins and replays its chat on reconnect', async () => {
    const { botFixture, createBot } = await import('./bots/botFixture')
    const fixture = botFixture()
    const chatOnly = new LocalMmsClient({ homeDir: home, ownerToken, endpoint, clientType: 'gui' })
    const withTellings = () => new LocalMmsClient({ homeDir: home, ownerToken, endpoint, clientType: 'gui', requestedCapabilities: [BOT_TELLING_CAPABILITY] })
    const first = withTellings()
    const reconnected = withTellings()
    try {
      const { botId } = await createBot(fixture)
      const services = await mms.getProfileServices(mms.profileId)
      const bots = services.personalBots!
      bots.createBot(fixture.bots.definitionOf(botId))
      const chatRows: unknown[] = []
      chatOnly.onEvent(event => { if (event.type === 'bots.message') chatRows.push(event.data) })
      await chatOnly.connect()
      await chatOnly.subscribe(0)
      const message = bots.chat.post({ botId, author: 'bot', kind: 'text', text: 'Your report is ready' })
      const chatRow = expect.objectContaining({ botId, message: expect.objectContaining({ id: message.id }) })
      await chatOnly.request('capabilities')
      expect(chatRows).toContainEqual(chatRow)
      await bots.deliverDueReminders()
      expect(bots.nextDueAt(botId)).toBeUndefined()

      const tellings: BotTelling[] = []
      for (const client of [first, reconnected]) {
        client.onEvent(event => { if (event.type === 'bots.tell') tellings.push(event.data as BotTelling) })
      }
      await first.connect()
      await first.subscribe(0)
      await bots.deliverDueReminders()
      await first.request('capabilities')
      expect(tellings).toEqual([expect.objectContaining({
        body: message.text, sound: false, rows: [expect.objectContaining({ botId, messageId: message.id })]
      })])
      await first.close()

      await reconnected.connect()
      const { replay } = await reconnected.subscribe(0)
      await bots.deliverDueReminders()
      await reconnected.request('capabilities')
      expect(replay).toContainEqual(expect.objectContaining({ type: 'bots.message', data: chatRow }))
      expect(tellings).toHaveLength(1)
    } finally {
      await Promise.all([chatOnly.close(), first.close(), reconnected.close()])
      fixture.close()
    }
  })

  it("grants a window's first-send binding only when a window asks for it, and holds each window to what it said", async () => {
    const connect = async (clientType: 'gui' | 'cli', requestedCapabilities: string[] = []) => {
      const client = new LocalMmsClient({ homeDir: home, ownerToken, endpoint, clientType, requestedCapabilities })
      await client.connect()
      return client
    }
    const binds = await connect('gui', [FIRST_SEND_BINDING_CAPABILITY])
    const older = await connect('gui')
    const cli = await connect('cli', [FIRST_SEND_BINDING_CAPABILITY])
    try {
      const { thread } = await binds.request<{ thread: { id: string } }>('threads.create', { name: 'New Chat', started: true })
      await expect(binds.request('orchestrator.send', { threadId: thread.id, content: 'hi' })).rejects.toThrow(/Send it again/)
      await expect(older.request('orchestrator.send', { threadId: thread.id, content: 'hi' })).rejects.toThrow('Update Mousse to send the first message in this chat.')
      // A CLI cannot claim it: it is not a window, so its send is not held to the rule.
      const outcome = await cli.request('orchestrator.send', { threadId: thread.id, content: 'hi' }).then(() => undefined, (error: Error) => error.message)
      expect(outcome ?? '').not.toMatch(/Send it again|Update Mousse/)
    } finally {
      await Promise.all([binds.close(), older.close(), cli.close()])
    }
  })

  it('closing the client rejects pending requests', async () => {
    const client = new LocalMmsClient({
      homeDir: home,
      ownerToken,
      endpoint,
      clientType: 'test'
    })
    await client.connect()
    const p = client.request('health', undefined, 5_000)
    await client.close()
    await expect(p).rejects.toThrow(/Client closed/)
  })

  it('handler errors are isolated as error responses', async () => {
    const client = new LocalMmsClient({
      homeDir: home,
      ownerToken,
      endpoint,
      clientType: 'test'
    })
    await client.connect()
    await expect(
      client.request('threads.get', { threadId: 'does-not-exist' })
    ).rejects.toThrow(/not found/i)
    await expect(client.request('health')).resolves.toMatchObject({ ok: true })
    await client.close()
  })

  it('event sequence is monotonic with subscribe replay', async () => {
    const client = new LocalMmsClient({
      homeDir: home,
      ownerToken,
      endpoint,
      clientType: 'test'
    })
    await client.connect()
    const events: number[] = []
    client.onEvent((e) => events.push(e.sequence))

    const sub = await client.subscribe(0)
    expect(typeof sub.sequence).toBe('number')

    const thread = mms.threads.createThread('Proto')
    mms.orchestrator.bindThread(thread.id, [], undefined, [])
    mms.orchestrator.enqueueForThread(thread.id, 'hello-queue', { starter: 'local' })

    await vi.waitFor(() => {
      expect(events.length).toBeGreaterThan(0)
    })
    for (let i = 1; i < events.length; i++) {
      expect(events[i]).toBeGreaterThan(events[i - 1])
    }
    await client.close()
  })

  it('complete local send/queue/steer/abort flow with mocked LLM', async () => {
    const client = new LocalMmsClient({
      homeDir: home,
      ownerToken,
      endpoint,
      clientType: 'test'
    })
    await client.connect()
    await client.subscribe(0)

    const thread = mms.threads.createThread('Flow')
    const projects = await client.request<{ projects: unknown[] }>('projects.list')
    expect(Array.isArray(projects.projects)).toBe(true)

    const threads = await client.request<{ threads: { id: string }[] }>('threads.list')
    expect(threads.threads.some((t) => t.id === thread.id)).toBe(true)

    mockLlm(mms)

    const sendResult = await client.request<{ message: string; queued?: boolean }>(
      'orchestrator.send',
      { threadId: thread.id, content: 'hi from protocol' }
    )
    expect(sendResult.queued || sendResult.message).toBeTruthy()

    const session = mms.orchestrator.getOrCreateSession(thread.id)
    session.activeTurn = { abort: new AbortController() }
    await client.request('orchestrator.send', {
      threadId: thread.id,
      content: 'queued-msg',
      forceQueue: true
    })
    const q = await client.request<{ items: { content: string }[] }>('queue.list', {
      threadId: thread.id
    })
    expect(q.items.some((i) => i.content === 'queued-msg')).toBe(true)

    await client.request('orchestrator.steer', { threadId: thread.id, text: 'prefer tests' })
    await client.request('orchestrator.abort', { threadId: thread.id })

    await client.close()
  })

  it('showing a thread (its queue and context gauge) leaves it unloaded, so it is not held in memory', async () => {
    const client = new LocalMmsClient({ homeDir: home, ownerToken, endpoint, clientType: 'test' })
    await client.connect()
    const thread = mms.threads.createThread('Only looked at')
    mms.orchestrator.enqueueForThread(thread.id, { content: 'waiting' }, { starter: 'local', source: 'gui' })
    mms.orchestrator.markThreadRestored(thread.id)
    expect(mms.orchestrator.hasSession(thread.id)).toBe(false)
    const queue = await client.request<{ items: { content: string }[] }>('queue.list', { threadId: thread.id })
    expect(queue.items.map((item) => item.content)).toEqual(['waiting'])
    await client.request('orchestrator.contextUsage', { threadId: thread.id, draftInput: 'draft' })
    expect(mms.orchestrator.hasSession(thread.id)).toBe(false)
    await client.close()
  })

  it('queue.edit changes a queued message and keeps whose it is; queue.list hands out the revision, and every change that names a stale one is refused', async () => {
    const client = new LocalMmsClient({ homeDir: home, ownerToken, endpoint, clientType: 'test' })
    await client.connect()
    mockLlm(mms)
    const thread = mms.threads.createThread('Edit')
    mms.orchestrator.getOrCreateSession(thread.id).activeTurn = { abort: new AbortController() }
    const a = mms.orchestrator.enqueueForThread(thread.id, { content: 'a' }, { starter: 'local', source: 'mcp', origin: { kind: 'agent', threadId: 'other', runId: 'run:other', hops: 1 } })
    const b = mms.orchestrator.enqueueForThread(thread.id, { content: 'b' }, { starter: 'local', source: 'gui' })
    const list = () => client.request<{ items: { id: string; content: string }[]; claimed: unknown[]; revision: string; open: boolean }>('queue.list', { threadId: thread.id })
    const first = await list()
    expect(first).toMatchObject({ open: true, claimed: [], revision: expect.stringMatching(/^[0-9a-f]{16}$/) })
    expect(first.items.map((item) => item.content)).toEqual(['a', 'b'])

    // A change of chat mode alone leaves the message the agent's.
    const moded = await client.request<{ item: { mode?: string; origin?: unknown } }>('queue.edit', {
      threadId: thread.id, itemId: a.id, mode: 'build', expectedRevision: first.revision
    })
    expect(moded.item).toMatchObject({ mode: 'build', origin: { kind: 'agent', threadId: 'other' } })
    // New words from a person make it the person's message: no agent origin.
    const afterMode = await list()
    const edited = await client.request<{ item: { content: string; mode?: string; origin?: unknown }; items: unknown[] }>('queue.edit', {
      threadId: thread.id, itemId: a.id, content: 'a, edited', expectedRevision: afterMode.revision
    })
    expect(edited.item).toMatchObject({ content: 'a, edited', mode: 'build' })
    expect(edited.item.origin).toBeUndefined()
    const second = await list()
    expect(second.revision).not.toBe(first.revision)

    // Every change that names the revision before the edit is refused, and nothing changes.
    for (const [method, params] of [
      ['queue.edit', { itemId: b.id, content: 'b, edited' }],
      ['queue.remove', { itemId: b.id }],
      ['queue.reorder', { orderedIds: [b.id, a.id] }],
      ['queue.promoteToSteer', { itemId: b.id }]
    ] as const) {
      await expect(client.request(method, { threadId: thread.id, expectedRevision: first.revision, ...params }), method).rejects.toThrow(/queue changed since you read it/)
    }
    expect((await list()).items.map((item) => item.content)).toEqual(['a, edited', 'b'])
    // Without a revision they are today's calls, and with the current one they go through.
    await client.request('queue.reorder', { threadId: thread.id, orderedIds: [b.id, a.id], expectedRevision: second.revision })
    expect((await list()).items.map((item) => item.id)).toEqual([b.id, a.id])

    await expect(client.request('queue.edit', { threadId: thread.id, itemId: a.id })).rejects.toThrow(/content or mode/)
    await expect(client.request('queue.edit', { threadId: thread.id, itemId: a.id, content: 'x', mode: 'root' })).rejects.toThrow(/mode/i)
    await expect(client.request('queue.edit', { threadId: thread.id, itemId: 'nope', content: 'x' })).rejects.toThrow(/not in the queue/)
    await client.close()
  })

  it('emits turn.started and turn.completed lifecycle protocol events', async () => {
    const client = new LocalMmsClient({
      homeDir: home,
      ownerToken,
      endpoint,
      clientType: 'test'
    })
    await client.connect()
    const types: string[] = []
    client.onEvent((e) => types.push(e.type))
    await client.subscribe(0)

    mockLlm(mms)
    const thread = mms.threads.createThread('Life')
    await client.request('orchestrator.send', {
      threadId: thread.id,
      content: 'lifecycle'
    })
    await vi.waitFor(() => {
      expect(types).toContain('turn.started')
      expect(types).toContain('turn.completed')
    })
    await client.close()
  })
})

/** A ring takes any name; these tests use short ones that no daemon event has. */
const named = (type: string): ProtocolEventType => type as ProtocolEventType

describe('EventSequenceRing', () => {
  it('detects gap when afterSeq is older than ring', () => {
    const ring = new EventSequenceRing(3)
    ring.push(named('a'), 1)
    ring.push(named('b'), 2)
    ring.push(named('c'), 3)
    ring.push(named('d'), 4)
    const replay = ring.replayAfter(0)
    expect(replay.gap).toBe(true)
    expect(replay.events.map((e) => e.sequence)).toEqual([2, 3, 4])
  })
})

describe('protocol validators', () => {
  it('rejects invalid chat mode and images without casting', () => {
    expect(() => asChatMode('hacker')).toThrow(/mode/)
    expect(() => asChatMode({ type: 'skill' })).toThrow()
    expect(asChatMode('agent')).toBe('agent')
    expect(asChatMode({ type: 'skill', skillId: 's1' })).toEqual({
      type: 'skill',
      skillId: 's1'
    })
    expect(() =>
      asChatImages([{ name: 'x', mimeType: 'image/png', data: 1 as unknown as string }])
    ).toThrow()
    expect(() => asStringArray(['a', 'a'], 'orderedIds', { unique: true })).toThrow(/duplicate/)
  })

  it('parseEnvelope validates response and event shapes', () => {
    expect(parseEnvelope({ kind: 'res', id: '1', ok: true, result: {} })?.kind).toBe('res')
    expect(parseEnvelope({ kind: 'res', id: '1', ok: 'yes' })).toBeNull()
    expect(
      parseEnvelope({
        kind: 'event',
        sequence: 1,
        type: 'x',
        data: null,
        ts: 't'
      })?.kind
    ).toBe('event')
    expect(
      parseEnvelope({
        kind: 'event',
        sequence: -1,
        type: 'x',
        data: null,
        ts: 't'
      })
    ).toBeNull()
    expect(
      parseEnvelope({
        kind: 'event',
        sequence: Number.NaN,
        type: 'x',
        data: null,
        ts: 't'
      })
    ).toBeNull()
  })
})
