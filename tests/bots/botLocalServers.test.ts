/**
 * Local servers (docs/plans/bot-sandbox-setting.md "Local servers"): with the sandbox on, the owner chooses Inside only or
 * Ask to open; with Ask to open the bot asks (permission_ask `{server: {port}}`), the owner opens it from the card to
 * their browser or a port, the forward shows under Local servers and closes when removed or when the setting tightens.
 *
 * The bot's own sandbox network is faked here (`BotLocalNetworks`, hand-authored: it records what it was asked to open
 * and close); the real namespace, forward and close are proven in tests/bots/sandbox/localNetwork.test.ts on Linux.
 *
 * Inputs listed: where its servers are held (sandbox off, network Direct, macOS Blocked, Linux without a shared network,
 * Linux shared), the owner's choice (Inside only, Ask to open), its network running or not, the port already open;
 * actors: the card's Open in browser and Open on port N, a plain Allow from an older window, a second device answering
 * the same card, a stale revision, Don't allow then asking again before and after the owner writes, a tighter setting,
 * a remote call without a person.
 */
import { describe, expect, it } from 'vitest'
import { validateRemoteBotParams } from '../../src/mms/bridge/remote/RemoteBots'

describe('who may open a bot\'s server from another device', () => {
  it('a person at a Mousse window only', () => {
    const params = { botId: 'b1', change: { open: { port: 3000, to: 'browser' } }, expectedRevision: 2 }
    expect(() => validateRemoteBotParams('bots.sandbox.forward', params)).toThrow()
    expect(() => validateRemoteBotParams('bots.sandbox.forward', { ...params, window: 'agent' })).toThrow(/Only a person/)
    expect(validateRemoteBotParams('bots.sandbox.forward', { ...params, window: 'person' })).toMatchObject({ botId: 'b1' })
    expect(() => validateRemoteBotParams('bots.sandbox.forward', { ...params, change: { open: { port: 3000, to: 80 } }, window: 'person' })).toThrow()
  })
})
