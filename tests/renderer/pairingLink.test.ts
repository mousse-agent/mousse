// @vitest-environment jsdom
/**
 * The code-free pairing link and Active invites. Let a device in shows a link to copy, with no code, and Show QR
 * for the same invitation; the link survives a tab switch, a way picked and back, and the dialog closing (a reopened
 * dialog shows the same one); one revoked elsewhere says so and waits for New link. Use another computer takes a
 * pasted link with no code field and joins with it (a sent link, kind 2, asking for six digits is covered in
 * `sendLinkDialog.test.ts`). Settings → Devices lists each open invitation with Copy and Revoke and its Allow, lets the
 * owner pick which asking device to answer, opens at the request a notification named, and drops an invitation when
 * it is used or expires. The daemon is stubbed at `platformRequest`; the status it gives holds the open invitations,
 * as the main process keeps them.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { accessPreset } from '../../src/shared/net/accessPresets'
import type { NetEngineInvite, NetEngineStatus } from '../../src/shared/netEngine/local'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { EngineDevicesSection } = await import('../../src/renderer/components/netEngine/EngineDevicesSection')
const { LetDeviceInDialog } = await import('../../src/renderer/components/netEngine/LetDeviceInDialog')
const { UseComputerDialog } = await import('../../src/renderer/components/netEngine/UseComputerDialog')
const { InviteAskOpener } = await import('../../src/renderer/components/netEngine/ActiveInvites')
const { qrSvgPath } = await import('../../src/renderer/lib/plusQr')
const { useAppStore } = await import('../../src/renderer/stores/appStore')

const ADDRESS = '192.168.1.20:47100'
const uriOf = (invitation: string) => `mousse://pair?n=Office#${invitation.toUpperCase()}AAAAAAAAAAAA`
/** The short device id of the computer that made the link, as the daemon reads it from the ticket. */
const DEVICE = '0a1b2c3d4e5f6071'

/**
 * The daemon: the status the test reads (its open invitations kept as the main process keeps them), each link's
 * text given only by `netEngine.invite.code`, and every call it was asked.
 */
function daemon(initial: Partial<NetEngineStatus> = {}) {
  const state: { status: NetEngineStatus } = {
    status: {
      enabled: true,
      on: true,
      helper: { state: 'running' },
      devices: [],
      approvals: [],
      sendLink: true,
      reach: { lan: true, tailnet: true, public: [], tunnels: [] } as unknown as NetEngineStatus['reach'],
      features: ['invite-way', 'route-readiness', 'pair-with-ip', 'join-probe', 'confirmed-link'],
      me: { name: 'Studio PC', device: DEVICE },
      ...initial
    }
  }
  const calls: Array<[string, any]> = []
  // `join.check` held until `check` settles, or refused, as the helper may.
  // `preview` holds the check step's own read (the dialog's first one, which picks the step, answers at once).
  const gate: { check?: Promise<void>; refuseCheck?: boolean; preview?: Promise<void> } = {}
  let made = 0
  const listeners = new Set<(change: { profileId?: string }) => void>()
  const open = (invite: NetEngineInvite) => {
    state.status = { ...state.status, invites: [invite, ...(state.status.invites ?? [])] }
  }
  const request = vi.fn(async (method: string, params: any) => {
    calls.push([method, params])
    switch (method) {
      case 'netEngine.routes.available':
        return {
          ways: [
            { way: 'lan', state: 'ready', routes: [`tcp://${ADDRESS}`] },
            { way: 'tailnet', state: 'ready', routes: ['tcp://100.101.7.2:47100'] }
          ]
        }
      case 'netEngine.invite': {
        made += 1
        const expiresAt = Math.floor(Date.now() / 1000) + 600
        if (params?.kind === 'direct') {
          const invitation = `ip${made}`
          open({ invitation, kind: 'ip', way: params.way, expiresAt, attemptsLeft: 5 })
          return { invitation, way: params.way, address: ADDRESS, addresses: [], code: 'K7QM-2XPA-9RTE', attemptsLeft: 5, expiresAt }
        }
        const invitation = `link${made}`
        open({ invitation, kind: 'link', ...(params?.way ? { way: params.way } : {}), expiresAt })
        return { invitation, uri: uriOf(invitation), expiresAt, ...(params?.way ? { ways: [params.way] } : {}) }
      }
      case 'netEngine.invite.code': {
        const listed = state.status.invites?.find((item) => item.invitation === params.invitation)
        if (!listed) return { code: null }
        return listed.kind === 'link' ? { code: null, uri: uriOf(listed.invitation) } : { code: 'K7QM-2XPA-9RTE' }
      }
      case 'netEngine.invite.cancel':
        state.status = {
          ...state.status,
          invites: (state.status.invites ?? []).filter((item) => item.invitation !== params.invitation)
        }
        for (const listener of listeners) listener({})
        return state.status
      case 'netEngine.join.preview':
        if (gate.preview && calls.filter(([name]) => name === method).length > 1) await gate.preview
        return { invitation: 'inv-k1', kind: 1, name: 'Office', device: DEVICE, destinations: [], shareable: [] }
      case 'netEngine.join':
        return { node: 'n-office', status: state.status }
      case 'netEngine.join.check':
        if (gate.check) await gate.check
        if (gate.refuseCheck) throw new Error('This link can’t be read here.')
        // As the helper: a link not confirmed yet is read, and says so; the id comes from networking that confirms.
        return {
          kind: 1,
          name: 'Office',
          device: DEVICE,
          ...(state.status.features?.includes('confirmed-link') ? { hostDevice: DEVICE } : {}),
          needsConfirm: params?.arrival === 'link' && !params?.confirmed,
          hints: [{ route: `tcp://${ADDRESS}`, way: 'lan', eligibility: 'automatic', local: 'interface_present' }]
        }
      case 'netEngine.join.probe':
        return { reachable: true, route: `tcp://${ADDRESS}` }
      case 'net.status':
        return { enabled: false }
      case 'bridge.nodes':
        return { nodes: [] }
      default:
        return state.status
    }
  })
  ;(window as unknown as { mousse: unknown }).mousse = {
    platformRequest: { request },
    netEngine: {
      onChanged: (cb: (change: { profileId?: string }) => void) => {
        listeners.add(cb)
        return () => listeners.delete(cb)
      },
      takePairLink: async () => null,
      onPairLink: () => () => undefined,
      inviteShown: vi.fn(),
      onOpenInviteAsk: () => () => undefined
    },
    window: { focusMain: vi.fn(async () => undefined) },
    profiles: { list: async () => ({ defaultProfileId: 'p1', profiles: [] }), bind: vi.fn() }
  }
  return {
    state,
    gate,
    called: (method: string) => calls.filter(([name]) => name === method).map(([, params]) => params),
    /** The main process says the status changed. */
    changed: async (next: Partial<NetEngineStatus>) => {
      state.status = { ...state.status, ...next }
      await act(async () => {
        for (const listener of listeners) listener({})
      })
      await flush()
    }
  }
}

let root: Root
let host: HTMLElement
beforeEach(() => {
  useAppStore.setState({ profileId: 'p1' })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

const flush = async () => {
  for (let i = 0; i < 6; i++)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
}
const text = () => document.body.textContent?.replace(/\s+/g, ' ') ?? ''
const button = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (item) => item.textContent?.trim() === name || item.getAttribute('aria-label') === name
  )
const radio = (name: string) =>
  [...document.querySelectorAll<HTMLElement>('[role="radio"]')].find((item) => item.textContent?.trim().startsWith(name))
const click = async (target: HTMLElement | undefined | null) => {
  expect(target).toBeTruthy()
  await act(async () => target!.click())
  await flush()
}
const field = (label: string) => document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)
const linkCalls = (d: ReturnType<typeof daemon>) =>
  d.called('netEngine.invite').filter((params) => params?.kind !== 'direct')

/** Make a Same Wi-Fi link, then render again with the daemon's status each time it changes. */
async function letIn(d: ReturnType<typeof daemon>) {
  const render = () =>
    root.render(createElement(LetDeviceInDialog, { status: d.state.status, onClose: () => undefined, onSetUp: () => undefined }))
  await act(async () => render())
  await flush()
  await click(radio('Same Wi-Fi'))
  await click(button('Make link'))
  return async () => {
    await act(async () => render())
    await flush()
  }
}

describe('Let a device in → Link', () => {
  it('says a link revoked elsewhere was revoked, and makes another only on New link, even after a tab switch', async () => {
    const d = daemon()
    const again = await letIn(d)
    // The status lists it, then no longer does.
    await again()
    await d.changed({ invites: [] })
    await again()
    expect(text()).toContain('This link was revoked.')
    expect(field('Link')).toBeNull()
    expect(linkCalls(d)).toHaveLength(1)
    // Away and back: still ended, still nothing made unasked.
    await click(radio('Pair with IP'))
    await again()
    await click(radio('Link'))
    await again()
    expect(text()).toContain('This link no longer works.')
    expect(linkCalls(d)).toHaveLength(1)
    await click(button('New link'))
    await again()
    expect(linkCalls(d)).toHaveLength(2)
    // The stub counts the Pair with IP code made on the way (ip2): the new link is link3.
    expect(field('Link')?.value).toBe(uriOf('link3'))
  })

  it('answers the device picked when two ask on the same link, each with its own level', async () => {
    const d = daemon()
    const again = await letIn(d)
    await d.changed({
      approvals: [
        { request: 'r1', invitation: 'link1', name: 'Laptop', device: '0a1b2c3d4e5f6071' },
        { request: 'r2', invitation: 'link1', name: 'Tablet', device: '9f8e7d6c5b4a3921' }
      ]
    })
    await again()
    expect(text()).toContain('Which device?')
    await click(radio('Tablet'))
    expect(text()).toContain('Let Tablet use this computer?')
    await click(radio('View and chat'))
    await click(button('Allow'))
    expect(d.called('netEngine.approve')).toEqual([{ request: 'r2', yes: true, access: accessPreset('view').fields }])
  })
})

describe('Use another computer → Link', () => {
  async function paste(link: string) {
    const input = field('Pairing link')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, link)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => input.form!.requestSubmit())
    await flush()
  }
  async function useIt(d: ReturnType<typeof daemon>) {
    await act(async () => {
      root.render(createElement(UseComputerDialog, { status: d.state.status, onClose: () => undefined }))
    })
    await flush()
  }
  const title = () => document.querySelector<HTMLElement>('.engine-check-title')

  it('asks whether a pasted code-free link’s name and id are the other screen’s; Connect joins it as a link with that id', async () => {
    const d = daemon()
    await useIt(d)
    await paste(uriOf('link1'))
    expect(document.querySelector('[aria-label^="Digit "]')).toBeNull()
    expect(document.querySelector('[aria-label="Code"]')).toBeNull()
    expect(title()?.textContent).toBe('Office (from the link) · 0a1b 2c3d 4e5f 6071 — same as on the other screen?')
    expect(title()?.title).toMatch(/Let a device in shows its name and id/)
    // Read as a link; nothing is dialled before the person says yes.
    expect(d.called('netEngine.join.check')).toEqual([{ ticket: uriOf('link1'), arrival: 'link' }])
    expect(d.called('netEngine.join.probe')).toEqual([])
    // Cancel goes back to the link, sending nothing.
    await click(button('Cancel'))
    expect(field('Pairing link')).toBeTruthy()
    expect(d.called('netEngine.join')).toEqual([])
    await paste(uriOf('link1'))
    await click(button('Connect'))
    expect(d.called('netEngine.join')).toEqual([{ ticket: uriOf('link1'), back: false, arrival: 'link', confirmed: DEVICE }])
  })

  it('keeps Connect off for a pasted code-free link until a check gave its id, and while a check is refused', async () => {
    const d = daemon()
    let open = () => {}
    let read = () => {}
    d.gate.check = new Promise<void>((resolve) => (open = resolve))
    d.gate.preview = new Promise<void>((resolve) => (read = resolve))
    await useIt(d)
    await paste(uriOf('link1'))
    // Neither read back yet: not even its kind is known.
    expect(button('Connect')!.disabled).toBe(true)
    await act(async () => read())
    await flush()
    // Read as a code-free link, its id not read yet: nothing can be sent.
    expect(title()?.textContent).not.toContain('same as on the other screen')
    expect(button('Connect')!.disabled).toBe(true)
    await act(async () => open())
    await flush()
    expect(title()?.textContent).toContain('0a1b 2c3d 4e5f 6071 — same as on the other screen?')
    expect(button('Connect')!.disabled).toBe(false)
    await click(button('Cancel'))

    // Refused by networking here (this computer's own link, say): no id to compare, nothing to send.
    d.gate.check = undefined
    d.gate.refuseCheck = true
    await paste(uriOf('link1'))
    expect(document.querySelector('[role="alert"]')?.textContent).toBe('Couldn’t read this link here.')
    expect(text()).not.toContain('same as on the other screen')
    expect(button('Connect')!.disabled).toBe(true)
    expect(d.called('netEngine.join')).toEqual([])
    // Check again reads it once more.
    d.gate.refuseCheck = false
    await click(button('Check again'))
    expect(button('Connect')!.disabled).toBe(false)
  })

  it('says a pasted code-free link works only when scanned where networking can’t take its id, and sends nothing', async () => {
    const d = daemon({ features: ['invite-way', 'route-readiness', 'pair-with-ip', 'join-probe'] })
    await useIt(d)
    await paste(uriOf('link1'))
    expect(document.querySelector('[role="alert"]')?.textContent).toBe('This link works only when scanned.')
    expect(text()).toContain('Scan its QR code, or update networking here.')
    expect(button('Connect')!.disabled).toBe(true)
    // Checking again can't change it.
    expect(button('Check again')).toBeUndefined()
    expect(d.called('netEngine.join')).toEqual([])
  })
})

describe('Settings → Devices → Active invites', () => {
  const row = (title: string) =>
    [...document.querySelectorAll<HTMLElement>('.settings-item')].find((item) => item.textContent?.includes(title))
  const expiresAt = () => Math.floor(Date.now() / 1000) + 300

  it('shows the Allow prompt of a device asking in on an invite whose dialog is closed, and answers it', async () => {
    const d = daemon({ invites: [{ invitation: 'link9', kind: 'link', way: 'lan', expiresAt: expiresAt() }] })
    await act(async () => root.render(createElement(EngineDevicesSection)))
    await flush()
    await d.changed({ approvals: [{ request: 'r1', invitation: 'link9', name: 'Laptop', device: '0a1b2c3d4e5f6071' }] })
    expect(row('Link · Same Wi-Fi')?.textContent).toContain('Laptop is asking to join')
    expect(text()).toContain('Let Laptop use this computer?')
    await click(radio('View and chat'))
    await click(button('Allow'))
    expect(d.called('netEngine.approve')).toEqual([{ request: 'r1', yes: true, access: accessPreset('view').fields }])
  })
})
