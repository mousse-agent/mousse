/**
 * Bot traffic in places of its own (`docs/plans/remote-bots.md`, mousse-net `BOT_LABELS`): bot calls ride on
 * `mousse.botrpc` and bot views on `mousse.botsub`, and nothing else does, so a bot never waits for a thread's place
 * and a thread can't take a bot's. The serving side refuses any mix-up before it runs or reads anything.
 */
import { describe, expect, it, vi } from 'vitest'
import { newId, type NodeId } from '../../src/shared/net'
import { EngineClient } from '../../src/mms/netEngine/session/client'
import { EngineHost } from '../../src/mms/netEngine/session/host'
import { Channel, type EngineLabel } from '../../src/mms/netEngine/session/transport'
import type { EngineMessage } from '../../src/mms/netEngine/session/frame'
import type { LiveSubject } from '../../src/shared/bridge/live'
import { fakeLink, helloFirst } from './fakeLink'
import { watchView } from './watchedView'

function pair(refusal?: Error) {
  const caller = newId('node') as NodeId
  const link = fakeLink({ ownerOnCaller: newId('node') as NodeId, callerOnOwner: caller, grant: '1', endpoint: 'e' })
  const dispatched: string[] = []
  const read: string[] = []
  new EngineHost(link.inbound, {
    gate: () => undefined,
    allowed: () => ({ level: 'full', isMe: true }),
    check: () => undefined,
    caller: () => ({ node: caller, grant: '1' }),
    revoked: () => new AbortController().signal,
    now: () => Date.now(),
    name: () => 'Owner',
    view: async (_caller: unknown, channel: Channel, subject: LiveSubject) => {
      read.push(subject.kind)
      channel.send({ t: 'batch', run: 'r', seq: 0, full: true }, [Buffer.from('{}')])
    },
    rpc: {
      dispatch: async (method: string) => {
        dispatched.push(method)
        if (refusal) throw refusal
        return { ok: method }
      },
      result: async () => null,
      cancel: async () => undefined
    },
    callMethod: () => 'bots.get'
  } as never)
  helloFirst(link.outbound)
  const client = new EngineClient(link.outbound, {})
  return { link, client, dispatched, read }
}

/** Opens a raw stream with one message and answers what comes back first: a message, or the reset's reason. */
async function raw(link: ReturnType<typeof fakeLink>, label: EngineLabel, header: EngineMessage['header']): Promise<{ header?: EngineMessage['header']; reset?: string }> {
  const channel = new Channel(link.outbound.open(label))
  const answer = new Promise<{ header?: EngineMessage['header']; reset?: string }>((resolve) => {
    channel.onMessage((message) => resolve({ header: message.header }))
    channel.onEnd((reason) => resolve({ reset: reason ?? 'fin' }))
  })
  channel.send(header)
  return answer
}

describe('bot lanes on an engine connection', () => {
  it('sends bot calls on mousse.botrpc and every other call on mousse.rpc', async () => {
    const { link, client, dispatched } = pair()
    await expect(client.rpc('bots.get', { botId: 'b1' }, { id: newId('rpc'), deadlineMs: 5_000 })).resolves.toEqual({ ok: 'bots.get' })
    await expect(client.rpc('threads.list', {}, { id: newId('rpc'), deadlineMs: 5_000 })).resolves.toEqual({ ok: 'threads.list' })
    const calls = link.crossed.filter((row) => row.header.t === 'call').map((row) => `${row.label} ${String(row.header.method)}`)
    expect(calls).toEqual(['mousse.botrpc bots.get', 'mousse.rpc threads.list'])
    expect(dispatched).toEqual(['bots.get', 'threads.list'])
  })

  it('refuses a bot call on the thread label and a thread call on the bot label, before it runs', async () => {
    const { link, dispatched } = pair()
    const call = (method: string) => ({ t: 'call', id: newId('rpc'), method, params: {}, deadline: 5_000 })
    expect(await raw(link, 'mousse.rpc', call('bots.chat.send'))).toMatchObject({ header: { t: 'error', error: { code: 'forbidden' } } })
    expect(await raw(link, 'mousse.botrpc', call('threads.list'))).toMatchObject({ header: { t: 'error', error: { code: 'forbidden' } } })
    // A saved result or a cancel of a bot call is asked for on its own label too.
    expect(await raw(link, 'mousse.rpc', { t: 'result.get', id: newId('rpc'), deadline: 5_000 })).toMatchObject({ header: { t: 'error', error: { code: 'forbidden' } } })
    expect(dispatched).toEqual([])
  })

  it('serves a view of bots on mousse.botsub alone, and every other never there', async () => {
    const { link, client, read } = pair()
    const refused = { header: { t: 'end', error: { code: 'forbidden' } } }
    expect(await raw(link, 'mousse.sub', { t: 'view', kind: 'bots' })).toMatchObject(refused)
    expect(await raw(link, 'mousse.sub', { t: 'view', kind: 'bot', botId: 'b1' })).toMatchObject(refused)
    expect(await raw(link, 'mousse.botsub', { t: 'view', kind: 'lists' })).toMatchObject(refused)
    expect(await raw(link, 'mousse.botsub', { t: 'view', kind: 'thread', threadId: 't1' })).toMatchObject(refused)
    expect(read).toEqual([])
    const from = link.crossed.length
    const views = [watchView(client, { kind: 'bot', botId: 'b1' }), watchView(client, { kind: 'lists' })]
    await vi.waitFor(() => expect(views.every((view) => view.full)).toBe(true))
    expect(link.crossed.slice(from).filter((row) => row.header.t === 'view').map((row) => `${row.label} ${String(row.header.kind)}`)).toEqual([
      'mousse.botsub bot',
      'mousse.sub lists'
    ])
  })
})
