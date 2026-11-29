import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { parse, TomlError } from 'smol-toml'
import type { DriverSettingsFile } from '../../driver'
import { VENDOR_SETTINGS_CHANGED, type VendorSettingEntry, type VendorSettingsView } from '../../../../shared/harness/vendorSettings'
import {
  choiceText, maskSecret, plainText, readSettingsText, secretText, SettingsFileError, settingsRevision, settingsWriteTarget, urlText, writeSettingsText,
  type SettingsWriteDeps
} from '../../settingsFileIo'
import { BUILT_IN_PROVIDERS } from './providerRoute'

/**
 * Codex's own `config.toml` in the home an entry runs with (`CODEX_HOME`, else `~/.codex`), as
 * Settings → Providers shows and edits it: the default model, reasoning effort, approval policy,
 * sandbox and profile, and a custom model provider's base URL and API key
 * (docs/plans/codex-own-provider.md, slice 2).
 *
 * An edit changes only the lines it names: the rest of the file (comments, order, other tables)
 * stays as it was. The result is parsed again and must equal the file as read with only that change,
 * or nothing is written; a part of the file Mousse can't edit that way (an inline table, a dotted
 * key, a multi-line string) is refused with a message. The key is never returned, only "•••• 1a2b".
 * The safety rules of every settings file (link target, revision, one-time copy, atomic write, file
 * mode) are `settingsFileIo`'s.
 */

/** The table Mousse creates when the person sets a base URL and config.toml selects no provider of its own. */
export const CODEX_CUSTOM_TABLE = 'custom'

const EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh']
const APPROVALS = ['untrusted', 'on-failure', 'on-request', 'never']
const SANDBOXES = ['read-only', 'workspace-write', 'danger-full-access']

interface KnownSetting {
  key: string
  label: string
  secret: boolean
  url?: boolean
  options?: string[]
  validate: (value: string) => string | undefined
}

/** Top-level keys, shown when present in this order and offered by "Add setting" otherwise. */
const TOP: KnownSetting[] = [
  { key: 'model', label: 'Default model', secret: false, validate: plainText('The model') },
  { key: 'model_reasoning_effort', label: 'Reasoning effort', secret: false, options: EFFORTS, validate: choiceText('Reasoning effort', EFFORTS) },
  { key: 'approval_policy', label: 'Approval policy', secret: false, options: APPROVALS, validate: choiceText('Approval policy', APPROVALS) },
  { key: 'sandbox_mode', label: 'Sandbox', secret: false, options: SANDBOXES, validate: choiceText('Sandbox', SANDBOXES) },
  { key: 'profile', label: 'Profile', secret: false, validate: plainText('The profile') }
]
const BASE_URL: KnownSetting = { key: 'provider.base_url', label: 'Model provider base URL', secret: false, url: true, validate: urlText }
const API_KEY: KnownSetting = { key: 'provider.api_key', label: 'API key', secret: true, validate: secretText('The key') }
const KNOWN = [...TOP, BASE_URL, API_KEY]

type Doc = Record<string, unknown>
const isRecord = (value: unknown): value is Doc => Boolean(value) && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date)

/**
 * The file Codex reads for an environment it starts with; undefined for a relative `CODEX_HOME`,
 * which names no one file.
 */
export function codexConfigPath(env: NodeJS.ProcessEnv, home: string = homedir()): string | undefined {
  const dir = env.CODEX_HOME?.trim() || join(home, '.codex')
  return isAbsolute(dir) ? join(dir, 'config.toml') : undefined
}

function unreadable(error: unknown): string {
  const line = error instanceof TomlError ? ` (line ${error.line})` : ''
  // smol-toml's own message quotes the line, which may hold the key: only its number is kept.
  return `Mousse can't read this config.toml as TOML${line}, so it leaves the file alone.`
}

function parseDoc(text: string): Doc {
  return parse(text.replace(/^﻿/, '')) as Doc
}

/** The custom provider config.toml selects: its table id, or undefined for none or a built-in one. */
function selectedCustom(doc: Doc): string | undefined {
  const selected = typeof doc.model_provider === 'string' ? doc.model_provider.trim() : ''
  return selected && !BUILT_IN_PROVIDERS.has(selected) ? selected : undefined
}

function providerTable(doc: Doc, id: string): Doc | undefined {
  const providers = doc.model_providers
  const table = isRecord(providers) ? providers[id] : undefined
  return isRecord(table) ? table : undefined
}

function entryFor(setting: KnownSetting, value: string): VendorSettingEntry {
  return {
    key: setting.key,
    label: setting.label,
    secret: setting.secret,
    ...(setting.url ? { url: true } : {}),
    ...(setting.options ? { options: setting.options } : {}),
    ...(setting.secret ? { masked: maskSecret(value) } : { value })
  }
}

const addable = ({ key, label, secret, url, options }: KnownSetting) => ({ key, label, secret, ...(url ? { url } : {}), ...(options ? { options } : {}) })

/** What the file holds that the page shows, with the key masked. */
export function readCodexConfigFile(path: string, options: { shared: boolean; confirmed?: boolean }): VendorSettingsView {
  const base = { vendor: 'Codex', path, shared: options.shared, ...(options.shared ? { confirmed: options.confirmed === true } : {}) }
  let text: string | undefined
  try {
    text = readSettingsText(path)
  } catch {
    return { ...base, exists: true, entries: [], addable: [], error: "Mousse can't open this config.toml." }
  }
  if (text === undefined) return { ...base, exists: false, revision: settingsRevision(undefined), entries: [], addable: [...TOP, BASE_URL].map(addable) }
  let doc: Doc
  try {
    doc = parseDoc(text)
  } catch (error) {
    return { ...base, exists: true, entries: [], addable: [], error: unreadable(error) }
  }
  const entries: VendorSettingEntry[] = []
  for (const setting of TOP) if (typeof doc[setting.key] === 'string') entries.push(entryFor(setting, doc[setting.key] as string))
  const custom = selectedCustom(doc)
  const table = custom ? providerTable(doc, custom) : undefined
  if (typeof table?.base_url === 'string') entries.push(entryFor(BASE_URL, table.base_url))
  if (custom && typeof table?.experimental_bearer_token === 'string') entries.push(entryFor(API_KEY, table.experimental_bearer_token))
  const present = new Set(entries.map((entry) => entry.key))
  const offered = [...TOP, BASE_URL, ...(custom ? [API_KEY] : [])].filter((setting) => !present.has(setting.key))
  return { ...base, exists: true, revision: settingsRevision(text), entries, addable: offered.map(addable) }
}

/** Why `value` cannot be saved under `key`, or undefined when it can. */
export function codexSettingProblem(key: string, value: string | null): string | undefined {
  const setting = KNOWN.find((entry) => entry.key === key)
  if (!setting) return 'Mousse does not edit this setting.'
  return value === null ? undefined : setting.validate(value)
}

/** One change: `field` of the table at `table` (`[]` = the top of the file) set, or removed with null. */
interface Edit {
  table: string[]
  field: string
  value: string | null
}

function editsFor(doc: Doc, key: string, value: string | null): Edit[] {
  if (key === BASE_URL.key) {
    // Removing the base URL stops selecting the provider; its table stays, with whatever else it holds.
    if (value === null) return [{ table: [], field: 'model_provider', value: null }]
    const custom = selectedCustom(doc)
    const id = custom ?? CODEX_CUSTOM_TABLE
    const fresh = !providerTable(doc, id)
    return [
      ...(custom ? [] : [{ table: [], field: 'model_provider', value: id }]),
      ...(fresh ? [{ table: ['model_providers', id], field: 'name', value: id === CODEX_CUSTOM_TABLE ? 'Custom' : id }] : []),
      { table: ['model_providers', id], field: 'base_url', value },
      ...(fresh ? [{ table: ['model_providers', id], field: 'wire_api', value: 'responses' }] : [])
    ]
  }
  if (key === API_KEY.key) {
    const custom = selectedCustom(doc)
    if (!custom) throw new SettingsFileError('Add the model provider base URL first.')
    return [{ table: ['model_providers', custom], field: 'experimental_bearer_token', value }]
  }
  return [{ table: [], field: key, value }]
}

/**
 * The document as it should read after `edits`: what the patched text must parse to. It changes
 * `next` in place, so pass a fresh parse: a copy would turn TOML's dates into plain `Date`s, which
 * never compare equal to a parsed one.
 */
function applyToDoc(next: Doc, edits: Edit[]): Doc {
  for (const edit of edits) {
    let at: Doc = next
    for (const part of edit.table) {
      if (!isRecord(at[part])) {
        if (edit.value === null) break
        at[part] = {}
      }
      at = at[part] as Doc
    }
    if (edit.value === null) delete at[edit.field]
    else at[edit.field] = edit.value
  }
  return next
}

/**
 * A TOML basic string's body, unescaped; undefined for an escape it doesn't know. TOML's `\UXXXXXXXX`
 * has no JSON form, so it is turned into its character first.
 */
function basicString(body: string): string | undefined {
  const json = body.replace(/\\(U([0-9A-Fa-f]{8})|[\s\S])/g, (escape: string, _all: string, hex?: string) => {
    if (hex === undefined) return escape
    const point = Number.parseInt(hex, 16)
    return point > 0x10ffff ? '\\uFFFD' : JSON.stringify(String.fromCodePoint(point)).slice(1, -1)
  })
  try {
    return JSON.parse(`"${json}"`) as string
  } catch {
    return undefined
  }
}

/** A key path as TOML writes it (`model_providers."my id"`), split and unquoted. */
function keyPath(source: string): string[] | undefined {
  const parts: string[] = []
  let rest = source.trim()
  while (rest) {
    const match = /^(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([A-Za-z0-9_-]+))\s*/.exec(rest)
    if (!match) return undefined
    const part = match[1] !== undefined ? basicString(match[1]) : (match[2] ?? match[3]!)
    if (part === undefined) return undefined
    parts.push(part)
    rest = rest.slice(match[0].length)
    if (!rest) break
    if (!rest.startsWith('.')) return undefined
    rest = rest.slice(1).trimStart()
  }
  return parts
}

const bareKey = (part: string) => (/^[A-Za-z0-9_-]+$/.test(part) ? part : JSON.stringify(part))
const samePath = (a: string[] | undefined, b: string[]) => Boolean(a) && a!.length === b.length && a!.every((part, index) => part === b[index])

/** The header a line opens (`[a.b]`; an array table `[[a]]` opens one too), or undefined. */
function headerOf(line: string): { path: string[] | undefined } | undefined {
  const array = /^\s*\[\[(.*)\]\]\s*(?:#.*)?$/.exec(line)
  if (array) return { path: undefined }
  const table = /^\s*\[([^[\]]*)\]\s*(?:#.*)?$/.exec(line)
  return table ? { path: keyPath(table[1]!) } : undefined
}

/** Where a value ends on its line: a quoted string's closing quote, else the comment or the line's end. */
function valueEnd(rest: string): number {
  if (rest.startsWith('"')) {
    for (let index = 1; index < rest.length; index += 1) {
      if (rest[index] === '\\') index += 1
      else if (rest[index] === '"') return index + 1
    }
    return rest.length
  }
  if (rest.startsWith("'")) {
    const close = rest.indexOf("'", 1)
    return close < 0 ? rest.length : close + 1
  }
  const comment = rest.indexOf('#')
  return (comment < 0 ? rest : rest.slice(0, comment)).trimEnd().length
}

const ASSIGNMENT = /^(\s*)((?:"(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+)(?:\s*\.\s*(?:"(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+))*)(\s*=\s*)(.*)$/

/** A line and the line ending it had (empty for the last line of a file with no final newline, or a new line). */
interface Line {
  text: string
  eol: string
}

function splitLines(body: string): Line[] {
  if (!body) return []
  const parts = body.split(/(\r?\n)/)
  const lines: Line[] = []
  for (let index = 0; index < parts.length; index += 2) lines.push({ text: parts[index]!, eol: parts[index + 1] ?? '' })
  // A final newline leaves an empty last part, which is no line.
  if (lines.length > 1 && !lines[lines.length - 1]!.text && !lines[lines.length - 1]!.eol) lines.pop()
  return lines
}

/** The lines as text: each keeps its own ending, and a new line takes the file's usual one. */
function joinLines(lines: Line[], eol: string, finalNewline: boolean): string {
  return lines.map((line, index) => line.text + (index < lines.length - 1 ? line.eol || eol : finalNewline ? line.eol || eol : '')).join('')
}

function patchLines(lines: Line[], edit: Edit): void {
  const line = (text: string): Line => ({ text, eol: '' })
  // The section the field lives in: from its header (or the top of the file) to the next header.
  let start = 0
  if (edit.table.length) {
    const header = lines.findIndex((entry) => samePath(headerOf(entry.text)?.path, edit.table))
    if (header < 0) {
      if (edit.value === null) return
      while (lines.length && !lines[lines.length - 1]!.text.trim()) lines.pop()
      if (lines.length) lines.push(line(''))
      lines.push(line(`[${edit.table.map(bareKey).join('.')}]`), line(`${bareKey(edit.field)} = ${JSON.stringify(edit.value)}`))
      return
    }
    start = header + 1
  }
  let end = lines.findIndex((entry, index) => index >= start && headerOf(entry.text) !== undefined)
  if (end < 0) end = lines.length
  for (let index = start; index < end; index += 1) {
    const match = ASSIGNMENT.exec(lines[index]!.text)
    if (!match || !samePath(keyPath(match[2]!), [edit.field])) continue
    const after = match[4]!.slice(valueEnd(match[4]!))
    if (edit.value === null) {
      // A comment on the removed line stays, on a line of its own.
      const comment = after.trim()
      if (comment.startsWith('#')) lines[index]!.text = `${match[1]}${comment}`
      else lines.splice(index, 1)
    } else lines[index]!.text = `${match[1]}${match[2]}${match[3]}${JSON.stringify(edit.value)}${after}`
    return
  }
  if (edit.value === null) return
  // A new key goes after the section's last line with content, so a blank line before the next header stays.
  let at = start
  for (let index = start; index < end; index += 1) {
    const text = lines[index]!.text.trim()
    if (text && !text.startsWith('#')) at = index + 1
  }
  const added = line(`${bareKey(edit.field)} = ${JSON.stringify(edit.value)}`)
  if (!edit.table.length && at === 0 && lines.length && headerOf(lines[0]!.text)) lines.splice(0, 0, added, line(''))
  else lines.splice(at, 0, added)
}

/** A value in a fixed key order, so two documents compare by content alone. */
function stable(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString()
  if (Array.isArray(value)) return value.map(stable)
  if (isRecord(value)) return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]))
  return value
}
const sameDoc = (a: Doc, b: Doc) => JSON.stringify(stable(a)) === JSON.stringify(stable(b))

/**
 * Sets (or with `null` removes) one setting in the config.toml at `path`, creating the file when
 * there is none. `expectedRevision` is the revision the edit was made on (`readCodexConfigFile`): a
 * file changed since is refused with `VENDOR_SETTINGS_CHANGED`. Error messages never carry the value.
 */
export function writeCodexSetting(path: string, key: string, value: string | null, expectedRevision: string, deps: SettingsWriteDeps = {}): void {
  const problem = codexSettingProblem(key, value)
  if (problem) throw new SettingsFileError(problem)
  const target = settingsWriteTarget(path)
  const text = readSettingsText(target)
  let doc: Doc
  try {
    doc = text === undefined ? {} : parseDoc(text)
  } catch (error) {
    throw new SettingsFileError(unreadable(error))
  }
  if (settingsRevision(text) !== expectedRevision) throw new SettingsFileError(VENDOR_SETTINGS_CHANGED)
  const edits = editsFor(doc, key, value)
  const expected = applyToDoc(text === undefined ? {} : parseDoc(text), edits)
  // Nothing to change (removing a setting that is not there): the file is not touched.
  if (text !== undefined && sameDoc(doc, expected)) return

  const bom = text?.startsWith('﻿') ?? false
  const body = (text ?? '').replace(/^﻿/, '')
  // Each line keeps its own ending; a new line takes the one most lines use.
  const crlf = body.match(/\r\n/g)?.length ?? 0
  const eol = crlf > (body.match(/\n/g)?.length ?? 0) - crlf ? '\r\n' : '\n'
  const finalNewline = text === undefined || !body || /\n$/.test(body)
  const lines = splitLines(body)
  for (const edit of edits) patchLines(lines, edit)
  let next = joinLines(lines, eol, finalNewline)
  if (bom) next = `﻿${next}`

  let written: Doc | undefined
  try {
    written = parseDoc(next)
  } catch {
    written = undefined
  }
  if (!written || !sameDoc(written, expected))
    throw new SettingsFileError("Mousse can't change this part of config.toml without touching others. Change it in the file.")
  writeSettingsText(target, next, text !== undefined, deps)
}

/**
 * Codex's config.toml, as its driver offers it (`HarnessDriver.settingsFile`). A managed entry's
 * private home gets its own section once it can choose a provider (plan slice 3).
 */
export const codexSettingsFile: DriverSettingsFile = {
  path: (env, config) => (config.setup === 'managed' ? undefined : codexConfigPath(env)),
  read: readCodexConfigFile,
  write: (path, key, value, revision) => writeCodexSetting(path, key, value, revision),
  endsRoute: (key, value) => value === null && (key === BASE_URL.key || key === API_KEY.key)
}
