// @vitest-environment jsdom
/** Which keys a terminal keeps, what a program may put on the clipboard, and how a dropped file is typed. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { handleTerminalKey, shellPath, terminalFiles, writeClipboard } from '../../src/renderer/lib/terminalInput'

const writeText = vi.fn(async (_text: string) => {})
beforeEach(() => {
  writeText.mockClear()
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText, readText: async () => 'private' } })
})
afterEach(() => { Reflect.deleteProperty(navigator, 'clipboard') })

const terminal = (selected = '') => ({ hasSelection: () => Boolean(selected), getSelection: () => selected, clearSelection: vi.fn(), input: vi.fn() })
const press = (keys: string, code: string, key = code.replace('Key', '').toLowerCase()) =>
  new KeyboardEvent('keydown', { key, code, ctrlKey: keys.includes('C'), shiftKey: keys.includes('S'), altKey: keys.includes('A'), metaKey: keys.includes('M'), cancelable: true })

describe('the keys a terminal keeps', () => {
  /** [the keys, the letter, with text selected, what reaches the program on: Linux, Windows, Mac]. */
  const rows: Array<[string, string, boolean, boolean, boolean, boolean]> = [
    ['CS', 'KeyC', true, false, false, true],
    ['CS', 'KeyV', false, false, false, true],
    ['C', 'KeyV', false, true, false, true],
    ['C', 'KeyC', false, true, true, true],
    ['C', 'KeyC', true, true, false, true],
    // No other key: not the app's own shortcuts, not a shell's.
    ['C', 'KeyK', false, true, true, true],
    ['C', 'KeyR', false, true, true, true],
    ['S', 'Enter', false, true, true, true],
    ['', 'Escape', false, true, true, true],
    ['CA', 'KeyV', false, true, true, true]
  ]
  it.each(rows)('%s+%s (text selected: %s)', (keys, code, selected, linux, windows, mac) => {
    const result = (platform: string) => handleTerminalKey(press(keys, code), terminal(selected ? 'picked' : ''), platform)
    expect([result('linux'), result('win32'), result('darwin')]).toEqual([linux, windows, mac])
  })

  it('copies the selected text, and on Windows the next Ctrl+C stops the program again', () => {
    const shown = terminal('picked')
    handleTerminalKey(press('CS', 'KeyC', 'C'), shown, 'linux')
    expect(shown.clearSelection).not.toHaveBeenCalled()
    handleTerminalKey(press('C', 'KeyC'), shown, 'win32')
    expect(shown.clearSelection).toHaveBeenCalledTimes(1)
    expect(writeText.mock.calls).toEqual([['picked'], ['picked']])
  })

  it('moves by a word with Option and an arrow on a Mac, as its shell expects', () => {
    const shown = terminal()
    for (const key of ['ArrowLeft', 'ArrowRight']) expect(handleTerminalKey(press('A', key, key), shown, 'darwin')).toBe(false)
    expect(shown.input.mock.calls).toEqual([['\x1bb'], ['\x1bf']])
    for (const keys of ['', 'S', 'AS', 'C']) expect(handleTerminalKey(press(keys, 'ArrowLeft', 'ArrowLeft'), shown, 'darwin')).toBe(true)
    expect(handleTerminalKey(press('A', 'ArrowLeft', 'ArrowLeft'), shown, 'linux')).toBe(true)
    expect(shown.input).toHaveBeenCalledTimes(2)
  })

  it('finds the letter by its place on a keyboard without Latin letters', () => {
    expect(handleTerminalKey(press('CS', 'KeyV', 'М'), terminal(), 'linux')).toBe(false)
  })
})

describe('a program and the clipboard (OSC 52)', () => {
  const encode = (text: string) => Buffer.from(text).toString('base64')
  it('may put text on it, and never learns what is on it', () => {
    writeClipboard(`c;${encode('déjà ✓')}`)
    expect(writeText.mock.calls).toEqual([['déjà ✓']])
    for (const request of ['c;?', ';?', 'c;', 'c;not base64!']) writeClipboard(request)
    expect(writeText).toHaveBeenCalledTimes(1)
  })
})

describe('a file dropped on a terminal', () => {
  it('is typed as one word of the shell, and never one that could press Enter', () => {
    expect(shellPath('/home/me/a.txt', 'linux')).toBe('/home/me/a.txt')
    expect(shellPath("/home/me/it's here/$(x).txt", 'linux')).toBe(`'/home/me/it'\\''s here/$(x).txt'`)
    expect(shellPath("C:\\Users\\me\\it's.txt", 'win32')).toBe("'C:\\Users\\me\\it''s.txt'")
    expect(shellPath('/tmp/a\nrm -rf ~', 'linux')).toBeUndefined()
    expect(shellPath('', 'linux')).toBeUndefined()
  })

  it('is typed only where the shell runs on this computer', () => {
    ;(window as unknown as { mousse: unknown }).mousse = { fileDrag: { pathOf: (file: File) => `/home/me/${file.name}` } }
    const drop = (takesFiles: boolean) => {
      const wrapper = document.createElement('div'), paste = vi.fn(), focus = vi.fn()
      terminalFiles(wrapper, { paste, focus }, 'linux', () => takesFiles)
      const event = Object.assign(new Event('drop', { cancelable: true }), { dataTransfer: { types: ['Files'], files: [new File([], 'one.txt'), new File([], 'two words.txt')] } })
      wrapper.dispatchEvent(event)
      return { pasted: paste.mock.calls, taken: event.defaultPrevented }
    }
    expect(drop(true)).toEqual({ pasted: [["/home/me/one.txt '/home/me/two words.txt' "]], taken: true })
    expect(drop(false)).toEqual({ pasted: [], taken: false })
  })
})
