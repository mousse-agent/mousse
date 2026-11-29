// @vitest-environment jsdom
/**
 * A Codex entry's "Codex settings" (docs/plans/codex-own-provider.md, slice 2): the config.toml rows
 * the service reads, a choice for a setting with fixed values, a base URL checked before it is sent,
 * the key only masked, and the one question before a file shared with the terminal changes.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AgentEditor } from '../../src/renderer/components/providers/ProviderEditor'
import type { InstanceActions } from '../../src/renderer/components/providers/CliSections'
import type { ModelRouteView } from '../../src/shared/harness/modelRoute'
import { describeStatus, type InstanceSnapshot } from '../../src/shared/harness/status'
import type { VendorSettingsView } from '../../src/shared/harness/vendorSettings'
import { snapshot } from '../providerSnapshotFixture'

const PATH = '/tmp/fake-home/.codex/config.toml'
const SANDBOXES = ['read-only', 'workspace-write', 'danger-full-access']
const view = (patch: Partial<VendorSettingsView> = {}): VendorSettingsView => ({
  vendor: 'Codex',
  path: PATH,
  shared: true,
  confirmed: false,
  exists: true,
  revision: 'r1',
  entries: [
    { key: 'model', label: 'Default model', secret: false, value: 'gpt-5.5' },
    { key: 'sandbox_mode', label: 'Sandbox', secret: false, options: SANDBOXES, value: 'read-only' }
  ],
  addable: [
    { key: 'provider.base_url', label: 'Model provider base URL', secret: false, url: true },
    { key: 'model_reasoning_effort', label: 'Reasoning effort', secret: false, options: ['minimal', 'low', 'medium', 'high', 'xhigh'] }
  ],
  ...patch
})

const noop = async () => {}
const actions = { configure: noop, enable: noop, install: noop, cancelInstall: noop, update: noop, signIn: noop, signOut: noop, recheck: noop, allowKnownProblem: noop, removeInstall: async () => ({ removed: true }) } as unknown as InstanceActions

describe("a Codex entry's Codex settings", () => {
  let host: HTMLDivElement
  let root: Root
  let vendorSettings: ReturnType<typeof vi.fn>
  let setVendorSetting: ReturnType<typeof vi.fn>
  const entry: InstanceSnapshot = snapshot({ instanceId: 'codex', driver: 'codex', displayName: 'Codex', config: { home: 'default', args: [], env: {} }, settingsFile: { path: PATH, shared: true, revision: 1 } })
  const settle = async () => {
    for (let round = 0; round < 6; round += 1) await act(async () => { await new Promise((done) => setTimeout(done, 0)) })
  }
  const combo = (name: string) => [...document.querySelectorAll<HTMLButtonElement>('[role="combobox"]')].find((item) => item.getAttribute('aria-label') === name)
  const pick = async (name: string, option: string) => {
    await act(async () => combo(name)!.click())
    const item = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((each) => each.textContent === option)!
    await act(async () => item.click())
    await settle()
  }
  const button = (text: string) => [...document.body.querySelectorAll('button')].find((item) => item.textContent === text)

  beforeEach(() => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    vendorSettings = vi.fn(async () => view())
    setVendorSetting = vi.fn(async () => view({ confirmed: true, revision: 'r2' }))
    ;(window as unknown as { mousse: unknown }).mousse = {
      platform: 'linux',
      dialog: { pickExecutable: async () => null },
      providers: { instances: { vendorSettings, setVendorSetting, modelRoute: async (): Promise<ModelRouteView> => ({ kind: 'chatgpt' }) } }
    }
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
  })
  afterEach(() => {
    act(() => root.unmount())
    host.remove()
  })

  it('is titled for Codex and saves a choice after asking once about the terminal', async () => {
    act(() => root.render(createElement(AgentEditor, { snapshot: entry, status: describeStatus(entry), actions, onSaveModelPrefs: noop, onRefreshModels: noop })))
    await settle()
    expect(host.textContent).toContain('Codex settings')
    expect(host.textContent).not.toContain('Claude')
    await pick('Sandbox', 'workspace-write')
    expect(document.body.textContent).toContain('This also changes Codex in your terminal.')
    expect(setVendorSetting).not.toHaveBeenCalled()
    await act(async () => button('Change it')!.click())
    await settle()
    expect(setVendorSetting).toHaveBeenCalledWith({ instanceId: 'codex', key: 'sandbox_mode', value: 'workspace-write', expectedRevision: 'r1', confirmShared: true })
  })

  it('adds a setting with fixed values as a choice, and checks a base URL before sending it', async () => {
    vendorSettings.mockImplementation(async () => view({ confirmed: true }))
    act(() => root.render(createElement(AgentEditor, { snapshot: entry, status: describeStatus(entry), actions, onSaveModelPrefs: noop, onRefreshModels: noop })))
    await settle()
    await pick('Add setting', 'Reasoning effort')
    await pick('Reasoning effort', 'high')
    expect(setVendorSetting).toHaveBeenLastCalledWith({ instanceId: 'codex', key: 'model_reasoning_effort', value: 'high', expectedRevision: 'r1' })

    await pick('Add setting', 'Model provider base URL')
    const field = host.querySelector<HTMLInputElement>('input[aria-label="Model provider base URL"]')!
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    act(() => {
      field.focus()
      setter.call(field, 'llm dot example')
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => field.blur())
    await settle()
    expect(host.textContent).toContain('Enter a full URL')
    expect(setVendorSetting).toHaveBeenCalledTimes(1)
  })
})
