// @vitest-environment jsdom
/**
 * Settings → Computer use: says whether Cua Driver is installed (with its version), installs it on a click (which also
 * turns agents' computer use on once the driver runs), lets the person choose a driver file or go back to finding it,
 * and switches agents' computer use, saving the whole setting.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ComputerUseSettings } from '../../src/renderer/components/settings/ComputerUseSettings'
import type { ComputerUseStatus } from '../../src/shared/computerUse'
import { getDefaultSettings, type MousseSettings } from '../../src/shared/settings'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let host: HTMLElement

const missing: ComputerUseStatus = { state: 'missing', enabled: true, installable: true, installCommand: 'curl -fsSL https://cua.ai/driver/install.sh | bash' }
const found: ComputerUseStatus = { state: 'found', enabled: true, installable: true, path: '/home/me/.local/bin/cua-driver', source: 'default', version: '0.38.0' }

function bridge(first: ComputerUseStatus, afterInstall: ComputerUseStatus, chosen: string | null = null) {
  const request = vi.fn(async (method: string) => (method === 'computerUse.install' ? afterInstall : first))
  ;(window as unknown as { mousse: unknown }).mousse = { platformRequest: { request }, computerUse: { chooseDriver: vi.fn(async () => chosen) } }
  return request
}

async function show(settings: MousseSettings = getDefaultSettings()) {
  const onUpdate = vi.fn(async () => undefined)
  await act(async () => root.render(createElement(ComputerUseSettings, { settings, onUpdate })))
  return onUpdate
}

const button = (name: string) => Array.from(host.querySelectorAll('button')).find((entry) => entry.textContent === name || entry.getAttribute('aria-label') === name)
const click = async (target: Element | undefined) => { await act(async () => { (target as HTMLElement).click() }) }

beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

describe('Settings → Computer use', () => {
  it.each([
    ['runs', found, true],
    ['failed', { ...found, error: 'The installer failed: network down' }, false]
  ] as const)('turns "Agents can use this computer" on when the driver Install put there %s', async (_name, afterInstall, turnsOn) => {
    bridge(missing, afterInstall)
    const base = getDefaultSettings()
    const onUpdate = await show({ ...base, agentAccess: { ...base.agentAccess, computerUse: false } })
    await click(button('Install'))
    if (turnsOn) expect(onUpdate).toHaveBeenCalledExactlyOnceWith({ agentAccess: expect.objectContaining({ computerUse: true }) })
    else expect(onUpdate).not.toHaveBeenCalled()
  })
})
