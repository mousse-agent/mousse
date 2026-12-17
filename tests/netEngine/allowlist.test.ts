/**
 * Who may call what (design §4.3, row M6): this computer's windows call the new networking's local methods, and a
 * paired computer calls only `ENGINE_OWNER_METHODS`, the routed thread and terminal calls and what they need.
 */
import { describe, expect, it } from 'vitest'
import {
  ROUTED_METHODS,
  ROUTED_TRANSPORT_METHODS,
  routedNetMethod
} from '../../src/shared/bridge/routed'
import { REMOTE_BOT_METHOD_NAMES } from '../../src/shared/bots/personal/methodTable'
import { ENGINE_OWNER_METHODS } from '../../src/shared/netEngine/allowlist'
import { UPDATE_NET_METHODS } from '../../src/shared/remoteUpdates'
import { PHONE_SPEECH_METHODS } from '../../src/shared/speechRelay'

describe('the engine allow-lists', () => {
  it('lets a paired computer call the routed rows, three transport calls, staging, net.info, its access, dispatch, updates and its bots, and nothing else', () => {
    const expected = new Set([
      // The editor rows included (Phase 1b §9.1).
      ...Object.keys(ROUTED_METHODS).map(routedNetMethod),
      routedNetMethod('stream.open'),
      routedNetMethod('stream.close'),
      routedNetMethod('page'),
      routedNetMethod('stage'),
      routedNetMethod('stage.open'),
      routedNetMethod('stage.part'),
      routedNetMethod('send.open'),
      'bridge.artifacts.open',
      'net.info',
      'bridge.access.mine',
      'bridge.dispatch',
      // Held to Full control by the per-device policy (`checkNodePolicy`).
      ...UPDATE_NET_METHODS,
      // Remote speech management and TTS/STT service calls (`speech` access class).
      ...Object.values(PHONE_SPEECH_METHODS),
      // The owner's personal bots: every remote row and both bot streams, held to the device's bot level (`remoteBotMethods`).
      ...REMOTE_BOT_METHOD_NAMES,
      'bridge.bots.open',
      'bridge.bot.open'
    ])
    expect([...ENGINE_OWNER_METHODS].sort()).toEqual([...expected].sort())
    // The transport calls it takes are routed ones; the local tunnel methods and Spaces are not on it.
    for (const method of ['stream.open', 'stream.close', 'page'])
      expect(Object.keys(ROUTED_TRANSPORT_METHODS)).toContain(method)
    expect(ENGINE_OWNER_METHODS.has(routedNetMethod('editor.folder'))).toBe(true)
    for (const method of ENGINE_OWNER_METHODS)
      expect(method).not.toMatch(/tunnel|spaces|^net\.(?!info$)/)
  })
})
