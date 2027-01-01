// @vitest-environment jsdom
/**
 * Slice 4 renderer UI checks (section 2 of test-the-claim: surfaces that handle secrets, consent migration,
 * and cross-page navigation).
 * - Settings → Skills & MCP → Web search shows route status, fallback disclosure, consented legacy migration, and
 *   Browse search extensions linking to Extensions → Marketplace filtered to `Search`.
 * - ExtensionKeyPoolGroup shows ordered keys, status, Check again, and Add key modal without ever exposing secrets.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ExtensionKeyPoolView, ExtensionSettingContribution, SearchSettingsView } from '../../src/shared/extensions/types'
import { ExtensionKeyPoolGroup } from '../../src/renderer/components/extensions/ExtensionKeyPoolGroup'
import { ShownComputerProvider, THIS_COMPUTER } from '../../src/renderer/components/extensions/extensionComputers'
import { SkillsMcpSettings } from '../../src/renderer/components/settings/SkillsMcpSettings'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { useExtensionsStore } from '../../src/renderer/stores/extensionsStore'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const EXA_ID = 'mousse.exa'

function makeSearchView(overrides: Partial<SearchSettingsView> = {}): SearchSettingsView {
  return {
    selection: { mode: 'extension', extensionId: EXA_ID, providerId: 'exa', fallbackToFree: true },
    providers: [
      {
        extensionId: EXA_ID,
        extensionName: 'Exa Search',
        providerId: 'exa',
        name: 'Exa',
        local: false,
        destinations: ['https://api.exa.ai'],
        keyPool: 'apiKeys',
        enabledKeyCount: 2,
        available: true
      }
    ],
    routeStatus: {
      activeRoute: `${EXA_ID}:exa`,
      usingFreeFallback: true,
      reason: 'All configured keys are exhausted.',
      lastEngine: 'free:parallel',
      updatedAt: '2027-01-01T00:00:00.000Z'
    },
    legacyKeys: ['exa'],
    migrationOffers: [
      { service: 'exa', extensionId: EXA_ID, providerId: 'exa', keyPool: 'apiKeys', extensionName: 'Exa Search' }
    ],
    freeDestinations: ['mcp.exa.ai', 'search.parallel.ai'],
    ...overrides
  }
}

function makePoolView(): ExtensionKeyPoolView {
  return {
    extensionId: EXA_ID,
    key: 'apiKeys',
    keys: [
      {
        id: 'k1',
        label: 'Personal',
        revision: 1,
        disabled: false,
        addedAt: '2027-01-01T00:00:00.000Z',
        updatedAt: '2027-01-01T00:00:00.000Z',
        availability: {
          keyId: 'k1',
          revision: 1,
          state: 'exhausted',
          reason: 'This Exa API key has reached its spending limit.',
          updatedAt: '2027-01-01T00:00:00.000Z'
        }
      },
      {
        id: 'k2',
        label: 'Work',
        revision: 1,
        disabled: false,
        addedAt: '2027-01-01T00:00:00.000Z',
        updatedAt: '2027-01-01T00:00:00.000Z',
        availability: {
          keyId: 'k2',
          revision: 1,
          state: 'available',
          updatedAt: '2027-01-01T00:00:00.000Z'
        }
      }
    ]
  }
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
  setter?.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

async function flushUi(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

describe('Search settings & ExtensionKeyPoolGroup UI', () => {
  const searchStatus = vi.fn(async () => makeSearchView())
  const searchSelect = vi.fn(async (sel) => makeSearchView({ selection: sel }))
  const migrateLegacyKey = vi.fn(async () => makeSearchView({ legacyKeys: [], migrationOffers: [] }))
  const keyPoolList = vi.fn(async () => makePoolView())
  const keyPoolAdd = vi.fn(async (_req) => makePoolView())
  const keyPoolCheckAgain = vi.fn(async () => ({
    ...makePoolView(),
    keys: makePoolView().keys.map((k) =>
      k.id === 'k1' ? { ...k, availability: { ...k.availability, probeRequested: true } } : k
    )
  }))

  let host: HTMLDivElement
  let root: Root

  beforeEach(() => {
    vi.clearAllMocks()
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
    useAppStore.setState({ settingsOpen: true, extensionsOpen: false })
    useExtensionsStore.setState({
      installed: [],
      keyPools: {},
      searchSettings: null,
      selectedExtensionId: null,
      pendingPlace: null
    })
    ;(window as unknown as { mousse: unknown }).mousse = {
      settings: { get: vi.fn(async () => ({})) },
      webTools: { clearApiKey: vi.fn(async () => ({ configured: false })) },
      extensions: {
        list: vi.fn(async () => ({ extensions: [], registries: [] })),
        search: { status: searchStatus, select: searchSelect, migrateLegacyKey },
        keyPool: {
          list: keyPoolList,
          add: keyPoolAdd,
          replace: vi.fn(async () => makePoolView()),
          update: vi.fn(async () => makePoolView()),
          reorder: vi.fn(async () => makePoolView()),
          remove: vi.fn(async () => makePoolView()),
          checkAgain: keyPoolCheckAgain
        }
      }
    }
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    host.remove()
  })

  it('shows route status, fallback disclosure, consent migration, and Browse search extensions filtering to Search', async () => {
    const client = {
      getSnapshot: vi.fn(async () => ({ skills: [], mcpServers: [] })),
      listSkills: vi.fn(async () => []),
      listMcpServers: vi.fn(async () => []),
      subscribe: vi.fn(() => () => undefined)
    } as never
    const settings = {
      integrations: {
        tools: { enabled: true, enabledTools: ['web_search', 'web_fetch'] },
        mcp: { enabled: true, enableForMainAgent: true, enableForAgents: {}, relay: { runtimes: {} } },
        skills: { enableForMainAgent: true, enableForAgents: {}, model: {} }
      }
    } as never

    await act(async () => {
      root.render(
        createElement(SkillsMcpSettings, {
          client,
          profileId: 'p1',
          projects: [],
          onProjectChange: () => undefined,
          settings,
          options: { llmProviders: [], agentTypes: [] } as never,
          onUpdate: async () => undefined
        })
      )
    })
    await flushUi()

    expect(host.textContent).toContain('Using free search (parallel)')
    expect(host.textContent).toContain('mcp.exa.ai, search.parallel.ai')

    // Consented legacy migration triggers migrateLegacyKey RPC.
    const migrateBtn = host.querySelector<HTMLButtonElement>('[data-action="migrate-legacy-key"]')
    expect(migrateBtn).not.toBeNull()
    await act(async () => {
      migrateBtn!.click()
    })
    await flushUi()
    expect(migrateLegacyKey).toHaveBeenCalledWith({ service: 'exa', extensionId: EXA_ID })

    // Browse search extensions queues Marketplace + `Search` category and opens Extensions page.
    const browseBtn = host.querySelector<HTMLButtonElement>('[data-action="browse-search-extensions"]')
    expect(browseBtn).not.toBeNull()
    await act(async () => {
      browseBtn!.click()
    })
    await flushUi()
    expect(useExtensionsStore.getState().pendingPlace).toEqual({ tab: 'marketplace', category: 'Search' })
    expect(useAppStore.getState().extensionsOpen).toBe(true)
  })

  it('renders ordered keys with availability status, triggers Check again, and submits new keys without displaying secrets', async () => {
    const setting: ExtensionSettingContribution = {
      key: 'apiKeys',
      label: 'API keys',
      kind: 'secretPool',
      description: 'Named Exa API keys tried in order.',
      required: true
    }

    await act(async () => {
      root.render(
        createElement(
          ShownComputerProvider,
          { value: { computer: THIS_COMPUTER, computers: [THIS_COMPUTER] } },
          createElement(ExtensionKeyPoolGroup, { extensionId: EXA_ID, extensionName: 'Exa Search', setting })
        )
      )
    })
    await flushUi()

    expect(host.textContent).toContain('Personal')
    expect(host.textContent).toContain('Budget exhausted')
    expect(host.textContent).toContain('Work')
    expect(host.textContent).toContain('Available')

    const checkBtn = host.querySelector<HTMLButtonElement>('[data-action="check-again"]')
    expect(checkBtn).not.toBeNull()
    await act(async () => {
      checkBtn!.click()
    })
    await flushUi()
    expect(keyPoolCheckAgain).toHaveBeenCalledWith({ extensionId: EXA_ID, key: 'apiKeys', keyId: 'k1' })
    expect(host.textContent).toContain('Will check next search')

    // Add API key dialog sends label + secret to RPC and never renders the secret back in the DOM.
    const addBtn = host.querySelector<HTMLButtonElement>('[data-action="add-pool-key"]')
    expect(addBtn).not.toBeNull()
    await act(async () => {
      addBtn!.click()
    })
    await flushUi()

    const nameInput = document.body.querySelector<HTMLInputElement>('input[type="text"]')!
    const secretInput = document.body.querySelector<HTMLInputElement>('input[type="password"]')!
    const form = nameInput.closest('form')!
    await act(async () => {
      setInputValue(nameInput, 'Backup')
      setInputValue(secretInput, 'super-secret-value-777')
    })
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    await flushUi()

    expect(keyPoolAdd).toHaveBeenCalledWith({
      extensionId: EXA_ID,
      key: 'apiKeys',
      label: 'Backup',
      secret: 'super-secret-value-777'
    })
    expect(document.body.textContent).not.toContain('super-secret-value-777')
  })
})
