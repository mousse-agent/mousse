// @vitest-environment jsdom
/**
 * Settings → This computer, for networking: who can connect, the addresses and tunnels other devices reach it by, its
 * own relays with their keys, and its name. The daemon is stubbed at `platformRequest`.
 */
import { act, createElement } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { NetEngineRelay } from '../../src/shared/netEngine/local'
import { button, click, daemon, mount as show, render, type, unmount } from './devicesHarness'

const { ThisComputerSection } = await import('../../src/renderer/components/netEngine/ThisComputerSection')
const { useAppStore } = await import('../../src/renderer/stores/appStore')
const { takePendingAddDevice } = await import('../../src/renderer/lib/settingsNavigation')

afterEach(unmount)

const host = document.body
const mount = () => show(createElement(ThisComputerSection))
/** A row of a list to pick one from, by its name. */
const radio = (label: string) =>
  [...document.querySelectorAll<HTMLElement>('[role="radio"]')].find((row) => row.querySelector('.engine-choice-label')?.textContent === label)

describe('how other devices reach this computer', () => {
  it.each([false, true])('controls thread access from This computer with Bridge enabled=%s', async (enabled) => {
    const label = "Let my other devices work on this device's threads"
    const toggle = () => host.querySelector<HTMLElement>(`[role="switch"][aria-label="${label}"]`)
    const d = daemon({ workOnThreads: true }, {
      'net.status': () => ({ enabled, self: { isAuthority: true }, keystore: 'unlocked', workOnThreads: false })
    })
    await mount()
    expect(toggle()?.getAttribute('aria-checked')).toBe('true')
    await click(toggle()!)
    expect(d.called('netEngine.workOnThreads')).toEqual([{ enabled: false }])
    await d.change({ workOnThreads: false })
    expect(toggle()?.getAttribute('aria-checked')).toBe('false')
    expect(host.textContent).toContain('no other device can open or change this device’s threads')
  })

  it('saves Reach through the daemon, tests a route, and says a failed test may be the network', async () => {
    const d = daemon(
      {
        routes: ['tcp://192.168.1.20:47100', 'wss://x.example/mousse-net/1'],
        reach: { lan: true, tailnet: false, public: [], tunnels: ['wss://x.example/mousse-net/1'], port: 47100, wsPort: 47101 }
      },
      {
        'netEngine.routes.test': () => ({ ok: false, reason: 'unreachable' }),
        'netEngine.routes.config': () => ({ restarted: true })
      }
    )
    await mount()
    expect(document.querySelector<HTMLInputElement>('input[aria-label="Tunnel address"]')!.value).toBe('https://x.example')
    // Port forward and the tunnel sit under More ways; nothing asks for a command.
    expect(host.querySelector('details.settings-advanced input[aria-label="Tunnel address"]')).toBeTruthy()
    expect(host.textContent).not.toMatch(/cloudflared|tailscale funnel/)
    await click(host.querySelector<HTMLElement>('[role="switch"][aria-label="Tailscale"]') ?? undefined)
    expect(d.called('netEngine.routes.config')).toEqual([{ tailnet: true }])

    const tests = [...document.querySelectorAll<HTMLButtonElement>('button')].filter((item) => item.textContent === 'Test')
    await click(tests.at(-1))
    expect(d.called('netEngine.routes.test')).toEqual([{ route: 'wss://x.example/mousse-net/1' }])
    const failed = [...host.querySelectorAll<HTMLElement>('[role="status"]')].find((item) => item.textContent === "Couldn't confirm from this network")
    expect(failed?.title).toMatch(/Saving still works/)
  })

  it('says Tailscale isn’t running, not Off, when its switch is on but this computer has no Tailscale address', async () => {
    const reach = { lan: true, tailnet: true, public: [], tunnels: [], port: 47100 }
    const d = daemon({ routes: ['tcp://192.168.1.20:47100'], reach })
    await mount()
    const tailscale = () =>
      [...host.querySelectorAll<HTMLElement>('.settings-item')].find((row) =>
        row.querySelector('[role="switch"][aria-label="Tailscale"]')
      )
    expect(tailscale()!.textContent).toContain('Tailscale isn’t running')
    expect(tailscale()!.textContent).not.toContain('Off')
    await d.change({ routes: ['tcp://192.168.1.20:47100', 'tcp://100.101.7.2:47100'], reach })
    expect(tailscale()!.textContent).toContain('100.101.7.2:47100')
    await d.change({ routes: ['tcp://192.168.1.20:47100'], reach: { ...reach, tailnet: false } })
    expect(tailscale()!.textContent).toContain('Off')
  })

  it('forgets a Cloudflare connection in one click', async () => {
    const d = daemon({
      reach: { lan: false, tailnet: false, public: [], tunnels: [], wsPort: 47101 },
      cloudflare: { state: 'failed', canForget: true }
    })
    await mount()
    await click(button('Set up'))
    await click(button('Forget connection'))
    expect(d.called('netEngine.cloudflare.forget')).toEqual([{}])
  })

  it('saves the address of a tunnel the person runs once, and goes on to a link only when the helper carries it', async () => {
    let tunnel: Record<string, unknown> = { way: 'tunnel', state: 'unavailable', reason: 'not_configured', routes: [] }
    let down = false
    const d = daemon(
      {
        features: ['route-readiness'],
        reach: { lan: true, tailnet: false, public: [], tunnels: [], wsPort: 47101 },
        cloudflare: { state: 'off' }
      },
      {
        'netEngine.routes.available': () => {
          if (down) throw new Error('Turn networking on first.')
          return { ways: [tunnel] }
        },
        // The first tunnel needs new listeners: the helper restarts.
        'netEngine.routes.config': () => {
          down = true
          return { restarted: true }
        }
      }
    )
    await mount()
    await click(button('Set up'))
    await click(radio('Use my own tunnel'))
    const dialog = () => document.querySelector('[role="dialog"]')
    const address = () => dialog()!.querySelector<HTMLInputElement>('input[aria-label="Tunnel address"]')
    expect(dialog()!.textContent).toContain('Point it at http://127.0.0.1:47101')
    expect(button('Make link')!.disabled).toBe(true)

    await type(address()!, ' https://mousse.example.net ')
    await click(button('Make link'))
    expect(d.called('netEngine.routes.config')).toEqual([{ tunnels: ['https://mousse.example.net'] }])
    expect(dialog()!.textContent).toContain('Restarting networking…')

    // While the helper restarts, the step and what was typed stay, and nothing shows an error.
    await d.change({ helper: { state: 'starting' }, reach: undefined, cloudflare: undefined })
    expect(address()!.value).toBe(' https://mousse.example.net ')
    expect(dialog()!.textContent).toContain('Point it at http://127.0.0.1:47101')
    expect(dialog()!.querySelector('[role="alert"]')).toBeNull()

    // Back up, the helper doesn't carry the tunnel yet: the dialog says why and makes nothing.
    down = false
    tunnel = { way: 'tunnel', state: 'unavailable', reason: 'origin_unavailable', routes: [] }
    const saved = { lan: true, tailnet: false, public: [], tunnels: ['wss://mousse.example.net:443/mousse-net/1'], wsPort: 47101 }
    await d.change({ helper: { state: 'running' }, reach: saved, cloudflare: { state: 'off' } })
    expect(dialog()!.textContent).toContain('Tunnel isn’t answering')
    expect(address()!.value).toBe('https://mousse.example.net')
    expect(takePendingAddDevice()).toBeUndefined()

    // Once it does, Make link makes the link without saving the same address again.
    tunnel = { way: 'tunnel', state: 'ready', routes: ['wss://mousse.example.net:443/mousse-net/1'] }
    await click(button('Make link'))
    expect(d.called('netEngine.routes.config')).toHaveLength(1)
    expect(d.called('netEngine.cloudflare.connect')).toEqual([])
    expect(dialog()).toBeNull()
    expect(takePendingAddDevice()).toEqual({ way: 'tunnel' })
  })
})

describe('relays (Phase 3 §B.5, §B.9, §B.11)', () => {
  const DESTINATION = 'relay://relay.example.net:443'
  const relay = (fields: Partial<NetEngineRelay> = {}): NetEngineRelay => ({
    id: 'aa11',
    endpoint: 'relay.example.net:443',
    state: 'registered',
    callers: 3,
    callersMax: 256,
    ...fields
  })
  // An own relay's row is named, not addressed: its address is the title's tooltip.
  const relayRow = (endpoint: string) =>
    [...host.querySelectorAll<HTMLElement>('.settings-item')].find(
      (item) => item.querySelector<HTMLElement>('.settings-item-title [title]')?.title === `Relay ${endpoint}`
    )

  it('adds your own relay from a pasted link, with Reach shown for relays alone', async () => {
    const d = daemon({ relays: { available: true, list: [] } })
    await mount()
    expect(host.textContent).toContain('Your own relay')
    const link = `mousse-relay://relay.example.net:443/#${'A'.repeat(43)}.${'C'.repeat(22)}`
    await type(host.querySelector<HTMLInputElement>('input[aria-label="Relay link"]')!, link)
    await click(button('Add'))
    expect(d.called('netEngine.relay.enroll')).toEqual([{ link }])
  })

  it('says why a link was refused', async () => {
    daemon(
      { relays: { available: true, list: [] } },
      {
        'netEngine.relay.enroll': () => {
          throw new Error('This link was used already, or has expired.')
        }
      }
    )
    await mount()
    await type(host.querySelector<HTMLInputElement>('input[aria-label="Relay link"]')!, 'mousse-relay://x:1/#a.b')
    await click(button('Add'))
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('This link was used already, or has expired.')
  })

  it('lists each relay with its state, live, and offers New relay key and Remove', async () => {
    const d = daemon({ relays: { available: true, list: [relay()] } })
    await mount()
    expect(relayRow('relay.example.net:443')?.textContent).toContain('Connected · 3 of 256 devices')
    expect(relayRow('relay.example.net:443')?.querySelector('.settings-item-title')?.textContent).toBe('Your relay')
    expect(relayRow('relay.example.net:443')?.querySelector('.settings-item-title')?.textContent).not.toContain('relay.example.net')

    await click(button('New relay key'))
    expect(d.called('netEngine.relay.rotate')).toEqual([{ relay: 'aa11' }])
    // The helper answers before the relay takes the new key: pending, with no end time yet, and no second rotation.
    await d.change({ relays: { available: true, list: [relay({ newKeyPending: true })] } })
    expect(relayRow('relay.example.net:443')?.textContent).toContain('New key pending')
    expect(relayRow('relay.example.net:443')?.textContent).not.toContain('Rotating until')
    expect(button('New relay key')?.disabled).toBe(true)
    // Cancel goes to the helper; while it ends, the row says so and offers no second Cancel.
    await click(button('Cancel'))
    expect(d.called('netEngine.relay.rotate').at(-1)).toEqual({ relay: 'aa11', cancel: true })
    await d.change({ relays: { available: true, list: [relay({ newKeyPending: true, cancelling: true })] } })
    expect(relayRow('relay.example.net:443')?.textContent).toContain('Cancelling…')
    expect(relayRow('relay.example.net:443')?.textContent).not.toContain('New key pending')
    expect(button('Cancel')).toBeUndefined()
    expect(button('New relay key')?.disabled).toBe(true)
    await d.change({ relays: { available: true, list: [relay({ rotatingUntil: Date.now() + 3_600_000 })] } })
    expect(relayRow('relay.example.net:443')?.textContent).toContain('Rotating until')
    expect(relayRow('relay.example.net:443')?.textContent).not.toContain('New key pending')

    // The helper's relay.state reaches the window as a status change.
    await d.change({
      relays: {
        available: true,
        list: [relay({ state: 'retrying', reason: 'relay_unreachable', retryAt: Date.now() + 30_000 })]
      }
    })
    const line = [...relayRow('relay.example.net:443')!.querySelectorAll<HTMLElement>('[title]')].find((item) =>
      item.textContent?.startsWith('Retrying at ')
    )
    expect(line?.title).toBe("Couldn't reach the relay.")
    expect(relayRow('relay.example.net:443')?.textContent).not.toContain('of 256 devices')
    expect(button('New relay key')?.disabled).toBe(true)

    await click(button('Remove your relay'))
    await click(button('Remove'))
    expect(d.called('netEngine.relay.remove')).toEqual([{ relay: 'aa11' }])
  })

  it('turns "Retrying at" into "Retrying…" once its time passes, without a new status', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    try {
      daemon({ relays: { available: true, list: [relay({ state: 'retrying', reason: 'relay_new_thing', retryAt: Date.now() + 5_000 })] } })
      await render(createElement(ThisComputerSection))
      for (let i = 0; i < 6; i++) await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      expect(relayRow('relay.example.net:443')?.textContent).toContain('Retrying at ')
      // A reason with no words in the app shows a fixed line, never the helper's word.
      const line = [...relayRow('relay.example.net:443')!.querySelectorAll<HTMLElement>('[title]')].find((item) =>
        item.textContent?.startsWith('Retrying')
      )
      expect(line?.title).toBe('The connection to the relay ended.')
      await act(async () => { await vi.advanceTimersByTimeAsync(5_100) })
      expect(relayRow('relay.example.net:443')?.textContent).toContain('Retrying…')
    } finally {
      vi.useRealTimers()
    }
  })

  it('holds New relay key back while the key chain is full, until the time the helper names', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    try {
      daemon({ relays: { available: true, list: [relay({ chainFull: true, chainFullUntil: Date.now() + 60_000 })] } })
      await render(createElement(ThisComputerSection))
      for (let i = 0; i < 6; i++) await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      expect(relayRow('relay.example.net:443')?.textContent).toContain('Too many key changes. Try again after ')
      expect(button('New relay key')?.disabled).toBe(true)
      await act(async () => { await vi.advanceTimersByTimeAsync(60_100) })
      expect(relayRow('relay.example.net:443')?.textContent).not.toContain('Too many key changes')
      expect(button('New relay key')?.disabled).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('shows how many devices a relay lists without inventing its limit', async () => {
    daemon({ relays: { available: true, list: [relay({ callersMax: undefined })] } })
    await mount()
    expect(relayRow('relay.example.net:443')?.textContent).toContain('Connected · 3 devices')
  })

  it('says a relay that refused this computer is refused', async () => {
    daemon({ relays: { available: true, list: [relay({ state: 'refused', reason: 'relay_removed' })] } })
    await mount()
    expect(relayRow('relay.example.net:443')?.textContent).toContain('The relay refused this computer')
  })
})

describe('its name', () => {
  const field = () => document.querySelector<HTMLInputElement>('input.device-nickname-input')
  it('renames this computer on This computer, which the whole window then calls by that name, and an empty name goes back', async () => {
    useAppStore.setState({ appInfo: null, selfNickname: undefined })
    useAppStore.getState().setAppInfo({ platform: 'win32', repoRoot: '', llmProvider: 'x', deviceName: 'DESK-PC' })
    const names: { self?: string; nodes: Record<string, string> } = { nodes: {} }
    const d = daemon({}, {
      'bridge.nickname': ({ name }: { name: string | null }) => {
        names.self = name ?? undefined
        return names
      },
      'bridge.nicknames': () => names
    })
    await mount()
    await click(button('Rename DESK-PC on this computer'))
    await type(field(), 'Home PC')
    await click(button('Save name'))
    expect(d.called('bridge.nickname')).toEqual([{ node: 'self', name: 'Home PC' }])
    expect(useAppStore.getState().appInfo?.deviceName).toBe('Home PC')
    expect(useAppStore.getState().appInfo?.realDeviceName).toBe('DESK-PC')

    await click(button('Rename Home PC on this computer'))
    await type(field(), '  ')
    await click(button('Save name'))
    expect(d.called('bridge.nickname').at(-1)).toEqual({ node: 'self', name: null })
    expect(useAppStore.getState().appInfo?.deviceName).toBe('DESK-PC')
  })
})
