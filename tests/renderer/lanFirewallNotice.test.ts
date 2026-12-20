// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LanFirewallNotice } from '../../src/renderer/components/netEngine/LanFirewallNotice'
import type { LanFirewallStatus } from '../../src/shared/netEngine/lanFirewall'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root

async function mountWith(status: LanFirewallStatus, openSettings = vi.fn().mockResolvedValue(true)) {
  ;(window as unknown as { mousse?: unknown }).mousse = {
    lanFirewall: { status: vi.fn().mockResolvedValue(status), openSettings }
  }
  await act(async () => {
    root.render(createElement(LanFirewallNotice))
  })
  return { openSettings }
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
})
