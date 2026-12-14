// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LabsSettings } from '../../src/renderer/components/settings/LabsSettings'
import { readWindowCounters, registerWindowCache } from '../../src/renderer/lib/windowCounters'
import { MousseConfigStore } from '../../src/mms/config/MousseConfigStore'
import { SettingsStore } from '../../src/mms/settings/SettingsStore'
import { SETTINGS_SEARCH_INDEX } from '../../src/renderer/lib/settingsSearch'
import { PLUS_ADDRESS_DESCRIPTION } from '../../src/renderer/components/settings/PlusAddressRow'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** The rows Labs always shows, in order. */
const LABS_TOP = ['Mousse ID (legacy)', 'Performance', 'Sidebar animations', 'New chat animations', 'Shimmer animations', 'Profiler']
/** With the Mousse Plus address, always under Advanced. */
const LABS_ROWS = [...LABS_TOP, 'Mousse Plus address']

describe('Settings → Labs', () => {
  let root: Root
  let host: HTMLElement
  let home: string
  let store: SettingsStore
  const memoryStatus = vi.fn(async () => ({ sample: null, detail: null, trend: [], growthMbPerHour: null, baselineMb: null, breaches: [], notice: null, logFile: 'diagnostics/memory.jsonl' }))

  beforeEach(() => {
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
    home = mkdtempSync(join(tmpdir(), 'mousse-labs-settings-'))
    store = new SettingsStore(MousseConfigStore.load(home))
    memoryStatus.mockClear()
    ;(window as unknown as { mousse: unknown }).mousse = { diagnostics: { memoryStatus, heapSnapshot: vi.fn() } }
  })

  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    rmSync(home, { recursive: true, force: true })
  })

  const show = () => {
    const draw = () => act(() => root.render(createElement(LabsSettings, {
      settings: store.get(),
      onUpdate: async (partial) => {
        store.set(partial)
        draw()
      }
    })))
    draw()
  }
  const toggle = (label: string) => host.querySelector<HTMLButtonElement>(`[role="switch"][aria-label="${label}"]`)
  const titles = () => Array.from(host.querySelectorAll('.settings-item-title')).map((title) => title.textContent?.trim())

  it('shows Mousse ID (legacy) on and the Profiler switch off, and asks the service nothing', () => {
    show()
    expect(titles()).toEqual(LABS_ROWS)
    expect(toggle('Mousse ID (legacy)')!.getAttribute('aria-checked')).toBe('true')
    expect(toggle('Profiler')!.getAttribute('aria-checked')).toBe('false')
    expect(memoryStatus).not.toHaveBeenCalled()
    expect(host.textContent).not.toContain('About')
  })

  it('keeps the memory table in view and folds notices and the heap snapshot under Advanced; no switch decides what agents read', () => {
    show()
    act(() => toggle('Profiler')!.click())
    expect(store.get().experimental.profiler.enabled).toBe(true)
    expect(titles()).toEqual([...LABS_TOP, 'Memory', 'Mousse Plus address', 'Memory notices', 'Heap snapshot'])
    expect(memoryStatus).toHaveBeenCalled()
    // Memory sits under the switch; the rest is in a closed Advanced disclosure.
    expect(host.querySelector('[data-settings-anchor="labs-profiler-memory"]')!.closest('details')).toBeNull()
    const advanced = host.querySelector<HTMLDetailsElement>('details.settings-advanced')!
    expect(advanced.open).toBe(false)
    expect(advanced.querySelector('summary')!.textContent).toBe('Advanced')
    for (const anchor of ['labs-memory-notices', 'labs-heap-snapshot']) {
      expect(advanced.querySelector(`[data-settings-anchor="${anchor}"]`)).not.toBeNull()
    }
    expect(host.querySelector('[data-settings-anchor="labs-heap-snapshot"]')!.textContent).toMatch(/thread text, prompts, paths and tokens/)

    // Notices keep their switch where earlier builds kept it.
    act(() => toggle('Memory notices')!.click())
    expect(store.get().notifications.memoryNotices).toBe(false)

    // Off hides everything again; Advanced keeps the Plus address.
    act(() => toggle('Profiler')!.click())
    expect(titles()).toEqual(LABS_ROWS)
    expect(host.querySelector('details.settings-advanced [data-settings-anchor="labs-memory-notices"]')).toBeNull()
    expect(store.get().experimental.profiler).toEqual({ enabled: false })
  })

  it('Performance is off at first, says what it does, and stores the 2D hybrid bot faces choice', () => {
    show()
    expect(toggle('Performance')!.getAttribute('aria-checked')).toBe('false')
    expect(host.querySelector('[data-settings-anchor="labs-hybrid-bot-faces"]')!.textContent).toContain('Bots use less GPU using 2D hybrid rendering')
    act(() => toggle('Performance')!.click())
    expect(store.get().experimental.hybridBotFaces).toBe(true)
    expect(toggle('Performance')!.getAttribute('aria-checked')).toBe('true')
    act(() => toggle('Performance')!.click())
    expect(store.get().experimental.hybridBotFaces).toBe(false)
  })

  it('saves the animation switches independently for the profile', () => {
    show()
    const saved = () => new SettingsStore(MousseConfigStore.load(home)).get().experimental
    const sidebar = toggle('Sidebar animations')!
    const newChat = toggle('New chat animations')!
    const shimmer = toggle('Shimmer animations')!
    expect(sidebar.getAttribute('aria-checked')).toBe('true')
    expect(newChat.getAttribute('aria-checked')).toBe('true')
    expect(shimmer.getAttribute('aria-checked')).toBe('true')

    act(() => sidebar.click())
    expect(saved()).toMatchObject({ sidebarAnimations: false, newChatAnimations: true })
    act(() => newChat.click())
    expect(saved()).toMatchObject({ sidebarAnimations: false, newChatAnimations: false })
    act(() => sidebar.click())
    expect(saved()).toMatchObject({ sidebarAnimations: true, newChatAnimations: false, shimmerAnimations: true })
    act(() => shimmer.click())
    expect(saved()).toMatchObject({ sidebarAnimations: true, newChatAnimations: false, shimmerAnimations: false })
  })

  it('turns Mousse ID (legacy) off and on for the profile, leaving the profiler alone', () => {
    show()
    act(() => toggle('Mousse ID (legacy)')!.click())
    expect(store.get().experimental.plusLegacy).toBe(false)
    expect(toggle('Mousse ID (legacy)')!.getAttribute('aria-checked')).toBe('false')
    expect(store.get().experimental.profiler.enabled).toBe(false)
    // Saved with the profile: a store read again from disk keeps it off.
    expect(new SettingsStore(MousseConfigStore.load(home)).get().experimental.plusLegacy).toBe(false)
    act(() => toggle('Mousse ID (legacy)')!.click())
    expect(store.get().experimental.plusLegacy).toBe(true)
  })

  it('writes a heap snapshot in one click', async () => {
    store.set({ experimental: { ...store.get().experimental, profiler: { ...store.get().experimental.profiler, enabled: true } } })
    show()
    const heapSnapshot = (window as unknown as { mousse: { diagnostics: { heapSnapshot: ReturnType<typeof vi.fn> } } }).mousse.diagnostics.heapSnapshot
    heapSnapshot.mockResolvedValue({ file: 'diagnostics/heap-snapshots/heap-1.heapsnapshot', mb: 70 })
    const row = () => host.querySelector('[data-settings-anchor="labs-heap-snapshot"]')!
    const button = (text: string) => Array.from(row().querySelectorAll('button')).find((b) => b.textContent === text)
    await act(async () => { button('Write')!.click() })
    expect(heapSnapshot).toHaveBeenCalledTimes(1)
  })

  it('the settings search finds Mousse ID (legacy), the profiler and the Plus address on Labs, and the rows under the profiler once it is on', () => {
    const labs = SETTINGS_SEARCH_INDEX.filter((entry) => entry.section === 'labs')
    expect(labs.map((entry) => entry.anchor)).toEqual(['labs-plus-legacy', 'labs-hybrid-bot-faces', 'labs-sidebar-animations', 'labs-new-chat-animations', 'labs-shimmer-animations', 'labs-profiler', 'labs-profiler-memory', 'labs-memory-notices', 'labs-heap-snapshot', 'labs-plus-address'])
    for (const entry of [...labs.slice(0, 6), ...labs.slice(9)]) expect(entry.needs).toBeUndefined()
    for (const entry of labs.slice(6, 9)) expect(entry.needs?.anchor).toBe('labs-profiler')
    expect(SETTINGS_SEARCH_INDEX.some((entry) => entry.anchor.startsWith('general-memory'))).toBe(false)
  })
})

describe('Settings → Labs → Advanced → Mousse Plus address', () => {
  let root: Root
  let host: HTMLElement
  /** What the service holds: the saved address, and the environment's when it sets one. */
  let plusAddress: { setting?: string; environment?: string }
  /** While set, `netEngine.status` answers with this, as a refresh that has not landed yet. */
  let staleStatus: { setting?: string; environment?: string } | undefined
  const statusWith = (address: { setting?: string; environment?: string }) =>
    ({ enabled: true, on: true, helper: { state: 'running' }, devices: [], approvals: [], plusAddress: address })
  const request = vi.fn()

  beforeEach(() => {
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
    plusAddress = {}
    staleStatus = undefined
    request.mockReset()
    request.mockImplementation(async (method: string, params: { address?: string }) => {
      if (method === 'netEngine.plusAddress') {
        const address = params.address!.trim()
        if (address && !address.startsWith('https://')) throw new Error('Use an https:// address like https://plus.example.com, with no path.')
        plusAddress = address ? { setting: address } : {}
        return statusWith(plusAddress)
      }
      return statusWith(staleStatus ?? plusAddress)
    })
    ;(window as unknown as { mousse: unknown }).mousse = { platformRequest: { request } }
  })

  afterEach(() => {
    act(() => root.unmount())
    host.remove()
  })

  const show = async () => {
    const home = mkdtempSync(join(tmpdir(), 'mousse-labs-plus-'))
    const settings = new SettingsStore(MousseConfigStore.load(home)).get()
    rmSync(home, { recursive: true, force: true })
    await act(async () => root.render(createElement(LabsSettings, { settings, onUpdate: async () => undefined })))
  }
  const field = () => host.querySelector<HTMLInputElement>('#labs-plus-address')!
  const row = () => host.querySelector('[data-settings-anchor="labs-plus-address"]')!
  const type = async (text: string) => {
    await act(async () => {
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setValue.call(field(), text)
      field().dispatchEvent(new Event('input', { bubbles: true }))
    })
  }
  const enter = () => act(async () => {
    field().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    field().dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
  })
  const saves = () => request.mock.calls.filter(([method]) => method === 'netEngine.plusAddress').map(([, params]) => params)

  it('is one empty field under Advanced, saying what empty means', async () => {
    await show()
    expect(row().closest('details.settings-advanced')).not.toBeNull()
    expect(field().value).toBe('')
    expect(field().placeholder).toBe('https://…')
    expect(field().readOnly).toBe(false)
    expect(row().querySelector('.settings-item-desc')!.textContent).toBe(PLUS_ADDRESS_DESCRIPTION)
  })

  it('saves the address for the service to restart the helper with, and clears it', async () => {
    await show()
    await type('https://mousse.avarnic.com')
    await enter()
    expect(saves()).toEqual([{ address: 'https://mousse.avarnic.com' }])
    expect(field().value).toBe('https://mousse.avarnic.com')

    // Leaving the field unchanged saves nothing.
    await enter()
    expect(saves()).toHaveLength(1)

    await type('')
    await enter()
    expect(saves()).toEqual([{ address: 'https://mousse.avarnic.com' }, { address: '' }])
    expect(plusAddress).toEqual({})
  })

  it('clears an address saved a moment ago, before the status refresh lands', async () => {
    await show()
    staleStatus = {}
    await type('https://mousse.avarnic.com')
    await enter()
    await type('')
    await enter()
    expect(saves()).toEqual([{ address: 'https://mousse.avarnic.com' }, { address: '' }])
    expect(plusAddress).toEqual({})
    expect(field().value).toBe('')
  })

  it('shows why an address is refused, inline, and keeps what was saved', async () => {
    plusAddress = { setting: 'https://mousse.avarnic.com' }
    await show()
    expect(field().value).toBe('https://mousse.avarnic.com')
    await type('mousse.example')
    await enter()
    expect(row().querySelector('[role="alert"]')!.textContent).toBe('Use an https:// address like https://plus.example.com, with no path.')
    expect(field().getAttribute('aria-invalid')).toBe('true')
    expect(plusAddress).toEqual({ setting: 'https://mousse.avarnic.com' })

    // Escape puts the saved address back.
    await act(async () => { field().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(field().value).toBe('https://mousse.avarnic.com')
    expect(row().querySelector('[role="alert"]')).toBeNull()
  })

  it("shows the environment's address read-only while it is set, and saves nothing", async () => {
    plusAddress = { setting: 'https://mousse.avarnic.com', environment: 'https://plus.example' }
    await show()
    expect(field().value).toBe('https://plus.example')
    expect(field().readOnly).toBe(true)
    expect(row().querySelector('.settings-item-desc')!.textContent).toBe('Set by MOUSSE_NET_PLUS_URL.')
    await enter()
    expect(saves()).toEqual([])
  })
})

describe('window counters', () => {
  it('counts mounted turns and rows, and reads each registered cache only when asked', () => {
    const root = document.createElement('div')
    root.innerHTML = '<div class="group/assistant-turn"><p data-message-id="a"></p></div><div class="group/assistant-turn"><p data-message-id="b"></p><p data-message-id="c"></p></div>'
    const read = vi.fn(() => ({ entries: 7, limit: 100 }))
    registerWindowCache('codeHighlight', read)
    registerWindowCache('broken', () => { throw new Error('x') })
    expect(read).not.toHaveBeenCalled()
    expect(readWindowCounters(root)).toEqual({ mountedTurns: 2, mountedRows: 3, caches: { codeHighlight: { entries: 7, limit: 100 } } })
    expect(read).toHaveBeenCalledTimes(1)
  })
})
