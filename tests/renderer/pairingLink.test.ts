// @vitest-environment jsdom
/**
 * The code-free pairing link and Active invites. Let a device in shows a link to copy, with no code, and Show QR
 * for the same invitation; the link survives a tab switch, a way picked and back, and the dialog closing (a reopened
 * dialog shows the same one). Use another computer takes a pasted link with no code field; a sent link (kind 2) still
 * asks for six digits. Settings → Devices lists each open invitation with Copy and Revoke and its Allow, and drops it
 * when it is used or expires. The daemon is stubbed at `platformRequest`; the status it gives holds the open
 * invitations, as the main process keeps them.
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
const { InviteAskNotifier } = await import('../../src/renderer/components/netEngine/ActiveInvites')

const ADDRESS = '192.168.1.20:47100'
const uriOf = (invitation: string) => `mousse://pair?n=Office#${invitation.toUpperCase()}AAAAAAAAAAAA`
const KIND2 = 'mousse://pair#BBBBBBBBBBBBBBBBBBBBBBBBBBBB'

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
      features: ['invite-way', 'route-readiness', 'pair-with-ip'],
      ...initial
    }
  }
  const calls: Array<[string, any]> = []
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
        return params.ticket === KIND2
          ? { invitation: 'inv-k2', kind: 2, destinations: [], shareable: [] }
          : { invitation: 'inv-k1', kind: 1, name: 'Office', destinations: [], shareable: [] }
      case 'netEngine.join.check':
        return { kind: 1, name: 'Office', hints: [{ route: `tcp://${ADDRESS}`, way: 'lan', eligibility: 'automatic', local: 'interface_present' }] }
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
      onPairLink: () => () => undefined
    },
    window: { focusMain: vi.fn(async () => undefined) },
    profiles: { list: async () => ({ defaultProfileId: 'p1', profiles: [] }), bind: vi.fn() }
  }
  return {
    state,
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
const qr = () => document.querySelector('[aria-label="Pairing QR code"]')
const linkCalls = (d: ReturnType<typeof daemon>) =>
  d.called('netEngine.invite').filter((params) => params?.kind !== 'direct')

/** Let a device in, rendered again with the daemon's status each time it changes. */
async function letIn(d: ReturnType<typeof daemon>) {
  const render = () =>
    root.render(createElement(LetDeviceInDialog, { status: d.state.status, onClose: () => undefined, onSetUp: () => undefined }))
  await act(async () => render())
  await flush()
  return async () => {
    await act(async () => render())
    await flush()
  }
}

describe('Let a device in → Link', () => {
  it('shows a code-free link with Copy, its time left, and Show QR for the same invitation', async () => {
    const writeText = vi.fn(async () => undefined)
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
    const d = daemon()
    await letIn(d)
    expect(linkCalls(d)).toEqual([{ way: 'lan' }])
    expect(field('Link')?.value).toBe(uriOf('link1'))
    expect(text()).toMatch(/Used once · expires in (9|10):\d\d/)
    // No code: nothing to read out, nothing to type.
    expect(document.querySelector('[aria-label="Code"]')).toBeNull()
    expect(text()).not.toMatch(/\d{3} \d{3}/)
    await click(button('Copy link'))
    expect(writeText).toHaveBeenCalledWith(uriOf('link1'))

    expect(qr()).toBeNull()
    await click(button('Show QR'))
    expect(qr()).toBeTruthy()
    // The QR code holds the same invitation: no second one was made, and the link stays.
    expect(linkCalls(d)).toHaveLength(1)
    expect(field('Link')?.value).toBe(uriOf('link1'))
    await click(button('Hide QR'))
    expect(qr()).toBeNull()
  })

  it('keeps the link through a tab switch and a way picked and back', async () => {
    const d = daemon()
    const again = await letIn(d)
    await click(radio('Pair with IP'))
    await again()
    expect(text()).toContain('K7QM-2XPA-9RTE')
    await click(radio('Link'))
    await again()
    expect(field('Link')?.value).toBe(uriOf('link1'))

    // Pick another way: a link for Tailscale; back on the same network, its link is the first one again.
    await click(button('Pick another way'))
    expect(text()).toContain('How will it connect?')
    await click(radio('Tailscale'))
    await click(button('Make link'))
    await again()
    expect(text()).toContain('Connects over Tailscale')
    expect(field('Link')?.value).toBe(uriOf('link3'))
    await click(button('Pick another way'))
    await click(radio('Same'))
    await click(button('Make link'))
    await again()
    expect(field('Link')?.value).toBe(uriOf('link1'))
    expect(linkCalls(d)).toEqual([{ way: 'lan' }, { way: 'tailnet' }])
    // Nothing was ended on the way.
    expect(d.called('netEngine.invite.cancel')).toEqual([])
  })

  it('keeps the link open when the dialog closes, and a reopened dialog shows the same one', async () => {
    const d = daemon()
    await letIn(d)
    act(() => root.unmount())
    root = createRoot(host)
    await flush()
    expect(d.called('netEngine.invite.cancel')).toEqual([])
    await letIn(d)
    expect(linkCalls(d)).toHaveLength(1)
    expect(d.called('netEngine.invite.code')).toEqual([{ invitation: 'link1' }])
    expect(field('Link')?.value).toBe(uriOf('link1'))
  })

  it('makes a new link once the one shown is revoked elsewhere', async () => {
    const d = daemon()
    const again = await letIn(d)
    // The status lists it, then no longer does.
    await again()
    await d.changed({ invites: [] })
    await again()
    expect(linkCalls(d)).toHaveLength(2)
    expect(field('Link')?.value).toBe(uriOf('link2'))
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
  const join = async () => {
    root.render(createElement(UseComputerDialog, { status: daemon().state.status, onClose: () => undefined }))
    await flush()
  }

  it('opens on the link, and a pasted code-free link goes to Connect with no code field', async () => {
    await act(async () => join())
    await paste(uriOf('link1'))
    expect(button('Connect')).toBeTruthy()
    expect(document.querySelector('[aria-label^="Digit "]')).toBeNull()
    expect(document.querySelector('[aria-label="Code"]')).toBeNull()
  })

  it('still takes a sent link (kind 2) to its own step, which asks for the six digits', async () => {
    await act(async () => join())
    await paste(KIND2)
    expect(text()).toContain('Use the computer in this link from here?')
    expect(button('Connect')).toBeTruthy()
  })
})

describe('Settings → Devices → Active invites', () => {
  const row = (title: string) =>
    [...document.querySelectorAll<HTMLElement>('.settings-item')].find((item) => item.textContent?.includes(title))
  const expiresAt = () => Math.floor(Date.now() / 1000) + 300

  it('lists each open invitation with its kind, way and time left, Copy and Revoke', async () => {
    const writeText = vi.fn(async () => undefined)
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
    const d = daemon({
      invites: [
        { invitation: 'link9', kind: 'link', way: 'lan', expiresAt: expiresAt() },
        { invitation: 'ip9', kind: 'ip', way: 'tailnet', expiresAt: expiresAt(), attemptsLeft: 4 }
      ]
    })
    await act(async () => root.render(createElement(EngineDevicesSection)))
    await flush()
    expect(text()).toContain('Active invites')
    expect(row('Link · Same Wi-Fi')?.textContent).toMatch(/Expires in [45]:\d\d/)
    expect(row('Pair with IP · Tailscale')?.textContent).toContain('4 tries left')
    // Copy gets the link only when asked: the status never holds it.
    await click(row('Link · Same Wi-Fi')!.querySelector<HTMLButtonElement>('[aria-label="Copy link"]'))
    expect(d.called('netEngine.invite.code')).toEqual([{ invitation: 'link9' }])
    expect(writeText).toHaveBeenCalledWith(uriOf('link9'))

    await click(row('Pair with IP · Tailscale')!.querySelector<HTMLButtonElement>('[aria-label="Revoke"]'))
    expect(d.called('netEngine.invite.cancel')).toEqual([{ invitation: 'ip9' }])
    expect(row('Pair with IP · Tailscale')).toBeUndefined()

    // Used, or expired: the main process drops it, and so does the list; none left, no group.
    await d.changed({ invites: [] })
    expect(text()).not.toContain('Active invites')
  })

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

  it('notifies once of a device asking in on an invite no dialog shows, and opens Active invites from it', async () => {
    const shown: Array<{ title: string; onclick?: () => void }> = []
    class FakeNotification {
      onclick?: () => void
      constructor(title: string) {
        shown.push(this as unknown as { title: string })
        ;(this as unknown as { title: string }).title = title
      }
    }
    vi.stubGlobal('Notification', FakeNotification)
    const d = daemon({ invites: [{ invitation: 'link9', kind: 'link', way: 'lan', expiresAt: expiresAt() }] })
    await act(async () => root.render(createElement(InviteAskNotifier)))
    await flush()
    await d.changed({ approvals: [{ request: 'r1', invitation: 'link9', name: 'Laptop', device: '0a1b' }] })
    await d.changed({ approvals: [{ request: 'r1', invitation: 'link9', name: 'Laptop', device: '0a1b' }] })
    expect(shown.map((item) => item.title)).toEqual(['Laptop wants to join'])
    shown[0]!.onclick?.()
    expect((window as unknown as { mousse: { window: { focusMain: ReturnType<typeof vi.fn> } } }).mousse.window.focusMain).toHaveBeenCalled()
  })

  it('raises no notification for a request the open dialog shows', async () => {
    const shown: string[] = []
    vi.stubGlobal(
      'Notification',
      class {
        constructor(title: string) {
          shown.push(title)
        }
      }
    )
    const d = daemon()
    const render = () =>
      root.render(
        createElement(
          'div',
          null,
          createElement(InviteAskNotifier),
          createElement(LetDeviceInDialog, { status: d.state.status, onClose: () => undefined, onSetUp: () => undefined })
        )
      )
    await act(async () => render())
    await flush()
    await d.changed({ approvals: [{ request: 'r1', invitation: 'link1', name: 'Laptop', device: '0a1b' }] })
    await act(async () => render())
    await flush()
    expect(text()).toContain('Let Laptop use this computer?')
    expect(shown).toEqual([])
  })
})
