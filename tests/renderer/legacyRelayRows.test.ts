// @vitest-environment jsdom
/**
 * Settings → Devices → Reach: the old networking's relay rows. Their switch goes through the daemon's real method
 * registry (its `net.transport.configure` check), so a request the daemon refuses as malformed fails here.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { registerNetMethods } from '../../src/mms/net/registerMethods'
import { DomainHandlerRegistry } from '../../src/mms/protocol/domainRegistry'
import type { HandlerContext } from '../../src/mms/protocol/handlers'
import type { TransportManifest } from '../../src/shared/net'
import { LegacyRelayRows } from '../../src/renderer/components/netEngine/LegacyRelayRows'
import type { LegacyNet } from '../../src/renderer/components/netEngine/legacyRows'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const HOSTED = 'wss://api.mousse.work/v1/net/relay'
const manifest = (id: string) => ({ id, kind: 'transport', displayName: id }) as unknown as TransportManifest

/** The relay rows as a profile shows them: each relay's saved settings and whether it is on now. */
const legacyNet = (relays: Array<{ id: string; on: boolean; saved?: Record<string, unknown> }>): LegacyNet =>
  ({
    status: {
      transports: relays.map((relay) => ({ id: relay.id, enabled: relay.on, state: 'ready', routes: [] }))
    },
    devices: [],
    manifests: relays.map((relay) => manifest(relay.id)),
    records: {},
    saved: Object.fromEntries(relays.flatMap((relay) => (relay.saved ? [[relay.id, relay.saved]] : []))),
    ssh: []
  }) as unknown as LegacyNet

let root: Root
let host: HTMLElement
let sent: Array<{ method: string; params: Record<string, unknown> }>
let refusals: unknown[]

/** The switch's request, through the daemon's method registry, as the desktop sends it. */
const run = async (method: string, params: unknown) => {
  const registry = new DomainHandlerRegistry()
  registerNetMethods(registry, () => ({
    request: (accepted: string, checked: Record<string, unknown>) => {
      sent.push({ method: accepted, params: checked })
      return {}
    }
  }))
  const context = {
    connection: {
      id: 'local-owner',
      binding: { profileId: 'selected-profile', epoch: 1 },
      capabilities: new Set(['net.v1'])
    }
  } as unknown as HandlerContext
  try {
    return await registry.dispatch(context, method, { profileId: 'selected-profile', ...(params as object) })
  } catch (error) {
    refusals.push(error)
    return undefined
  }
}

const mount = async (net: LegacyNet) => {
  await act(async () => root.render(createElement(LegacyRelayRows, { net, busy: false, run: run as never })))
}
const flip = async (label: string) => {
  const control = host.querySelector<HTMLButtonElement>(`[role="switch"][aria-label="${label}"]`)
  expect(control?.disabled).toBe(false)
  await act(async () => control!.click())
}

beforeEach(() => {
  sent = []
  refusals = []
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

describe('a relay row switch', () => {
  it('turns the Mousse relay on with its saved address and priority', async () => {
    await mount(legacyNet([{ id: 'plus-relay', on: false, saved: { address: HOSTED, priority: 5 } }]))
    await flip('Mousse relay')
    expect(refusals).toEqual([])
    expect(sent).toHaveLength(1)
    expect(sent[0]!.params).toMatchObject({
      id: 'plus-relay',
      enabled: true,
      settings: { address: HOSTED, priority: 5 }
    })
  })

  it('turns the relay for older devices on with its saved address and priority', async () => {
    await mount(legacyNet([{ id: 'relay', on: false, saved: { address: 'wss://relay.example/net', priority: 5 } }]))
    await flip('Relay for older devices')
    expect(refusals).toEqual([])
    expect(sent[0]!.params).toMatchObject({
      id: 'relay',
      enabled: true,
      settings: { address: 'wss://relay.example/net', priority: 5 }
    })
  })

  // Off carries no settings: the daemon keeps the saved row (address and priority) as it is.
  it.each(['plus-relay', 'relay'])('turns %s off leaving its saved settings to the daemon', async (id) => {
    await mount(legacyNet([{ id, on: true, saved: { address: HOSTED, priority: 5 } }]))
    await flip(id === 'plus-relay' ? 'Mousse relay' : 'Relay for older devices')
    expect(refusals).toEqual([])
    expect(sent[0]!.params).toMatchObject({ id, enabled: false })
    expect(sent[0]!.params).not.toHaveProperty('settings')
  })

  it('the daemon refuses an enable without settings, the request the switch used to send', async () => {
    await run('net.transport.configure', { id: 'plus-relay', enabled: true })
    expect(sent).toEqual([])
    expect(refusals).toHaveLength(1)
  })
})
