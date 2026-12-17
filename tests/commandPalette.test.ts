import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { pushOverlay, registerCommand, runCommand, useCommandRegistry } from '../src/renderer/commands/commandRegistry'
import { attachCommandShortcuts } from '../src/renderer/commands/useCommandShortcuts'
import { togglePalette } from '../src/renderer/commands/paletteActions'
import { useAppStore } from '../src/renderer/stores/appStore'
import type { KeyInput } from '../src/shared/commands'

const globals = globalThis as { window?: unknown; document?: unknown }
const original = { window: globals.window, document: globals.document }

type FakeElement = { closest(selector: string): unknown; focus: () => void }
type FakeWindow = EventTarget & { mousse: { platform: string; threads: { select: ReturnType<typeof vi.fn>; create: ReturnType<typeof vi.fn> } } }

/** Records every focus call, in order, across all fake elements. */
let focusLog: string[] = []
const element = (name: string, closest: (selector: string) => unknown = () => null): FakeElement => ({
  closest,
  focus: () => void focusLog.push(name)
})
const composer = () => element('composer', (selector) => (selector.includes('textarea') ? {} : null))

function stubWindow(activeElement: FakeElement | null) {
  const win = new EventTarget() as FakeWindow
  // Like the main process, a select sends the thread's view, which shows a thread the window had no transcript for.
  const select = vi.fn(async (threadId: string) => useAppStore.getState().applyThreadView({ threadId, messages: [], agents: [], tasks: [] }))
  win.mousse = { platform: 'win32', threads: { select, create: vi.fn() } }
  const doc = new EventTarget() as EventTarget & { activeElement: FakeElement | null }
  doc.activeElement = activeElement
  globals.window = win
  globals.document = doc
  return { win, doc }
}

function keydown(win: EventTarget, init: Partial<KeyInput> & { key: string }) {
  const event = Object.assign(
    new Event('keydown', { cancelable: true }),
    { code: '', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, isComposing: false, repeat: false, keyCode: 0 },
    init
  )
  win.dispatchEvent(event)
  return event
}

let stopOverlaySync: (() => void) | null = null

/**
 * The palette component pushes its overlay while open (`useCommandOverlay`). Components do not render
 * in these tests, so the same push and pop follow the store.
 */
function syncPaletteOverlay() {
  let pop: (() => void) | null = null
  const apply = (open: boolean) => {
    if (open && !pop) pop = pushOverlay('palette')
    if (!open && pop) {
      pop()
      pop = null
    }
  }
  const unsubscribe = useAppStore.subscribe((state) => apply(state.paletteOpen))
  stopOverlaySync = () => {
    unsubscribe()
    pop?.()
  }
}

beforeEach(() => {
  focusLog = []
  useCommandRegistry.setState({ handlers: new Map(), recording: false, overlays: [] })
  useAppStore.setState({
    shortcuts: {},
    paletteOpen: false,
    settingsOpen: false,
    paletteMode: 'all',
    activeThreadId: 'thread-1',
    threads: [],
    projects: [],
    turnStates: { 'thread-1': { threadId: 'thread-1', phase: 'streaming' } as never },
    mainAreaOpen: true,
    sidebarMode: 'projects',
    appInfo: { platform: 'win32', repoRoot: '', llmProvider: '' }
  })
  syncPaletteOverlay()
})

afterEach(() => {
  stopOverlaySync?.()
  stopOverlaySync = null
  useAppStore.setState({ paletteOpen: false })
  globals.window = original.window
  globals.document = original.document
})

/** The shell's own registration of Ctrl/Cmd+K, as `useAppCommands` makes it. */
function registerPaletteToggle() {
  registerCommand('palette.open', { run: togglePalette, enabled: () => !useAppStore.getState().settingsOpen })
}

describe('where Ctrl+K stands down', () => {
  it('does not fire for another chord, a composing key or a different modifier', () => {
    const { win } = stubWindow(composer())
    attachCommandShortcuts(win as never)
    registerPaletteToggle()

    for (const init of [
      { key: 'k', code: 'KeyK' },
      { key: 'k', code: 'KeyK', ctrlKey: true, shiftKey: true },
      { key: 'k', code: 'KeyK', ctrlKey: true, isComposing: true },
      { key: 'k', code: 'KeyK', ctrlKey: true, keyCode: 229 }
    ]) {
      expect(keydown(win, init).defaultPrevented).toBe(false)
    }
    expect(useAppStore.getState().paletteOpen).toBe(false)
  })
})
