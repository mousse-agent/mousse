/**
 * A thread of another computer that cannot be read, with no copy kept here, fails with why its computer could not be
 * reached in that computer's own words (it needs an update, it does not share its threads, it is busy), not a bare
 * "offline".
 */
import { describe, expect, it } from 'vitest'
import { AttachedThreads } from '../../../../src/mms/bridge/routed/attachedThreads'
import { computerNeedsUpdate } from '../../../../src/mms/bridge/routed/computerErrors'
import { DomainRpcError } from '../../../../src/mms/protocol/domainRegistry'
import { NetError, type NodeId } from '../../../../src/shared/net'

const node = 'nod_0123456789abcdefghjkmnpqrs' as NodeId
const computer = { node, name: 'ANIMATRIX' }

function attached(attachError: unknown) {
  const threads = new AttachedThreads({
    services: {},
    hub: { replay: async () => false },
    client: {},
    self: () => undefined,
    computer: () => computer,
    onGit: () => undefined
  } as never)
  // The stream cannot be opened.
  ;(threads as unknown as { attach: () => Promise<void> }).attach = () => Promise.reject(attachError)
  return threads
}

describe('a thread of another computer that cannot be read', () => {
  it('fails with why its computer could not be reached', async () => {
    const error = await attached(computerNeedsUpdate(computer, 'there')).snapshot(node, 't1', `${node}:t1`).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(DomainRpcError)
    expect((error as DomainRpcError).code).toBe('computer_needs_update')
    expect((error as DomainRpcError).message).toBe('ANIMATRIX needs a Mousse update.')
  })

  it('says busy as soon as its stream finds no place, instead of waiting for a snapshot that is not coming', async () => {
    const threads = new AttachedThreads({
      services: { protocolSequence: () => 0 },
      hub: {
        replay: async () => false,
        // The stream opens, then its subscription is refused for want of a place, here or on the other computer.
        attach: async (_ref: unknown, _update: unknown, error: (code: string) => void) => {
          setTimeout(() => error('rate_limited'), 20)
          return { close: () => undefined, descriptor: {} }
        }
      },
      client: { call: () => Promise.reject(new Error('read whole')), closeStream: async () => undefined },
      self: () => undefined,
      computer: () => computer,
      onGit: () => undefined
    } as never)
    const started = Date.now()
    const error = await threads.snapshot(node, 't1', `${node}:t1`).catch((caught: unknown) => caught)
    expect((error as DomainRpcError).code).toBe('rate_limited')
    expect((error as DomainRpcError).message).toBe('ANIMATRIX is busy. Try again in a moment.')
    // Not the 15 s a stream is given to deliver its first snapshot.
    expect(Date.now() - started).toBeLessThan(5_000)
  })

  it('says offline for a lost link', async () => {
    const error = await attached(new NetError('peer_offline')).snapshot(node, 't1', `${node}:t1`).catch((caught: unknown) => caught)
    expect((error as DomainRpcError).message).toBe('ANIMATRIX is offline.')
  })
})
