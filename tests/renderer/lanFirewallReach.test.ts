// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ReachSection } from '../../src/renderer/components/netEngine/ReachSection'
import type { NetEngineStatus } from '../../src/shared/netEngine/local'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let container: HTMLDivElement
const firewallStatus = vi.fn()
const openSettings = vi.fn()
const request = vi.fn()

async function renderReach(lan: boolean) {
  const status = { on: true, reach: { lan, tailnet: false, public: [], tunnels: [] } } as NetEngineStatus
  await act(async () => {
    root.render(createElement(ReachSection, {
      status,
      onChanged: () => {},
      onSendLink: () => {},
      onCloudflareSetup: () => {}
    }))
  })
}

const firewallButton = () => [...container.querySelectorAll('button')]
  .find((button) => button.textContent === 'Open firewall settings')

beforeEach(() => {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  firewallStatus.mockReset().mockResolvedValue('blocked')
  openSettings.mockReset().mockResolvedValue(true)
  request.mockReset().mockResolvedValue({})
  vi.stubGlobal('mousse', {
    platform: 'win32',
    lanFirewall: { status: firewallStatus, openSettings },
    platformRequest: { request }
  })
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

describe('Same Wi-Fi or network on Windows', () => {
  it('checks after LAN is enabled and offers the Windows repair guide for a confirmed block', async () => {
    await renderReach(false)
    expect(firewallStatus).not.toHaveBeenCalled()
    await renderReach(true)
    expect(container.textContent).toContain('Windows Firewall blocks Mousse on private networks')
    const button = firewallButton()
    expect(button).toBeDefined()
    await act(async () => button!.click())
    expect(openSettings).toHaveBeenCalledOnce()
    firewallStatus.mockResolvedValue('clear')
    await act(async () => window.dispatchEvent(new Event('focus')))
    expect(firewallButton()).toBeUndefined()
    expect(container.textContent).not.toContain('Windows Firewall blocks Mousse')
  })

  it('rechecks after focus returns while an earlier policy read is pending', async () => {
    let finishPreviousCheck!: (status: string) => void
    const previousCheck = new Promise<string>((resolve) => { finishPreviousCheck = resolve })
    firewallStatus.mockReturnValueOnce(previousCheck).mockResolvedValueOnce('clear')
    await renderReach(true)
    await act(async () => {
      window.dispatchEvent(new Event('focus'))
      window.dispatchEvent(new Event('focus'))
    })
    expect(firewallStatus).toHaveBeenCalledOnce()
    await act(async () => finishPreviousCheck('blocked'))
    expect(firewallStatus).toHaveBeenCalledTimes(2)
    expect(container.textContent).not.toContain('Windows Firewall blocks Mousse')
  })

  it.each(['needs-admin', 'managed'])('explains who can repair %s blocks without an unusable shortcut', async (status) => {
    firewallStatus.mockResolvedValue(status)
    await renderReach(true)
    expect(container.textContent).toContain('administrator')
    expect(firewallButton()).toBeUndefined()
  })

  it('keeps manual guidance available if Windows settings cannot open', async () => {
    openSettings.mockResolvedValue(false)
    await renderReach(true)
    await act(async () => firewallButton()!.click())
    expect(container.textContent).toContain('Allow an app through Windows Firewall')
    expect(firewallButton()?.disabled).toBe(false)
  })

  it.each(['clear', 'unknown'])('shows no firewall warning when the result is %s', async (status) => {
    firewallStatus.mockResolvedValue(status)
    await renderReach(true)
    expect(container.textContent).not.toContain('Windows Firewall')
  })

  it('does not query Windows policies on another platform', async () => {
    vi.stubGlobal('mousse', { ...window.mousse, platform: 'darwin' })
    await renderReach(true)
    expect(firewallStatus).not.toHaveBeenCalled()
  })
})
