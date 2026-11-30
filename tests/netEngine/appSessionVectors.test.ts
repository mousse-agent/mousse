import { readFileSync } from 'node:fs'
import { expect, it, vi } from 'vitest'
import { newId, type NodeId, type StreamId } from '../../src/shared/net'
import { encodeMessage, type EngineMessage } from '../../src/mms/netEngine/session/frame'
import { EngineHost, type EngineHostPort } from '../../src/mms/netEngine/session/host'
import { Channel, type EngineLabel, type EngineStream } from '../../src/mms/netEngine/session/transport'
import { fakeLink } from './fakeLink'

type Header = EngineMessage['header']
type Delta = { stream: StreamId; data: unknown; key?: string }
type Vector = { name: string; label: EngineLabel } & (
  | { steps: ({ send: Header } | { receive: Header; partsHex?: string[] } | { publishDelta: Delta })[] }
  | { rawHeader: Header; reset: string }
)

// Vendored from mousse-agent/mousse-net at 8c3d1cd7c91217e7a244ac6462732a0f97a64823
// (spec/vectors/app-session/session.json). Replay runs offline.
const vectors = JSON.parse(readFileSync(new URL('./fixtures/app-session.json', import.meta.url), 'utf8')) as {
  version: number
  cases: Vector[]
}

const head = { epoch: 1, seq: 0 }
const results: Record<string, unknown> = {
  'routed.threads.list': { threads: [] },
  'routed.projects.list': { projects: [] },
  'routed.stream.open': { descriptor: { id: 'str_00000000000000000000000001' }, kind: 'lists', subject: 'mousse:lists', head },
  'routed.thread.messages': { messages: [] },
  'routed.orchestrator.send': { runId: 'run-1' },
  'routed.orchestrator.answerQuestions': { ok: true }
}

async function replay(vector: Vector): Promise<void> {
  expect(vectors.version).toBe(1)
  const caller = newId('node') as NodeId
  const link = fakeLink({ ownerOnCaller: newId('node') as NodeId, callerOnOwner: caller, grant: '1', endpoint: 'e' })
  const onStream = link.inbound.onStream.bind(link.inbound)
  link.inbound.onStream = (listen) => onStream((stream) => {
    Object.defineProperty(stream, 'role', { value: 'owner' })
    listen(stream)
  })
  const calledBy = vi.fn()
  const dispatch = vi.fn(async (method: string) => {
    if (!Object.hasOwn(results, method)) throw new Error(`Unknown fixture method ${method}`)
    return { ok: true, result: results[method] }
  })
  const host = new EngineHost(link.inbound, {
    caller: () => ({ node: caller, grant: '1' }),
    revoked: () => new AbortController().signal,
    now: () => 100,
    name: () => 'Desktop',
    calledBy,
    assertReadable: () => undefined,
    store: {
      head: () => head,
      snapshotReason: (_stream: string, cursor: typeof head) => cursor.epoch === 0 ? 'epochChanged' : undefined,
      openSnapshot: () => ({
        target: head,
        next: () => ({
          done: true,
          records: [{ ...head, recvTs: 10, envelope: Buffer.from('{}'), sig: Buffer.from([1, 2]) }]
        }),
        close: () => undefined
      })
    },
    rpc: { dispatch }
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
    channel.onEnd(ended)
    channel.onMessage((message) => received.push(message))
    let count = 0
    for (const step of vector.steps) {
      if ('send' in step) {
        // Split the length and payload across writes as a real session may.
        const frame = encodeMessage(step.send)
        stream.write(frame.subarray(0, 2))
        stream.write(frame.subarray(2))
      } else if ('publishDelta' in step) {
        const { stream, data, key } = step.publishDelta
        host.publishDelta(stream, data, key)
      } else {
        const index = count++
        await vi.waitFor(() => expect(received[index]).toBeDefined())
        expect(received[index].header).toEqual(step.receive)
        expect(received[index].parts.map((part) => Buffer.from(part).toString('hex'))).toEqual(step.partsHex ?? [])
      }
    }
    const call = vector.steps.find((step) => 'send' in step && step.send.t === 'call')
    if (call && 'send' in call) {
      await vi.waitFor(() => expect(ended).toHaveBeenCalledExactlyOnceWith(undefined))
      expect(received).toHaveLength(count)
      const refused = vector.steps.some((step) => 'receive' in step && step.receive.t === 'error')
      if (refused) expect(dispatch).not.toHaveBeenCalled()
      else expect(dispatch).toHaveBeenCalledExactlyOnceWith(
        call.send.method,
        call.send.params,
        call.send.idem,
        expect.objectContaining({ id: call.send.id, deadlineAt: 100 + Number(call.send.deadline) })
      )
    }
    if (vector.label === 'mousse.hello') {
      expect(calledBy).toHaveBeenCalledExactlyOnceWith({ node: caller, grant: '1' }, 'Phone', ['one-way'], 'phone')
    }
  } finally {
    link.cut()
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
