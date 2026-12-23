// @vitest-environment jsdom
/**
 * Settings → Providers with local model servers, mounted over a fake bridge: Add provider → Local models finds the
 * servers only when its step opens, connects one (a key field only after a 401, plain http to another machine only
 * after consent) and adds its `pi:local-*` entry; a local model's row sets its window and checks its tools; the page
 * reads local servers' lists again when it opens, and no other entry's.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ProvidersSettings } from '../../src/renderer/components/providers/ProvidersSettings'
import { resetLocalRefreshes } from '../../src/renderer/lib/localModels'
import type { InstanceSnapshot, ProviderSnapshotsEvent } from '../../src/shared/harness/status'
import type { InstanceModel } from '../../src/shared/harness/types'
import type { LocalConnectInput, LocalConnectResult, LocalModelFacts, LocalServerRow } from '../../src/shared/localServers'
import { getDefaultSettings } from '../../src/shared/settings'
import { snapshot } from '../providerSnapshotFixture'

const model = (id: string, local: LocalModelFacts, contextWindow?: number): InstanceModel => ({
  id,
  label: id,
  source: 'catalog',
  capabilities: { efforts: [], images: local.images, ...(contextWindow ? { contextWindow } : {}) },
  hidden: false,
  favorite: false,
  local
})

const ollamaEntry = (): InstanceSnapshot =>
  snapshot({
    instanceId: 'pi:local-ollama',
    driver: 'pi',
    displayName: 'Ollama',
    builtIn: false,
    auth: { state: 'signed_in' },
    models: {
      entries: [
        model('qwen3:8b', { tools: 'reported', images: false, loadedWindow: 32768 }, 32768),
        model('llama3.2:1b', { tools: 'none', images: false, loadedWindow: 8192 }, 8192),
        model('gpt-oss:120b-cloud', { tools: 'passed', images: true, cloud: true, loadedWindow: 131072 }, 131072),
        model('phi3:medium', { tools: 'unknown', images: false })
      ],
      source: 'live'
    }
  })

/** A server that answered with no models yet (nothing pulled, or nothing loaded): still a local entry. */
const emptyEntry = (): InstanceSnapshot =>
  snapshot({ instanceId: 'pi:local-box-lan-8000', driver: 'pi', displayName: 'box.lan', builtIn: false, auth: { state: 'signed_in' }, models: { entries: [], source: 'live' } })

/** A model API on the same driver: not a local server, so never read again by the page opening. */
const apiEntry = (): InstanceSnapshot =>
  snapshot({ instanceId: 'pi:openrouter', driver: 'pi', displayName: 'OpenRouter', builtIn: false, auth: { state: 'signed_in' }, models: { entries: [], source: 'live' } })

const ROWS: LocalServerRow[] = [
  { kind: 'ollama', label: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1', state: 'running', count: 6 },
  { kind: 'lmstudio', label: 'LM Studio', state: 'not_running' },
  { kind: 'unsloth', label: 'Unsloth Studio', baseUrl: 'http://127.0.0.1:8888/v1', state: 'needs_key' }
]

const ok = (providerId: string): LocalConnectResult => ({ ok: true, providerId, label: providerId, kind: 'openai', count: 1 })

describe('Settings → Providers: local model servers', () => {
  let host: HTMLDivElement
  let root: Root
  let entries: InstanceSnapshot[]
  let instances: Record<string, ReturnType<typeof vi.fn>>
  let local: {
    detect: ReturnType<typeof vi.fn<() => Promise<LocalServerRow[]>>>
    connect: ReturnType<typeof vi.fn<(input: LocalConnectInput) => Promise<LocalConnectResult>>>
    setModel: ReturnType<typeof vi.fn>
    checkTools: ReturnType<typeof vi.fn>
  }

  const settle = async () => {
    for (let round = 0; round < 6; round += 1) await act(async () => { await new Promise((done) => setTimeout(done, 0)) })
  }
  const text = () => document.body.textContent ?? ''
  const buttons = () => [...document.body.querySelectorAll<HTMLButtonElement>('button')]
  const button = (label: string) => buttons().find((item) => item.textContent?.trim() === label)
  const click = async (element: Element | undefined | null) => {
    if (!element) throw new Error('nothing to click')
    await act(async () => { element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })) })
    await settle()
  }
  const type = async (label: string, value: string) => {
    const input = document.body.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)
    if (!input) throw new Error(`no field ${label}`)
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }
  const enter = async (label: string) => {
    const input = document.body.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!
    await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
    await settle()
  }
  /** The row of a server in the Local models step, by the name it starts with. */
  const row = (name: string) => [...document.body.querySelectorAll('.prov-wizard .settings-item')].find((item) => item.textContent?.startsWith(name))
  const rowButton = (name: string, label: string) => [...(row(name)?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find((item) => item.textContent?.trim() === label)
  const openLocalModels = async () => {
    await click(button('Add provider'))
    await click([...document.body.querySelectorAll('.prov-choice')].find((item) => item.textContent?.includes('Local models')))
    await click(button('Next'))
  }
  const dialogOpen = () => document.body.querySelector('.prov-wizard') !== null

  beforeEach(async () => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    resetLocalRefreshes()
    entries = [snapshot(), ollamaEntry(), emptyEntry(), apiEntry()]
    instances = {
      add: vi.fn(async (input: { config?: { provider?: string } }) =>
        snapshot({ instanceId: `pi:${input.config!.provider!}`, driver: 'pi', displayName: input.config!.provider!, builtIn: false })),
      setEnabled: vi.fn(async (instanceId: string) => entries.find((entry) => entry.instanceId === instanceId) ?? snapshot()),
      recheck: vi.fn(async () => snapshot()),
      refreshModels: vi.fn(async (instanceId: string) => entries.find((entry) => entry.instanceId === instanceId)!)
    }
    local = {
      detect: vi.fn(async () => ROWS),
      connect: vi.fn(async (input: LocalConnectInput) => ok(input.address.includes('11434') ? 'local-ollama-2' : 'local-server')),
      setModel: vi.fn(async () => true),
      checkTools: vi.fn(async () => ({ ok: true, tools: 'passed' }))
    }
    ;(window as unknown as { mousse: unknown }).mousse = {
      platform: 'darwin',
      providers: {
        snapshots: async () => entries,
        onSnapshots: (_listener: (event: ProviderSnapshotsEvent) => void) => () => {},
        onOperation: () => () => {},
        catalog: { addOptions: async () => [] },
        registry: { search: async () => [] },
        instances,
        local
      }
    }
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
    act(() => root.render(createElement(ProvidersSettings, {
      settings: getDefaultSettings(),
      refreshProviderData: async () => ({ opts: { themes: [], accentColors: [], llmProviders: [], agentTypes: [] } as never }),
      updateSettings: async () => {},
      ensureValidProviderSelection: async (next) => next
    })))
    await settle()
  })

  afterEach(() => {
    act(() => root.unmount())
    host.remove()
  })

  it('plain http to another machine is asked once: Connect anyway sends the consent', async () => {
    local.connect.mockResolvedValueOnce({ ok: false, problem: 'cleartext_consent', message: 'Prompts go over the network unencrypted.' })
    await openLocalModels()
    await click(button('Enter server address'))
    await type('Server address', 'http://192.168.1.20:11434')
    await click(rowButton('Server address', 'Connect'))
    expect(row('Server address')?.textContent).toContain('Prompts go over the network unencrypted.')
    expect(instances.add).not.toHaveBeenCalled()
    await click(rowButton('Server address', 'Connect anyway'))
    expect(local.connect).toHaveBeenLastCalledWith({ address: 'http://192.168.1.20:11434', allowCleartext: true })
    expect(instances.add).toHaveBeenCalledTimes(1)
  })

  it('plain http agreed to stays agreed through the key a 401 then asks for', async () => {
    local.connect
      .mockResolvedValueOnce({ ok: false, problem: 'cleartext_consent', message: 'Prompts go over the network unencrypted.' })
      .mockResolvedValueOnce({ ok: false, problem: 'needs_key', message: 'This server needs its key.' })
    await openLocalModels()
    await click(button('Enter server address'))
    await type('Server address', 'http://192.168.1.20:8000')
    await click(rowButton('Server address', 'Connect'))
    await click(rowButton('Server address', 'Connect anyway'))
    expect(local.connect).toHaveBeenLastCalledWith({ address: 'http://192.168.1.20:8000', allowCleartext: true })
    // One click with the key connects: no second Connect anyway.
    await type('Server key', 'secret')
    await click(rowButton('Server address', 'Connect'))
    expect(local.connect).toHaveBeenLastCalledWith({ address: 'http://192.168.1.20:8000', apiKey: 'secret', allowCleartext: true })
    expect(instances.add).toHaveBeenCalledWith({ driver: 'pi', config: { provider: 'local-server' } })
  })

  describe('OpenAI-compatible API', () => {
    const openEndpoint = async () => {
      await click(button('Add provider'))
      const group = document.body.querySelector('[role="radiogroup"][aria-label="API keys"]')
      await click([...(group?.querySelectorAll('.prov-choice') ?? [])].find((item) => item.textContent?.includes('OpenAI-compatible API')))
      await click(button('Next'))
    }

    it('keeps the key for another path at the same address, and never sends it to another address', async () => {
      local.connect.mockResolvedValue({ ok: false, problem: 'not_a_model_server', message: 'Not a model list.' })
      await openEndpoint()
      await type('Base URL', 'https://api.example.com')
      await type('API key', 'sk-hosted')
      await click(button('Connect'))
      // The base needed its /v1: the same API, so its key stays.
      await type('Base URL', 'https://api.example.com/v1')
      await click(button('Connect'))
      expect(local.connect).toHaveBeenLastCalledWith({ address: 'https://api.example.com/v1', apiKey: 'sk-hosted', hosted: true })
      // Another host is another API: the key is cleared, not sent there.
      await type('Base URL', 'https://other.example.net/v1')
      expect(document.body.querySelector<HTMLInputElement>('input[aria-label="API key"]')?.value).toBe('')
      await click(button('Connect'))
      expect(local.connect).toHaveBeenLastCalledWith({ address: 'https://other.example.net/v1', hosted: true })
      expect(instances.add).not.toHaveBeenCalled()
    })
  })

})
