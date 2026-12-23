// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LanAccessNotice } from '../../src/renderer/components/netEngine/LanAccessNotice'
import type { LanFirewallStatus } from '../../src/shared/netEngine/lanFirewall'
import { LOCAL_NETWORK_DENIED_SUMMARY, type NetEngineStatus } from '../../src/shared/netEngine/local'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root

async function mountWith(status: LanFirewallStatus, openSettings = vi.fn().mockResolvedValue(true)) {
  ;(window as unknown as { mousse?: unknown }).mousse = {
    platform: 'win32',
    lanFirewall: { status: vi.fn().mockResolvedValue(status), openSettings }
  }
  await act(async () => {
    root.render(createElement(LanAccessNotice, { status: { enabled: true, on: true, helper: { state: 'running' }, devices: [], approvals: [], workOnThreads: true } }))
  })
  return { openSettings }
}

async function mountMac(
  lanAccess: NetEngineStatus['lanAccess'],
  devices: NetEngineStatus['devices'] = [],
  openLocalNetworkSettings = vi.fn().mockResolvedValue(true),
  restartService = vi.fn().mockResolvedValue({ ok: true, previousPid: 100, nextPid: 200 })
) {
  ;(window as unknown as { mousse?: unknown }).mousse = {
    platform: 'darwin',
    lanAccess: { openLocalNetworkSettings, restartService }
  }
  await act(async () => {
    root.render(createElement(LanAccessNotice, {
      status: { enabled: true, on: true, helper: { state: 'running' }, devices, approvals: [], workOnThreads: true, lanAccess }
    }))
  })
  return { openLocalNetworkSettings, restartService }
}

beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  delete (window as unknown as { mousse?: unknown }).mousse
})

describe('LanFirewallNotice', () => {
  it('warns plainly when Mousse or mousse-helper.exe is blocked on this network', async () => {
    const { openSettings } = await mountWith('blocked')
    expect(host.textContent).toContain('Windows Firewall blocks Mousse on this network')
    expect(host.textContent).toContain('mousse-helper.exe')
    const button = host.querySelector('button')
    expect(button?.textContent).toContain('Open firewall settings')
    await act(async () => {
      button?.click()
    })
    expect(openSettings).toHaveBeenCalledTimes(1)
    expect(host.textContent).toContain('Private or Public')
  })

  it('names both Mousse and mousse-helper.exe for managed and needs-admin states', async () => {
    await mountWith('needs-admin')
    expect(host.textContent).toContain('Windows Firewall blocks Mousse on this network')
    expect(host.textContent).toContain('mousse-helper.exe')
    expect(host.querySelector('button')).toBeNull()

    await mountWith('managed')
    expect(host.textContent).toContain('mousse-helper.exe')
    expect(host.textContent).toContain('administrator')
  })

  it('renders nothing when clear or unknown', async () => {
    await mountWith('clear')
    expect(host.textContent).toBe('')
    await mountWith('unknown')
    expect(host.textContent).toBe('')
  })

  it('warns on macOS when Local Network may be blocked and offers settings and service restart actions', async () => {
    const { openLocalNetworkSettings, restartService } = await mountMac({
      state: 'blocked',
      reason: 'local_network_denied',
      interfaces: ['en1'],
      errno: 'EHOSTUNREACH'
    })
    expect(host.textContent).toContain(LOCAL_NETWORK_DENIED_SUMMARY)
    expect(host.textContent).toContain('System Settings')
    const buttons = [...host.querySelectorAll('button')]
    const openBtn = buttons.find((b) => b.textContent?.includes('Open Local Network settings'))
    const restartBtn = buttons.find((b) => b.textContent?.includes('Restart service'))
    expect(openBtn).toBeTruthy()
    expect(restartBtn).toBeTruthy()
    await act(async () => {
      openBtn?.click()
      restartBtn?.click()
    })
    expect(openLocalNetworkSettings).toHaveBeenCalledTimes(1)
    expect(restartService).toHaveBeenCalledTimes(1)
  })

  it.each<[string, Partial<NetEngineStatus['devices'][number]>]>([
    ['this computer dialled', { route: 'lan' }],
    ['the device dialled', { direction: 'in', inbound: { ways: ['lan'], route: 'lan' } }]
  ])('gives no warning and nothing to fix while a connection %s runs over this network', async (_who, fields) => {
    const blocked = { state: 'blocked', reason: 'local_network_denied', interfaces: ['en1'], errno: 'EHOSTUNREACH' } as const
    await mountMac(blocked, [{ node: 'n1', name: 'Studio', shortId: 'a1', state: 'connected', online: true, ...fields }])
    expect(host.textContent).toContain('Connections on this network work')
    expect(host.querySelector('button, [role=status]')).toBeNull()
    await mountMac(blocked, [{ node: 'n1', name: 'Studio', shortId: 'a1', state: 'connected', online: true, route: 'tailnet' }])
    expect(host.querySelector('[role=status]')?.textContent).toBe(LOCAL_NETWORK_DENIED_SUMMARY)
  })

  it('renders nothing on macOS when Local Network is ok or absent', async () => {
    await mountMac({ state: 'ok' })
    expect(host.textContent).toBe('')
    await mountMac(undefined)
    expect(host.textContent).toBe('')
  })
})
