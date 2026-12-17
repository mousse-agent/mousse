// @vitest-environment jsdom
/**
 * Unused window surfaces (rail pages, panel chunks, kept panels, Shiki) stay unloaded until real user
 * intent (hover/focus preload) or demand (opening a surface, a held file link, or highlighting a code block).
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const shikiLoads = vi.hoisted(() => ({ cores: 0, languageLoads: 0, loaded: () => [] as string[] }))

vi.mock('shiki/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('shiki/core')>()
  return {
    ...actual,
    createHighlighterCore: async (...args: Parameters<typeof actual.createHighlighterCore>) => {
      shikiLoads.cores += 1
      const highlighter = await actual.createHighlighterCore(...args)
      const loadLanguage = highlighter.loadLanguage.bind(highlighter)
      highlighter.loadLanguage = (...langs: Parameters<typeof loadLanguage>) => {
        shikiLoads.languageLoads += 1
        return loadLanguage(...langs)
      }
      shikiLoads.loaded = () => highlighter.getLoadedLanguages()
      return highlighter
    }
  }
})

vi.mock('../../src/renderer/components/downloads/DownloadsIndicator', () => ({ DownloadsIndicator: () => null }))
vi.mock('../../src/renderer/components/profiles/ProfileSwitcher', () => ({ ProfileSwitcher: () => null }))
vi.mock('../../src/renderer/lib/storageReview', () => ({
  refreshStorageReview: vi.fn(async () => {}),
  useStorageReviewPending: () => false
}))

const surfaces = await import('../../src/renderer/lib/lazySurfaces')
const { NavigationRail } = await import('../../src/renderer/components/NavigationRail')
const { OpenSurfacePicker } = await import('../../src/renderer/components/OpenSurfaceMenu')
const { receiveFileLink, onFileLinkHeld, registerFileLinkOpener } = await import('../../src/renderer/services/fileLinks')
const { useAppStore } = await import('../../src/renderer/stores/appStore')
const { useBotsStore } = await import('../../src/renderer/stores/botsStore')
const { scheduleFaceRendererWarmup } = await import('../../src/renderer/components/bots/face/faceWarmup')
const { codeHighlighter } = await import('../../src/renderer/chat/components/agent-elements/code-highlighter')

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  useAppStore.setState({
    profileReady: true,
    workspaceReady: true,
    scheduledOpen: false,
    usageOpen: false,
    settingsOpen: false,
    extensionsOpen: false
  })
  surfaces.useKeptPanels.setState({ files: false, terminal: false, browser: false })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.restoreAllMocks()
})

describe('intent-based preloading', () => {
  it('preloads a rail page chunk on hover or focus without preloading other pages', () => {
    const settingsPreload = vi.spyOn(surfaces.SettingsPage, 'preload').mockResolvedValue({})
    const automationsPreload = vi.spyOn(surfaces.AutomationsPage, 'preload').mockResolvedValue({})
    const usagePreload = vi.spyOn(surfaces.SubscriptionUsagePage, 'preload').mockResolvedValue({})

    act(() => root.render(createElement(NavigationRail)))

    const settingsBtn = host.querySelector<HTMLButtonElement>('[data-mousse-item="settings"]')!
    const automationsBtn = host.querySelector<HTMLButtonElement>('[data-mousse-item="automations"]')!
    expect(settingsPreload).not.toHaveBeenCalled()
    expect(automationsPreload).not.toHaveBeenCalled()
    expect(usagePreload).not.toHaveBeenCalled()

    // React synthesizes onPointerEnter from pointerover.
    act(() => { settingsBtn.dispatchEvent(new MouseEvent('pointerover', { bubbles: true, relatedTarget: document.body })) })
    expect(settingsPreload).toHaveBeenCalledTimes(1)
    expect(automationsPreload).not.toHaveBeenCalled()
    expect(usagePreload).not.toHaveBeenCalled()

    act(() => { automationsBtn.focus() })
    expect(automationsPreload).toHaveBeenCalledTimes(1)
    expect(usagePreload).not.toHaveBeenCalled()
  })

  it('preloads a panel chunk on picker hover/focus without mounting hidden kept panels', () => {
    const filesPreload = vi.spyOn(surfaces.FilesPanel, 'preload').mockResolvedValue({})
    const terminalPreload = vi.spyOn(surfaces.ProjectTerminalPanel, 'preload').mockResolvedValue({})

    act(() => root.render(createElement(OpenSurfacePicker)))

    const buttons = [...host.querySelectorAll<HTMLButtonElement>('button.surface-menu-row')]
    const filesBtn = buttons.find((button) => button.textContent?.includes('Files'))!
    const terminalBtn = buttons.find((button) => button.textContent?.includes('Terminal'))!

    act(() => { filesBtn.dispatchEvent(new MouseEvent('pointerover', { bubbles: true, relatedTarget: document.body })) })
    expect(filesPreload).toHaveBeenCalledTimes(1)
    expect(terminalPreload).not.toHaveBeenCalled()
    expect(surfaces.useKeptPanels.getState()).toEqual({ files: false, terminal: false, browser: false })

    act(() => { terminalBtn.focus() })
    expect(terminalPreload).toHaveBeenCalledTimes(1)
    expect(surfaces.useKeptPanels.getState()).toEqual({ files: false, terminal: false, browser: false })
  })

  it('mounts the Files panel on demand when a file link is held (#816)', async () => {
    const opened: unknown[] = []
    const unsubscribe = onFileLinkHeld(() => surfaces.mountKeptPanel('files'))
    let unregister: (() => void) | undefined
    try {
      expect(surfaces.useKeptPanels.getState().files).toBe(false)
      receiveFileLink({ path: 'README.md' })
      expect(surfaces.useKeptPanels.getState().files).toBe(true)
      unregister = registerFileLinkOpener(async (detail) => { opened.push(detail) })
      await Promise.resolve()
      expect(opened).toEqual([{ path: 'README.md' }])
    } finally {
      unsubscribe()
      unregister?.()
    }
  })
})

describe('on-demand code highlighter', () => {
  it('loads no WASM core or grammars until a code block asks for highlighting, then loads only its language', async () => {
    expect(shikiLoads.cores).toBe(0)
    expect(shikiLoads.languageLoads).toBe(0)

    const result = await new Promise<NonNullable<ReturnType<typeof codeHighlighter.highlight>>>((resolve) => {
      const sync = codeHighlighter.highlight(
        { code: 'const answer: number = 42', language: 'ts' as never, themes: ['github-light', 'github-dark'] },
        resolve
      )
      if (sync) resolve(sync)
    })

    expect(new Set(result.tokens.flat().map((token) => JSON.stringify(token.htmlStyle))).size).toBeGreaterThan(1)
    expect(shikiLoads.cores).toBe(1)
    expect(shikiLoads.languageLoads).toBe(1)
    expect(shikiLoads.loaded()).toContain('typescript')
    expect(shikiLoads.loaded()).not.toContain('rust')
    expect(shikiLoads.loaded()).not.toContain('python')
  })
})

describe('bot face renderer warm-up', () => {
  beforeEach(() => {
    useAppStore.setState({ sidebarMode: 'projects', threadsSidebarView: 'projects' })
    useBotsStore.setState({ bots: [], newBotOpen: false })
  })

  it.each(['win32', 'darwin'])('warms unconditionally after paint on %s', (platform) => {
    const warm = vi.fn()
    const stop = scheduleFaceRendererWarmup({ platform, warm })
    expect(warm).toHaveBeenCalledTimes(1)
    stop()
  })

  it('stays cold on Linux for a thread-only window with no bots', () => {
    const warm = vi.fn()
    const stop = scheduleFaceRendererWarmup({ platform: 'linux', warm })
    try {
      expect(warm).not.toHaveBeenCalled()
      useAppStore.setState({ threadsSidebarView: 'threads', workspaceReady: true })
      expect(warm).not.toHaveBeenCalled()
    } finally {
      stop()
    }
  })

  it.each([
    ['bots available', () => useBotsStore.setState({ bots: [{ id: 'bot_1' } as never] })],
    ['chats workspace selected', () => useAppStore.setState({ sidebarMode: 'chats' })],
    ['chats sidebar tab selected', () => useAppStore.setState({ threadsSidebarView: 'chats' })],
    ['New bot requested', () => useBotsStore.setState({ newBotOpen: true })]
  ])('warms once on Linux when %s, then unsubscribes', (_label, trigger) => {
    const warm = vi.fn()
    const stop = scheduleFaceRendererWarmup({ platform: 'linux', warm })
    try {
      expect(warm).not.toHaveBeenCalled()
      trigger()
      expect(warm).toHaveBeenCalledTimes(1)
      // Later triggers do not warm a second time.
      useBotsStore.setState({ bots: [{ id: 'bot_1' } as never, { id: 'bot_2' } as never], newBotOpen: true })
      useAppStore.setState({ sidebarMode: 'chats', threadsSidebarView: 'chats' })
      expect(warm).toHaveBeenCalledTimes(1)
    } finally {
      stop()
    }
  })
})
