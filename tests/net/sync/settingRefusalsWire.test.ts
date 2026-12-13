import { expect, it } from 'vitest'
import { NetError } from '../../../src/shared/net'
import { BOT_SETTING_REFUSAL_REASONS } from '../../../src/shared/bots/personal/localServers'
import { remoteError, wireError } from '../../../src/mms/net/sync/session'
import { RpcRefusal } from '../../../src/mms/net/sync/rpcDispatcher'

it('carries the reason of every refused change to a bot\'s settings across the older link, and nothing else', () => {
  for (const reason of BOT_SETTING_REFUSAL_REASONS) {
    const wire = wireError(new RpcRefusal('conflict', reason))
    // Only the fixed word crosses: the message is the code's own.
    expect(JSON.stringify(wire)).not.toContain('another device')
    expect(remoteError(wire)).toMatchObject({ code: 'conflict', details: { reason } })
  }
  // A reason that is not on the list crosses as a bare conflict.
  expect(remoteError(wireError(new NetError('conflict', 'Port 8080 at /home/someone', { details: { reason: 'home_folder' } }))).details).toBeUndefined()
})

it('sends an unknown computer id across the wire as a code older peers know', () => {
  // `unknown_computer` is newer than the wire; an older peer's schema would drop a frame that carries it.
  expect(wireError(new NetError('unknown_computer'))).toMatchObject({ code: 'bad_request', retryable: false })
})
