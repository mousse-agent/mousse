import { describe, expect, it } from 'vitest'
import { dispatchAction, dispatchHumanInput, keyPress } from '../src/browser-worker/action/dispatch'
import type { CdpTransport } from '../src/browser-worker/cdp/transport'
import type { ActionableTarget } from '../src/browser-worker/action/actionability'

function recordingTransport() {
  const sent: Array<{ method: string; params: Record<string, unknown> }> = []
  const cdp: CdpTransport = {
    connected: true,
    send: async <T>(method: string, params: Record<string, unknown> = {}) => {
      sent.push({ method, params })
      return {} as T
    },
    on: () => undefined,
    off: () => undefined
  }
  return { cdp, mouse: () => sent.filter((entry) => entry.method === 'Input.dispatchMouseEvent').map((entry) => entry.params) }
}

describe('a click as a mouse makes one', () => {
  it("the owner's click arrives with no button held, presses, then releases", async () => {
    const { cdp, mouse } = recordingTransport()
    await dispatchHumanInput(cdp, 'session', { kind: 'click', x: 213, y: 337 })
    expect(mouse()).toEqual([
      { type: 'mouseMoved', x: 213, y: 337, button: 'none', buttons: 0 },
      { type: 'mousePressed', x: 213, y: 337, button: 'left', buttons: 1, clickCount: 1 },
      { type: 'mouseReleased', x: 213, y: 337, button: 'left', buttons: 0, clickCount: 1 }
    ])
  })

  it("the agent's right click holds the right button only while it is down", async () => {
    const { cdp, mouse } = recordingTransport()
    const target = { point: { x: 40, y: 50 }, disabled: false } as unknown as ActionableTarget
    await dispatchAction(cdp, 'session', { type: 'click', button: 'right', target: { kind: 'ref', ref: 'r1' } } as never, target)
    expect(mouse().map((event) => [event.type, event.button, event.buttons])).toEqual([
      ['mouseMoved', 'none', 0],
      ['mousePressed', 'right', 2],
      ['mouseReleased', 'right', 0]
    ])
  })
})

describe("the agent's key presses act as the real key", () => {
  const keys = async (key: string) => {
    const sent: Array<{ method: string; params: Record<string, unknown> }> = []
    const cdp = { connected: true, send: async <T>(method: string, params: Record<string, unknown> = {}) => { sent.push({ method, params }); return {} as T }, on: () => undefined, off: () => undefined } as CdpTransport
    await dispatchAction(cdp, 'session', { type: 'key', key }, undefined)
    return sent.filter((entry) => entry.method === 'Input.dispatchKeyEvent').map((entry) => entry.params)
  }
  const space = [
    { type: 'keyDown', key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' },
    { type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 }
  ]

  it('presses the space bar for " " and for "Space", so a checkbox toggles', async () => {
    expect(await keys(' ')).toEqual(space)
    expect(await keys('Space')).toEqual(space)
  })

  it('types a carriage return for Enter, so a form submits', async () => {
    expect(await keys('Enter')).toEqual([
      { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
      { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }
    ])
  })

  it('gives a letter or digit its code and key code, so a page shortcut (Gmail\'s "e") fires', async () => {
    expect(await keys('e')).toEqual([
      { type: 'keyDown', key: 'e', code: 'KeyE', windowsVirtualKeyCode: 69, text: 'e' },
      { type: 'keyUp', key: 'e', code: 'KeyE', windowsVirtualKeyCode: 69 }
    ])
    expect(await keys('5')).toEqual([
      { type: 'keyDown', key: '5', code: 'Digit5', windowsVirtualKeyCode: 53, text: '5' },
      { type: 'keyUp', key: '5', code: 'Digit5', windowsVirtualKeyCode: 53 }
    ])
  })

  it('sends a key that types nothing as a raw key with its code', async () => {
    expect(await keys('Tab')).toEqual([
      { type: 'rawKeyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 },
      { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 }
    ])
  })
})

describe("the agent's text goes only into something editable", () => {
  it('names the container and what to target instead when it takes no focus', async () => {
    const cdp = { connected: true, send: async (method: string) => { if (method === 'DOM.focus') throw new Error('Element is not focusable'); return {} }, on: () => undefined, off: () => undefined } as unknown as CdpTransport
    const target = { point: { x: 1, y: 1 }, disabled: false, readOnly: false, tag: 'DIV', backendNodeId: 7, objectId: 'o' } as unknown as ActionableTarget
    const attempt = dispatchAction(cdp, 'session', { type: 'fill', target: { kind: 'ref', ref: 'r1' }, text: 'hello' }, target)
    await expect(attempt).rejects.toMatchObject({ code: 'not_actionable' })
    await expect(attempt).rejects.toThrow('Target <div> is not focusable or editable: target an input, textarea or contenteditable element inside it')
  })
})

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
