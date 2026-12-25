import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { NetError, newId, type NetErrorCode, type NodeId } from '../../src/shared/net'
import { LiveView, LIVE_VIEW_LIMITS, type LiveSink } from '../../src/mms/bridge/live/LiveView'
import { ViewStream } from '../../src/mms/bridge/live/ViewStream'
import { encodeMessage, type EngineMessage } from '../../src/mms/netEngine/session/frame'
import { EngineHost, type EngineHostPort } from '../../src/mms/netEngine/session/host'
import { Channel, type EngineLabel, type EngineStream } from '../../src/mms/netEngine/session/transport'
import { ROUTED_METHODS } from '../../src/shared/bridge/routed'
import { validateRoutedParams } from '../../src/mms/bridge/routed/OwnerRoutes'
import { remoteBotMethods, type RemoteBotsPort } from '../../src/mms/bridge/remote/RemoteBots'
import type { RpcContext } from '../../src/mms/net/contracts'
import type { LivePosition, LiveSubject } from '../../src/shared/bridge/live'
import { fakeLink, helloFirst } from './fakeLink'

type Header = EngineMessage['header']
type Change = { key: string; type: string; data: unknown }
type Vector = { name: string; label: EngineLabel; fixture?: {
  /** The view the computer serves: its state, what changed before the device asked, or why the device may not read it. */
  view?: { full: unknown; before?: Change[]; denied?: NetErrorCode }
  answered?: boolean
  approvalTooHigh?: boolean
  botFace?: 'saved' | 'missing'
  /** The computer holds one paged reply for the caller, `rpl-held`: `{"ok":true,"result":"hi"}`. */
  heldReply?: boolean
} } & (
  | { steps: ({ send: Header } | { receive: Header; partsHex?: string[] } | { change: Change } | { notice: Change })[] }
  | { rawHeader: Header; reset: string }
)

// Vendored from mousse-agent/mousse-net at b757d236f2f3f6268a8455b66fad1e3efbf14fc9
// (spec/vectors/app-session/session.json). Replay runs offline.
const vectors = JSON.parse(readFileSync(new URL('./fixtures/app-session.json', import.meta.url), 'utf8')) as {
  version: number
  cases: Vector[]
}

const results: Record<string, unknown> = {
  'routed.threads.list': { threads: [] },
  'routed.projects.list': { projects: [] },
  'routed.orchestrator.sendAccepted': { accepted: true },
  'bots.chat.send': { message: { id: 'bot-message-1', text: 'Hello' } },
  'routed.thread.messages': { messages: [] },
  'routed.orchestrator.send': { runId: 'run-1' },
  'routed.orchestrator.answerQuestions': { ok: true }
}

async function replay(vector: Vector): Promise<void> {
  expect(vectors.version).toBe(1)
  const caller = newId('node') as NodeId
  const link = fakeLink({ ownerOnCaller: newId('node') as NodeId, callerOnOwner: caller, grant: '1', endpoint: 'e' })
  // The vector's own hello opens the gate; every other vector runs after a plain hello.
  if (vector.label !== 'mousse.hello') helloFirst(link.outbound)
  const onStream = link.inbound.onStream.bind(link.inbound)
  link.inbound.onStream = (listen) => onStream((stream) => {
    Object.defineProperty(stream, 'role', { value: 'owner' })
    listen(stream)
  })
  const calledBy = vi.fn()
  const files = vector.fixture?.botFace ? mkdtempSync(join(tmpdir(), 'mousse-bot-face-')) : undefined
  if (files && vector.fixture?.botFace === 'saved') {
    writeFileSync(join(files, 'face.png'), Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jMuoAAAAASUVORK5CYII=',
      'base64'
    ))
  }
  const dispatch = vi.fn(async (method: string, params: unknown, _idem: unknown, context: RpcContext) => {
    const fixture = vector.fixture
    if (method === 'net.info') {
      return { v: 1, version: '1.2.3', platform: 'win32', arch: 'x64', protoMinor: 3, routed: { 'threads.list': 1, 'projects.list': 1 } }
    }
    if (method === 'routed.orchestrator.send')
      validateRoutedParams('orchestrator.send', ROUTED_METHODS['orchestrator.send']!, params)
    if (method === 'bots.chat.file' && files) {
      const route = remoteBotMethods({
        bots: () => ({ filesFolderOf: () => files, get: () => ({}) }) as unknown as RemoteBotsPort,
        reach: { level: () => 'use', canReach: () => true }
      }).find((entry) => entry.method === method)!
      const validated = route.validate(params)
      route.authorize?.(validated, context)
      return route.handle(validated, context)
    }
    if (method === 'bots.chat.send') return results[method]
    if (method === 'routed.orchestrator.answerQuestions' && fixture?.answered)
      return { ok: true, result: { ok: false, reason: 'already_answered', answeredBy: { kind: 'user', via: 'gui' }, decision: 'allow' } }
    if (method === 'routed.orchestrator.answerQuestions' && fixture?.approvalTooHigh)
      return { ok: true, result: { ok: false } }
    if (!Object.hasOwn(results, method)) throw new Error(`Unknown fixture method ${method}`)
    return { ok: true, result: results[method] }
  })
  const served = vector.fixture?.view
  let sink!: LiveSink
  const view = new LiveView({ watch: (to) => ((sink = to), () => undefined), full: () => served?.full }, LIVE_VIEW_LIMITS)
  // Every vector's history has this name.
  Object.assign(view, { run: 'run-1' })
  for (const { key, type, data } of served?.before ?? []) sink.change(key, type, data)
  new EngineHost(link.inbound, {
    gate: () => undefined,
    allowed: () => ({ level: 'full', isMe: true }),
    check: () => undefined,
    caller: () => ({ node: caller, grant: '1' }),
    revoked: () => new AbortController().signal,
    now: () => 100,
    name: () => 'Desktop',
    calledBy,
    isPhone: () => vector.fixture?.botFace !== undefined,
    ...(served
      ? {
          view: async (_who: unknown, channel: Channel, _subject: LiveSubject, after: LivePosition | undefined, current: () => void) => {
            const check = (): void => {
              current()
              if (served.denied) throw new NetError(served.denied)
            }
            check()
            new ViewStream({ view, channel, reader: caller, ...(after ? { after } : {}), check, gone: () => undefined }).start()
          }
        }
      : {}),
    rpc: { dispatch },
    ...(vector.fixture?.heldReply
      ? { heldReply: (who: { node: NodeId }, id: string) => (who.node === caller && id === 'rpl-held' ? { bytes: Buffer.from('{"ok":true,"result":"hi"}'), check: () => undefined, release: () => undefined } : undefined) }
      : {})
  } as unknown as EngineHostPort)

  try {
    if ('rawHeader' in vector) {
      // Deliver invalid bytes directly. The fake link decodes its own traffic for tracing.
      let deliver!: (bytes: Uint8Array) => void
      const reset = vi.fn()
      new Channel({ onData: (listener: (bytes: Uint8Array) => void) => { deliver = listener }, onEnd: () => undefined, reset } as unknown as EngineStream)
      const json = Buffer.from(JSON.stringify(vector.rawHeader))
      const prefix = Buffer.alloc(4)
      prefix.writeUInt32BE(json.length)
      deliver(Buffer.concat([prefix, json]))
      expect(reset).toHaveBeenCalledExactlyOnceWith(vector.reset)
      return
    }

    const stream = link.outbound.open(vector.label)
    const channel = new Channel(stream)
    const received: EngineMessage[] = []
    const ended = vi.fn()
    // Waits for what the channel says, however slow the computer is; the test's own limit ends a wait for nothing.
    let said = (): void => undefined
    const until = async (seen: () => boolean): Promise<void> => {
      while (!seen()) await new Promise<void>((resolve) => { said = resolve })
    }
    channel.onEnd((...how) => { ended(...how); said() })
    channel.onMessage((message) => { received.push(message); said() })
    let count = 0
    for (const step of vector.steps) {
      if ('send' in step) {
        // Split the length and payload across writes as a real session may.
        const frame = encodeMessage(step.send)
        stream.write(frame.subarray(0, 2))
        stream.write(frame.subarray(2))
      } else if ('change' in step) sink.change(step.change.key, step.change.type, step.change.data)
      else if ('notice' in step) sink.notice(step.notice.key, step.notice.type, step.notice.data)
      else {
        const index = count++
        await until(() => index < received.length || ended.mock.calls.length > 0)
        expect(received[index]).toBeDefined()
        expect(received[index].header).toEqual(step.receive)
        expect(received[index].parts.map((part) => Buffer.from(part).toString('hex'))).toEqual(step.partsHex ?? [])
      }
    }
    const call = vector.steps.find((step) => 'send' in step && step.send.t === 'call')
    if (call && 'send' in call) {
      await until(() => ended.mock.calls.length > 0)
      expect(ended).toHaveBeenCalledExactlyOnceWith(undefined)
      expect(received).toHaveLength(count)
      const refused = vector.steps.some((step) => 'receive' in step && step.receive.t === 'error')
      const dispatchRefusal = vector.fixture?.botFace || (
        call.send.method === 'routed.orchestrator.send' && call.send.params &&
        Object.hasOwn(call.send.params, 'attachments')
      )
      if (refused && !dispatchRefusal) expect(dispatch).not.toHaveBeenCalled()
      else expect(dispatch).toHaveBeenCalledExactlyOnceWith(
        call.send.method,
        call.send.params,
        call.send.idem,
        expect.objectContaining({ id: call.send.id, deadlineAt: 100 + Number(call.send.deadline) })
      )
    }
    if (vector.label === 'mousse.hello') {
      // The phone says what it runs in its hello, so the computer knows it without ever asking (a phone serves nothing).
      expect(calledBy).toHaveBeenCalledExactlyOnceWith({ node: caller, grant: '1' }, 'Phone', ['one-way'], 'phone', { version: '0.4.8', platform: 'android' })
    }
  } finally {
    link.cut()
    view.close()
    if (files) rmSync(files, { recursive: true, force: true })
  }
}

it.each(vectors.cases)('$name', replay)

it('rejects a supposedly successful RPC replay when the caller sends a zero deadline', async () => {
  const vector = structuredClone(vectors.cases.find((item) => item.name === 'poll threads'))
  if (!vector || !('steps' in vector)) throw new Error('Missing poll threads vector')
  const [call] = vector.steps
  if (!call || !('send' in call)) throw new Error('Missing poll threads call')
  call.send.deadline = 0

  await expect(replay(vector)).rejects.toMatchObject({
    actual: { t: 'error', error: { code: 'bad_request' } },
    expected: { t: 'result' }
  })
})
