import { afterEach, describe, expect, it } from 'vitest'
import { remoteListMethods, type RemoteChatsPort } from '../../../../src/mms/bridge/remote/RemoteLists'
import type { ChatSummary } from '../../../../src/shared/chats'
import type { RpcContext } from '../../../../src/mms/net/contracts'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const dispose of cleanups.splice(0).reverse()) dispose()
})

const at = '2026-10-21T10:00:00.000Z'

describe('phone sidebar lists', () => {
  it('opens the lists, and sends to and stops only local chats that are free', async () => {
    const chats: ChatSummary[] = [
      { id: 'c1', kind: 'direct', name: 'A', threadId: 't', createdAt: at, updatedAt: at, participants: [] },
      { presentation: 'network', id: 'c2', kind: 'group', name: 'Space', createdAt: at, updatedAt: at, participants: [], binding: {} } as unknown as ChatSummary
    ]
    const sent: unknown[] = []
    let refuse: { code: string; message: string } | undefined
    let currentRun = 'r1'
    const port: RemoteChatsPort = {
      snapshot: () => ({ chats }),
      assertSendable: () => {
        if (refuse) throw Object.assign(new Error(refuse.message), { code: refuse.code })
      },
      assertCancellable: (_chatId, runId) => {
        if (runId !== currentRun) throw Object.assign(new Error('The selected response is no longer current'), { code: 'run_conflict' })
      },
      send: (input) => {
        sent.push(input)
        return { ...(chats[0] as never), messages: [], run: { id: 'r1', state: 'running', startedAt: at } }
      },
      cancel: () => ({ ...(chats[0] as never), messages: [], run: { id: 'r1', state: 'cancelled', startedAt: at } })
    }
    const methods = new Map(remoteListMethods({ openLists: () => ({ descriptor: 'd' }), chats: () => port }).map((method) => [method.method, method]))
    expect([...methods.keys()]).toEqual(['bridge.lists.open', 'chats.send', 'chats.cancel'])
    expect(methods.get('bridge.lists.open')).toMatchObject({ capability: 'read', mutating: false, family: 'bridge' })
    expect(methods.get('chats.send')).toMatchObject({ capability: 'chat', mutating: true, family: 'bridge' })
    expect(methods.get('chats.cancel')).toMatchObject({ capability: 'chat', mutating: true, family: 'bridge' })
    expect(() => methods.get('bridge.lists.open')!.validate!({ extra: 1 })).toThrow(expect.objectContaining({ code: 'bad_request' }))
    const send = methods.get('chats.send')!
    expect(() => send.validate!({ chatId: 'c1' })).toThrow(expect.objectContaining({ code: 'bad_request' }))
    expect(() => send.validate!({ chatId: 'c1', text: '  ' })).toThrow(expect.objectContaining({ code: 'bad_request' }))
    expect(() => send.validate!({ chatId: 'c1', text: 'hi', profileId: 'x' })).toThrow(expect.objectContaining({ code: 'bad_request' }))
    const context = { execution: 'exec_01abc' } as unknown as RpcContext
    expect(() => send.authorize!({ chatId: 'nope', text: 'hi' }, context)).toThrow(expect.objectContaining({ code: 'stream_unknown' }))
    expect(() => send.authorize!({ chatId: 'c2', text: 'hi' }, context)).toThrow(expect.objectContaining({ code: 'forbidden' }))
    send.authorize!({ chatId: 'c1', text: 'hi' }, context)
    expect(await send.handle({ chatId: 'c1', text: 'hi' }, context)).toEqual({ chatId: 'c1', run: { id: 'r1', state: 'running' } })
    expect(sent).toEqual([{ chatId: 'c1', text: 'hi', clientMessageId: 'exec_01abc' }])
    // Refusals from the chat service reach the phone as plain, non-retryable errors.
    expect(() => send.authorizeNew!({ chatId: 'c1', text: 'again' }, context)).not.toThrow()
    refuse = { code: 'chat_busy', message: 'Wait for this chat response or cancel it first' }
    expect(() => send.authorizeNew!({ chatId: 'c1', text: 'again' }, context)).toThrow(expect.objectContaining({ code: 'conflict', message: 'Wait for this chat response or cancel it first' }))
    refuse = { code: 'chat_published', message: 'This Group sends through its published Space' }
    expect(() => send.authorizeNew!({ chatId: 'c1', text: 'again' }, context)).toThrow(expect.objectContaining({ code: 'forbidden' }))
    refuse = { code: 'agent_unavailable', message: 'Reviewer is unavailable on this device' }
    expect(() => send.authorizeNew!({ chatId: 'c1', text: 'again' }, context)).toThrow(expect.objectContaining({ code: 'conflict' }))
    // The busy check is not part of `authorize`, which a retry of an earlier send also passes.
    expect(() => send.authorize!({ chatId: 'c1', text: 'again' }, context)).not.toThrow()
    const cancel = methods.get('chats.cancel')!
    expect(await cancel.handle(cancel.validate!({ chatId: 'c1', runId: 'r1' }), context)).toEqual({ chatId: 'c1', run: { id: 'r1', state: 'cancelled' } })
    // Stop after the reply finished and a newer run took its place is a plain conflict.
    expect(() => cancel.authorizeNew!({ chatId: 'c1', runId: 'r1' }, context)).not.toThrow()
    currentRun = 'r2'
    expect(() => cancel.authorizeNew!({ chatId: 'c1', runId: 'r1' }, context)).toThrow(expect.objectContaining({ code: 'conflict' }))
  })
})
