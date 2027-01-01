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
import {
  connectExtensionsStore,
  extensionsOf,
  followExtensions,
  keyPoolKey,
  useExtensionsStore
} from '../../src/renderer/stores/extensionsStore'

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

  it('clears the uncontrolled secret input on failed save and requires confirmation before removing a key (R9 & R11)', async () => {
    keyPoolAdd.mockRejectedValueOnce(new Error('Storage unavailable'))
    const keyPoolRemove = vi.fn(async () => ({ ...makePoolView(), keys: [makePoolView().keys[1]!] }))
    ;(window as unknown as { mousse: { extensions: { keyPool: { remove: unknown } } } }).mousse.extensions.keyPool.remove =
      keyPoolRemove

    const setting: ExtensionSettingContribution = {
      key: 'apiKeys',
      label: 'API keys',
      kind: 'secretPool',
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

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-action="add-pool-key"]')!.click()
    })
    await flushUi()

    const nameInput = document.body.querySelector<HTMLInputElement>('input[type="text"]')!
    const secretInput = document.body.querySelector<HTMLInputElement>('input[type="password"]')!
    await act(async () => {
      setInputValue(nameInput, 'Temp')
      setInputValue(secretInput, 'ephemeral-secret-should-clear')
    })
    await act(async () => {
      nameInput.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    await flushUi()

    // Failed save clears the password input and shows the error without leaking the secret.
    expect(secretInput.value).toBe('')
    expect(document.body.textContent).toContain('Storage unavailable')
    expect(document.body.textContent).not.toContain('ephemeral-secret-should-clear')

    // Close modal, then click Remove in row menu -> requires explicit confirmation before deleting.
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('.modal-close')?.click()
    })
    await flushUi()

    const menuBtn = host.querySelector<HTMLButtonElement>('[aria-label="Personal actions"]')!
    await act(async () => {
      menuBtn.click()
    })
    await flushUi()
    const removeMenuItem = document.body.querySelector<HTMLButtonElement>('[data-action="remove-key"]')!
    await act(async () => {
      removeMenuItem.click()
    })
    await flushUi()
    expect(keyPoolRemove).not.toHaveBeenCalled()
    expect(document.body.textContent).toContain('Remove Personal?')

    const confirmBtn = document.body.querySelector<HTMLButtonElement>('[data-action="confirm-remove-key"]')!
    await act(async () => {
      confirmBtn.click()
    })
    await flushUi()
    expect(keyPoolRemove).toHaveBeenCalledWith({ extensionId: EXA_ID, key: 'apiKeys', keyId: 'k1' })
  })

  it('discloses legacy key destinations accurately and suppresses stale free-fallback warning when fallback is off (R8)', async () => {
    searchStatus.mockResolvedValueOnce(
      makeSearchView({
        selection: { mode: 'legacy' },
        legacyKeys: ['exa'],
        routeStatus: undefined
      })
    )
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
    expect(host.textContent).toContain('Uses your saved Exa key (mcp.exa.ai), with keyless fallback to search.parallel.ai.')

    // Parallel takes precedence over Exa when both legacy keys exist, with no second-provider fallback.
    await act(async () => {
      useExtensionsStore.setState({
        searchSettings: makeSearchView({
          selection: { mode: 'legacy' },
          legacyKeys: ['exa', 'parallel'],
          routeStatus: undefined
        })
      })
    })
    await flushUi()
    expect(host.textContent).toContain('Uses your saved Parallel key (search.parallel.ai).')
    expect(host.textContent).not.toContain('mcp.exa.ai')

    // Now test extension mode with fallbackToFree: false and stale usingFreeFallback: true.
    await act(async () => {
      useExtensionsStore.setState({
        searchSettings: makeSearchView({
          selection: { mode: 'extension', extensionId: EXA_ID, providerId: 'exa', fallbackToFree: false },
          routeStatus: {
            activeRoute: `${EXA_ID}:exa`,
            usingFreeFallback: true,
            reason: 'Stale reason',
            updatedAt: '2027-01-01T00:00:00.000Z'
          }
        })
      })
    })
    await flushUi()
    expect(host.textContent).not.toContain('Using free search')
    expect(host.textContent).toContain('Sends queries to api.exa.ai.')
  })

  it('guards key-pool and search-settings store writes across profile switches and refreshes remote pools on revision tick (R6 & R7)', async () => {
    let resolveProfileAPool!: (view: ExtensionKeyPoolView) => void
    let resolveProfileASearch!: (view: SearchSettingsView) => void
    const deferredPool = new Promise<ExtensionKeyPoolView>((resolve) => {
      resolveProfileAPool = resolve
    })
    const deferredSearch = new Promise<SearchSettingsView>((resolve) => {
      resolveProfileASearch = resolve
    })

    const onChanged = vi.fn(() => () => undefined)
    const onPanelCommand = vi.fn(() => () => undefined)
    ;(window as unknown as { mousse: { extensions: Record<string, unknown> } }).mousse.extensions = {
      ...(window as unknown as { mousse: { extensions: Record<string, unknown> } }).mousse.extensions,
      onChanged,
      onPanelCommand,
      panel: { listSessions: vi.fn(async () => ({ sessions: [] })) }
    }

    const disconnectA = connectExtensionsStore()
    keyPoolList.mockReturnValueOnce(deferredPool)
    searchStatus.mockReturnValueOnce(deferredSearch)

    const pPool = useExtensionsStore.getState().loadKeyPool(EXA_ID, 'apiKeys')
    const pSearch = useExtensionsStore.getState().loadSearchSettings()

    // Switch away from profile A before its responses arrive.
    disconnectA()

    // Profile B loads its own empty pool and free selection.
    keyPoolList.mockResolvedValueOnce({ extensionId: EXA_ID, key: 'apiKeys', keys: [] })
    searchStatus.mockResolvedValueOnce(makeSearchView({ selection: { mode: 'free' }, legacyKeys: [], migrationOffers: [] }))
    await useExtensionsStore.getState().loadKeyPool(EXA_ID, 'apiKeys')
    await useExtensionsStore.getState().loadSearchSettings()

    // Now profile A's late responses resolve — they must NOT overwrite profile B.
    resolveProfileAPool(makePoolView())
    resolveProfileASearch(makeSearchView({ selection: { mode: 'legacy' }, legacyKeys: ['exa'] }))
    await Promise.all([pPool, pSearch])

    expect(useExtensionsStore.getState().keyPools[keyPoolKey(EXA_ID, 'apiKeys')]?.keys).toEqual([])
    expect(useExtensionsStore.getState().searchSettings?.selection.mode).toBe('free')
    expect(useExtensionsStore.getState().searchSettings?.migrationOffers).toEqual([])

    // R7: remote revision polling refreshes loaded key pools even when connections/settings/accounts are empty.
    let remoteRev = '1'
    let remoteKeyCount = 0
    const remote = vi.fn(async (_node: string, method: string) => {
      if (method === 'extensions.changes') return { revision: remoteRev, catalog: '1' }
      if (method === 'extensions.list') return { extensions: [], registries: [] }
      if (method === 'extensions.keyPool.list') {
        return {
          extensionId: EXA_ID,
          key: 'apiKeys',
          keys: remoteKeyCount > 0 ? [makePoolView().keys[0]!] : []
        }
      }
      if (method === 'extensions.search.status') return makeSearchView()
      return {}
    })
    ;(window as unknown as { mousse: { extensions: { remote: typeof remote } } }).mousse.extensions.remote = remote

    vi.useFakeTimers()
    try {
      const remoteStore = extensionsOf('remote-node-r7')
      await remoteStore.getState().loadKeyPool(EXA_ID, 'apiKeys')
      expect(remoteStore.getState().keyPools[keyPoolKey(EXA_ID, 'apiKeys')]?.keys).toHaveLength(0)

      const stopFollow = followExtensions('remote-node-r7')
      await vi.advanceTimersByTimeAsync(10)
      remoteRev = '2'
      remoteKeyCount = 1
      await vi.advanceTimersByTimeAsync(4_100)
      stopFollow()

      expect(remoteStore.getState().keyPools[keyPoolKey(EXA_ID, 'apiKeys')]?.keys).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })
})
