import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  clearGuestShortcuts,
  createGuestShortcutHandler,
  guestShortcutsFor,
  setGuestShortcuts
} from '../src/main/menu/guestShortcutForward'
import type { MenuKeyInput } from '../src/main/menu/menuShortcutGate'
import type { CommandId } from '../src/shared/commands'

const noKeys: MenuKeyInput = {
  type: 'keyDown',
  key: '',
  code: '',
  control: false,
  meta: false,
  alt: false,
  shift: false,
  isComposing: false,
  isAutoRepeat: false
}

/** A guest whose renderer-supplied set is `entries`, and what it did with the keys typed in it. */
function guest(entries: { binding: string; id: CommandId }[], platform = 'win32') {
  setGuestShortcuts(1, entries, platform)
  const setIgnoreMenuShortcuts = vi.fn()
  const preventDefault = vi.fn()
  const send = vi.fn()
  // An agent sending its own keys to the tab (`TabActivity.agentKeys`) while this is set.
  let agentSending = false
  const handler = createGuestShortcutHandler({
    guest: { setIgnoreMenuShortcuts },
    getForwarded: () => guestShortcutsFor(1),
    send,
    agentKeys: () => agentSending,
    platform
  })
  return {
    setIgnoreMenuShortcuts,
    preventDefault,
    send,
    press: (input: Partial<MenuKeyInput>) => handler({ preventDefault }, { ...noKeys, ...input }),
    agent: (sending: boolean) => { agentSending = sending }
  }
}

const ctrlK = { key: 'k', code: 'KeyK', control: true }
const defaults = [
  { binding: 'Ctrl+K', id: 'palette.open' as const },
  { binding: 'Ctrl+N', id: 'thread.new' as const }
]

beforeEach(() => clearGuestShortcuts(1))

describe('chords typed into the browser surface', () => {
  it('are not forwarded when held down or while composing, and key releases do nothing', () => {
    const { press, send, preventDefault, setIgnoreMenuShortcuts } = guest(defaults)
    press({ ...ctrlK, isAutoRepeat: true })
    press({ ...ctrlK, isComposing: true })
    press({ ...ctrlK, type: 'keyUp' })
    expect(send).not.toHaveBeenCalled()
    expect(preventDefault).not.toHaveBeenCalled()
    expect(setIgnoreMenuShortcuts).toHaveBeenCalledTimes(1)
  })
})

describe("an agent's own keys in the browser surface", () => {
  it('reach the page only: no command runs and the menu is off, while the person\'s same chord still runs it', () => {
    const { press, send, preventDefault, setIgnoreMenuShortcuts, agent } = guest(defaults)
    agent(true)
    press(ctrlK)
    press({ key: 'n', code: 'KeyN', control: true })
    expect(send).not.toHaveBeenCalled()
    expect(preventDefault).not.toHaveBeenCalled()
    expect(setIgnoreMenuShortcuts).toHaveBeenLastCalledWith(true)
    agent(false)
    press(ctrlK)
    expect(send).toHaveBeenCalledWith({ id: 'palette.open', source: 'guest' })
    expect(preventDefault).toHaveBeenCalledTimes(1)
  })

  it('never reach the menu, even on a chord the menu would take from the person (Control+W, Control+Z, Command+Q)', () => {
    const { press, setIgnoreMenuShortcuts, agent } = guest(defaults)
    agent(true)
    for (const input of [{ key: 'w', code: 'KeyW', control: true }, { key: 'z', code: 'KeyZ', control: true }]) {
      press(input)
      expect(setIgnoreMenuShortcuts).toHaveBeenLastCalledWith(true)
    }
    const mac = guest(defaults, 'darwin')
    mac.agent(true)
    mac.press({ key: 'q', code: 'KeyQ', meta: true })
    expect(mac.setIgnoreMenuShortcuts).toHaveBeenLastCalledWith(true)
    mac.agent(false)
    mac.press({ key: 'q', code: 'KeyQ', meta: true })
    expect(mac.setIgnoreMenuShortcuts).toHaveBeenLastCalledWith(false)
  })
})
