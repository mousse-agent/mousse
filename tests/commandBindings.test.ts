import { describe, expect, it } from 'vitest'
import { interpretRecorderKey } from '../src/renderer/commands/shortcutEditing'
import { bindingFromKey, defaultBindingFor, getCommand, resolveBinding, resolveCommand, type CommandContext, type CommandId, type KeyInput, type ShortcutOverrides } from '../src/shared/commands'

const key = (init: Partial<KeyInput> & { key: string }): KeyInput => ({
  code: '',
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  shiftKey: false,
  ...init
})

/** A key press from a short spec such as `Ctrl+Shift+K` on a US layout. `Meta` is Cmd. */
function press(spec: string): KeyInput {
  const parts = spec.split('+')
  const name = parts.pop()!
  const shiftKey = parts.includes('Shift')
  const namedKeys = ['Tab', 'Backspace', 'Delete', 'Enter']
  const isLetter = /^[A-Za-z]$/.test(name)
  return {
    key: namedKeys.includes(name) ? name : isLetter ? (shiftKey ? name.toUpperCase() : name.toLowerCase()) : name,
    code: namedKeys.includes(name) ? name : isLetter ? `Key${name.toUpperCase()}` : /^\d$/.test(name) ? `Digit${name}` : '',
    ctrlKey: parts.includes('Ctrl'),
    metaKey: parts.includes('Meta'),
    altKey: parts.includes('Alt'),
    shiftKey
  }
}

const context = (over: Partial<CommandContext> = {}): CommandContext => ({
  platform: 'win32',
  inTextInput: false,
  inTerminal: false,
  overlay: null,
  threadOpen: true,
  runActive: true,
  mainAreaOpen: true,
  projectsMode: true,
  ...over
})

const everythingRegistered = (): boolean => true

const resolve = (spec: string, ctx: CommandContext = context(), overrides: ShortcutOverrides = {}) =>
  resolveCommand(press(spec), overrides, ctx, everythingRegistered)

describe('bindingFromKey layouts', () => {
  it('macOS: Cmd is CommandOrControl and Ctrl stays literal', () => {
    expect(bindingFromKey(key({ key: 'k', code: 'KeyK', metaKey: true }), 'darwin')).toBe('CommandOrControl+K')
    expect(bindingFromKey(key({ key: 'Tab', code: 'Tab', ctrlKey: true }), 'darwin')).toBe('Ctrl+Tab')
    expect(bindingFromKey(key({ key: 'Tab', code: 'Tab', ctrlKey: true, metaKey: true }), 'darwin')).toBe('CommandOrControl+Ctrl+Tab')
    // Option types a symbol; the physical key names the chord.
    expect(bindingFromKey(key({ key: '˚', code: 'KeyK', altKey: true }), 'darwin')).toBe('Alt+K')
    // Option+N is a dead key; with Cmd it is still Quick chat's chord.
    expect(bindingFromKey(key({ key: 'Dead', code: 'KeyN', metaKey: true, altKey: true }), 'darwin')).toBe('CommandOrControl+Alt+N')
  })

  it('German: + on BracketRight is Shift+=, not ], and AltGr chords are not shortcuts', () => {
    const plus = bindingFromKey(key({ key: '+', code: 'BracketRight', ctrlKey: true }), 'win32')!
    expect(plus).toBe('CommandOrControl+Shift+=')
    expect(resolveBinding(plus, 'win32')).not.toBe(resolveBinding('CommandOrControl+]', 'win32'))
    // AltGr+Q types @ and reports Ctrl+Alt on Windows.
    expect(bindingFromKey(key({ key: '@', code: 'KeyQ', ctrlKey: true, altKey: true }), 'win32')).toBeNull()
    expect(bindingFromKey(key({ key: '€', code: 'KeyE', ctrlKey: true, altKey: true }), 'win32')).toBeNull()
    // A real Ctrl+Alt letter chord still counts.
    expect(bindingFromKey(key({ key: 'q', code: 'KeyQ', ctrlKey: true, altKey: true }), 'win32')).toBe('CommandOrControl+Alt+Q')
    // The apostrophe-like key records the character the layout types.
    expect(bindingFromKey(key({ key: '#', code: 'Backslash', ctrlKey: true }), 'win32')).toBe('CommandOrControl+#')
  })

  it('French AZERTY: digits match by physical key, letters fall back when the layout types no A-Z', () => {
    const one = bindingFromKey(key({ key: '&', code: 'Digit1', ctrlKey: true }), 'win32')!
    expect(one).toBe('CommandOrControl+1')
    expect(resolveBinding(one, 'win32')).toBe(resolveBinding(defaultBindingFor('model.pick1', 'win32'), 'win32'))
    expect(bindingFromKey(key({ key: 'Æ', code: 'KeyQ' }), 'darwin')).toBe('Q')
  })

  it('Dvorak: letters follow the layout, not the physical key', () => {
    expect(bindingFromKey(key({ key: 'j', code: 'KeyC', ctrlKey: true }), 'win32')).toBe('CommandOrControl+J')
  })

  it('Cyrillic: letters fall back to the physical key', () => {
    expect(bindingFromKey(key({ key: 'я', code: 'KeyZ', ctrlKey: true }), 'win32')).toBe('CommandOrControl+Z')
  })

  it('gives null for modifiers alone, Escape, composition and unsupported keys', () => {
    for (const name of ['Control', 'Shift', 'Alt', 'Meta', 'AltGraph', 'CapsLock', 'Escape', 'Dead', 'Process', 'Unidentified', 'MediaPlayPause']) {
      expect(bindingFromKey(key({ key: name, code: name }), 'win32')).toBeNull()
    }
    expect(bindingFromKey(key({ key: 'k', code: 'KeyK', ctrlKey: true, isComposing: true }), 'win32')).toBeNull()
    expect(bindingFromKey(key({ key: '', code: '' }), 'win32')).toBeNull()
  })
})

describe('resolveCommand', () => {
  it('ignores a composing key', () => {
    expect(resolveCommand({ ...press('Ctrl+N'), isComposing: true }, {}, context(), everythingRegistered)).toBeNull()
  })
})

describe('the command table', () => {
  it('approves on Mod+Enter from the composer or no field, never from another text field, a terminal or the browser', () => {
    expect(defaultBindingFor('approval.allow', 'win32')).toBe('CommandOrControl+Enter')
    expect(resolve('Ctrl+Enter')).toBe('approval.allow')
    expect(resolve('Ctrl+Enter', context({ inTextInput: true, inComposer: true }))).toBe('approval.allow')
    expect(resolveCommand(press('Meta+Enter'), {}, context({ platform: 'darwin' }), everythingRegistered)).toBe('approval.allow')
    // A commit box or search field keeps its own Mod+Enter.
    expect(resolve('Ctrl+Enter', context({ inTextInput: true }))).toBeNull()
    expect(resolve('Ctrl+Enter', context({ inTerminal: true }))).toBeNull()
    expect(resolve('Ctrl+Enter', context({ threadOpen: false }))).toBeNull()
    expect(resolve('Ctrl+Enter', context({ overlay: 'modal' }))).toBeNull()
    // No request waits (the handler is disabled): the composer sends as usual.
    expect(resolveCommand(press('Ctrl+Enter'), {}, context({ inTextInput: true, inComposer: true }), (id: CommandId) => id !== 'approval.allow')).toBeNull()
    expect(getCommand('approval.allow').guest).toBe('deny')
  })
})

describe('the Shortcuts recorder reading keys', () => {
  const record = (spec: string, platform = 'win32') => interpretRecorderKey(press(spec), platform)

  it('records the character a German layout types for the apostrophe key, and skips AltGr text', () => {
    expect(interpretRecorderKey(key({ key: '#', code: 'Backslash', ctrlKey: true }), 'win32')).toEqual({
      type: 'record',
      binding: 'CommandOrControl+#'
    })
    expect(interpretRecorderKey(key({ key: '@', code: 'KeyQ', ctrlKey: true, altKey: true }), 'win32')).toEqual({ type: 'ignore' })
  })

  it('ignores a key typed during an IME composition', () => {
    expect(interpretRecorderKey(key({ key: 'k', code: 'KeyK', ctrlKey: true, isComposing: true }), 'win32')).toEqual({ type: 'ignore' })
  })
})
