import { describe, expect, it, vi } from 'vitest'
import { parseArgs } from '../../../../src/cli/parseArgs'
import {
  prepareBridgeHubCommand,
  executeBridgeHubCommand,
  watchBridgeThread,
  type BridgeThreadEvents
} from '../../../../src/cli/commands/bridge'
import { newId } from '../../../../src/shared/net'
import { qualifyId } from '../../../../src/shared/threadRef'
import { validateBridgeHubLocal } from '../../../../src/mms/bridge/hub'

it('chooses mutation IDs before local transport and prints them with results', async () => {
  const target = newId('node'),
    request = prepareBridgeHubCommand(
      parseArgs(['bridge', 'send', target, 'thread-one', 'Prompt', '--profile', 'work'])
    ),
    calls: unknown[] = [],
    outputs: unknown[] = [],
    chosen: string[] = []
  expect(request).toMatchObject({
    method: 'bridge.hub.send',
    params: {
      ref: { nodeId: target, entityId: 'thread-one' },
      content: 'Prompt',
      options: { id: expect.stringMatching(/^rpc_/), idem: expect.stringMatching(/^rpc_/) }
    }
  })
  await executeBridgeHubCommand(
    request,
    {
      request: async <T>(method: string, params: unknown) => {
        calls.push({ method, params })
        expect(chosen).toHaveLength(1)
        return { ok: true } as T
      }
    },
    { emit: (value) => outputs.push(value), requestChosen: (id) => chosen.push(id) }
  )
  expect(calls).toHaveLength(1)
  expect(outputs).toEqual([{ id: chosen[0], result: { ok: true } }])
})
it('accepts explicit IDs and portable dispatch limits while denying all extra execution authority', () => {
  const target = newId('node'),
    id = newId('rpc'),
    args = [
      'bridge',
      'dispatch',
      target,
      '--repo',
      'repo_' + 'a'.repeat(64),
      '--base',
      'a'.repeat(40),
      '--agent',
      'agent',
      '--prompt',
      'Implement',
      '--turns',
      '2',
      '--tools',
      '3',
      '--elapsed',
      '1000',
      '--id',
      id,
      '--idem',
      'portable-once'
    ]
  expect(prepareBridgeHubCommand(parseArgs(args))).toMatchObject({
    method: 'bridge.hub.dispatch',
    params: {
      target,
      options: { id, idem: 'portable-once' },
      input: { limits: { maxTurns: 2, maxToolCalls: 3, maxElapsedMs: 1000 } }
    }
  })
  for (const extra of [
    ['--path', '/tmp/escape'],
    ['--provider', 'openai'],
    ['--api-key', 'secret'],
    ['--login', 'x'],
    ['--deadline', '0'],
    ['--model', 'override']
  ])
    expect(() =>
      prepareBridgeHubCommand(parseArgs(['bridge', 'send', target, 'thread', 'Prompt', ...extra]))
    ).toThrow()
  expect(() =>
    prepareBridgeHubCommand(
      parseArgs(['bridge', 'send', target, 'thread', 'Prompt', '--id', 'forged'])
    )
  ).toThrow()
  expect(() =>
    validateBridgeHubLocal('bridge.hub.send', {
      ref: { nodeId: target, entityId: 'thread' },
      content: 'hello',
      options: { id },
      executionId: newId('execution')
    })
  ).toThrow()
})
it('result uses original-id read-only lookup, and attach keeps the thread in view before it reads it', async () => {
  const id = newId('rpc'),
    calls: unknown[] = [],
    client = {
      request: async <T>(method: string, params: unknown) => {
        calls.push([method, params])
        return { revision: 1 } as T
      }
    }
  await executeBridgeHubCommand(prepareBridgeHubCommand(parseArgs(['bridge', 'result', id])), client, { emit() {} })
  expect(calls.splice(0)).toEqual([['bridge.hub.result', expect.objectContaining({ id })]])
  const target = newId('node'),
    threadId = qualifyId(target, 'thread'),
    seen: unknown[] = []
  await executeBridgeHubCommand(prepareBridgeHubCommand(parseArgs(['bridge', 'attach', target, 'thread'])), client, {
    emit: (value) => seen.push(value),
    watch: async (watched, ready, update) => {
      expect(watched).toBe(threadId)
      update(await ready())
    }
  })
  expect(calls).toEqual([
    ['threads.focus', { threadId }],
    ['thread.snapshot', { threadId }]
  ])
  expect(seen).toEqual([{ revision: 1 }])
})

describe('a thread watched from the command line', () => {
  function daemon() {
    let heard: Parameters<BridgeThreadEvents['onEvent']>[0] | undefined
    let closed: Parameters<BridgeThreadEvents['onConnectionClosed']>[0] | undefined
    const connection = {
      connected: true,
      subscribe: async () => undefined,
      onEvent: (listener: typeof heard) => ((heard = listener), () => (heard = undefined)),
      onConnectionClosed: (listener: typeof closed) => ((closed = listener), () => (closed = undefined))
    } as unknown as BridgeThreadEvents
    return {
      connection,
      say: (sequence: number, content: string, threadId = 'far:thread', replay = false) =>
        heard!({ sequence, threadId, type: 'thread.message', data: { content } } as never, { replay } as never),
      close: () => closed!(new Error('Disconnected')),
      isHeard: () => !!heard || !!closed
    }
  }
  const message = (content: string) => ({ type: 'thread.message', data: { content } })

  it('shows the whole thread, then what came after it was read, once each and of that thread alone', async () => {
    const d = daemon(),
      abort = new AbortController(),
      seen: unknown[] = []
    const watching = watchBridgeThread(
      d.connection,
      'far:thread',
      async () => {
        // Heard while the thread is read: the first is in it already, the second is not.
        d.say(4, 'in the snapshot')
        d.say(6, 'after the snapshot')
        return { revision: 5, messages: ['in the snapshot'] }
      },
      (value) => seen.push(value),
      abort.signal
    )
    await vi.waitFor(() => expect(seen).toHaveLength(2))
    d.say(7, 'later')
    d.say(8, 'of another thread', 'far:other')
    d.say(9, 'replayed', 'far:thread', true)
    abort.abort()
    await watching
    expect(seen).toEqual([
      { type: 'thread.snapshot', data: { revision: 5, messages: ['in the snapshot'] } },
      message('after the snapshot'),
      message('later')
    ])
    expect(d.isHeard()).toBe(false)
  })

  it('says so when the daemon closes, and stops at once when it is stopped before the thread was read', async () => {
    for (const how of ['close', 'abort'] as const) {
      const d = daemon(),
        abort = new AbortController(),
        seen: unknown[] = []
      const watching = watchBridgeThread(
        d.connection,
        'far:thread',
        () => {
          if (how === 'close') d.close()
          else abort.abort()
          return new Promise(() => undefined)
        },
        (value) => seen.push(value),
        abort.signal
      )
      if (how === 'close') await expect(watching).rejects.toMatchObject({ code: 'peer_offline' })
      else await watching
      expect(seen).toEqual([])
      expect(d.isHeard()).toBe(false)
    }
  })
})
