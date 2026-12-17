import { describe, expect, it } from 'vitest'
import { validateBrowserAction, validateBrowserWait } from '../src/shared/browser/validation'

const target = { kind: 'ref', ref: 'el_textbox_123' }
const actions = [
  { type: 'navigate', url: 'https://example.com/' },
  ...['back', 'forward', 'reload'].map((type) => ({ type })),
  ...['click', 'double-click', 'hover'].map((type) => ({ type, target, button: 'left' })),
  ...['fill', 'type'].map((type) => ({ type, target, text: 'hello' })),
  { type: 'key', key: 'Enter' }, { type: 'select', target, values: ['one'] },
  { type: 'check', target, checked: true }, { type: 'scroll', deltaX: 0, deltaY: 500 },
  { type: 'drag', from: target, to: { kind: 'ref', ref: 'el_destination' } },
  { type: 'upload', target, files: ['/home/sam/cv.pdf'] }, { type: 'dialog', accept: true }
]

describe('model-visible browser tool contract', () => {
  it('refuses a missing, wrong or extra action field by name', () => {
    const refused = (action: unknown) => { try { validateBrowserAction(action); return '' } catch (error) { return (error as Error).message } }
    expect(refused({ type: 'fill', target })).toBe('invalid_action: text is missing')
    expect(refused({ type: 'click' })).toBe('invalid_action: target is missing')
    expect(refused({ type: 'click', target, text: 'hello' })).toBe('invalid_action: unexpected field "text"')
    expect(refused({ type: 'drag', from: target, to: { kind: 'ref' } })).toBe('invalid_action: to.ref is missing')
    expect(refused({ type: 'scroll', deltaY: 'down' })).toBe('invalid_action: deltaY must be a number from -100000 to 100000')
    expect(refused({ type: 'select', target, values: [] })).toMatch(/^invalid_action: values is empty/)
    expect(refused({ type: 'tap', target })).toBe('invalid_action: unsupported action type "tap"')
    expect(refused({ type: 'upload', target, files: [] })).toMatch(/^invalid_action: files is empty: give the full path of each file/)
    expect(refused({ type: 'upload', target, artifactIds: ['cv'] })).toBe('invalid_action: upload takes files (the full paths of the files to attach), not artifactIds')
    // The staged copies are Mousse's to add: a model (or a client) naming them is refused.
    expect(refused({ type: 'upload', target, files: ['/home/sam/cv.pdf'], resolvedArtifacts: [{ artifactId: 'a', path: '/etc/passwd', byteLength: 1, displayName: 'passwd' }] })).toBe('invalid_action: unexpected field "resolvedArtifacts"')
    expect(() => validateBrowserWait({ type: 'text', text: 'Saved', present: 'yes' })).toThrow('invalid_action: present must be true or false')
    expect(() => validateBrowserWait({ type: 'url' })).toThrow('invalid_action: a url condition takes exactly one of equals or includes')
  })
})
