import { knownAppError } from '../errors'
import { isKeyName } from '../automationKeys'
import { MAX_BROWSER_PASTE_CHARS, MAX_BROWSER_PICKER_LABEL, MAX_BROWSER_PICKER_OPTIONS, type BrowserAction, type BrowserActionRequest, type BrowserHumanInput, type BrowserTarget, type BrowserWaitCondition } from './types'

// A check given its field's name (`field`) says it, so a model that sent a wrong or missing field can fix that call.
const missing = (value: unknown, field: string | undefined) => (field && value === undefined ? `invalid_action: ${field} is missing` : undefined)
function object(value: unknown, keys: readonly string[], field?: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null))
    throw invalidAction(missing(value, field) ?? (field ? `invalid_action: ${field} must be an object` : 'invalid_action: expected object'))
  for (const key of Object.keys(value)) if (!keys.includes(key) || ['__proto__', 'prototype', 'constructor'].includes(key)) throw invalidAction(`invalid_action: unexpected field ${JSON.stringify(key)}`)
  return value as Record<string, unknown>
}
function string(value: unknown, max: number, empty = false, field?: string): string {
  if (typeof value !== 'string' || value.length > max || (!empty && !value.trim()))
    throw invalidAction(missing(value, field) ?? (field ? `invalid_action: ${field} must be a${empty ? '' : ' non-empty'} string of at most ${max} characters` : 'invalid_action: invalid string'))
  return value
}
function number(value: unknown, min: number, max: number, field?: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max)
    throw invalidAction(missing(value, field) ?? (field ? `invalid_action: ${field} must be a number from ${min} to ${max}` : 'invalid_action: invalid number'))
  return value
}
function boolean(value: unknown, field?: string): boolean {
  if (typeof value !== 'boolean') throw invalidAction(missing(value, field) ?? (field ? `invalid_action: ${field} must be true or false` : 'invalid_action: expected boolean'))
  return value
}
function id(value: unknown, field?: string): string {
  const result = string(value, 160, false, field)
  if (!/^[a-zA-Z0-9:_-]+$/.test(result)) throw invalidAction(field ? `invalid_action: ${field} must be an id of letters, digits, ":", "_" and "-"` : 'invalid_action: invalid identifier')
  return result
}
function strings(value: unknown, maxItems: number, maxLength: number, field?: string): string[] {
  if (!Array.isArray(value) || value.length > maxItems)
    throw invalidAction(missing(value, field) ?? (field ? `invalid_action: ${field} must be a list of at most ${maxItems} strings` : 'invalid_action: invalid array'))
  return value.map((item) => string(item, maxLength, true, field && `each of ${field}`))
}

export function browserNavigationUrl(value: unknown, field?: string): string {
  const text = string(value, 8192, false, field)
  let url: URL
  try { url = new URL(text) } catch { throw invalidAction('invalid_action: URL must be a valid HTTP(S) URL') }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw invalidAction('invalid_action: URL must use HTTP(S) without embedded credentials')
  return url.href
}

function target(value: unknown, field = 'target'): BrowserTarget {
  const p = object(value, ['kind', 'ref', 'point'], field)
  if (p.kind === 'ref') { object(p, ['kind', 'ref']); return { kind: 'ref', ref: id(p.ref, `${field}.ref`) } }
  if (p.kind === 'image-point') {
    object(p, ['kind', 'point'])
    const point = object(p.point, ['x', 'y'], `${field}.point`)
    return { kind: 'image-point', point: { x: number(point.x, 0, 100_000, `${field}.point.x`), y: number(point.y, 0, 100_000, `${field}.point.y`) } }
  }
  throw invalidAction('invalid_action: target must be {"kind":"ref","ref":"el_..."} using an element ref from the latest observation, or a vision-enabled {"kind":"image-point","point":{"x":0,"y":0}}')
}

/** Most files one upload puts in a file input. */
export const MAX_UPLOAD_FILES = 16
/** How a model names the files of an upload, for its schema and its errors. */
export const UPLOAD_FILES_HINT = 'give the full path of each file to attach, such as /Users/sam/Documents/cv.pdf or C:\\Users\\sam\\cv.pdf (no ~ or variables). It must be a file you may read: for a bot, in its files folder or a folder its owner allowed; for a thread, in its project folder.'

/**
 * Checks an action. `staged.files`: the request comes from MMS on its way to the worker and may carry the staged copies
 * of an upload's files (`resolvedArtifacts`); from a model or a client they are refused, so no path reaches the worker
 * without MMS's checks.
 */
export function validateBrowserAction(value: unknown, staged: { files?: boolean } = {}): BrowserAction {
  if (!value || typeof value !== 'object') throw invalidAction('invalid_action: expected action')
  const type = (value as Record<string, unknown>).type
  switch (type) {
    case 'navigate': { const p = object(value, ['type', 'url']); return { type, url: browserNavigationUrl(p.url, 'url') } }
    case 'back': case 'forward': case 'reload': object(value, ['type']); return { type }
    case 'click': case 'double-click': case 'hover': {
      const p = object(value, ['type', 'target', 'button'])
      if (p.button !== undefined && !['left', 'right', 'middle'].includes(p.button as string)) throw invalidAction('invalid_action: unsupported button')
      return { type, target: target(p.target), ...(p.button === undefined ? {} : { button: p.button as 'left' | 'right' | 'middle' }) }
    }
    case 'fill': {
      const p = object(value, ['type', 'target', 'text', 'secret', 'signInOrigin'])
      if (p.secret === undefined) {
        if (p.signInOrigin !== undefined) throw invalidAction('invalid_action: unexpected field "signInOrigin"')
        return { type, target: target(p.target), text: string(p.text, 64_000, true, 'text') }
      }
      // A saved sign-in password, by name: as asked (no text), or as Mousse resolved it (its value and its site).
      if (!isKeyName(p.secret)) throw invalidAction('invalid_action: secret must be the name of a saved secret, like SITE_PASSWORD')
      if ((p.text === undefined) !== (p.signInOrigin === undefined)) throw invalidAction('invalid_action: fill takes text or secret, not both')
      if (p.text === undefined) return { type, target: target(p.target), text: '', secret: p.secret }
      return { type, target: target(p.target), text: string(p.text, 64_000, false, 'text'), secret: p.secret, signInOrigin: new URL(browserNavigationUrl(p.signInOrigin, 'signInOrigin')).origin }
    }
    case 'type': { const p = object(value, ['type', 'target', 'text']); return { type, target: target(p.target), text: string(p.text, 64_000, true, 'text') } }
    case 'key': {
      const p = object(value, ['type', 'key', 'target'])
      // The space bar's key is a space.
      const key = p.key === ' ' ? ' ' : string(p.key, 64, false, 'key')
      return { type, key, ...(p.target === undefined ? {} : { target: target(p.target) }) }
    }
    case 'select': {
      const p = object(value, ['type', 'target', 'values'])
      const values = strings(p.values, 100, 4096, 'values')
      if (!values.length) throw invalidAction('invalid_action: values is empty: give the value or label of the option to pick')
      return { type, target: target(p.target), values }
    }
    case 'check': { const p = object(value, ['type', 'target', 'checked']); return { type, target: target(p.target), checked: boolean(p.checked, 'checked') } }
    case 'scroll': {
      const p = object(value, ['type', 'target', 'deltaX', 'deltaY'])
      // A delta not given is no movement that way: a scroll down names only deltaY.
      const delta = (value: unknown, field: string) => value === undefined ? 0 : number(value, -100_000, 100_000, field)
      return { type, deltaX: delta(p.deltaX, 'deltaX'), deltaY: delta(p.deltaY, 'deltaY'), ...(p.target === undefined ? {} : { target: target(p.target) }) }
    }
    case 'drag': { const p = object(value, ['type', 'from', 'to']); return { type, from: target(p.from, 'from'), to: target(p.to, 'to') } }
    case 'upload': {
      if ('artifactIds' in value) throw invalidAction('invalid_action: upload takes files (the full paths of the files to attach), not artifactIds')
      const p = object(value, staged.files ? ['type', 'target', 'files', 'resolvedArtifacts'] : ['type', 'target', 'files'])
      if (!Array.isArray(p.files) || !p.files.length) throw invalidAction(`invalid_action: files ${p.files === undefined ? 'is missing' : 'is empty'}: ${UPLOAD_FILES_HINT}`)
      const files = strings(p.files, MAX_UPLOAD_FILES, 4096, 'files').map((item, index) => {
        if (!item.trim()) throw invalidAction(`invalid_action: files[${index}] is empty: ${UPLOAD_FILES_HINT}`)
        return item
      })
      const resolvedArtifacts = p.resolvedArtifacts === undefined ? undefined : (() => {
        if (!Array.isArray(p.resolvedArtifacts) || p.resolvedArtifacts.length !== files.length) throw invalidAction('invalid_action: invalid resolved artifacts')
        return p.resolvedArtifacts.map((value) => {
          const item = object(value, ['artifactId', 'path', 'byteLength', 'displayName', 'mediaType'])
          return { artifactId: id(item.artifactId), path: string(item.path, 4096), byteLength: number(item.byteLength, 0, 100 * 1024 * 1024), displayName: string(item.displayName, 255), ...(item.mediaType === undefined ? {} : { mediaType: string(item.mediaType, 128) }) }
        })
      })()
      return { type, target: target(p.target), files, ...(resolvedArtifacts ? { resolvedArtifacts } : {}) }
    }
    case 'dialog': { const p = object(value, ['type', 'accept', 'promptText']); return { type, accept: boolean(p.accept, 'accept'), ...(p.promptText === undefined ? {} : { promptText: string(p.promptText, 4096, true, 'promptText') }) } }
    default: throw invalidAction(`invalid_action: unsupported action type ${JSON.stringify(type)}`)
  }
}

export function validateBrowserWait(value: unknown): BrowserWaitCondition {
  if (!value || typeof value !== 'object') throw invalidAction('invalid_action: expected wait condition')
  const type = (value as Record<string, unknown>).type
  switch (type) {
    case 'url': {
      const p = object(value, ['type', 'equals', 'includes'])
      if ((p.equals === undefined) === (p.includes === undefined)) throw invalidAction('invalid_action: a url condition takes exactly one of equals or includes')
      return p.equals === undefined ? { type, includes: string(p.includes, 8192, false, 'includes') } : { type, equals: browserNavigationUrl(p.equals, 'equals') }
    }
    case 'text': { const p = object(value, ['type', 'text', 'present']); return { type, text: string(p.text, 8192, false, 'text'), present: p.present === undefined ? true : boolean(p.present, 'present') } }
    case 'element': {
      const p = object(value, ['type', 'ref', 'state'])
      if (!['visible', 'hidden', 'enabled', 'disabled'].includes(p.state as string)) throw invalidAction('invalid_action: state must be visible, hidden, enabled or disabled')
      return { type, ref: id(p.ref, 'ref'), state: p.state as 'visible' | 'hidden' | 'enabled' | 'disabled' }
    }
    case 'document-ready': object(value, ['type']); return { type }
    default: throw invalidAction('invalid_action: unsupported wait')
  }
}

export function validateBrowserActionRequest(value: unknown, staged: { files?: boolean } = {}): BrowserActionRequest {
  const p = object(value, ['requestId', 'sessionId', 'tabId', 'generation', 'observationId', 'controlLeaseId', 'action', 'timeoutMs', 'expected'])
  const generation = number(p.generation, 1, Number.MAX_SAFE_INTEGER)
  if (!Number.isSafeInteger(generation)) throw invalidAction('invalid_action: invalid generation')
  return {
    requestId: id(p.requestId), sessionId: id(p.sessionId), tabId: id(p.tabId), generation,
    observationId: id(p.observationId), controlLeaseId: id(p.controlLeaseId), action: validateBrowserAction(p.action, staged),
    timeoutMs: number(p.timeoutMs, 1, 120_000), ...(p.expected === undefined ? {} : { expected: validateBrowserWait(p.expected) })
  }
}

/** A person's input to a managed tab (`BrowserHumanInput`), checked like an action. */
const MOUSE_BUTTONS = ['left', 'middle', 'right'] as const
const EDIT_COMMANDS = ['selectAll', 'undo', 'redo'] as const

function modifiers(value: unknown): number {
  const result = number(value, 0, 15)
  if (!Number.isInteger(result)) throw invalidAction('invalid_action: invalid modifiers')
  return result
}

export function validateBrowserHumanInput(value: unknown): BrowserHumanInput {
  if (!value || typeof value !== 'object') throw invalidAction('invalid_action: expected input')
  const kind = (value as Record<string, unknown>).kind
  switch (kind) {
    case 'click': { const p = object(value, ['kind', 'x', 'y']); return { kind, x: number(p.x, 0, 100_000), y: number(p.y, 0, 100_000) } }
    case 'scroll': {
      const p = object(value, ['kind', 'x', 'y', 'deltaX', 'deltaY', 'modifiers'])
      return { kind, x: number(p.x, 0, 100_000), y: number(p.y, 0, 100_000), deltaX: number(p.deltaX, -100_000, 100_000), deltaY: number(p.deltaY, -100_000, 100_000), ...(p.modifiers === undefined ? {} : { modifiers: modifiers(p.modifiers) }) }
    }
    case 'type': {
      // Committed text may be a space alone.
      const p = object(value, ['kind', 'text'])
      const text = string(p.text, 8192, true)
      if (!text) throw invalidAction('invalid_action: invalid string')
      return { kind, text }
    }
    case 'key': { const p = object(value, ['kind', 'key']); return { kind, key: string(p.key, 64) } }
    case 'pointer': {
      const p = object(value, ['kind', 'type', 'x', 'y', 'button', 'buttons', 'clicks', 'modifiers'])
      if (p.type !== 'down' && p.type !== 'up' && p.type !== 'move') throw invalidAction('invalid_action: unsupported pointer event')
      const button = p.button === 'none' ? 'none' : MOUSE_BUTTONS.find((entry) => entry === p.button)
      if (!button || (p.type !== 'move' && button === 'none')) throw invalidAction('invalid_action: unsupported button')
      const buttons = number(p.buttons, 0, 7)
      return {
        kind, type: p.type, x: number(p.x, 0, 100_000), y: number(p.y, 0, 100_000), button, buttons: Math.floor(buttons),
        ...(p.clicks === undefined ? {} : { clicks: Math.floor(number(p.clicks, 1, 3)) }),
        ...(p.modifiers === undefined ? {} : { modifiers: modifiers(p.modifiers) })
      }
    }
    case 'keys': {
      const p = object(value, ['kind', 'type', 'key', 'code', 'keyCode', 'modifiers', 'text', 'repeat', 'command'])
      if (p.type !== 'down' && p.type !== 'up') throw invalidAction('invalid_action: unsupported key event')
      const command = p.command === undefined ? undefined : EDIT_COMMANDS.find((entry) => entry === p.command)
      if (p.command !== undefined && !command) throw invalidAction('invalid_action: unsupported command')
      // The space bar's key is a space.
      const keyName = string(p.key, 64, true)
      if (!keyName) throw invalidAction('invalid_action: invalid string')
      return {
        kind, type: p.type, key: keyName, code: string(p.code, 64, true), keyCode: Math.floor(number(p.keyCode, 0, 255)), modifiers: modifiers(p.modifiers),
        // The text a key types may be a space.
        ...(p.text === undefined || p.text === '' ? {} : { text: string(p.text, 16, true) }),
        ...(p.repeat === undefined ? {} : { repeat: boolean(p.repeat) }),
        ...(command ? { command } : {})
      }
    }
    case 'compose': {
      const p = object(value, ['kind', 'text', 'selectionStart', 'selectionEnd'])
      const text = string(p.text, 1024, true)
      return { kind, text, selectionStart: Math.floor(number(p.selectionStart, 0, text.length)), selectionEnd: Math.floor(number(p.selectionEnd, 0, text.length)) }
    }
    case 'paste': {
      const p = object(value, ['kind', 'text'])
      if (typeof p.text !== 'string' || !p.text) throw invalidAction('invalid_action: invalid string')
      if (p.text.length > MAX_BROWSER_PASTE_CHARS) throw invalidAction(`invalid_action: a paste holds at most ${MAX_BROWSER_PASTE_CHARS} characters`)
      return { kind, text: p.text }
    }
    case 'copy': { const p = object(value, ['kind', 'cut']); return { kind, ...(p.cut === undefined ? {} : { cut: boolean(p.cut) }) } }
    case 'dialog': { const p = object(value, ['kind', 'accept', 'text']); return { kind, accept: boolean(p.accept), ...(p.text === undefined ? {} : { text: string(p.text, 4096, true) }) } }
    case 'files': {
      const p = object(value, ['kind', 'paths', 'opening'])
      const paths = strings(p.paths, 32, 4096)
      if (paths.some((path) => !path || path.includes('\0'))) throw invalidAction('invalid_action: invalid file path')
      return { kind, paths, ...(p.opening === undefined ? {} : { opening: Math.floor(number(p.opening, 1, Number.MAX_SAFE_INTEGER)) }) }
    }
    case 'pick': {
      const p = object(value, ['kind', 'index', 'label'])
      return { kind, index: Math.floor(number(p.index, 0, MAX_BROWSER_PICKER_OPTIONS * 100)), label: string(p.label, MAX_BROWSER_PICKER_LABEL, true) }
    }
    case 'release': object(value, ['kind']); return { kind }
    case 'navigate': { const p = object(value, ['kind', 'url']); return { kind, url: browserNavigationUrl(p.url) } }
    case 'back': case 'forward': case 'reload': object(value, ['kind']); return { kind }
    default: throw invalidAction('invalid_action: unsupported input')
  }
}

function invalidAction(message: string) {
  return knownAppError({ code: 'invalid_action', message }, { category: 'invalid', retryable: false })
}
