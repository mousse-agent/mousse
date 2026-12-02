// @vitest-environment jsdom
/**
 * Settings → Providers lists a saved Grok CLI entry (replaced by Grok Build) as off, says why, and gives it no switch
 * to turn on; Grok Build beside it keeps its own switch.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ProvidersSettings } from '../../src/renderer/components/providers/ProvidersSettings'
import type { InstanceSnapshot } from '../../src/shared/harness/status'
import { getDefaultSettings } from '../../src/shared/settings'
import { snapshot } from '../providerSnapshotFixture'

describe('Settings → Providers with a replaced entry', () => {
  let host: HTMLDivElement
  let root: Root
  let entries: InstanceSnapshot[]

  const settle = async () => {
    for (let round = 0; round < 6; round += 1) await act(async () => { await new Promise((done) => setTimeout(done, 0)) })
  }
  const toggle = (name: string) => document.body.querySelector<HTMLElement>(`[aria-label="Enable ${name}"]`)

  beforeEach(() => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    entries = [
      snapshot({ instanceId: 'cursor', driver: 'cursor', displayName: 'Grok Build', builtIn: false }),
      snapshot({
        instanceId: 'grok',
        driver: 'grok',
        displayName: 'Grok CLI',
        builtIn: false,
        enabled: { device: false, effective: false, setBy: 'device' },
        runs: { state: 'no', failure: 'replaced', message: 'Grok Build replaced it. Choose Grok Build or another model to keep chatting. Your chats stay.' },
        nextStep: undefined
      })
    ]
    ;(window as unknown as { mousse: unknown }).mousse = {
      platform: 'linux',
      dialog: { pickExecutable: async () => null },
      providers: {
        snapshots: async () => entries,
        onSnapshots: () => () => {},
        onOperation: () => () => {},
        openLoginUrl: async () => ({ ok: true }),
        catalog: { addOptions: async () => [] },
        registry: { search: async () => [] },
        instances: { recheck: async (instanceId: string) => entries.find((entry) => entry.instanceId === instanceId) }
      }
    }
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
  })

  afterEach(() => {
    act(() => root.unmount())
    host.remove()
  })

  it('shows the Grok CLI off with the reason, its switch locked, and Grok Build free to toggle', async () => {
    act(() => root.render(createElement(ProvidersSettings, {
      settings: getDefaultSettings(),
      refreshProviderData: async () => ({ opts: { themes: [], accentColors: [], llmProviders: [], agentTypes: [] } as never }),
      updateSettings: async () => {},
      ensureValidProviderSelection: async (next) => next
    })))
    await settle()
    const locked = toggle('Grok CLI')
    expect(locked).not.toBeNull()
    expect(locked!.getAttribute('aria-checked')).toBe('false')
    expect(locked!.hasAttribute('disabled') || locked!.getAttribute('aria-disabled') === 'true').toBe(true)
    const build = toggle('Grok Build')
    expect(build!.hasAttribute('disabled') || build!.getAttribute('aria-disabled') === 'true').toBe(false)
    // The row says Disabled; the reason is its tooltip.
    const status = locked!.closest('.prov-item')!.querySelector('.prov-status')!
    expect(status.textContent).toBe('Disabled')
    expect(status.getAttribute('title')).toContain('Grok Build replaced it.')
    // Opened, it has no Models section to refresh; Grok Build keeps its own.
    await act(async () => { locked!.closest('.prov-item')!.querySelector<HTMLButtonElement>('.prov-item-hit')!.click() })
    await settle()
    expect(document.body.querySelector('.prov-models-section')).toBeNull()
    await act(async () => { toggle('Grok Build')!.closest('.prov-item')!.querySelector<HTMLButtonElement>('.prov-item-hit')!.click() })
    await settle()
    expect(document.body.querySelector('.prov-models-section')).not.toBeNull()
  })
})
