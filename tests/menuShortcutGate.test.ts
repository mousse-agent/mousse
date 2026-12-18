import { describe, expect, it, vi } from 'vitest'
import { attachMenuShortcutGate, type MenuKeyInput } from '../src/main/menu/menuShortcutGate'

type Listener = (event: { preventDefault(): void }, input: MenuKeyInput) => void

function fakeWebContents() {
  let listener: Listener | undefined
  const setIgnoreMenuShortcuts = vi.fn()
  return {
    webContents: {
      on: (channel: string, handler: Listener) => {
        if (channel === 'before-input-event') listener = handler
      },
      setIgnoreMenuShortcuts
    } as never,
    setIgnoreMenuShortcuts,
    press: (input: Partial<MenuKeyInput> & { key: string }) =>
      listener!(
        { preventDefault: vi.fn() },
        { type: 'keyDown', code: '', control: false, meta: false, alt: false, shift: false, isComposing: false, isAutoRepeat: false, ...input }
      )
  }
}

const ctrlN = { key: 'n', code: 'KeyN', control: true }

describe('the menu shortcut gate', () => {
  it('ignores key releases and composition, and unbound plain keys do not gate', () => {
    const { webContents, press, setIgnoreMenuShortcuts } = fakeWebContents()
    attachMenuShortcutGate(webContents, () => ({}), 'win32')
    press({ ...ctrlN, type: 'keyUp' })
    press({ ...ctrlN, isComposing: true })
    expect(setIgnoreMenuShortcuts).not.toHaveBeenCalled()
    press({ key: 'n', code: 'KeyN' })
    expect(setIgnoreMenuShortcuts).toHaveBeenLastCalledWith(false)
  })
})
