import { describe, expect, it } from 'vitest'
import { dispatchAction, keyPress } from '../src/browser-worker/action/dispatch'
import type { CdpTransport } from '../src/browser-worker/cdp/transport'

describe("the agent's key combinations hold their modifiers", () => {
  it('holds Control down around the key, with codes and no text, so a page shortcut sees Control+Enter', async () => {
    const sent: Array<{ method: string; params: Record<string, unknown> }> = []
    const cdp = { connected: true, send: async <T>(method: string, params: Record<string, unknown> = {}) => { sent.push({ method, params }); return {} as T }, on: () => undefined, off: () => undefined } as CdpTransport
    await dispatchAction(cdp, 'session', { type: 'key', key: 'Control+Enter' }, undefined)
    expect(sent.map((entry) => entry.params)).toEqual([
      { type: 'rawKeyDown', key: 'Control', code: 'ControlLeft', windowsVirtualKeyCode: 17, modifiers: 2, location: 1 },
      { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers: 2 },
      { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers: 2 },
      { type: 'keyUp', key: 'Control', code: 'ControlLeft', windowsVirtualKeyCode: 17, modifiers: 0, location: 1 }
    ])
  })

  // [name, on a Mac, modifiers held, key, text typed]
  const rows: Array<[string, boolean, string[], string | undefined, string | undefined]> = [
    ['Control+A', false, ['ctrl'], 'a', undefined],
    ['ctrl+shift+z', false, ['ctrl', 'shift'], 'Z', undefined],
    ['ControlOrMeta+Enter', false, ['ctrl'], 'Enter', undefined],
    ['ControlOrMeta+Enter', true, ['meta'], 'Enter', undefined],
    ['Shift+Tab', false, ['shift'], 'Tab', undefined],
    ['Shift+a', false, ['shift'], 'A', 'A'],
    ['Shift+1', false, ['shift'], '!', '!'],
    ['Shift+Enter', false, ['shift'], 'Enter', '\r'],
    ['Control++', false, ['ctrl'], '+', undefined],
    ['Shift', false, ['shift'], undefined, undefined]
  ]
  it.each(rows)('%s (Mac: %s) holds %j and presses %s', (name, mac, held, key, text) => {
    const press = keyPress(name, mac)
    expect(press.held).toEqual(held)
    expect(press.main?.key).toBe(key)
    expect(press.main?.text).toBe(text)
  })

  // A Mac runs editing from its menu and text system: a key event alone does not move, select or delete there, so a
  // combination carries its command (Playwright's table). Commands that insert text are left to the key's own text.
  // [name, the commands on a Mac]
  const mac: Array<[string, string[] | undefined]> = [
    ['ControlOrMeta+a', ['selectAll']],
    ['Meta+z', ['undo']],
    ['Meta+Shift+z', ['redo']],
    ['Alt+ArrowLeft', ['moveWordLeft']],
    ['Shift+Alt+ArrowRight', ['moveWordRightAndModifySelection']],
    ['Alt+ArrowUp', ['moveBackward', 'moveToBeginningOfParagraph']],
    ['Meta+Backspace', ['deleteToBeginningOfLine']],
    ['Alt+Backspace', ['deleteWordBackward']],
    ['Meta+ArrowDown', ['moveToEndOfDocument']],
    ['Control+a', ['moveToBeginningOfParagraph']],
    ['Backspace', ['deleteBackward']],
    ['Delete', ['deleteForward']],
    ['Shift+Tab', undefined],
    ['Enter', undefined],
    ['Control+Enter', undefined],
    ['a', undefined]
  ]
  it.each(mac)('%s carries %j on a Mac, and nothing elsewhere', (name, commands) => {
    expect(keyPress(name, true).commands).toEqual(commands)
    expect(keyPress(name, false).commands).toBeUndefined()
  })

  // [name, on a Mac, refused as a clipboard key]
  const clipboard: Array<[string, boolean, boolean]> = [
    ['Control+v', false, true],
    ['Control+Shift+V', false, true],
    ['Control+x', false, true],
    ['Control+c', false, true],
    ['Shift+Delete', false, true],
    ['Shift+Insert', false, true],
    ['Control+Insert', false, true],
    ['ControlOrMeta+Insert', true, true],
    ['Meta+Insert', false, true],
    ['ControlOrMeta+v', true, true],
    ['Meta+c', true, true],
    // On a Mac, Control+V is Page Down and Shift+Delete deletes forward; elsewhere Meta+V is no clipboard key.
    ['Control+v', true, false],
    ['Control+c', true, false],
    ['Shift+Delete', true, false],
    ['Meta+v', false, false],
    ['Control+Alt+v', false, false],
    ['Insert', false, false]
  ]
  it.each(clipboard)("%s (Mac: %s) is refused as a clipboard key: %s", (name, onMac, refused) => {
    if (refused) expect(() => keyPress(name, onMac)).toThrow(/clipboard key/)
    else expect(() => keyPress(name, onMac)).not.toThrow()
  })

  it('leaves Control+V on a Mac its own command', () => {
    expect(keyPress('Control+v', true).commands).toEqual(['pageDown'])
  })

  it('refuses a name that is neither a key nor modifiers and a key', () => {
    expect(() => keyPress('a+b')).toThrow(/not a key/)
    expect(() => keyPress('Control+')).toThrow(/names no key/)
  })
})
