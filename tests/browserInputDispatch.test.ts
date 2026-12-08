import { describe, expect, it } from 'vitest'
import { dispatchAction, dispatchHumanInput } from '../src/browser-worker/action/dispatch'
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
