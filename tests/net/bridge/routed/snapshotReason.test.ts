/**
 * A thread of another computer that cannot be read, with no copy kept here, fails with why its computer could not be
 * reached in that computer's own words (it needs an update, it does not share its threads), not a bare "offline".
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

  it('says offline for a lost link', async () => {
    const error = await attached(new NetError('peer_offline')).snapshot(node, 't1', `${node}:t1`).catch((caught: unknown) => caught)
    expect((error as DomainRpcError).message).toBe('ANIMATRIX is offline.')
  })
})
