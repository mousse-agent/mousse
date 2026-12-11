import Ajv from 'ajv'
import { describe, expect, it } from 'vitest'
import { getBrowserToolDefinitions } from '../src/mms/orchestrator/browser/tools'
import { compactListedTool } from '../src/mms/run/mcp/MousseMcpServer'
import { plainSchema } from '../src/mms/run/mcp/appTools/types'
import { validateBrowserAction, validateBrowserWait } from '../src/shared/browser/validation'

const target = { kind: 'ref', ref: 'el_textbox_123' }
const envelope = { sessionId: 'session_1', tabId: 'tab_1', generation: 1, observationId: 'obs_1', controlLeaseId: 'lease_1' }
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
const conditions = [
  { type: 'url', equals: 'https://example.com/' }, { type: 'url', includes: '/done' },
  { type: 'text', text: 'Saved', present: true }, { type: 'element', ref: target.ref, state: 'visible' },
  { type: 'document-ready' }
]
const schema = (name: string, vision = false) => new Ajv().compile(getBrowserToolDefinitions({ vision }).find((tool) => tool.name === name)!.parameters)

describe('model-visible browser tool contract', () => {
  it.each(actions)('documents a runtime-valid $type action', (action) => {
    expect(schema('browser_act')({ ...envelope, action })).toBe(true)
    expect(validateBrowserAction(action)).toEqual(action)
  })

  it.each(conditions)('documents a runtime-valid $type wait condition', (condition) => {
    expect(schema('browser_wait')({ sessionId: 'session_1', tabId: 'tab_1', condition })).toBe(true)
    expect(schema('browser_act')({ ...envelope, action: actions[0], expected: condition })).toBe(true)
    expect(validateBrowserWait(condition)).toEqual(condition)
  })

  it('rejects guessed ref encodings and host-only upload fields', () => {
    const check = schema('browser_act')
    for (const invalid of [{ ref: target.ref }, { elementRef: target.ref }, { kind: 'semantic', ref: target.ref }, { ...target, selector: 'input' }]) {
      expect(check({ ...envelope, action: { type: 'fill', target: invalid, text: 'hello' } })).toBe(false)
    }
    expect(check({ ...envelope, action: { type: 'upload', target, files: ['/home/sam/cv.pdf'], resolvedArtifacts: [] } })).toBe(false)
  })

  it('lists each action field once, saying which types use it in words a compact listing keeps, in a few thousand characters', () => {
    const act = getBrowserToolDefinitions({ vision: true, screenshots: true }).find((tool) => tool.name === 'browser_act')!
    type Fields = { properties: Record<string, { description?: string }> }
    const fields = (parameters: unknown) => (parameters as { properties: { action: Fields; expected: Fields } }).properties
    expect(Object.keys(fields(act.parameters).action.properties)).toEqual(['type', 'url', 'target', 'button', 'text', 'secret', 'key', 'values', 'checked', 'deltaX', 'deltaY', 'from', 'to', 'files', 'accept', 'promptText'])
    // Every action and its target were listed in full, about 11,400 characters.
    expect(JSON.stringify(act.parameters).length).toBeLessThan(4_000)
    // Antigravity's compact listing drops nested text over 50 characters: each field's note survives it.
    const compact = fields(compactListedTool({ name: act.name, description: act.description, inputSchema: plainSchema(act) }).inputSchema)
    expect(compact.action.properties.text!.description).toBe('For fill and type.')
    expect(compact.action.properties.to!.description).toBe('For drag.')
    expect(compact.expected.properties.present!.description).toBe('For text: true when shown, false when gone.')
    for (const part of ['action', 'expected'] as const)
      for (const [name, field] of Object.entries(fields(act.parameters)[part].properties))
        if (name !== 'type') expect(compact[part].properties[name]?.description, `${part}.${name}`).toBe(field.description)
    // The in-app browser takes uploads too, so it lists the field.
    const attached = getBrowserToolDefinitions({ vision: false, backend: 'electron-attached' }).find((tool) => tool.name === 'browser_act')!
    expect(JSON.stringify(attached.parameters)).toContain('"files"')
  })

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

  it('scrolls only the way a delta is given: one left out is no movement', () => {
    expect(validateBrowserAction({ type: 'scroll', deltaY: 400 })).toEqual({ type: 'scroll', deltaX: 0, deltaY: 400 })
    expect(validateBrowserAction({ type: 'scroll', deltaX: -200 })).toEqual({ type: 'scroll', deltaX: -200, deltaY: 0 })
  })

  it('waits for text to show when present is left out, and takes the space bar as a key', () => {
    expect(validateBrowserWait({ type: 'text', text: 'Saved' })).toEqual({ type: 'text', text: 'Saved', present: true })
    expect(validateBrowserWait({ type: 'text', text: 'Saved', present: false })).toEqual({ type: 'text', text: 'Saved', present: false })
    expect(validateBrowserAction({ type: 'key', key: ' ' })).toEqual({ type: 'key', key: ' ' })
    for (const key of ['', '  ', 'x'.repeat(65), 3]) expect(() => validateBrowserAction({ type: 'key', key }), JSON.stringify(key)).toThrow(/^invalid_action: key/)
  })

  it('only advertises coordinates for vision bindings', () => {
    const action = { type: 'click', target: { kind: 'image-point', point: { x: 10, y: 20 } } }
    expect(schema('browser_act')({ ...envelope, action })).toBe(false)
    expect(schema('browser_act', true)({ ...envelope, action })).toBe(true)
    expect(validateBrowserAction(action)).toEqual(action)
  })
})
