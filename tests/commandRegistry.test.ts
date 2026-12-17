import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { registerCommand, runCommand, useCommandRegistry } from '../src/renderer/commands/commandRegistry'
import { attachCommandShortcuts } from '../src/renderer/commands/useCommandShortcuts'
import { useAppStore } from '../src/renderer/stores/appStore'
import { type KeyInput } from '../src/shared/commands'

const globals = globalThis as { window?: unknown; document?: unknown }
const original = { window: globals.window, document: globals.document }

type FakeWindow = EventTarget & { mousse: { platform: string } }
type FakeElement = { closest(selector: string): unknown }

const button: FakeElement = { closest: () => null }

function stubWindow(activeElement: FakeElement | null = button) {
  const win = new EventTarget() as FakeWindow
  win.mousse = { platform: 'win32' }
  const doc = new EventTarget() as EventTarget & { activeElement: FakeElement | null }
  doc.activeElement = activeElement
  globals.window = win
  globals.document = doc
  return { win, doc }
}

/** Fires a keydown the way the browser would: cancelable, with the fields the dispatcher reads. */
function keydown(win: EventTarget, init: Partial<KeyInput> & { key: string; repeat?: boolean }) {
  const event = Object.assign(
    new Event('keydown', { cancelable: true }),
    { code: '', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, isComposing: false, repeat: false, keyCode: 0 },
    init
  )
  win.dispatchEvent(event)
  return event
}

const ctrlN = { key: 'n', code: 'KeyN', ctrlKey: true }

beforeEach(() => {
  useCommandRegistry.setState({ handlers: new Map(), recording: false, overlays: [] })
  useAppStore.setState({
    shortcuts: {},
    activeThreadId: 'thread-1',
    turnStates: { 'thread-1': { threadId: 'thread-1', phase: 'streaming' } as never },
    mainAreaOpen: true,
    sidebarMode: 'projects',
    appInfo: { platform: 'win32', repoRoot: '', llmProvider: '' }
  })
})

afterEach(() => {
  globals.window = original.window
  globals.document = original.document
})

describe('the keyboard dispatcher', () => {
  it('ignores composition and a disabled handler', () => {
    const { win } = stubWindow()
    attachCommandShortcuts(win as never)
    const run = vi.fn()
    let enabled = false
    registerCommand('thread.new', { run, enabled: () => enabled })

    expect(keydown(win, ctrlN).defaultPrevented).toBe(false)
    enabled = true
    expect(keydown(win, { ...ctrlN, isComposing: true }).defaultPrevented).toBe(false)
    expect(keydown(win, { ...ctrlN, keyCode: 229 }).defaultPrevented).toBe(false)
    expect(run).not.toHaveBeenCalled()
    keydown(win, ctrlN)
    expect(run).toHaveBeenCalledTimes(1)
  })
})

describe('runCommand', () => {
  it('runs the Files commands from the palette or a menu, which have no focus to judge', () => {
    stubWindow({ closest: () => null })
    const quickOpen = vi.fn()
    const textSearch = vi.fn()
    registerCommand('files.quickOpen', { run: quickOpen })
    registerCommand('files.textSearch', { run: textSearch })
    expect(runCommand('files.quickOpen', 'palette')).toBe(true)
    expect(runCommand('files.textSearch', 'menu')).toBe(true)
    expect(quickOpen).toHaveBeenCalledTimes(1)
    expect(textSearch).toHaveBeenCalledTimes(1)
    // The same command from a key with focus outside the panel is refused.
    expect(runCommand('files.quickOpen', 'key')).toBe(false)
    // The browser surface never forwards them.
    expect(runCommand('files.quickOpen', 'guest')).toBe(false)
  })

  it('treats a chord from the browser surface as typed into a text field and refuses commands that deny it', () => {
    stubWindow()
    const palette = vi.fn()
    const browser = vi.fn()
    registerCommand('palette.open', { run: palette })
    registerCommand('surface.browser', { run: browser })

    expect(runCommand('palette.open', 'guest')).toBe(true)
    expect(runCommand('surface.browser', 'guest')).toBe(false)
    expect(browser).not.toHaveBeenCalled()
  })
})
