// @vitest-environment jsdom
/**
 * Settings → Devices for the new networking (design §5.2, §7): the switch, the list of devices with which way each
 * works and the chosen one's detail (routes, access, actions), the same-account notice, and the two add
 * dialogs: Let a device in (how it connects, the code, Allow with a level) and Use another computer (the check
 * before Connect, one way unless "Also let" is ticked, SSH). The daemon is stubbed at `platformRequest`.
 */
import { act, createElement, Fragment } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NetEngineDevice, NetEngineRelay, NetEngineStatus } from '../../src/shared/netEngine/local'
import { accessPreset } from '../../src/shared/net/accessPresets'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** The QR decoder the scanner loads: it reads `qr.text` off any frame, once a test sets it. */
const qr = vi.hoisted(() => ({ text: undefined as string | undefined }))
vi.mock('jsqr', () => ({ default: () => (qr.text ? { data: qr.text } : null) }))

const { EngineDevicesSection } = await import('../../src/renderer/components/netEngine/EngineDevicesSection')
const { ThisComputerSection } = await import('../../src/renderer/components/netEngine/ThisComputerSection')
const { AccessAskHost } = await import('../../src/renderer/components/netEngine/AccessAskHost')
const { CheckStep, UseComputerDialog } = await import('../../src/renderer/components/netEngine/UseComputerDialog')
const { useAppStore } = await import('../../src/renderer/stores/appStore')
const { NO_COMPUTERS, useComputersStore } = await import('../../src/renderer/lib/computers')
const { engineRow, engineSideRow, engineSides, clockMessage, SHARED_ACCOUNT_LINE } = await import(
  '../../src/renderer/components/netEngine/engineRows'
)

const device = (fields: Partial<NetEngineDevice> & { node: string }): NetEngineDevice => ({
  name: 'Studio',
  shortId: 'a1b2c3d4',
  state: 'connected',
  online: true,
  ...fields
})

describe('a device row (§5.2)', () => {
  // The inputs: each row state, the two failing directions, the refusal, the clock, before and after the bound.
  const rows: Array<[string, Partial<NetEngineDevice>, string, string[]]> = [
    ['connected', {}, 'Connected', ['access', 'address', 'remove']],
    ['finishing, within the bound', { state: 'finishing', online: false }, 'Finishing pairing…', []],
    ['finishing, past the bound', { state: 'finishing', online: false, stuck: true }, 'Finishing pairing…', ['retry', 'remove']],
    ['it cannot reach this computer', { unreachable: 'in' }, "Studio can't reach this computer", ['retry', 'remove']],
    ['this computer cannot reach it', { unreachable: 'out', online: false }, "This computer can't reach Studio", ['retry', 'remove']],
    ['it no longer accepts this one', { notAccepted: true, online: false }, 'Studio no longer accepts this computer', ['remove']],
    ['certificate outside its window', { certificateWindow: true, online: false }, clockMessage('Studio'), ['retry', 'remove']],
    ['SSH sign-in refused (parked)', { sshParked: 'auth_denied', state: 'offline', online: false }, 'SSH sign-in to Studio was refused', ['retry', 'remove']],
    ['SSH key changed (parked)', { sshParked: 'host_key_changed', state: 'offline', online: false }, "Studio's SSH key changed", ['retry', 'remove']],
    ['SSH key not checked (parked)', { sshParked: 'host_key_unknown', state: 'connecting', online: false }, "Check Studio's SSH key", ['retry', 'remove']],
    ['removing', { state: 'removing', online: false }, 'Removing…', []],
    ['offline', { state: 'offline', online: false }, "Can't reach it · open Mousse on Studio", ['access', 'address', 'retry', 'remove']],
    ['one direction up, within the bound', { state: 'connecting' }, 'Connecting…', ['access', 'address', 'retry', 'remove']],
    ['one direction up, past the bound', { state: 'connecting', unreachable: 'in' }, "Studio can't reach this computer", ['retry', 'remove']],
    // Cut off for its version: disabled, keeping Check again and Remove, whatever else its row would say.
    ['cut off for its version', { needsUpdate: { who: 'there', since: 1 }, state: 'offline', online: false }, 'Needs update', ['check', 'remove']],
    ['cut off, this computer is older', { needsUpdate: { who: 'here', since: 1 }, unreachable: 'out', online: false }, 'Needs update', ['check', 'remove']],
    ['cut off, it only uses this computer', { needsUpdate: { who: 'there', since: 1 }, direction: 'in', state: 'offline', online: false }, 'Needs update', ['remove']],
    ['cut off while removing', { needsUpdate: { who: 'there', since: 1 }, state: 'removing', online: false }, 'Removing…', []],
    // Paired with this computer's old network key: only Remove, whatever else its row would say.
    ['paired with the old key', { keyReplaced: true, state: 'offline', online: false }, 'Pair again', ['remove']],
    ['paired with the old key, refused too', { keyReplaced: true, notAccepted: true, state: 'offline', online: false }, 'Pair again', ['remove']]
  ]
  it.each(rows)('%s', (_name, fields, line, actions) => {
    const view = engineRow(device({ node: 'n1', ...fields }))
    expect(view.line).toBe(line)
    expect(view.actions).toEqual(actions)
  })

  it('gives every failing state its fix as a tooltip', () => {
    for (const [, fields] of rows.filter(([, , , actions]) => actions.includes('retry') || actions.includes('check')))
      expect(engineRow(device({ node: 'n1', ...fields })).detail ?? '').not.toBe('')
  })
})

describe('a direction of a pairing', () => {
  it.each([
    ['both ways', {}, ['out', 'in']],
    ['this computer uses it', { direction: 'out' as const }, ['out']],
    ['it uses this computer', { direction: 'in' as const }, ['in']],
    ['still being made', { state: 'finishing' as const }, ['out']]
  ])('lists %s under its direction', (_name, fields, sides) => {
    expect(engineSides(device({ node: 'n1', ...fields }))).toEqual(sides)
  })

  it('puts Access on Can use, routes on Computers I use, and a down direction only on its own row', () => {
    const both = device({ node: 'n1' })
    expect(engineSideRow(both, 'in')).toMatchObject({ line: 'Connected', actions: ['access', 'remove'] })
    expect(engineSideRow(both, 'out')).toMatchObject({ line: 'Connected', actions: ['address', 'remove'] })
    const inDown = device({ node: 'n1', unreachable: 'in' })
    expect(engineSideRow(inDown, 'in')).toMatchObject({ line: "Studio can't reach this computer", warn: true })
    expect(engineSideRow(inDown, 'out')).toMatchObject({ line: 'Connected' })
    // Not connected now is normal for a device that uses this computer.
    const away = device({ node: 'n1', direction: 'in', state: 'offline', online: false })
    expect(engineSideRow(away, 'in')).toMatchObject({ line: 'Not connected now' })
    expect(engineSideRow(away, 'in').warn).toBeUndefined()
  })

  it('says Needs update on both directions of a device cut off for its version, Check again only where this computer dials', () => {
    const cut = device({ node: 'n1', needsUpdate: { who: 'there', since: 1 }, state: 'offline', online: false })
    expect(engineSideRow(cut, 'out')).toMatchObject({ line: 'Needs update', warn: true, actions: ['check', 'remove'] })
    expect(engineSideRow(cut, 'in')).toMatchObject({ line: 'Needs update', warn: true, actions: ['remove'] })
  })

  it('says Pair again on both directions of a pairing made with the old network key, with only Remove', () => {
    const old = device({ node: 'n1', keyReplaced: true, state: 'offline', online: false })
    expect(engineSideRow(old, 'out')).toMatchObject({ line: 'Pair again', warn: true, actions: ['remove'] })
    expect(engineSideRow(old, 'in')).toMatchObject({ line: 'Pair again', warn: true, actions: ['remove'] })
  })

  it('says on Can use when a level change is not applied yet, keeping Access and Remove', () => {
    const pending = device({ node: 'n1', accessPending: true })
    expect(engineSideRow(pending, 'in')).toMatchObject({
      line: 'Access change not applied yet',
      warn: true,
      actions: ['access', 'remove']
    })
    expect(engineSideRow(pending, 'out')).toMatchObject({ line: 'Connected' })
  })
})

/** The daemon behind the section: a status, and every call it was asked. */
function daemon(
  initial: Partial<NetEngineStatus> = {},
  answers: Record<string, (params: any) => unknown> = {}
) {
  const state: { status: NetEngineStatus } = {
    status: {
      enabled: true,
      on: true,
      helper: { state: 'running' },
      devices: [],
      approvals: [],
      workOnThreads: true,
      ...initial
    }
  }
  const calls: Array<[string, any]> = []
  const changed = new Set<(change: { profileId?: string }) => void>()
  const request = vi.fn(async (method: string, params: any) => {
    calls.push([method, params])
    if (answers[method]) return answers[method]!(params)
    switch (method) {
      case 'netEngine.status':
        return state.status
      case 'netEngine.invite':
        return { invitation: 'inv1', uri: 'mousse://pair?n=Studio#AAAAAAAAAAAAAAAAAAAAAAAA', expiresAt: Math.floor(Date.now() / 1000) + 300 }
      case 'netEngine.routes.available':
        return { ways: [{ way: 'lan', state: 'ready', routes: ['tcp://192.168.1.20:47100'] }] }
      case 'bridge.nodes':
        return {
          nodes: [
            {
              node: 'n1',
              name: 'Studio',
              self: false,
              revoked: false,
              caps: ['read', 'chat', 'write', 'terminal', 'settings'],
              kind: 'computer',
              state: 'open',
              source: 'engine',
              routes: [],
              policy: { blocked: false, maxPermissionMode: 'accept_edits', terminal: false, editor: false, agentReach: false, work: false }
            }
          ]
        }
      case 'netEngine.join.preview':
        return { kind: 1, device: DEVICE, destinations: [], shareable: [] }
      case 'netEngine.join.check':
        // As the helper: the id of a code-free link, read off the ticket where networking confirms it.
        return {
          kind: 1,
          device: DEVICE,
          hostDevice: DEVICE,
          ...(params?.arrival === 'link' && !params?.confirmed ? { needsConfirm: true } : {}),
          hints: [{ route: 'tcp://192.168.1.20:47100', way: 'lan', eligibility: 'automatic', local: 'interface_present' }]
        }
      case 'net.status':
        return { enabled: false }
      case 'bridge.activity':
        return { entries: [], rules: [], counts: [], uncertain: 0, refused: 0, reads: { calls: 0, bytes: 0, hours: [] } }
      default:
        return state.status
    }
  })
  ;(window as unknown as { mousse: unknown }).mousse = {
    platformRequest: { request },
    netEngine: {
      onChanged: (cb: (change: { profileId?: string }) => void) => {
        changed.add(cb)
        return () => changed.delete(cb)
      }
    }
  }
  return {
    state,
    calls,
    called: (method: string) => calls.filter(([name]) => name === method).map(([, params]) => params),
    /** The daemon's status changes and it says so, as `netEngine:changed` does. */
    change: async (next: Partial<NetEngineStatus>) => {
      state.status = { ...state.status, ...next }
      await act(async () => {
        for (const cb of changed) cb({})
      })
      await flush()
    }
  }
}

let root: Root
let host: HTMLElement
beforeEach(() => {
  // Settings shows only once the window's profile is bound; before that nothing reads the computers.
  useAppStore.setState({ profileReady: true })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  // Each case starts with no computers listed, as a fresh window does.
  useComputersStore.setState(NO_COMPUTERS)
  host.remove()
  document.body.innerHTML = ''
})

const flush = async () => {
  for (let i = 0; i < 6; i++)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
}
/** Settings → Connections: Devices and This computer, as two pages that show the same daemon. */
const bothPages = () => createElement(Fragment, null, createElement(EngineDevicesSection), createElement(ThisComputerSection))
const mount = async (element = bothPages()) => {
  await act(async () => root.render(element))
  await flush()
}
const button = (name: string | RegExp) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find((item) =>
    typeof name === 'string'
      ? item.textContent?.trim() === name || item.getAttribute('aria-label') === name
      : name.test(item.textContent ?? '')
  )
/** A row of a list to pick one from, by its name. */
const radio = (label: string) =>
  [...document.querySelectorAll<HTMLElement>('[role="radio"]')].find(
    (row) => row.querySelector('.engine-choice-label')?.textContent === label
  )
const click = async (target: HTMLElement | undefined) => {
  expect(target).toBeTruthy()
  await act(async () => target!.click())
  await flush()
}
/** Chooses a device in the list, by its name; its detail shows beside the list. */
const choose = (name: string) => click(host.querySelector<HTMLElement>(`[data-device-node] button[aria-label="${name}"]`) ?? undefined)
/** A device's menu, in its detail: chosen first when it isn't. */
const menuItems = async (name: string) => {
  if (!button(`Actions for ${name}`)) await choose(name)
  await click(button(`Actions for ${name}`))
  return [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].map((item) => item.textContent?.trim())
}
const type = async (input: HTMLInputElement, value: string) => {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    setter.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
/** A device's row in the list. */
const rowOf = (node: string) => host.querySelector<HTMLElement>(`[data-device-node="${node}"]`)
/** A row's text as read, spaces collapsed. */
const rowText = (node: string) => (rowOf(node)?.textContent ?? '').replace(/\s+/g, ' ')
/** The chosen device's detail, and its text as read. */
const detail = () => host.querySelector<HTMLElement>('[data-device-detail]')
const detailText = () => (detail()?.textContent ?? '').replace(/\s+/g, ' ')
/** The devices in the list, by node, in order. */
const listNodes = () => [...host.querySelectorAll<HTMLElement>('[data-device-node]')].map((row) => row.dataset.deviceNode)
/** A route or way line as read: its kind, where it goes, and its state, the ones it has. */
const lineText = (row: Element): string =>
  ['.engine-route-kind', '.engine-route-where', '.engine-route-state']
    .map((cell) => (row.querySelector(cell)?.textContent ?? '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join(' · ')
/** An item of the open menu, by its name (the first line of a two-line item). */
const menuItem = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
    (item) => (item.querySelector('.row-menu-item-label') ?? item).textContent?.trim() === label
  )

describe('Settings → Devices, new networking', () => {
  it('turns the switch on and off through the daemon', async () => {
    const d = daemon({ enabled: false, on: false, helper: { state: 'off' } })
    await mount()
    const toggle = host.querySelector<HTMLElement>('[role="switch"]')!
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    await click(toggle)
    expect(d.called('netEngine.enable')).toHaveLength(1)
  })

  it.each([
    ['Start at login', true],
    ['Not now', false]
  ])('asks once about starting at login, and "%s" answers it', async (name, start) => {
    const question = 'Start Mousse at login so your other computers can reach this one?'
    const d = daemon({ loginStart: 'ask' })
    await mount()
    expect(host.textContent).toContain(question)
    expect(button('Start at login')).toBeTruthy()
    expect(button('Not now')).toBeTruthy()
    await click(button(name))
    expect(d.called('netEngine.loginStart')).toEqual([{ start }])
    await d.change({ loginStart: undefined })
    expect(host.textContent).not.toContain(question)
  })

  it('says once that this computer has a new network key, until Dismiss', async () => {
    const notice = 'This computer has a new network key. Pair your other computers with it again.'
    const d = daemon({ keyReplaced: { at: 1 } })
    await mount()
    expect(host.textContent).toContain(notice)
    await click(button('Dismiss'))
    expect(d.called('netEngine.keyNotice.dismiss')).toEqual([{}])
    await d.change({ keyReplaced: undefined })
    expect(host.textContent).not.toContain(notice)
  })

  it.each([
    [{ relays: true }, 'Pair your other computers with it again and add your relays again.'],
    [{ plus: true }, 'Pair your other computers with it again and sign in to Mousse ID again.'],
    [
      { relays: true, plus: true },
      'Pair your other computers with it again, add your relays again, and sign in to Mousse ID again.'
    ]
  ])('names the relays and Mousse ID sign-in the old key took with it (%o)', async (lost, steps) => {
    daemon({ keyReplaced: { at: 1, ...lost } })
    await mount()
    expect(host.textContent).toContain(`This computer has a new network key. ${steps}`)
  })

  it('says why networking stopped when the network key can\'t be read or saved', async () => {
    daemon({ helper: { state: 'failed', text: "This build can't read this computer's network key" } })
    await mount()
    expect(host.textContent).toContain("This build can't read this computer's network key")
  })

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

  it('keeps pairing on Devices, and who can connect and how they reach this computer on This computer', async () => {
    const workHere = "Let my other devices work on this device's threads"
    daemon({ workOnThreads: true, reach: { lan: true, tailnet: false, public: [], tunnels: [], wsPort: 47101 } })
    await mount(createElement(EngineDevicesSection))
    expect(button(/Let a device in/)).toBeTruthy()
    expect(host.querySelector('[role="switch"][aria-label="Networking"]')).toBeTruthy()
    expect(host.querySelector(`[role="switch"][aria-label="${workHere}"]`)).toBeNull()
    expect(host.querySelector('[data-settings-anchor="devices-engine-reach"]')).toBeNull()

    act(() => root.unmount())
    root = createRoot(host)
    await mount(createElement(ThisComputerSection))
    const heading = host.querySelector('[data-settings-anchor="devices-inbound"]')?.closest('section, .settings-group')
    expect(heading?.textContent).toContain('Who can connect')
    expect(host.querySelector(`[role="switch"][aria-label="${workHere}"]`)).toBeTruthy()
    expect(host.querySelector('[data-settings-anchor="devices-engine-reach"]')).toBeTruthy()
    expect(button(/Let a device in/)).toBeUndefined()
    expect(host.querySelector('[role="switch"][aria-label="Networking"]')).toBeNull()
  })

  it('says networking is not in a build without the helper, with no switch', async () => {
    daemon({ enabled: false, on: false, helper: { state: 'not_in_build' } })
    await mount()
    expect(host.textContent).toContain("Networking isn't in this build.")
    expect(host.querySelector('[role="switch"][aria-label="Networking"]')).toBeNull()
  })

  it('shows each device with its state, which way it works and how it is connected, its id only as a tooltip, and the actions its state allows', async () => {
    daemon({
      devices: [
        device({ node: 'n1', addresses: ['tcp://192.168.1.20:47100'] }),
        device({ node: 'n2', name: 'Laptop', shortId: 'ffee0011', unreachable: 'out', online: false }),
        device({ node: 'n3', name: 'Mini', shortId: '04a223d6', state: 'finishing', stuck: true, route: 'tailnet' })
      ]
    })
    await mount()
    // The first device shows at once.
    expect(detailText()).toContain('Connected · same network · Both ways')
    expect(rowText('n1')).not.toContain('a1b2c3d4')
    expect(detail()!.querySelector('[title="Id a1b2c3d4"]')).toBeTruthy()
    expect(rowText('n2')).toContain("This computer can't reach Laptop")
    // Two lines: the name, then the state and the direction; no id and no separator left hanging.
    expect(rowText('n3')).toContain('Finishing pairing… · I use it')
    expect(rowText('n3')).not.toMatch(/04a223d6|· ·|·\s*$/)
    expect(rowOf('n3')!.querySelector('[title*="Keep Tailscale on and online on both computers, then Retry."]')).toBeTruthy()
    expect(await menuItems('Laptop')).toEqual(['Retry', 'Stop using Laptop…', 'Stop Laptop using this computer…'])
  })

  it('lists a verified computer once and shows both route states and their common access', async () => {
    const policy = { blocked: false, terminal: false, editor: false, maxPermissionMode: 'ask' as const }
    daemon({
      computerConflicts: [{ computer: 'cmp_1', name: 'Studio', holder: 'n1', refused: 'n2', at: 1 }],
      devices: [
        device({ node: 'n2', deviceId: 'same', fromAccount: true, online: false, state: 'offline', routePolicy: { ...policy, bots: 'off' } }),
        device({ node: 'n1', deviceId: 'same', online: true, routePolicy: { ...policy, bots: 'use' } })
      ]
    })
    await mount()
    expect(rowOf('n1')).toBeTruthy()
    expect(rowOf('n2')).toBeFalsy()
    expect(detailText()).toContain('Mousse IDOffline')
    expect(detailText()).toContain('Direct pairingOnline')
    expect(detailText()).toContain('Bots off')
    await click(button('Manage route'))
    expect(detailText()).toContain('Mousse IDOfflineSelected')
    expect(rowOf('n1')).toBeTruthy()
  })

  it('shows a two-way route with only inbound connected as connecting', async () => {
    daemon({
      computerConflicts: [{ computer: 'cmp_1', name: 'Studio', holder: 'n1', refused: 'n2', at: 1 }],
      devices: [
        device({ node: 'n1', deviceId: 'same', online: true }),
        device({ node: 'n2', deviceId: 'same', fromAccount: true, online: false, state: 'connecting' })
      ]
    })
    await mount()
    expect(detailText()).toContain('Mousse IDConnecting')
  })

  it('lists every pairing once, saying which way it works', async () => {
    daemon({
      devices: [
        device({ node: 'both' }),
        device({ node: 'uses', name: 'Server', direction: 'out' }),
        device({ node: 'usedBy', name: 'Phone-ish', direction: 'in' })
      ]
    })
    await mount()
    expect(listNodes()).toEqual(['both', 'uses', 'usedBy'])
    expect(rowText('both')).toContain('Both ways')
    expect(rowText('uses')).toContain('I use it')
    expect(rowText('usedBy')).toContain('Uses this computer')
    expect(rowOf('usedBy')!.querySelector('[title="It uses this computer; this one doesn’t use it"]')).toBeTruthy()
    expect(button(/Use another computer/)).toBeTruthy()
    expect(button(/Let a device in/)).toBeTruthy()
  })

  it('shows the chosen device beside the list, its routes and its access, highlighting only its row', async () => {
    daemon({ devices: [device({ node: 'n1', route: 'lan' }), device({ node: 'n2', name: 'Server', direction: 'out' })] })
    await mount()
    const pressed = (node: string) => rowOf(node)!.querySelector('button')!.getAttribute('aria-pressed')
    expect(pressed('n1')).toBe('true')
    expect(pressed('n2')).toBe('false')
    expect(host.querySelector('[aria-label="Routes to Studio"]')).toBeTruthy()
    expect(detailText()).toContain('Access from this device')
    expect(await menuItems('Studio')).toEqual(['Stop using Studio…', 'Stop Studio using this computer…'])

    await choose('Server')
    expect(pressed('n1')).toBe('false')
    expect(pressed('n2')).toBe('true')
    expect(detail()!.dataset.deviceDetail).toBe('n2')
    // This computer uses it one way: its routes, and no access here.
    expect(host.querySelector('[aria-label="Routes to Server"]')).toBeTruthy()
    expect(detailText()).not.toContain('Access here')
  })

  it('moves through the list with the arrow keys, one tab stop for the whole list', async () => {
    daemon({
      devices: [device({ node: 'n1' }), device({ node: 'n2', name: 'Server' }), device({ node: 'n3', name: 'Mini' })]
    })
    await mount()
    const rowButton = (node: string) => rowOf(node)!.querySelector<HTMLButtonElement>('button')!
    const key = async (target: HTMLElement, name: string) => {
      await act(async () => target.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true })))
      await flush()
    }
    expect([rowButton('n1').tabIndex, rowButton('n2').tabIndex, rowButton('n3').tabIndex]).toEqual([0, -1, -1])
    rowButton('n1').focus()
    await key(rowButton('n1'), 'ArrowDown')
    expect(document.activeElement).toBe(rowButton('n2'))
    expect(detail()!.dataset.deviceDetail).toBe('n2')
    expect([rowButton('n1').tabIndex, rowButton('n2').tabIndex]).toEqual([-1, 0])
    await key(rowButton('n2'), 'End')
    expect(document.activeElement).toBe(rowButton('n3'))
    await key(rowButton('n3'), 'ArrowDown')
    expect(detail()!.dataset.deviceDetail).toBe('n3')
    await key(rowButton('n3'), 'Home')
    expect(document.activeElement).toBe(rowButton('n1'))
    expect(detail()!.dataset.deviceDetail).toBe('n1')
  })

  it('says on an unchosen row what waits on this owner, and opens on the first device that needs something', async () => {
    daemon({
      devices: [
        device({ node: 'n1' }),
        device({ node: 'n2', name: 'Server', offered: ['wss://x.example/mousse-net/1'] }),
        device({ node: 'n4', name: 'Desk', direction: 'in', other: { offer: 'ask', asked: 'declined' } }),
        device({ node: 'n5', name: 'Box', direction: 'in', other: { offer: 'ask', asked: 'waiting' } })
      ]
    })
    await mount()
    expect(detail()!.dataset.deviceDetail).toBe('n2')
    const need = (node: string) => rowOf(node)!.querySelector<HTMLElement>('[data-device-needs]')
    expect(need('n1')).toBeNull()
    expect(need('n2')!.textContent).toBe('New route')
    expect(need('n2')!.title).toBe('Server offered new ways to reach it')
    expect(need('n4')!.textContent).toBe('Said Not now')
    expect(need('n4')!.title).toBe('Desk said Not now')
    // Waiting on the other computer's owner is not this owner's to do.
    expect(need('n5')).toBeNull()
  })

  it('shows the level picked at Allow for a device that uses this computer one way, which the old networking calls disconnected', async () => {
    // One way, this computer never dials the device, so the old networking's node says disconnected while the
    // engine says connected (as two real computers paired this way showed).
    daemon({ devices: [device({ node: 'n1', route: 'lan', direction: 'in' })] }, {
      'bridge.nodes': () => ({
        nodes: [{
          node: 'n1', name: 'Studio', self: false, revoked: false, caps: ['read', 'chat', 'write', 'terminal', 'settings'],
          kind: 'computer', state: 'closed', source: 'engine', routes: [], connection: 'disconnected',
          policy: { blocked: false, ...accessPreset('view').fields }
        }]
      })
    })
    await mount()
    expect(detailText()).toContain('Connected · same network · Uses this computer')
    expect(detailText()).toContain('View and chat')
  })

  it('ends one direction of a pairing both ways from its menu, saying the other stays', async () => {
    const d = daemon({ features: ['grant-revoke-local'], devices: [device({ node: 'n1' })] })
    await mount()
    expect(await menuItems('Studio')).toEqual(['Stop using Studio…', 'Stop Studio using this computer…'])
    await click(button('Stop Studio using this computer…'))
    expect(document.body.textContent).toContain('Stop Studio using this computer?')
    expect(document.body.textContent).toContain('This computer still uses it.')
    await click(button('Remove'))
    expect(d.called('netEngine.remove')).toEqual([{ node: 'n1', direction: 'in' }])

    await menuItems('Studio')
    await click(button('Stop using Studio…'))
    expect(document.body.textContent).toContain('It can still use this computer.')
    await click(button('Remove'))
    expect(d.called('netEngine.remove').at(-1)).toEqual({ node: 'n1', direction: 'out' })
  })

  it('removes a one-way pairing whole, and keeps the tip to remove it on the other computer too', async () => {
    const d = daemon({ features: ['grant-revoke-local'], devices: [device({ node: 'n1', direction: 'in' })] })
    await mount()
    await menuItems('Studio')
    await click(button('Remove…'))
    expect(document.body.textContent).toContain('Remove Studio?')
    expect(document.querySelector('[title="Remove it on the other computer too, or it keeps trying to connect."]')).toBeTruthy()
    await click(button('Remove'))
    expect(d.called('netEngine.remove')).toEqual([{ node: 'n1' }])
  })

  it('disables a device cut off for its version: Needs update, where to update it, Check again and Remove only', async () => {
    const d = daemon({
      devices: [
        device({
          node: 'n1',
          state: 'offline',
          online: false,
          needsUpdate: { who: 'there', since: 1 },
          offered: ['tcp://10.0.0.9:47100'],
          other: { offer: 'let' }
        })
      ]
    })
    await mount()
    expect(rowText('n1')).toContain('Needs update')
    expect(detailText()).toContain('Update Mousse on Studio to use it from here.')
    // No remote actions: no routes, no access, no offered routes, no other direction.
    expect(host.querySelector('[aria-label="Routes to Studio"]')).toBeNull()
    expect(detailText()).not.toContain('Access from this device')
    expect(detailText()).not.toContain('offered new ways')
    expect(await menuItems('Studio')).toEqual(['Check again', 'Stop using Studio…', 'Stop Studio using this computer…'])
    await click(button('Check again whether Studio was updated'))
    expect(d.called('netEngine.retry')).toEqual([{ node: 'n1' }])
  })

  it('leaves only Remove on a pairing made with the old network key: Pair again, no routes, no access, no offers', async () => {
    const d = daemon({
      devices: [
        device({
          node: 'n1',
          state: 'offline',
          online: false,
          keyReplaced: true,
          offered: ['tcp://10.0.0.9:47100'],
          other: { offer: 'let' }
        })
      ]
    })
    await mount()
    expect(rowText('n1')).toContain('Pair again')
    expect(detailText()).toContain("This computer has a new network key, so Studio can't connect with the old pairing.")
    expect(host.querySelector('[aria-label="Routes to Studio"]')).toBeNull()
    expect(detailText()).not.toContain('Access from this device')
    expect(detailText()).not.toContain('offered new ways')
    expect(await menuItems('Studio')).toEqual(['Remove…'])
    expect(d.called('netEngine.retry')).toEqual([])
  })

  it('identifies an automatic computer and shows its own mode and bot controls', async () => {
    const d = daemon({
      devices: [device({ node: 'n1', fromAccount: true, automaticComputer: true, route: 'relay' })],
      plus: { configured: true, state: 'connected', plan: 'active' },
      automaticComputers: true
    }, {
      'bridge.nodes': () => ({
        nodes: [{
          node: 'n1', name: 'Studio', self: false, revoked: false, caps: ['read', 'chat', 'write'],
          kind: 'computer', state: 'open', source: 'engine', routes: [],
          policy: { blocked: false, ...accessPreset('work').fields, bots: 'off' }
        }]
      })
    })
    await mount()
    expect(host.textContent).toContain('Your computer (Mousse ID)')
    expect(detailText()).toContain('Auto-accept edits')
    const bots = host.querySelector('[aria-label="Bots on this computer for Studio"]')
    expect(bots?.querySelector('[aria-checked="true"]')?.textContent).toBe('Off')
    await click(button('Use'))
    expect(d.called('bridge.policy')).toEqual([{ node: 'n1', bots: 'use' }])
    await click(button('Limits…'))
    expect(document.body.textContent).toContain('Limits for Studio on this computer')
  })

  it('closes the Limits dialog of a device when it is found cut off for its version', async () => {
    const d = daemon({ devices: [device({ node: 'n1' })] })
    await mount()
    await click(button('Limits…'))
    const limits = () => document.body.textContent?.includes('Limits for Studio on this computer')
    expect(limits()).toBe(true)
    await d.change({ devices: [device({ node: 'n1', state: 'offline', online: false, needsUpdate: { who: 'there', since: 1 } })] })
    expect(limits()).toBe(false)
  })

  it('offers no SSH update for a device cut off for its version, as no SSH install record is proven to be it', async () => {
    // An install record names the old networking's device id, assigned apart from the pairing's: even one that reads
    // the same id is not proof it is the same computer.
    daemon(
      { devices: [device({ node: 'n1', state: 'offline', online: false, needsUpdate: { who: 'there', since: 1 } })] },
      {
        'net.transport.list': () => ({ manifests: [] }),
        'net.ssh.list': () => ({ records: [{ id: 'ssh1', node: 'n1', owner: 'managed', endpoint: 'studio', phase: 'done' }] })
      }
    )
    await mount()
    expect(button(/Update…/)).toBeFalsy()
    expect(detailText()).toContain('Update Mousse on Studio to use it from here.')
  })

  it('says to update this computer when the device runs the newer Mousse', async () => {
    daemon({ devices: [device({ node: 'n1', state: 'offline', online: false, needsUpdate: { who: 'here', since: 1 } })] })
    await mount()
    expect(rowText('n1')).toContain('Needs update')
    expect(detailText()).toContain('Update Mousse here to use Studio.')
    expect(detailText()).not.toContain('Update Mousse on Studio')
  })

  it('lists routes in the cost order and adds Direct QUIC, which the helper allows only with a relay', async () => {
    const d = daemon({
      devices: [
        device({
          node: 'n1',
          route: 'relay',
          online: true,
          addresses: ['wss://studio.example.com/mousse-net/1', 'tcp://100.101.7.9:47100', 'quic://direct'],
          relay: { allowed: ['relay://relay.example.net:443'] }
        })
      ]
    })
    await mount()
    const kinds = [...host.querySelectorAll<HTMLElement>('[aria-label="Routes to Studio"] [data-route-state]')].map(lineText)
    const order = ['Same network', 'Tailscale', 'Direct QUIC', 'Tunnel', 'Relay']
    expect(order.map((kind) => kinds.findIndex((text) => text.startsWith(kind)))).toEqual(
      [...order.map((kind) => kinds.findIndex((text) => text.startsWith(kind)))].sort((a, b) => a - b)
    )
    // Direct QUIC is already added: Add address no longer offers it.
    await click(button('Add address'))
    expect(menuItem('Direct QUIC')).toBeUndefined()
    act(() => root.unmount())
    root = createRoot(host)
    const d2 = daemon({ devices: [device({ node: 'n1', route: 'relay', online: true, relay: { allowed: ['relay://relay.example.net:443'] } })] })
    await mount()
    // It has no address: picking it adds it.
    await click(button('Add address'))
    await click(menuItem('Direct QUIC'))
    expect(d2.called('netEngine.address.add')).toEqual([{ node: 'n1', address: 'quic' }])
    expect(d.called('netEngine.address.add')).toEqual([])
  })

  it('keeps an address the other computer refused out, with why under the add line and the form open', async () => {
    const refusal = 'Studio doesn’t allow Tailscale from this computer. To turn it on, open Settings → Devices on Studio, pick Desk, then Allow a way in.'
    let refuse!: (error: Error) => void
    daemon(
      { devices: [device({ node: 'n1', route: 'lan', online: true, routeAddress: 'tcp://192.168.1.20:47100', addresses: ['tcp://192.168.1.20:47100'] })] },
      { 'netEngine.address.add': () => new Promise((_resolve, reject) => { refuse = reject }) }
    )
    await mount()
    await click(button('Add address'))
    await click(menuItem('Tailscale'))
    const input = document.querySelector<HTMLInputElement>('input[aria-label="Tailscale address"]')!
    await type(input, '100.101.7.9')
    await click(button('Add'))
    // The address is tried before it is kept, which takes a moment.
    expect(button('Checking…')?.disabled).toBe(true)
    await act(async () => refuse(new Error(refusal)))
    await flush()
    const adding = document.querySelector('form[aria-label="Add address"]')!.parentElement!
    expect(adding.querySelector('[role="alert"]')?.textContent).toBe(refusal)
    expect(document.querySelector<HTMLInputElement>('input[aria-label="Tailscale address"]')?.value).toBe('100.101.7.9')
    expect(button('Add')?.disabled).toBe(false)
    expect(document.querySelector('[aria-label="Routes to Studio"]')?.textContent).not.toContain('100.101.7.9 ·')
    expect(document.querySelectorAll('[aria-label="Routes to Studio"] [data-route-state]')).toHaveLength(1)
    // Typing again clears it.
    await type(input, '100.101.7.10')
    expect(adding.querySelector('[role="alert"]')).toBeNull()
  })

  it('shows its routes, the one in use first, adds a Tailscale fallback that the add allows, and removes a route', async () => {
    const d = daemon({
      features: ['grant-revoke-local'],
      devices: [
        device({
          node: 'n1',
          route: 'lan',
          online: true,
          routeAddress: 'tcp://192.168.1.20:47100',
          addresses: ['tcp://192.168.1.20:47100', 'wss://studio.example.com/mousse-net/1']
        })
      ]
    })
    await mount()
    const routes = () =>
      [...host.querySelectorAll<HTMLElement>('[aria-label="Routes to Studio"] [data-route-state]')].map(lineText)
    expect(routes()[0]).toBe('Same network · 192.168.1.20:47100 · In use')
    // A route standing by says no state: its line is dimmed instead.
    expect(routes()).toContain('Tunnel · studio.example.com')
    expect(host.querySelector('[data-route-key="wss://studio.example.com/mousse-net/1"]')?.classList.contains('is-live')).toBe(false)

    await click(button('Add address'))
    await click(menuItem('Tailscale'))
    await type(document.querySelector<HTMLInputElement>('input[aria-label="Tailscale address"]')!, '100.101.7.9')
    expect(button('Add')!.title).toBe('Adding it allows it. It is tried first, and kept only if Studio answers on it.')
    await click(button('Add'))
    // The port comes from the address it already has; the owner's add is the route's approval.
    expect(d.called('netEngine.address.add')).toEqual([{ node: 'n1', address: '100.101.7.9:47100' }])

    await click(button('Actions for Tunnel studio.example.com'))
    await click(button('Remove route'))
    expect(d.called('netEngine.route.remove')).toEqual([{ node: 'n1', destination: 'wss://studio.example.com/mousse-net/1' }])

    await menuItems('Studio')
    await click(button('Stop using Studio…'))
    await click(button('Remove'))
    expect(d.called('netEngine.remove')).toEqual([{ node: 'n1', direction: 'out' }])
  })

  it('lists only a phone’s own routes, never this computer’s tunnels, Cloudflare Tunnel or relays, and no way to remove them', async () => {
    const tunnel = 'wss://phone-tunnel.example/mousse-net/1'
    const phone = device({ node: 'n1', name: 'Phone', deviceKind: 'phone', direction: 'in', online: false, state: 'offline' })
    const hostWide: Partial<NetEngineStatus> = {
      reach: { lan: true, tailnet: false, public: [], tunnels: [tunnel] },
      cloudflare: { state: 'connected', hostname: 'mousse-pc.example.com' },
      relays: {
        available: true,
        list: [{ id: 'aa11', endpoint: 'relay.example.net:443', state: 'registered', callers: 3, callersMax: 256 }]
      }
    }
    const d = daemon({ devices: [phone], ...hostWide })
    await mount()
    const routes = () => host.querySelector('[aria-label="Routes used by Phone"]')
    const leaked = /phone-tunnel\.example|mousse-pc\.example\.com|relay\.example\.net/

    await d.change({ devices: [{ ...phone, state: 'connected', route: 'lan', dialledThere: true }], ...hostWide })
    expect(routes()?.querySelector('[data-route-state="in use"]')?.textContent).toContain('In use')
    expect(routes()?.textContent).not.toMatch(leaked)
    expect(routes()?.querySelector('[data-route-key^="host-"]')).toBeNull()
    // Its own routes are not this computer's: nothing in the panel can stop the tunnel or remove a relay.
    const actions = [...(routes()?.querySelectorAll<HTMLButtonElement>('button[aria-label^="Actions for"]') ?? [])]
    expect(actions.map((b) => b.getAttribute('aria-label'))).toEqual([])
    expect(routes()?.textContent).not.toContain('Add address')
    expect(d.called('netEngine.cloudflare.stop')).toEqual([])
    expect(d.called('netEngine.routes.removeTunnel')).toEqual([])
    expect(d.called('netEngine.relay.remove')).toEqual([])
  })

  it('lists the ways a phone or a computer only let in may reach this computer, adds and stops one, never leaving none', async () => {
    // Inputs: a phone (no SSH) and a computer only let in (with SSH); a way allowed, not allowed and in use; Direct
    // QUIC with Relay off and on; Relay stopped with Direct QUIC on; the last way; this computer's own address for a way.
    const phone = device({
      node: 'n1',
      name: 'Phone',
      deviceKind: 'phone',
      direction: 'in',
      route: 'lan',
      dialledThere: true,
      inbound: { ways: ['lan', 'tunnel'], route: 'lan' }
    })
    const desk = device({ node: 'n2', name: 'Desk', direction: 'in', inbound: { ways: ['quic', 'relay'] } })
    const d = daemon({
      devices: [phone, desk],
      reach: { lan: true, tailnet: false, public: [], tunnels: ['wss://pc-tunnel.example/mousse-net/1'] },
      cloudflare: { state: 'connected', hostname: 'mousse-pc.example.com' }
    })
    await mount()
    const ways = (name: string) => host.querySelector<HTMLElement>(`[aria-label="Ways ${name} may reach this computer"]`)
    const allowed = (name: string) => [...(ways(name)?.querySelectorAll<HTMLElement>('[data-way]') ?? [])].map(lineText)
    // A press outside closes any menu still open, as a pointer would.
    const away = () => act(async () => void document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })))
    const offered = async (name: string) => {
      await away()
      await click([...(ways(name)?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find((b) => b.textContent?.trim() === 'Allow a way in'))
      return [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].map((item) => [
        item.querySelector('.row-menu-item-label')?.textContent ?? item.textContent,
        item.getAttribute('aria-disabled') === 'true' || item.disabled
      ])
    }
    const stop = async (name: string, kind: string) => {
      await away()
      await click(ways(name)?.querySelector<HTMLButtonElement>(`button[aria-label="Actions for ${kind}"]`) ?? undefined)
      return [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
        (item) => item.getAttribute('aria-label') === `Stop letting ${name} reach this computer over ${kind}`
      )
    }

    await choose('Phone')
    // Only the allowed ways are listed, with this computer's own side of each: its tunnel for Tunnel.
    expect(allowed('Phone')).toEqual(['Same network · In use', 'Tunnel · pc-tunnel.example'])
    // Direct QUIC starts through a relay connection: not while Relay is off. No SSH for a phone.
    expect(await offered('Phone')).toEqual([
      ['Tailscale', false],
      ['Internet', false],
      ['Direct QUIC', true],
      ['Relay', false]
    ])
    expect(menuItem('Direct QUIC')?.textContent).toContain('Needs Relay first')
    // Nothing is set up here for Tailscale: allowing it says so first.
    expect(menuItem('Tailscale')?.textContent).toContain('Not set up here yet')
    // Stopping the tunnel for this phone only: this computer's tunnel stays as it is.
    await click(await stop('Phone', 'Tunnel'))
    expect(d.called('netEngine.grant.setWays')).toEqual([{ node: 'n1', ways: ['lan'] }])
    expect(d.called('netEngine.cloudflare.stop')).toEqual([])
    expect(d.called('netEngine.routes.removeTunnel')).toEqual([])
    await d.change({ devices: [{ ...phone, inbound: { ways: ['lan'], route: 'lan' } }, desk] })
    // Its last way stays.
    const last = await stop('Phone', 'Same network')
    expect(last?.getAttribute('aria-disabled')).toBe('true')
    expect(last?.textContent).toContain('At least one way stays on')
    await click(last)
    expect(d.called('netEngine.grant.setWays')).toHaveLength(1)
    await offered('Phone')
    await click(menuItem('Relay'))
    expect(d.called('netEngine.grant.setWays').at(-1)).toEqual({ node: 'n1', ways: ['lan', 'relay'] })

    // A computer only let in has its ways too, SSH among the ones it may be allowed.
    await choose('Desk')
    expect(allowed('Desk')).toEqual(['Direct QUIC · Through a relay', 'Relay'])
    expect((await offered('Desk')).map(([kind]) => kind)).toContain('SSH')
    await click(menuItem('Same network'))
    expect(d.called('netEngine.grant.setWays').at(-1)).toEqual({ node: 'n2', ways: ['lan', 'quic', 'relay'] })
    // Stopping Relay would take Direct QUIC with it and leave none.
    expect((await stop('Desk', 'Relay'))?.getAttribute('aria-disabled')).toBe('true')
    await d.change({ devices: [phone, { ...desk, inbound: { ways: ['lan', 'quic', 'relay'] } }] })
    const relay = await stop('Desk', 'Relay')
    expect(relay?.textContent).toContain('Direct QUIC stops too')
    await click(relay)
    expect(d.called('netEngine.grant.setWays').at(-1)).toEqual({ node: 'n2', ways: ['lan'] })
  })

  it('lists the same network on a computer used one way, and the ticket hints approved at Connect as fallbacks', async () => {
    daemon({
      devices: [
        device({
          node: 'n1',
          direction: 'out',
          route: 'tailnet',
          routeAddress: 'tcp://100.101.7.9:47100',
          approvedAddresses: ['tcp://100.101.7.9:47100', 'wss://studio.example.com/mousse-net/1']
        })
      ]
    })
    await mount()
    const routes = [...host.querySelectorAll<HTMLElement>('[aria-label="Routes to Studio"] [data-route-state]')].map(lineText)
    expect(routes.find((row) => row.includes('In use')))
      .toBe('Tailscale · 100.101.7.9:47100 · In use')
    expect(routes).toContain('Same network · Looked for automatically · Not confirmed')
    expect(routes).toContain('Tunnel · studio.example.com')
    // The route the pairing completed over is the owner's: removable like any added route.
    expect(button('Actions for Tunnel studio.example.com')).toBeDefined()
  })

  it('lists the same network ahead of SSH on a computer added over SSH', async () => {
    daemon({ devices: [device({ node: 'n1', direction: 'out', route: 'ssh', source: 'ssh', ssh: 'me@box.example' })] })
    await mount()
    const routes = [...host.querySelectorAll<HTMLElement>('[aria-label="Routes to Studio"] [data-route-state]')].map(lineText)
    expect(routes.find((row) => row.includes('In use')))
      .toBe('SSH · me@box.example · In use')
    expect(routes).toContain('Same network · Looked for automatically · Not confirmed')
  })

  it('lists the same network once when it has a same-network address', async () => {
    daemon({
      devices: [
        device({
          node: 'n1',
          direction: 'out',
          route: 'lan',
          routeAddress: 'tcp://192.168.1.20:47100',
          approvedAddresses: ['tcp://192.168.1.20:47100']
        })
      ]
    })
    await mount()
    const routes = [...host.querySelectorAll<HTMLElement>('[aria-label="Routes to Studio"] [data-route-state]')].map(lineText)
    expect(routes.filter((route) => route.startsWith('Same network'))).toEqual(['Same network · 192.168.1.20:47100 · In use'])
  })

  it('says once that profiles in this account can read each other, with the reason as its tooltip', async () => {
    const d = daemon()
    await mount()
    expect(host.textContent).not.toContain(SHARED_ACCOUNT_LINE)
    await d.change({ sharedAccount: true })
    const notice = [...host.querySelectorAll<HTMLElement>('[title]')].find((item) => item.textContent === SHARED_ACCOUNT_LINE)
    expect(notice?.title).toMatch(/separate accounts/)
  })
})

/** The short device id of the computer a link names, as the daemon reads it from the ticket. */
const DEVICE = '0a1b2c3d4e5f6071'
/** Networking that pairs from a pasted in-person link once its host's id is confirmed. */
/** Use another computer, on its Link tab. */
const useDialog = async (status: NetEngineStatus, camera: () => Promise<MediaStream | undefined> = async () => undefined) => {
  const onClose = vi.fn()
  await mount(createElement(UseComputerDialog, { status, onClose, camera }))
  return onClose
}
/** The step after this computer's scanner read a link from the other screen. */
const scanned = async (status: NetEngineStatus, ticket = 'mousse://pair?n=Studio#AAAAAAAAAAAAAAAAAAAAAAAA') => {
  await mount(createElement(CheckStep, { status, ticket, host: 'Studio', arrival: 'scan', onJoined: () => undefined }))
}
const pasteLink = async (link = 'mousse://pair?n=Studio#AAAAAAAAAAAAAAAAAAAAAAAA') => {
  await type(document.querySelector<HTMLInputElement>('input[aria-label="Pairing link"]')!, link)
  await click(button('Continue'))
}
/** The tabs along the top of a pairing dialog, by name. */
const tabs = () => [...document.querySelectorAll<HTMLElement>('.engine-dialog > .settings-seg [role="radio"]')].map((tab) => tab.textContent)
/** The "Also let <name> use this computer" switch. */
const ALSO_LET = (name: string) =>
  [...document.querySelectorAll<HTMLElement>('[role="switch"]')].find(
    (item) => document.getElementById(item.getAttribute('aria-labelledby') ?? '')?.textContent === `Also let ${name} use this computer`
  )
/** Let a device in's way row: "Connects over <way>" and Pick another way, which opens the list of ways. */
const wayRow = () => document.querySelector<HTMLElement>('.engine-pair-row')
const pickAnotherWay = () => click(button('Pick another way'))
/** Let a device in, with a Same Wi-Fi link made: every link names its way. */
const openSameWifiLink = async () => {
  await click(button(/Let a device in/))
  await click(radio('Same Wi-Fi'))
  await click(button('Make link'))
}
/** Use another computer: More options, then one of the ways it opens (Scan QR code, SSH). */
const openMore = async (name: string) => {
  await click(button('More options'))
  await click(button(name))
}

describe('Let a device in', () => {
  const ways = {
    ways: [
      { way: 'tunnel', state: 'unavailable', reason: 'not_configured', routes: [] },
      { way: 'tailnet', state: 'off', reason: 'disabled', routes: [] },
      { way: 'lan', state: 'ready', routes: ['tcp://192.168.1.20:47100'] }
    ]
  }

  it('offers Turn on for a way whose switch is off while the helper still listens on it, and only then', async () => {
    // As a real helper answered with Tailscale's switch saved off: restart_required, cleared by turning it on.
    const restart = { ways: [{ way: 'lan', state: 'ready', routes: ['tcp://192.168.1.20:47100'] }, { way: 'tailnet', state: 'unavailable', reason: 'restart_required', routes: [] }] }
    for (const tailnet of [false, true]) {
      const d = daemon(
        { features: ['route-readiness'], reach: { lan: true, tailnet, public: [], tunnels: [] } as unknown as NetEngineStatus['reach'] },
        { 'netEngine.routes.available': () => restart, 'netEngine.routes.config': () => ({}) }
      )
      await mount()
      await click(button(/Let a device in/))
      expect(document.body.textContent).toContain('Needs networking restarted')
      if (tailnet) expect(button('Turn on')).toBeFalsy()
      else {
        await click(button('Turn on'))
        expect(d.called('netEngine.routes.config')).toEqual([{ tailnet: true }])
      }
      act(() => root.unmount())
      document.body.innerHTML = ''
      host = document.createElement('div')
      document.body.append(host)
      root = createRoot(host)
    }
  })

  it('makes a Same Wi-Fi link after it is chosen, with Pick another way and nothing else around it', async () => {
    const d = daemon({ features: ['route-readiness'], sendLink: true }, { 'netEngine.routes.available': () => ways })
    await mount()
    await click(button(/Let a device in/))
    expect(document.querySelector('[role="dialog"] h3')?.textContent).toBe('Let a device in')
    expect(tabs()).toEqual(['Link', 'Pair with IP'])
    await click(radio('Same Wi-Fi'))
    await click(button('Make link'))
    expect(d.called('netEngine.invite')).toEqual([{ way: 'lan' }])
    // The link to copy, its QR code only on request.
    expect(document.querySelector<HTMLInputElement>('input[aria-label="Link"]')?.value).toContain('mousse://pair')
    expect(button('Copy link')).toBeTruthy()
    expect(document.querySelector('[aria-label="Pairing QR code"]')).toBeNull()
    expect(button('Show QR')).toBeTruthy()
    expect(document.querySelector('[role="timer"]')?.textContent).toMatch(/^Used once · expires in [45]:\d\d$/)
    expect(wayRow()?.textContent).toContain('Connects over Same Wi-Fi')
    expect(button('Pick another way')).toBeTruthy()
    expect(document.body.textContent).not.toContain('Can you SSH into this computer?')
    expect(document.querySelector('[role="dialog"] [aria-label="Back"]')).toBeNull()
  })

  it('lists every way with readiness in plain words, turns one on, and goes back to the code', async () => {
    let tailnet = ways.ways[1]
    const d = daemon(
      { features: ['route-readiness'] },
      {
        'netEngine.routes.available': () => ({ ways: [ways.ways[0], tailnet, ways.ways[2]] }),
        'netEngine.routes.config': () => {
          tailnet = { way: 'tailnet', state: 'ready', reason: '', routes: ['tcp://100.84.12.7:47100'] }
          return {}
        }
      }
    )
    await mount()
    await click(button(/Let a device in/))
    expect(document.body.textContent).toContain('How will it connect?')
    const choice = (label: string) =>
      [...document.querySelectorAll<HTMLElement>('[role="radio"]')].find((row) => row.textContent?.startsWith(label))
    // Nearest first, with readiness shown for each way.
    expect([...document.querySelectorAll<HTMLElement>('[role="radio"] .engine-choice-label')].map((item) => item.textContent)).toEqual([
      'Same Wi-Fi',
      'Tailscale',
      'Cloudflare Tunnel'
    ])
    expect(choice('Same Wi-Fi')!.getAttribute('aria-checked')).toBe('false')
    // Its name, and under it the success dot before its status.
    const ready = choice('Same Wi-Fi')!.querySelector('.engine-choice-hint')!
    expect(ready.textContent).toBe('Ready')
    expect(ready.firstElementChild?.classList.contains('engine-ready-dot')).toBe(true)
    expect(choice('Tailscale')!.querySelector('.engine-ready-dot')).toBeNull()
    expect(choice('Tailscale')!.textContent).toContain('Off')
    expect(choice('Tailscale')!.getAttribute('aria-disabled')).toBe('true')
    expect(choice('Cloudflare')!.textContent).toContain('Not set up')
    expect(button('Set up')).toBeTruthy()
    await click(button('Turn on'))
    expect(d.called('netEngine.routes.config')).toEqual([{ tailnet: true }])

    expect(choice('Tailscale')?.getAttribute('aria-checked')).toBe('true')
    await click(button('Make link'))
    expect(d.called('netEngine.invite')).toEqual([{ way: 'tailnet' }])
    expect(wayRow()?.textContent).toContain('Connects over Tailscale')

    // Back from the list returns to the link too.
    await pickAnotherWay()
    await click(button('Back'))
    expect(document.querySelector('input[aria-label="Link"]')).toBeTruthy()
    expect(d.called('netEngine.invite')).toHaveLength(1)
  })

  it('opens on the list of ways when none is ready, making no code', async () => {
    const none = { ways: ways.ways.filter((item) => item.state !== 'ready') }
    const d = daemon({ features: ['route-readiness'] }, { 'netEngine.routes.available': () => none })
    await mount()
    await click(button(/Let a device in/))
    expect(document.body.textContent).toContain('How will it connect?')
    expect(button('Make link')!.disabled).toBe(true)
    expect(document.querySelector('[role="dialog"] [aria-label="Back"]')).toBeNull()
    expect(d.called('netEngine.invite')).toEqual([])
  })

  it('makes a Tailscale link from the first selection, with no Same Wi-Fi invitation', async () => {
    const both = { ways: [ways.ways[2], { way: 'tailnet', state: 'ready', routes: ['tcp://100.84.12.7:47100'] }] }
    const d = daemon({ features: ['route-readiness'] }, { 'netEngine.routes.available': () => both })
    await mount()
    await click(button(/Let a device in/))
    expect(d.called('netEngine.invite')).toEqual([])
    expect(button('Make link')?.disabled).toBe(true)
    await click(radio('Tailscale'))
    expect(radio('Tailscale')?.getAttribute('aria-checked')).toBe('true')
    await click(button('Make link'))
    expect(d.called('netEngine.invite')).toEqual([{ way: 'tailnet' }])
    expect(document.querySelector<HTMLInputElement>('input[aria-label="Link"]')?.value).toContain('mousse://pair')
    expect(wayRow()?.textContent).toContain('Connects over Tailscale')
  })

  it('waits for networking to start, then asks how the device will connect', async () => {
    // A starting helper has not said what it offers yet.
    const d = daemon({ helper: { state: 'starting' } }, { 'netEngine.routes.available': () => ways })
    await mount()
    await click(button(/Let a device in/))
    expect(d.called('netEngine.invite')).toEqual([])
    await d.change({ helper: { state: 'running' }, features: ['route-readiness'] })
    expect(radio('Same Wi-Fi')).toBeTruthy()
    expect(button('Make link')?.disabled).toBe(true)
    expect(d.called('netEngine.invite')).toEqual([])
  })

  it('asks Allow with Work on threads picked, sends the level with Allow, and says it can use this computer', async () => {
    const d = daemon({ sendLink: true })
    await mount()
    await openSameWifiLink()
    expect(button('Pick another way')).toBeTruthy()
    await d.change({ approvals: [{ request: 'r1', invitation: 'inv1', name: 'Laptop (Work)', device: 'ffee0011' }] })
    expect(document.body.textContent).toContain('Let Laptop (Work) use this computer?')
    // Only the question: no tabs to share it another way, and no id nothing else shows.
    expect(tabs()).toEqual([])
    expect(document.body.textContent).not.toContain('ffee0011')
    const picked = document.querySelector<HTMLElement>('[role="radiogroup"][aria-label="Access"] [aria-checked="true"]')
    expect(picked?.querySelector('.engine-choice-label')?.textContent).toBe('Work on threads')
    expect(picked?.querySelector('.engine-choice-hint')?.textContent).toBe('Works on threads · no shell')
    expect(button('Allow')!.classList.contains('ui-btn-primary')).toBe(true)
    expect(button('Not now')!.classList.contains('ui-btn-primary')).toBe(false)
    await click(radio('Full control'))
    await click(button('Allow'))
    expect(d.called('netEngine.approve')).toEqual([{ request: 'r1', yes: true, access: accessPreset('full').fields }])

    await d.change({ approvals: [], devices: [device({ node: 'n3', name: 'Laptop (Work)', direction: 'in', state: 'offline', online: false })] })
    expect(document.body.textContent).toContain('Laptop (Work) can use this computer.')
  })

  it('opens the single switches under Customize, and Not now refuses with no level', async () => {
    const d = daemon()
    await mount()
    await openSameWifiLink()
    await d.change({ approvals: [{ request: 'r1', invitation: 'inv1', name: 'Laptop', device: 'ffee0011' }] })
    await click(button('Customize'))
    await click(document.querySelector<HTMLElement>('[role="switch"][aria-label="Terminals"]') ?? undefined)
    expect(document.querySelector('[role="radiogroup"][aria-label="Access"] [aria-checked="true"]')).toBeNull()
    await click(button('Not now'))
    expect(d.called('netEngine.approve')).toEqual([{ request: 'r1', yes: false }])
  })

  it('sets the bot level under Customize: down from Full control to Use, and back to Full control by hand', async () => {
    const d = daemon()
    await mount()
    await openSameWifiLink()
    await d.change({ approvals: [{ request: 'r1', invitation: 'inv1', name: 'Laptop', device: 'ffee0011' }] })
    const picked = () => document.querySelector('[role="radiogroup"][aria-label="Access"] [aria-checked="true"] .engine-choice-label')?.textContent
    const bots = (label: string) =>
      [...document.querySelectorAll<HTMLElement>('[role="group"][aria-label="Customize"] [role="radiogroup"][aria-label="Bots"] [role="radio"]')].find((item) => item.textContent === label)
    await click(radio('Full control'))
    await click(button('Customize'))
    expect(bots('Full')?.getAttribute('aria-checked')).toBe('true')
    await click(bots('Use'))
    expect(picked()).toBeUndefined()
    // Every other switch at Full control and the bot level at Full again: Full control is picked.
    await click(bots('Full'))
    expect(picked()).toBe('Full control')
    await click(bots('Use'))
    await click(button('Allow'))
    expect(d.called('netEngine.approve')).toEqual([{ request: 'r1', yes: true, access: { ...accessPreset('full').fields, bots: 'use' } }])
  })

  it('matches Full control from Work on threads by turning every switch on and the bot level to Full', async () => {
    const d = daemon()
    await mount()
    await openSameWifiLink()
    await d.change({ approvals: [{ request: 'r1', invitation: 'inv1', name: 'Laptop', device: 'ffee0011' }] })
    await click(button('Customize'))
    for (const name of ['Terminals', 'Editor connections', 'Full access mode', 'Agents change all threads'])
      await click(document.querySelector<HTMLElement>(`[role="switch"][aria-label="${name}"]`) ?? undefined)
    const label = () => document.querySelector('[role="radiogroup"][aria-label="Access"] [aria-checked="true"] .engine-choice-label')?.textContent
    expect(label()).toBeUndefined()
    await click([...document.querySelectorAll<HTMLElement>('[role="radiogroup"][aria-label="Bots"] [role="radio"]')].find((item) => item.textContent === 'Full'))
    expect(label()).toBe('Full control')
  })

  it('keeps the invitation open when the dialog closes before anyone joined', async () => {
    const d = daemon()
    await mount()
    await openSameWifiLink()
    await click(button('Close'))
    expect(d.called('netEngine.invite.cancel')).toEqual([])
  })
})

describe('Use another computer', () => {
  const lanHint = { route: 'tcp://192.168.1.20:47100', way: 'lan', eligibility: 'automatic', local: 'interface_present' }
  const checked = (probe: unknown, hints: unknown[] = [lanHint]) => ({
    'netEngine.join.preview': () => ({ kind: 1, name: 'Studio', destinations: [], shareable: [] }),
    'netEngine.join.check': () => ({ kind: 1, name: 'Studio', hints }),
    'netEngine.join.probe': () => probe
  })

  it('opens on the link, with Scan QR code and Pair with SSH under More options, and joins one way unless "Also let" is on', async () => {
    const d = daemon({ features: ['route-readiness'], reach: { lan: true, tailnet: false, public: [], tunnels: [] } })
    const onClose = vi.fn()
    await mount(createElement(UseComputerDialog, { status: d.state.status, onClose }))
    expect(tabs()).toEqual(['Link', 'Pair with IP'])
    await click(button('More options'))
    expect([...document.querySelectorAll('.engine-more .settings-btn')].map((item) => item.textContent)).toEqual(['Scan QR code', 'Pair with SSH'])
    // The link field under its label, and Continue at the bottom with what to do on the other computer.
    expect(document.querySelector('.engine-field-label')?.textContent).toBe('Link')
    expect(document.querySelector<HTMLInputElement>('input[aria-label="Pairing link"]')?.placeholder).toBe('Paste its link')
    expect(document.querySelector('.engine-pair-foot')?.textContent).toContain('On the other computer, choose Let a device in.')
    expect(button('Continue')!.classList.contains('ui-btn-primary')).toBe(true)
    expect(button('Continue')!.disabled).toBe(true)
    const link = 'mousse://pair?n=Studio%20Mac#AAAAAAAAAAAAAAAAAAAAAAAA'
    await pasteLink(link)
    expect(document.body.textContent).toContain('Studio Mac (from the link) · 0a1b 2c3d 4e5f 6071 — same as on the other screen?')
    expect(ALSO_LET('Studio Mac')!.getAttribute('aria-checked')).toBe('false')
    expect(d.called('netEngine.join')).toEqual([])
    // Back returns to the link to paste again.
    await click(button('Back'))
    expect(document.querySelector('input[aria-label="Pairing link"]')).toBeTruthy()
    await pasteLink(link)
    await click(button('Connect'))
    expect(d.called('netEngine.join')).toEqual([{ ticket: link, back: false, arrival: 'link', confirmed: DEVICE }])
    expect(onClose).toHaveBeenCalled()
  })

  it('says text that is not a Mousse link isn’t one', async () => {
    const d = daemon()
    await useDialog(d.state.status)
    await pasteLink('hello')
    expect(document.querySelector('[role="alert"]')?.textContent).toBe('This isn’t a link from Mousse.')
    expect(d.called('netEngine.join.preview')).toEqual([])
  })

  it('says it can be reached only when the check from here answered, and which way it connects', async () => {
    const d = daemon({ features: ['route-readiness', 'join-probe'] }, checked({ reachable: true, route: 'tcp://192.168.1.20:47100' }))
    await scanned(d.state.status)
    expect(d.called('netEngine.join.check')).toHaveLength(1)
    expect(d.called('netEngine.join.probe')).toHaveLength(1)
    expect(document.body.textContent).toContain('Connects over Same Wi-Fi')
    expect(document.body.textContent).toContain('Studio can be reached from this computer')
    // A tick before it; the address it answered on in the tooltip of "Connects over".
    const reached = [...document.querySelectorAll<HTMLElement>('.engine-check-line')].find((line) =>
      line.textContent?.includes('can be reached')
    )!
    expect(reached.firstElementChild?.classList.contains('engine-check-icon')).toBe(true)
    expect(reached.firstElementChild?.classList.contains('ok')).toBe(true)
    expect(reached.getAttribute('title')).toBeNull()
    const over = [...document.querySelectorAll<HTMLElement>('p')].find((line) => line.textContent === 'Connects over Same Wi-Fi')
    expect(over?.getAttribute('title')).toBe('tcp://192.168.1.20:47100')
    expect(button('Connect')!.disabled).toBe(false)
    expect(button('Connect')!.classList.contains('ui-btn-primary')).toBe(true)
    // A scan joins as the scan it is.
    await click(button('Connect'))
    expect(d.called('netEngine.join')).toEqual([{ ticket: 'mousse://pair?n=Studio#AAAAAAAAAAAAAAAAAAAAAAAA', back: false }])
  })

  it('says a neutral line when the check couldn’t tell', async () => {
    const d = daemon({ features: ['route-readiness', 'join-probe'] }, checked({ reachable: null, reason: 'timeout' }))
    await scanned(d.state.status)
    expect(document.body.textContent).not.toContain('can be reached')
    expect(document.body.textContent).toContain('Couldn’t check from here. Connect still tries.')
    expect(button('Connect')!.disabled).toBe(false)
  })

  it('says why it can’t work and what to do, with Check again, before anything is sent', async () => {
    const d = daemon({ features: ['route-readiness', 'join-probe'] }, checked({ reachable: false, reason: 'refused' }))
    await scanned(d.state.status)
    expect(document.querySelector('[role="alert"]')?.textContent).toBe('Studio didn’t answer over Same Wi-Fi.')
    // A warning icon before the failure.
    expect(document.querySelector('[role="alert"] > .engine-check-icon.warn')).toBeTruthy()
    expect(document.body.textContent).toContain('Check both are on the same Wi-Fi and Mousse is open on Studio.')
    expect(button('Connect')!.disabled).toBe(true)
    await click(button('Check again'))
    expect(d.called('netEngine.join.check')).toHaveLength(2)
    expect(d.called('netEngine.join')).toEqual([])
  })

  it('doesn’t try a link this computer has no way to use', async () => {
    const tailnetOnly = { route: 'tcp://100.101.7.2:47100', way: 'tailnet', eligibility: 'skip', local: 'no_matching_interface' }
    const d = daemon({ features: ['route-readiness', 'join-probe'] }, checked({ reachable: true, route: 'x' }, [tailnetOnly]))
    await scanned(d.state.status)
    expect(document.querySelector('[role="alert"]')?.textContent).toBe('This computer isn’t on Tailscale.')
    expect(d.called('netEngine.join.probe')).toEqual([])
    expect(button('Connect')!.disabled).toBe(true)
  })

  it('reads camera frames as often as the daemon says (the engine limit scanIntervalMs)', async () => {
    const d = daemon({ scanIntervalMs: 75 })
    const every = vi.spyOn(globalThis, 'setInterval')
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    const stream = { getTracks: () => [] } as unknown as MediaStream
    try {
      await useDialog(d.state.status, async () => stream)
      await openMore('Scan QR code')
      await act(async () => undefined)
      expect(every.mock.calls.map(([, ms]) => ms)).toContain(75)
    } finally {
      vi.restoreAllMocks()
    }
  })

  it('joins a QR code read by the mounted scanner as a scan, checked as a scan', async () => {
    const d = daemon(
      { features: ['route-readiness', 'join-probe'], scanIntervalMs: 10 },
      checked({ reachable: true, route: 'tcp://192.168.1.20:47100' })
    )
    const link = 'mousse://pair?n=Studio#AAAAAAAAAAAAAAAAAAAAAAAA'
    // A camera whose frames hold that code.
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
    vi.spyOn(HTMLMediaElement.prototype, 'readyState', 'get').mockReturnValue(4)
    vi.spyOn(HTMLVideoElement.prototype, 'videoWidth', 'get').mockReturnValue(4)
    vi.spyOn(HTMLVideoElement.prototype, 'videoHeight', 'get').mockReturnValue(4)
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage: () => undefined,
      getImageData: () => ({ data: new Uint8ClampedArray(64), width: 4, height: 4 })
    } as unknown as CanvasRenderingContext2D)
    const stream = { getTracks: () => [] } as unknown as MediaStream
    qr.text = link
    try {
      await useDialog(d.state.status, async () => stream)
      await openMore('Scan QR code')
      for (let i = 0; i < 50 && !d.called('netEngine.join.check').length; i++)
        await act(async () => new Promise((resolve) => setTimeout(resolve, 10)))
      await act(async () => new Promise((resolve) => setTimeout(resolve, 20)))
      expect(d.called('netEngine.join.check')).toEqual([{ ticket: link, arrival: 'scan' }])
      // A scan asks nothing to compare: it came from the other screen.
      expect(document.body.textContent).not.toContain('same as on the other screen')
      await click(button('Connect'))
      expect(d.called('netEngine.join')).toEqual([{ ticket: link, back: false }])
    } finally {
      qr.text = undefined
      vi.restoreAllMocks()
    }
  })

  it('without a camera, says to scan from the other computer instead', async () => {
    const d = daemon()
    await useDialog(d.state.status)
    await openMore('Scan QR code')
    expect(document.body.textContent).toContain('Scan from the other computer instead.')
    // The link is pasted on its own tab, not under the camera.
    expect(document.querySelector('input[aria-label="Pairing link"]')).toBeNull()
  })
})

describe('routes (1b §1.3, §1.5)', () => {
  const tailnet = (host: string) => ({ route: `tcp://${host}:47100`, label: `${host}:47100`, cls: 'tailnet' as const })

  it('lists the ticket destinations, says how it reaches this computer once "Also let" is ticked, and offers other ways unticked', async () => {
    const publicRoute = { route: 'tcp://203.0.113.7:7443', label: '203.0.113.7:7443', cls: 'public' as const }
    const d = daemon({ features: ['route-readiness'] }, {
      'netEngine.join.preview': () => ({
        kind: 1,
        device: DEVICE,
        destinations: [{ ...tailnet('100.101.7.2'), automatic: false }],
        sameWay: [tailnet('100.101.7.9')],
        shareable: [publicRoute]
      })
    })
    await useDialog(d.state.status)
    const link = 'mousse://pair?n=Studio#AAAAAAAAAAAAAAAAAAAAAAAA'
    await pasteLink(link)
    expect(document.body.textContent).toContain('100.101.7.2:47100 (Tailscale)')
    // One way: nothing of this computer's is shared.
    expect(document.body.textContent).not.toContain('reaches this computer')
    expect(document.body.textContent).not.toContain('Other ways to reach this computer')
    await click(ALSO_LET('Studio'))
    // Both ways: it reaches this computer the way this one reaches it, with no box to tick.
    expect(document.body.textContent).toContain('Studio reaches this computer the same way: Tailscale 100.101.7.9:47100')
    const box = [...document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find(
      (item) => item.closest('label')?.textContent === 'Internet 203.0.113.7:7443'
    )!
    expect(box.checked).toBe(false)

    await click(button('Connect'))
    expect(d.called('netEngine.join').at(-1)).toEqual({ ticket: link, back: true, arrival: 'link', confirmed: DEVICE })
  })

  it('sends a ticked route in the join', async () => {
    const d = daemon({ features: ['route-readiness'] }, {
      'netEngine.join.preview': () => ({ kind: 1, device: DEVICE, destinations: [], shareable: [tailnet('100.101.7.9')] }),
      'netEngine.join': () => {
        throw new Error('stop here')
      }
    })
    await useDialog(d.state.status)
    await pasteLink()
    await click(ALSO_LET('Studio'))
    await click(
      [...document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find(
        (item) => item.closest('label')?.textContent === 'Tailscale 100.101.7.9:47100'
      )
    )
    await click(button('Connect'))
    expect(d.called('netEngine.join').at(-1)).toMatchObject({ back: true, share: ['tcp://100.101.7.9:47100'] })
  })

  it('names the class a device is connected on, and offers its offered addresses with Use', async () => {
    const d = daemon({
      devices: [device({ node: 'n1', route: 'tailnet', offered: ['wss://x.example/mousse-net/1'] })]
    })
    await mount()
    expect(detailText()).toContain('Connected · via Tailscale')
    expect(host.textContent).toContain('Studio offered new ways to reach it')
    expect([...host.querySelectorAll<HTMLElement>('[title]')].some((item) => item.title.includes('x.example'))).toBe(true)
    await click(button('Use'))
    expect(d.called('netEngine.address.use')).toEqual([{ node: 'n1' }])
  })

  it('sets up Cloudflare Tunnel from its way in Let a device in, and makes a code for it only once it runs', async () => {
    const lan = { way: 'lan', state: 'ready', routes: ['tcp://192.168.1.20:47100'] }
    let tunnel: Record<string, unknown> = { way: 'tunnel', state: 'unavailable', reason: 'not_configured', routes: [] }
    const d = daemon(
      {
        features: ['route-readiness'],
        reach: { lan: true, tailnet: false, public: [], tunnels: [], wsPort: 47101 },
        sendLink: true,
        cloudflare: { state: 'off' }
      },
      { 'netEngine.routes.available': () => ({ ways: [lan, tunnel] }) }
    )
    await mount()
    await click(button(/Let a device in/))
    expect(d.called('netEngine.invite')).toEqual([])
    await click(radio('Cloudflare Tunnel')!.querySelector<HTMLButtonElement>('button')!)
    // The setup is a step of the dialog: the tunnel on the owner's own domain is picked.
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Cloudflare Tunnel')
    expect(radio('Set one up')!.getAttribute('aria-checked')).toBe('true')
    expect(button('Make link')).toBeUndefined()
    await click(button('Sign in to Cloudflare'))
    expect(d.called('netEngine.cloudflare.connect')).toEqual([{}])

    for (const state of ['preparing', 'sign_in', 'connecting'] as const) {
      await d.change({ cloudflare: { state } })
      expect(button('Make link')).toBeUndefined()
      if (state === 'sign_in') {
        // Closed mid-way, Reach this computer opens the same step again.
        await click(button('Close'))
        await click(button('Continue setup'))
        expect(radio('Set one up')).toBeTruthy()
        expect(button('Cancel')).toBeTruthy()
      }
    }
    expect(d.called('netEngine.invite')).toEqual([])
    expect(d.called('netEngine.invite.cancel')).toEqual([])

    // The tunnel is published: the helper reports the tunnel way ready.
    tunnel = { way: 'tunnel', state: 'ready', routes: ['wss://mousse.example.net/mousse-net/1'] }
    await d.change({ cloudflare: { state: 'connected', hostname: 'mousse.example.net' } })
    expect(document.body.textContent).toContain('mousse.example.net is running')
    await click(button('Make link'))
    expect(d.called('netEngine.invite').at(-1)).toEqual({ way: 'tunnel' })
    expect(wayRow()?.textContent).toContain('Connects over Cloudflare Tunnel')
    expect(document.querySelector('input[aria-label="Link"]')).toBeTruthy()
  })

  it('makes no code for a running tunnel the helper does not report ready, and says why', async () => {
    const d = daemon(
      {
        features: ['route-readiness'],
        reach: { lan: true, tailnet: false, public: [], tunnels: [], wsPort: 47101 },
        cloudflare: { state: 'connected', hostname: 'mousse.example.net' }
      },
      {
        'netEngine.routes.available': () => ({
          ways: [{ way: 'tunnel', state: 'unavailable', reason: 'origin_unavailable', routes: [] }]
        })
      }
    )
    await mount()
    await click(button(/Let a device in/))
    await click(radio('Cloudflare Tunnel')!.querySelector<HTMLButtonElement>('button')!)
    expect(document.body.textContent).toContain('mousse.example.net · Tunnel isn’t answering')
    expect(button('Make link')!.disabled).toBe(true)
    expect(d.called('netEngine.invite')).toEqual([])
  })

  it('takes the address of a tunnel the person runs in the dialog and makes a link over it', async () => {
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
    await click(button(/Let a device in/))
    await click(radio('Cloudflare Tunnel')!.querySelector<HTMLButtonElement>('button')!)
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
    expect(d.called('netEngine.invite')).toEqual([])

    // Once it does, Make link makes the link without saving the same address again.
    tunnel = { way: 'tunnel', state: 'ready', routes: ['wss://mousse.example.net:443/mousse-net/1'] }
    await click(button('Make link'))
    expect(d.called('netEngine.routes.config')).toHaveLength(1)
    expect(d.called('netEngine.cloudflare.connect')).toEqual([])
    expect(d.called('netEngine.invite').at(-1)).toEqual({ way: 'tunnel' })
    expect(document.querySelector('input[aria-label="Link"]')).toBeTruthy()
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

  it('copies the local tunnel origin before saving a URL and sends a pairing link over it after setup', async () => {
    const reach = { lan: false, tailnet: false, public: [], tunnels: [], wsPort: 47101 }
    const d = daemon({ reach, sendLink: true, features: ['route-readiness'] })
    const writeText = vi.fn(async () => undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    try {
      await mount()
      const moreWays = [...host.querySelectorAll('summary')].find((item) =>
        item.textContent?.includes('More ways')
      )
      await click(moreWays)
      await click(button('Copy local origin'))
      expect(writeText).toHaveBeenCalledWith('http://127.0.0.1:47101')
      expect(d.called('netEngine.routes.config')).toEqual([])
      expect(button('Send pairing link')).toBeUndefined()

      await d.change({ reach: { ...reach, tunnels: ['wss://x.example/mousse-net/1'] } })
      // The code-free link over the tunnel, at once: no code, no level picked before it.
      await click(button('Send pairing link'))
      expect(d.called('netEngine.invite')).toEqual([{ way: 'tunnel' }])
      expect(document.querySelector('input[aria-label="Link"]')).toBeTruthy()
    } finally {
      Reflect.deleteProperty(navigator, 'clipboard')
    }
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
      await act(async () => root.render(bothPages()))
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
      await act(async () => root.render(bothPages()))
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

  it.each([
    ['own', 'Connected · through your relay'],
    ['mousse', 'Connected · through the Mousse relay'],
    [undefined, 'Connected · through a relay']
  ] as const)('names a connection through a relay by whose it is (%s), never by its address', async (viaKind, line) => {
    daemon({
      devices: [device({ node: 'n1', route: 'relay', via: 'relay.example.net:443', ...(viaKind ? { viaKind } : {}) })]
    })
    await mount()
    expect(detailText()).toContain(line)
    expect(detailText()).not.toContain('relay.example.net')
  })

  const routeRows = (): string[] =>
    [...host.querySelectorAll<HTMLElement>('[aria-label="Routes to Studio"] [data-route-state]')].map(lineText)

  it('names how the connection in use carries its bytes, with its round trip, on its route and how it is connected', async () => {
    daemon({
      devices: [
        device({
          node: 'n1',
          route: 'relay',
          via: 'relay.example.net:443',
          viaDestination: DESTINATION,
          transport: 'relay',
          rttMs: 48,
          relay: { allowed: [DESTINATION] }
        })
      ]
    })
    await mount()
    expect(routeRows().find((row) => row.includes('In use')))
      .toMatch(/^Relay · Other relay · TCP\/WebSocket via relay · 48 ms · In use$/)
    expect(detailText()).toContain('through a relay · TCP/WebSocket via relay · 48 ms')
  })

  it('names a Direct QUIC path as QUIC', async () => {
    daemon({ devices: [device({ node: 'n1', route: 'quic', transport: 'quic', rttMs: 0.4 })] })
    await mount()
    expect(routeRows().find((row) => row.includes('In use')))
      .toMatch(/^Direct QUIC · QUIC · under 1 ms · In use$/)
  })

  const directNote = (): string | undefined =>
    host.querySelector<HTMLElement>('[aria-label="Routes to Studio"] [data-route-note="direct"]')?.textContent?.replace(/\s+/g, ' ').trim()

  it('says once for the device why a search where nothing came up did not leave the relay, and pins no route', async () => {
    daemon({
      devices: [
        device({
          node: 'n1',
          route: 'relay',
          via: 'relay.example.net:443',
          viaDestination: DESTINATION,
          transport: 'relay',
          relay: { allowed: [DESTINATION] },
          approvedAddresses: ['tcp://100.101.7.9:47100'],
          directMisses: [
            { kind: 'quic', why: 'no_answer', reason: 'no direct path: Deadline', at: 2 },
            { kind: 'direct', why: 'timeout', reason: 'timed out: TCP connect', at: 1 }
          ]
        })
      ]
    })
    await mount()
    const rows = routeRows()
    expect(rows.find((row) => row.includes('In use')))
      .toMatch(/^Relay · Other relay · TCP\/WebSocket via relay · In use$/)
    // A failed search is about no one route: none is called failed, and none available, as it was just tried.
    expect(rows).toContainEqual(expect.stringMatching(/^Same network · Looked for automatically · Not confirmed$/))
    expect(rows).toContainEqual(expect.stringMatching(/^Tailscale · 100\.101\.7\.9:47100 · Not confirmed$/))
    expect(directNote()).toMatch(/^Couldn't reach directly: no answer in time$/)
    expect(host.querySelector<HTMLElement>('[data-route-note="direct"] [title]')?.title).toBe('timed out: TCP connect')
    // The punch is about the one QUIC path.
    expect(rows).toContainEqual(
      expect.stringMatching(/^Direct QUIC · Couldn't reach directly: no UDP reply \(UDP may be blocked\) · Failed$/)
    )
    const tip = [...host.querySelectorAll<HTMLElement>('[aria-label="Routes to Studio"] [title]')].find((item) =>
      item.textContent?.startsWith("Couldn't reach directly: no UDP")
    )
    expect(tip?.title).toBe('no direct path: Deadline')
  })

  it('marks the exact same-network address in use, and a row of its own when it cannot tell which', async () => {
    daemon({
      devices: [
        device({
          node: 'n1',
          direction: 'out',
          route: 'lan',
          transport: 'tcp',
          routeAddress: 'tcp://192.168.1.21:47100',
          addresses: ['tcp://192.168.1.20:47100', 'tcp://192.168.1.21:47100']
        })
      ]
    })
    await mount()
    let rows = routeRows()
    expect(rows.find((row) => row.includes('In use')))
      .toMatch(/^Same network · 192\.168\.1\.21:47100 · TCP · In use$/)
    expect(rows).toContainEqual(expect.stringMatching(/^Same network · 192\.168\.1\.20:47100 · Not confirmed$/))
    act(() => root.unmount())
    root = createRoot(host)
    daemon({
      devices: [
        device({
          node: 'n1',
          direction: 'out',
          route: 'tailnet',
          transport: 'tcp',
          addresses: ['tcp://100.101.7.9:47100', 'tcp://100.101.7.10:47100']
        })
      ]
    })
    await mount()
    rows = routeRows()
    expect(rows.find((row) => row.includes('In use')))
      .toMatch(/^Tailscale · TCP · In use$/)
    expect(rows.filter((row) => row.includes('In use'))).toHaveLength(1)
  })

  it('keeps a disconnected route failed even with a cached LAN measurement', async () => {
    daemon({ devices: [device({
      node: 'n1', state: 'offline', online: false,
      routeChoice: { checks: [{ key: 'local', ms: 4 }] }
    })] })
    await mount()
    expect(document.querySelector('[data-route-key="local"]')?.getAttribute('data-route-state')).toBe('failed')
    expect(routeRows().join(' ')).not.toContain('4 ms')
  })

  it('shows live QUIC timing without offering a direct address dial for it', async () => {
    daemon({ devices: [device({
      node: 'n1', state: 'connected', online: true, route: 'quic', transport: 'quic', rttMs: 7,
      addresses: ['quic://direct'], routeChoice: { checks: [{ key: 'local', ms: 4 }] }
    })] })
    await mount()
    expect(routeRows().join(' ')).toContain('Direct QUIC · QUIC · 7 ms · Automatic only · In use')
    expect(document.querySelector('[data-route-key="quic"]')?.textContent).not.toContain('Use')
  })

  it('keeps the LAN preference in use when its active address has a named row', async () => {
    const address = 'tcp://192.168.1.20:47100'
    const d = daemon({ devices: [device({
      node: 'n1', state: 'connected', online: true, route: 'lan', routeAddress: address,
      addresses: [address], routeChoice: { preferred: 'local', checks: [{ key: 'local' }, { key: address }] }
    })] })
    await mount()
    expect(lineText(document.querySelector(`[data-route-key="${address}"]`)!)).toBe('Same network · 192.168.1.20:47100 · Chosen · In use')
    expect(document.body.textContent).not.toContain('Your route is unavailable')
    await click(button('Actions for Same network 192.168.1.20:47100'))
    await click(menuItem('Use this route'))
    expect(d.called('netEngine.route.choose')).toEqual([{ node: 'n1', key: address }])
  })

  it('keeps an in-use LAN route speed from rttMs instead of a probe and leaves an inbound LAN note alone', async () => {
    const d = daemon({
      devices: [
        device({
          node: 'n1',
          state: 'connected',
          online: true,
          route: 'lan',
          transport: 'tcp',
          rttMs: 9,
          routeChoice: { checks: [{ key: 'local', ms: 4 }] }
        })
      ]
    })
    await mount()
    expect(routeRows().find((row) => row.includes('In use'))).toMatch(/^Same network · Looked for automatically · TCP · 9 ms · In use$/)

    await d.change({
      devices: [
        device({
          node: 'n1',
          state: 'connecting',
          online: false,
          route: 'lan',
          transport: 'tcp',
          rttMs: 3,
          dialledThere: true,
          routeChoice: { checks: [{ key: 'local' }] }
        })
      ]
    })
    expect(routeRows().find((row) => row.includes('In use'))).toMatch(/^Same network · TCP · 3 ms · connected from Studio · In use$/)
    expect(document.querySelector('[data-route-key="local"]')?.textContent).toContain(
      "Studio connected to this computer, so it isn't checked from here"
    )
    expect(document.querySelector('[data-route-key="local"]')?.textContent).not.toContain('Checking…')
  })

  it('keeps an approved Mousse relay listed and selectable while a chosen LAN route is in use', async () => {
    const relay = `mousse-relay:${'22'.repeat(32)}`
    const d = daemon({ devices: [device({
      node: 'n1', state: 'connected', online: true, route: 'lan', routeAddress: 'tcp://192.168.1.2:50443',
      transport: 'tcp', rttMs: 2,
      relay: { allowed: [relay], kinds: { [relay]: 'mousse' } },
      routeChoice: { preferred: 'local', checks: [{ key: 'local', ms: 2 }, { key: relay, standby: true }] }
    })] })
    await mount()
    expect(lineText(document.querySelector('[data-route-key="local"]')!)).toMatch(/ · Chosen · In use$/)
    const relayRow = document.querySelector(`[data-route-key="${relay}"]`)
    expect(relayRow?.getAttribute('data-route-state')).toBe('available')
    expect(relayRow?.textContent).toContain('Mousse relay')
    await click(relayRow?.querySelector<HTMLButtonElement>('button[aria-label^="Actions for"]') ?? undefined)
    await click(menuItem('Use this route'))
    expect(d.called('netEngine.route.choose')).toEqual([{ node: 'n1', key: relay }])
  })

  it('measures LAN beside an inbound relay and lets the owner choose and clear it after fallback', async () => {
    const peer = device({ node: 'n1', state: 'connected', online: true, route: 'relay',
      dialledThere: true, transport: 'tcp', rttMs: 565,
      routeChoice: { checks: [{ key: 'local', ms: 4 }] } })
    const d = daemon({ devices: [peer] })
    await mount()
    expect(routeRows()).toContain('Same network · Looked for automatically · 4 ms')
    await click(button('Actions for Same network Looked for automatically'))
    await click(menuItem('Use this route'))
    await d.change({ devices: [{ ...peer, routeChoice: {
      preferred: 'local', checks: [{ key: 'local', failed: true }]
    } }] })
    expect(document.body.textContent).toContain('Your route is unavailable')
    await click(button('Automatic'))
    expect(d.called('netEngine.route.choose')).toEqual([
      { node: 'n1', key: 'local' }, { node: 'n1', key: 'automatic' }
    ])
  })

  it('says a LAN route check that found no address was not found yet instead of blaming connectivity', async () => {
    daemon({
      devices: [
        device({
          node: 'n1',
          state: 'connected',
          online: true,
          route: 'relay',
          routeChoice: { checks: [{ key: 'local', notFound: true }] }
        })
      ]
    })
    await mount()
    expect(routeRows()).toContainEqual(
      expect.stringMatching(/^Same network · Looked for automatically · Not found on this network yet · Not confirmed$/)
    )
    expect(host.textContent).not.toContain('Couldn’t connect from here')
  })

  it('says plainly a way the other computer turned off is off there, offers no Use for it, and says so for a direct path', async () => {
    const tailnet = 'tcp://100.101.7.2:47100'
    daemon({
      devices: [
        device({
          node: 'n1',
          state: 'connected',
          online: true,
          route: 'relay',
          via: 'relay.example.net:443',
          viaDestination: DESTINATION,
          transport: 'relay',
          addresses: [tailnet],
          relay: { allowed: [DESTINATION] },
          routeChoice: { checks: [{ key: 'local', failed: true, refused: true }, { key: tailnet, failed: true, refused: true }] },
          directMisses: [{ kind: 'direct', why: 'route_not_allowed', reason: 'the grant does not allow this way in', at: 1 }]
        })
      ]
    })
    await mount()
    expect(routeRows()).toContainEqual('Same network · Looked for automatically · Turned off on Studio')
    expect(routeRows()).toContainEqual('Tailscale · 100.101.7.2:47100 · Turned off on Studio')
    const line = document.querySelector(`[data-route-key="${tailnet}"] .engine-route-where`)
    expect(line?.getAttribute('title')).toBe(
      'Studio doesn’t let this computer in over Tailscale. To use this route, open Settings → Devices on Studio, pick this computer, then Allow a way in.'
    )
    await click(button('Actions for Tailscale 100.101.7.2:47100'))
    expect(menuItem('Use this route')).toBeUndefined()
    expect(menuItem('Remove route')).toBeTruthy()
    expect(directNote()).toMatch(/^Couldn't reach directly: it doesn’t allow this way$/)
    expect(host.textContent).not.toContain('route_not_allowed')
  })

  it('says an SSH route the helper never stored needs adding again, not that it could not connect', async () => {
    daemon({
      devices: [
        device({
          node: 'n1',
          state: 'connected',
          online: true,
          route: 'lan',
          ssh: 'me@studio.local',
          sshRoute: 'ssh://mousse-r1',
          routeChoice: { checks: [{ key: 'ssh', failed: true, missing: true }] }
        })
      ]
    })
    await mount()
    expect(routeRows()).toContainEqual(expect.stringMatching(/me@studio\.local.*Not set up here\. Add it over SSH again/))
    expect(host.textContent).not.toContain('Couldn’t connect from here')
  })

  it('shows the transport of a connection only the other computer made', async () => {
    daemon({
      devices: [
        device({
          node: 'n1',
          state: 'connecting',
          online: false,
          route: 'lan',
          transport: 'tcp',
          rttMs: 3,
          dialledThere: true,
          addresses: ['tcp://192.168.1.20:47100']
        })
      ]
    })
    await mount()
    const rows = routeRows()
    expect(rows.find((row) => row.includes('In use')))
      .toMatch(/^Same network · TCP · 3 ms · connected from Studio · In use$/)
    expect(rows).toContainEqual(expect.stringMatching(/^Same network · 192\.168\.1\.20:47100/))
  })

  it('shows the same network as not confirmed, never available, while the computer is still connecting', async () => {
    daemon({ devices: [device({ node: 'n1', direction: 'out', state: 'connecting', online: false })] })
    await mount()
    expect(routeRows()).toContainEqual(expect.stringMatching(/^Same network · Looked for automatically · Not confirmed$/))
  })

  it('shows the same network as not confirmed, never available, while a relay carries the computer and no try failed', async () => {
    daemon({
      devices: [
        device({
          node: 'n1',
          route: 'relay',
          via: 'relay.example.net:443',
          viaDestination: DESTINATION,
          transport: 'relay',
          relay: { allowed: [DESTINATION] },
          approvedAddresses: ['tcp://192.168.0.45:47100']
        })
      ]
    })
    await mount()
    const rows = routeRows()
    expect(rows.find((row) => row.includes('In use')))
      .toMatch(/^Relay · Other relay · .*In use$/)
    expect(rows).toContainEqual(expect.stringMatching(/^Same network · 192\.168\.0\.45:47100 · Not confirmed$/))
    expect(rows.filter((row) => row.startsWith('Same network'))).toHaveLength(1)
    expect(rows.join('\n')).not.toMatch(/Same network.*Available/)
  })

  it('shows the same network as in use, not available, once the computer moved onto it', async () => {
    daemon({ devices: [device({ node: 'n1', direction: 'out', route: 'lan', transport: 'tcp' })] })
    await mount()
    expect(routeRows()).toEqual([expect.stringMatching(/^Same network · Looked for automatically · TCP · In use$/)])
  })

  it('says a relayed connection the other computer dialled is its own, with no reasons from this side', async () => {
    daemon({
      devices: [
        device({
          node: 'n1',
          route: 'relay',
          via: 'relay.example.net:443',
          viaDestination: DESTINATION,
          transport: 'relay',
          dialledThere: true,
          directMisses: [{ kind: 'direct', why: 'timeout', at: 1 }]
        })
      ]
    })
    await mount()
    const rows = routeRows()
    expect(rows.find((row) => row.includes('In use')))
      .toMatch(/TCP\/WebSocket via relay · connected from Studio · In use$/)
    expect(rows.join('\n')).not.toContain("Couldn't reach")
  })

  it('asks once in its detail before dialling a relay never trusted here, in plain words, and Allow goes to the daemon', async () => {
    const d = daemon({ devices: [device({ node: 'n1', relay: { offered: [DESTINATION] } })] })
    await mount()
    const line =
      "Studio can also be reached through a relay you haven't used before. Mousse traffic stays encrypted end to end. Allow?"
    const asked = [...host.querySelectorAll<HTMLElement>('[title]')].find((item) => item.textContent === line)
    // The address is only in the tooltip.
    expect(asked?.title).toBe('Relay relay.example.net:443')
    expect(detailText()).not.toContain('relay.example.net')
    await click(button('Allow'))
    expect(d.called('netEngine.relay.allow')).toEqual([{ node: 'n1', destination: DESTINATION }])
  })

  it('offers Not now beside Allow, which goes to the daemon instead', async () => {
    const d = daemon({ devices: [device({ node: 'n1', relay: { offered: [DESTINATION] } })] })
    await mount()
    await click(button('Not now'))
    expect(d.called('netEngine.relay.dismiss')).toEqual([{ node: 'n1', destination: DESTINATION }])
    expect(d.called('netEngine.relay.allow')).toEqual([])
  })

  it('never shows a Mousse relay’s address, in text, tooltips or labels', async () => {
    const MOUSSE = 'relay://203.0.113.77:8443'
    const MOUSSE_NEW = 'relay://203.0.113.78:9443'
    daemon({
      devices: [
        device({
          node: 'n1',
          route: 'relay',
          viaKind: 'mousse',
          viaDestination: MOUSSE,
          transport: 'relay',
          relay: { allowed: [MOUSSE], offered: [MOUSSE_NEW], kinds: { [MOUSSE]: 'mousse', [MOUSSE_NEW]: 'mousse' } }
        })
      ]
    })
    await mount()
    const shown = () =>
      [
        host.textContent ?? '',
        ...[...document.querySelectorAll('[title],[aria-label]')].flatMap((el) => [
          el.getAttribute('title') ?? '',
          el.getAttribute('aria-label') ?? ''
        ])
      ].join('\n')
    expect(detailText()).toContain('through the Mousse relay')
    expect(detailText()).toContain('Studio can also be reached through the Mousse relay. Allow?')
    expect(await menuItems('Studio')).toContain('Stop using the Mousse relay')
    expect(shown()).not.toMatch(/203\.0\.113\.7[78]|8443|9443/)
  })

  it('names the relay in use by its connection, which the helper checked, over its address alone', async () => {
    const ALIAS = 'relay://203.0.113.9:443'
    daemon({
      devices: [
        device({ node: 'n1', route: 'relay', via: '203.0.113.9:443', viaKind: 'own', viaDestination: ALIAS, transport: 'relay', relay: { allowed: [ALIAS] } })
      ]
    })
    await mount()
    expect(routeRows().find((row) => row.includes('In use')))
      .toMatch(/^Relay · Your relay · .*In use$/)
  })

  it('names a relay it asks about by whose it is, when its own allow did not go through', async () => {
    daemon({ devices: [device({ node: 'n1', relay: { offered: [DESTINATION], kinds: { [DESTINATION]: 'own' } } })] })
    await mount()
    expect(detailText()).toContain('Studio can also be reached through your relay. Allow?')
  })

  it('takes an allowed relay back from its menu, named by whose it is', async () => {
    const d = daemon({ devices: [device({ node: 'n1', relay: { allowed: [DESTINATION], kinds: { [DESTINATION]: 'mousse' } } })] })
    await mount()
    expect(host.textContent).not.toContain('Allow?')
    expect(routeRows()).toContainEqual(expect.stringMatching(/^Relay · Mousse relay$/))
    expect(await menuItems('Studio')).toContain('Stop using the Mousse relay')
    await click(button('Stop using the Mousse relay'))
    expect(d.called('netEngine.relay.disallow')).toEqual([{ node: 'n1', destination: DESTINATION }])
  })

  it('says only when relay info is out of date, with why as its tooltip', async () => {
    const d = daemon({ devices: [device({ node: 'n1' })] })
    await mount()
    expect(detailText()).not.toContain('Relay info')
    await d.change({ devices: [device({ node: 'n1', relay: { stale: true } })] })
    const note = [...detail()!.querySelectorAll<HTMLElement>('[title]')].find(
      (item) => item.textContent === 'Relay info out of date'
    )
    expect(note?.title).toMatch(/tried last/)
  })

  it('says a device past the limit is not reachable through the relay, with the limit the helper names', async () => {
    const d = daemon({
      devices: [device({ node: 'n1', relay: { limit: { callersMax: 128 } } }), device({ node: 'n2', name: 'Laptop' })]
    })
    await mount()
    expect(detailText()).toContain('Not reachable through the relay (limit 128)')
    await choose('Laptop')
    expect(detailText()).not.toContain('Not reachable')
    await d.change({ devices: [device({ node: 'n1', relay: { limit: {} } })] })
    expect(detailText()).toContain('Not reachable through the relay (over its limit)')
  })

  it('lists a ticket’s relay among the destinations as the relay it goes through', async () => {
    const d = daemon({}, {
      'netEngine.join.preview': () => ({
        kind: 1,
        destinations: [{ route: `relay://relay.example.net:443/${'A'.repeat(43)}/${'B'.repeat(43)}`, label: 'relay.example.net:443', cls: 'relay', automatic: false, destination: DESTINATION }],
        shareable: []
      })
    })
    await useDialog(d.state.status)
    await pasteLink()
    expect(document.body.textContent).toContain('Through a relay')
    expect(document.querySelector<HTMLElement>('.engine-destinations')?.title).toContain('relay.example.net:443')
  })

  it('says nothing for the device when there was no direct route to try, and still says when a try failed', async () => {
    const relayed = (directMisses: NonNullable<NetEngineDevice['directMisses']>) =>
      device({
        node: 'n1',
        route: 'relay',
        via: 'relay.example.net:443',
        viaDestination: DESTINATION,
        transport: 'relay',
        relay: { allowed: [DESTINATION] },
        approvedAddresses: ['tcp://100.101.7.9:47100'],
        directMisses
      })
    const d = daemon({ devices: [relayed([{ kind: 'direct', why: 'no_candidates', reason: 'no direct route to try', at: 1 }])] })
    await mount()
    // Nothing was tried: no failure wording anywhere, the routes stay as they were.
    expect(directNote()).toBeUndefined()
    expect(host.querySelector('[aria-label="Routes to Studio"]')?.textContent).not.toContain("Couldn't reach")
    expect(routeRows()).toContainEqual(expect.stringMatching(/^Same network · Looked for automatically · Not confirmed$/))
    expect(routeRows()).toContainEqual(expect.stringMatching(/^Tailscale · 100\.101\.7\.9:47100$/))
    // A try that was made and failed is said, apart from the neutral case.
    await d.change({ devices: [relayed([{ kind: 'direct', why: 'unreachable', reason: 'connection refused', at: 2 }])] })
    expect(directNote()).toMatch(/^Couldn't reach directly: the address didn't answer$/)
    // A QUIC connection that ran out of time after the host answered is not "no UDP reply".
    await d.change({
      devices: [relayed([{ kind: 'quic', why: 'quic_timeout', reason: 'the direct QUIC connection timed out', at: 3 }])]
    })
    expect(routeRows()).toContainEqual(expect.stringMatching(/^Direct QUIC · Couldn't reach directly: the QUIC connection timed out · Failed$/))
    expect(host.querySelector('[aria-label="Routes to Studio"]')?.textContent).not.toContain('no UDP reply')
  })

  it('shows Direct QUIC saved earlier as quic once, as Direct QUIC', async () => {
    daemon({
      devices: [
        device({
          node: 'n1',
          route: 'relay',
          via: 'relay.example.net:443',
          viaDestination: DESTINATION,
          transport: 'relay',
          relay: { allowed: [DESTINATION] },
          addresses: ['quic', 'quic://direct']
        })
      ]
    })
    await mount()
    expect(routeRows().filter((row) => row.startsWith('Direct QUIC'))).toHaveLength(1)
    expect(routeRows().some((row) => /Internet\s*quic/.test(row))).toBe(false)
  })

  it('puts a QUIC attempt’s result on the owner-added Direct QUIC row and keeps its Remove', async () => {
    daemon({
      devices: [
        device({
          node: 'n1',
          route: 'relay',
          via: 'relay.example.net:443',
          viaDestination: DESTINATION,
          transport: 'relay',
          relay: { allowed: [DESTINATION] },
          addresses: ['quic://direct'],
          directMisses: [{ kind: 'quic', why: 'no_answer', reason: 'no direct path: Deadline', at: 1 }]
        })
      ]
    })
    await mount()
    const quic = routeRows().filter((row) => row.startsWith('Direct QUIC'))
    expect(quic).toHaveLength(1)
    expect(quic[0]).not.toMatch(/Available/)
    expect(host.querySelector('[data-route-key="quic"]')?.getAttribute('data-route-state')).toBe('failed')
    expect(button('Actions for Direct QUIC')).toBeDefined()
  })

  it('marks in use only the relay of the exact destination, never another relay of the device', async () => {
    const OTHER = 'relay://relay-b.example.net:443'
    // Each route row's state and the address its tooltip names: rows name relays, never by address.
    const relayTips = () =>
      [...host.querySelectorAll<HTMLElement>('[aria-label="Routes to Studio"] [data-route-state]')]
        .filter((row) => row.textContent?.startsWith('Relay'))
        .map((row) => [row.dataset.routeState, row.querySelector<HTMLElement>('[title^="Relay "]')?.title])
    const d = daemon({
      devices: [
        device({
          node: 'n1',
          route: 'relay',
          via: 'relay-b.example.net:443',
          viaDestination: OTHER,
          transport: 'relay',
          relay: { allowed: [DESTINATION, OTHER] }
        })
      ]
    })
    await mount()
    expect(relayTips()).toEqual([
      ['available', 'Relay relay.example.net:443'],
      ['in use', 'Relay relay-b.example.net:443']
    ])
    // A relay the device has no row for gets a row of its own; neither listed relay is marked.
    await d.change({
      devices: [
        device({
          node: 'n1',
          route: 'relay',
          via: 'relay-c.example.net:443',
          viaDestination: 'relay://relay-c.example.net:443',
          transport: 'relay',
          relay: { allowed: [DESTINATION] }
        })
      ]
    })
    expect(relayTips()).toEqual([
      ['in use', 'Relay relay-c.example.net:443'],
      ['available', 'Relay relay.example.net:443']
    ])
    expect(routeRows()).toHaveLength(3)
  })

  it('tells two tunnels on one host and port apart by their path', async () => {
    const A = 'wss://tunnel.example.net/a/mousse-net/1'
    const B = 'wss://tunnel.example.net/b/mousse-net/1'
    daemon({
      devices: [device({ node: 'n1', route: 'tunnel', transport: 'ws', routeAddress: B, addresses: [A, B] })]
    })
    await mount()
    const state = (address: string) =>
      host.querySelector<HTMLElement>(`[aria-label="Routes to Studio"] [data-route-key="${address}"]`)?.dataset.routeState
    expect(state(B)).toBe('in use')
    expect(state(A)).toBe('available')
    expect(routeRows().filter((row) => row.includes('In use'))).toHaveLength(1)
  })

  it('keeps an active route it has no row for apart, without marking another of its class', async () => {
    daemon({
      devices: [
        device({
          node: 'n1',
          route: 'tailnet',
          transport: 'tcp',
          routeAddress: 'tcp://100.64.0.9:47100',
          addresses: ['tcp://100.101.7.9:47100']
        })
      ]
    })
    await mount()
    const rows = routeRows()
    expect(rows.find((row) => row.includes('In use')))
      .toMatch(/^Tailscale · 100\.64\.0\.9:47100 · .*In use$/)
    expect(rows).toContainEqual(expect.stringMatching(/^Tailscale · 100\.101\.7\.9:47100$/))
  })

  it('shows one SSH row when SSH is in use, by the address the helper dials it by', async () => {
    daemon({
      devices: [
        device({
          node: 'n1',
          route: 'ssh',
          transport: 'ssh',
          routeAddress: 'ssh://mousse-0123456789abcdef01234567',
          ssh: 'me@box.example',
          sshRoute: 'ssh://mousse-0123456789abcdef01234567',
          direction: 'out',
          addresses: ['ssh://me@box.example']
        })
      ]
    })
    await mount()
    const ssh = routeRows().filter((row) => row.startsWith('SSH'))
    expect(ssh).toHaveLength(1)
    expect(ssh[0]).toMatch(/^SSH · me@box\.example · .*In use$/)
  })
})

describe('SSH (1b §3.4)', () => {
  const resolved = { routeId: 'r1', user: 'me', hostname: 'box.example', port: 22, pinned: false }

  it('trusts the host key shown, lists every profile with New profile, and connects the one picked', async () => {
    const d = daemon(
      { reach: { lan: true, tailnet: false, public: [], tunnels: [] } },
      {
        'netEngine.ssh.resolve': () => resolved,
        'netEngine.ssh.probe': () => ({ keyType: 'ssh-ed25519', sha256: 'SHA256:abc', inUserKnownHosts: true }),
        'netEngine.ssh.trust': () => ({}),
        'netEngine.ssh.profiles': () => ({
          computer: 'Box',
          os: 'macos',
          profiles: [
            { selector: 'a'.repeat(26), label: 'Main', networking: true },
            { selector: 'b'.repeat(26), label: 'Work', networking: true, identity: 'ff' }
          ]
        }),
        'netEngine.ssh.connect': () => ({ node: 'n9' })
      }
    )
    const onClose = vi.fn()
    await mount(createElement(UseComputerDialog, { status: d.state.status, onClose }))
    await openMore('Pair with SSH')
    expect(document.body.textContent).toContain('Uses your SSH keys or agent, never a password.')
    expect(document.querySelector<HTMLInputElement>('input[aria-label="SSH address"]')?.placeholder).toBe('Host or SSH config alias')
    await type(document.querySelector<HTMLInputElement>('input[aria-label="SSH address"]')!, 'me@box.example')
    await click(button('Continue'))
    expect(document.body.textContent).toContain('ssh-ed25519 SHA256:abc')
    expect(d.called('netEngine.ssh.profiles')).toEqual([])
    await click(button('Trust and continue'))
    expect(d.called('netEngine.ssh.trust')).toEqual([{ routeId: 'r1', sha256: 'SHA256:abc', host: 'box.example' }])
    expect(document.body.textContent).toContain('Profile on Box')
    // The same row list as the levels, not native radio buttons.
    expect(document.querySelector('input[type="radio"]')).toBeNull()
    const labels = [...document.querySelectorAll('[role="radio"] .engine-choice-label')].map((item) => item.textContent)
    expect(labels).toEqual(['Main', 'Work', 'New profile…'])
    // What Connect does: Box lets this computer in, nothing the other way, no port, all over SSH.
    const effects = [...document.querySelectorAll('[aria-label="What Connect does"] li')].map((item) => item.textContent)
    expect(effects).toEqual([
      'Box lets this computer in. Nothing the other way.',
      'Box opens no port.',
      'Every connection goes through SSH.'
    ])
    await click(radio('Work'))
    await click(button('Connect'))
    expect(d.called('netEngine.ssh.connect')).toEqual([
      { routeId: 'r1', target: 'me@box.example', host: 'box.example', user: 'me', selector: 'b'.repeat(26) }
    ])
    expect(onClose).toHaveBeenCalled()
  })

  it('keeps a failed Connect’s error shown and signs in to list profiles only once', async () => {
    const d = daemon(
      { reach: { lan: true, tailnet: false, public: [], tunnels: [] } },
      {
        'netEngine.ssh.resolve': () => ({ ...resolved, pinned: true }),
        'netEngine.ssh.profiles': () => ({
          computer: 'Box',
          os: 'macos',
          profiles: [{ selector: 'a'.repeat(26), label: 'Main', networking: true }]
        }),
        'netEngine.ssh.connect': () => {
          throw new Error('Mousse isn’t running for me on box.example.')
        }
      }
    )
    await mount(createElement(UseComputerDialog, { status: d.state.status, onClose: () => undefined }))
    await openMore('Pair with SSH')
    await type(document.querySelector<HTMLInputElement>('input[aria-label="SSH address"]')!, 'me@box.example')
    await click(button('Continue'))
    await click(button('Connect'))
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('isn’t running')
    expect(button('Connect')).toBeDefined()
    expect(d.called('netEngine.ssh.profiles')).toHaveLength(1)
  })

  it('offers SSH only once the helper has said its routes', async () => {
    const d = daemon()
    await mount(createElement(UseComputerDialog, { status: d.state.status, onClose: () => undefined }))
    await click(button('More options'))
    expect(button('SSH')).toBeUndefined()
    expect([...document.querySelectorAll('.engine-more .settings-btn')].map((item) => item.textContent)).toEqual(['Scan QR code'])
  })
})

describe('the other direction of a one-way pairing', () => {
  const menuItem = (label: string) =>
    [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((item) =>
      item.textContent?.startsWith(label)
    )

  it('asks from a device that uses this computer, and shows Waiting with a spinner and Cancel', async () => {
    const d = daemon({ devices: [device({ node: 'n1', direction: 'in', other: { offer: 'ask' } })] })
    await mount()
    expect(await menuItems('Studio')).toEqual(['Use Studio from here…', 'Remove…'])
    await click(menuItem('Use Studio from here…'))
    expect(d.called('netEngine.access.ask')).toEqual([{ node: 'n1' }])

    await d.change({ devices: [device({ node: 'n1', direction: 'in', other: { offer: 'ask', asked: 'waiting' } })] })
    expect(host.textContent).toContain('Waiting for Studio to allow this…')
    expect(host.querySelector('.ui-loader[role="status"]')).toBeTruthy()
    await menuItems('Studio')
    expect(menuItem('Use Studio from here…')!.getAttribute('aria-disabled')).toBe('true')
    expect(menuItem('Use Studio from here…')!.textContent).toContain('Waiting for an answer.')
    await click(button('Cancel'))
    expect(d.called('netEngine.access.cancel')).toEqual([{ node: 'n1' }])
  })

  it.each([
    ['declined', 'Studio said Not now'],
    ['expired', 'No answer from Studio']
  ] as const)('says when the request was %s, with no spinner', async (asked, line) => {
    const d = daemon({ devices: [device({ node: 'n1', direction: 'in', other: { offer: 'ask', asked } })] })
    await mount()
    expect(host.textContent).toContain(line)
    expect(host.querySelector('.ui-loader[role="status"]')).toBeNull()
    await click(button('Dismiss'))
    expect(d.called('netEngine.access.cancel')).toEqual([{ node: 'n1' }])
  })

  it('offers it disabled, saying why, while not connected, and not at all where the pairing can’t', async () => {
    daemon({
      devices: [
        device({ node: 'n1', direction: 'in', other: { offer: 'ask', blocked: 'Not connected right now.' } }),
        device({ node: 'n2', name: 'Server', direction: 'in' })
      ]
    })
    await mount()
    await menuItems('Studio')
    expect(menuItem('Use Studio from here…')!.getAttribute('aria-disabled')).toBe('true')
    expect(menuItem('Use Studio from here…')!.textContent).toContain('Not connected right now.')
    // Its menu closes; the other device's opens.
    await menuItems('Studio')
    expect(await menuItems('Server')).toEqual(['Remove…'])
  })

  it('lets a computer this one uses in from its menu: the Allow prompt with how it connects, and the level picked', async () => {
    const d = daemon({ devices: [device({ node: 'n1', direction: 'out', route: 'lan', other: { offer: 'let' } })] })
    await mount()
    expect((await menuItems('Studio'))[0]).toBe('Let Studio use this computer…')
    await click(menuItem('Let Studio use this computer…'))
    expect(document.body.textContent).toContain('Let Studio use this computer?')
    expect(document.body.textContent).toContain('Connects over Same Wi-Fi, already in use.')
    await click(radio('Full control'))
    await click(button('Allow'))
    expect(d.called('netEngine.access.let')).toEqual([{ node: 'n1', access: accessPreset('full').fields }])
    expect(document.body.textContent).not.toContain('Let Studio use this computer?')
  })

  it('shows the Allow prompt app-wide when a paired computer asks, and sends Allow with its level or Not now', async () => {
    const d = daemon({
      devices: [device({ node: 'n1', direction: 'out', route: 'tailnet', other: { offer: 'let' } })],
      accessAsks: [{ node: 'n1', request: 'r1', name: 'Studio' }]
    })
    // Devices alone does not ask: the app-wide host does, once, wherever the window is.
    await mount()
    expect(document.body.textContent).not.toContain('Let Studio use this computer?')
    await mount(createElement(AccessAskHost))
    expect(document.body.textContent).toContain('Let Studio use this computer?')
    expect(document.body.textContent).toContain('Connects over Tailscale, already in use.')
    await click(button('Allow'))
    expect(d.called('netEngine.access.answer')).toEqual([
      { node: 'n1', request: 'r1', yes: true, access: accessPreset('work').fields }
    ])

    await d.change({ accessAsks: [{ node: 'n1', request: 'r2', name: 'Studio' }] })
    await click(button('Not now'))
    expect(d.called('netEngine.access.answer').at(-1)).toEqual({ node: 'n1', request: 'r2', yes: false })
  })
})

describe('Settings → Devices, a name on this computer only', () => {
  /** The daemon keeps the nicknames and lists each device under its nickname, its own name beside it. */
  function withNicknames(devices: NetEngineDevice[]) {
    const names: { self?: string; nodes: Record<string, string> } = { nodes: {} }
    const listed = () =>
      devices.map((item) => (names.nodes[item.node] ? { ...item, name: names.nodes[item.node]!, realName: item.name } : item))
    const d = daemon(
      { devices: listed() },
      {
        'bridge.nickname': ({ node, name }: { node: string; name: string | null }) => {
          if (node === 'self') names.self = name ?? undefined
          else if (name) names.nodes[node] = name
          else delete names.nodes[node]
          d.state.status = { ...d.state.status, devices: listed() }
          return names
        },
        'bridge.nicknames': () => names
      }
    )
    return d
  }
  const press = async (input: HTMLInputElement, key: string) => {
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
    })
    await flush()
  }
  const field = () => host.querySelector<HTMLInputElement>('input.device-nickname-input')!

  it('renames a device from its detail, shows the new name in the list, and goes back to its own name', async () => {
    const d = withNicknames([device({ node: 'n1' })])
    await mount()
    await choose('Studio')
    await click(button('Rename Studio on this computer'))
    await type(field(), 'Render box')
    await press(field(), 'Enter')
    expect(d.called('bridge.nickname')).toEqual([{ node: 'n1', name: 'Render box' }])
    expect(rowText('n1')).toContain('Render box')
    expect(field()).toBeNull()

    await click(button('Use its own name, Studio'))
    expect(d.called('bridge.nickname').at(-1)).toEqual({ node: 'n1', name: null })
    expect(rowText('n1')).toContain('Studio')
    expect(button('Use its own name, Studio')).toBeUndefined()
  })

  it('says so when going back to its own name fails', async () => {
    const d = withNicknames([device({ node: 'n1' })])
    await mount()
    await choose('Studio')
    await click(button('Rename Studio on this computer'))
    await type(field(), 'Render box')
    await press(field(), 'Enter')
    const request = (window as unknown as { mousse: { platformRequest: { request: (m: string, p: unknown) => Promise<unknown> } } }).mousse.platformRequest
    const real = request.request
    request.request = async (method, params) => {
      if (method === 'bridge.nickname') throw new Error('Could not save the name')
      return real(method, params)
    }
    await click(button('Use its own name, Studio'))
    expect(host.querySelector('[role="alert"].device-nickname-error')?.textContent).toBe('Could not save the name')
  })

  it('cancels with Escape, saving nothing', async () => {
    const d = withNicknames([device({ node: 'n1' })])
    await mount()
    await choose('Studio')
    await click(button('Rename Studio on this computer'))
    await type(field(), 'Render box')
    await press(field(), 'Escape')
    expect(d.called('bridge.nickname')).toEqual([])
    expect(rowText('n1')).toContain('Studio')
  })

  it('renames this computer on This computer, which the whole window then calls by that name, and an empty name goes back', async () => {
    useAppStore.setState({ appInfo: null, selfNickname: undefined })
    useAppStore.getState().setAppInfo({ platform: 'win32', repoRoot: '', llmProvider: 'x', deviceName: 'DESK-PC' })
    const d = withNicknames([])
    await mount(createElement(ThisComputerSection))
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

describe('Settings → Devices, this computer’s id', () => {
  const ID = 'cmp_0123456789abcdefghjkmnpqrs'

  it('says when two computers prove the same id, naming it, with no action and no hint', async () => {
    daemon({ computerConflicts: [{ computer: ID, name: 'Studio (Work)', holder: 'n1', refused: 'n2', at: 1 }] })
    await mount()
    const row = [...host.querySelectorAll<HTMLElement>('.settings-item')].find((item) => item.textContent?.includes('Two computers say they are Studio (Work)'))
    expect(row).toBeTruthy()
    expect(row!.textContent?.trim()).toBe('Two computers say they are Studio (Work)')
    expect(row!.querySelector('button')).toBeNull()
  })

  it('says when this computer’s identity file is missing, with no action', async () => {
    daemon({}, {
      'net.status': () => ({ enabled: false, computer: ID, computerIdentity: 'missing' }),
      // The old networking's add-ons, read with its status: none.
      'net.transport.list': () => ({ manifests: [], records: {}, settings: {} })
    })
    await mount()
    const row = [...host.querySelectorAll<HTMLElement>('.settings-item')].find((item) => item.textContent?.includes('This computer’s identity file is missing'))
    expect(row).toBeTruthy()
    expect(row!.textContent?.trim()).toBe('This computer’s identity file is missing')
    expect(row!.querySelector('button')).toBeNull()
  })

  it('offers no new computer anywhere in Devices, Advanced included: pairing again is the usual pairing', async () => {
    daemon({ computerConflicts: [{ computer: ID, name: 'Studio', holder: 'n1', refused: 'n2', at: 1 }] })
    await mount()
    for (const summary of host.querySelectorAll<HTMLElement>('summary')) {
      if (!(summary.parentElement as HTMLDetailsElement).open) await click(summary)
    }
    expect(host.textContent).not.toMatch(/start as (a )?new/i)
    expect(button(/Use another computer/)).toBeTruthy()
    expect(button(/Let a device in/)).toBeTruthy()
  })
})
