/**
 * A device that stops listening drops the stream of its call and says nothing more (phones up to 0.5.2-rc.19 never send
 * a cancel). Reading aloud for it then stops in the window; work whose result still counts goes on.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { newId, type NodeId } from '../../src/shared/net'
import { phoneSpeechMethods } from '../../src/mms/bridge/remote/speech'
import type { RpcContext } from '../../src/mms/net/contracts'
import { EngineClient } from '../../src/mms/netEngine/session/client'
import { EngineHost } from '../../src/mms/netEngine/session/host'
import { SpeechRelay } from '../../src/mms/speech/SpeechRelay'
import { fakeLink, helloFirst } from './fakeLink'

const relays: SpeechRelay[] = []
afterEach(() => {
  for (const relay of relays.splice(0)) relay.shutdown()
})

/** A device connected to a computer whose window `win` serves speech. */
function pair() {
  const caller = newId('node') as NodeId
  const link = fakeLink({ ownerOnCaller: newId('node') as NodeId, callerOnOwner: caller, grant: '1', endpoint: 'e' })
  const relay = new SpeechRelay({
    now: () => Date.now(),
    setTimeout: (callback, ms) => {
      const timer = setTimeout(callback, ms)
      return { cancel: () => clearTimeout(timer) }
    }
  })
  relays.push(relay)
  const methods = phoneSpeechMethods(relay)
  const answers: Array<Promise<unknown>> = []
  new EngineHost(link.inbound, {
    gate: () => undefined,
    check: () => undefined,
    caller: () => ({ node: caller, grant: '1' }),
    revoked: () => new AbortController().signal,
    now: () => Date.now(),
    name: () => 'Owner',
    rpc: {
      dispatch: (name: string, params: unknown, _idem: string | undefined, context: RpcContext) => {
        const answer = Promise.resolve(methods.find((method) => method.method === name)!.handle(params, context))
        answers.push(answer)
        return answer
      },
      result: async () => null,
      cancel: async () => undefined
    }
  } as never)
  helloFirst(link.outbound)
  const client = new EngineClient(link.outbound, {})
  /** Asks for `method`, and leaves when `leave` is called. */
  const ask = (method: string, params: unknown) => {
    const controller = new AbortController()
    const done = client.rpc(method, params, { id: newId('rpc'), idem: newId('rpc'), deadlineMs: 60_000, signal: controller.signal })
    done.catch(() => undefined)
    return { done, leave: () => controller.abort() }
  }
  return { relay, ask, answers }
}

describe('a device that drops its call', () => {
  it('stops the window that reads aloud for it, and the next reply is read', async () => {
    const { relay, ask, answers } = pair()
    const waiting = relay.wait('win')
    const old = ask('speech.speak', { text: 'An old reply' })
    const [{ id }] = (await waiting).jobs
    expect(relay.take('win', id)).not.toBeNull()
    const next = relay.wait('win')
    old.leave()
    expect(await next).toEqual({ jobs: [], cancelled: [id] })
    expect(await answers[0]).toMatchObject({ ok: false, code: 'failed' })

    const again = relay.wait('win')
    const fresh = ask('speech.speak', { text: 'The new reply' })
    const [job] = (await again).jobs
    relay.take('win', job.id)
    relay.finish('win', job.id, { ok: true, clips: 1 })
    expect(await fresh.done).toEqual({ ok: true, clips: 1 })
  })

  it('leaves nothing to claim when it left before a window took the job', async () => {
    const { relay, ask, answers } = pair()
    const waiting = relay.wait('win')
    const old = ask('speech.speak', { text: 'An old reply' })
    const [{ id }] = (await waiting).jobs
    old.leave()
    await answers[0]
    expect(relay.take('win', id)).toBeNull()
  })

  it('does not stop a download, which stays wanted', async () => {
    const { relay, ask } = pair()
    const waiting = relay.wait('win')
    const download = ask('speech.download', { kind: 'readAloud', modelId: 'kokoro-82m' })
    const [{ id }] = (await waiting).jobs
    relay.take('win', id)
    download.leave()
    // A read asked for and dropped after it has been stopped by the time this is read.
    const next = relay.wait('win')
    const read = ask('speech.speak', { text: 'Hello' })
    const [speak] = (await next).jobs
    relay.take('win', speak.id)
    const stopped = relay.wait('win')
    read.leave()
    expect(await stopped).toEqual({ jobs: [], cancelled: [speak.id] })
    expect(await relay.progress('win', id, { type: 'status' })).toEqual({ active: true })
  })
})
