/**
 * A bot's notes of a Group on disk: only as the OS vault encrypted them, for one account, bot and Group.
 *
 * Vaults: this user's; none; one that says it protects and does not answer (a locked keyring); one without a key of its
 * own (`basic_text`, plain node); another user's. Files: none, sealed, damaged, copied from another place, and the first
 * form's `notes.json`, whole, damaged or cut short. Each is looked at as bytes, everywhere below the notes' folder.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GroupNotes, type GroupNotesPlace } from '../../../src/mms/bots/memory/GroupNotes'
import type { SecretCodec } from '../../../src/mms/providers/secretCodec'
import { osVault } from '../../fixtures/osVault'

const hex = (c: string) => c.repeat(32)
const here: GroupNotesPlace = { botId: 'bot-1', account: hex('1'), groupId: hex('a') }
const others: GroupNotesPlace[] = [{ ...here, botId: 'bot-2' }, { ...here, account: hex('2') }, { ...here, groupId: hex('b') }]
const TEXT = 'The offsite is in Porto.'
const plainForm = JSON.stringify({ v: 1, next: 3, notes: [{ id: 'g2', text: TEXT, at: '2026-12-22T10:00:00.000Z' }] })

let home: string
let state: { answers?: boolean; protects?: boolean }
let vault: SecretCodec
const notes = (codec: SecretCodec = vault) => new GroupNotes(home, Date.now, () => codec)
const file = (place: GroupNotesPlace, name = 'notes.sealed') => join(home, 'bots', 'group-notes', place.botId, place.account, place.groupId, name)
const put = (path: string, data: string | Buffer) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, data)
}
const texts = (place = here, codec?: SecretCodec) => notes(codec).list(place).map((note) => note.text)
/** Files below the notes' folder that hold the text, in any of the forms it could be written in. */
function readable(folder = join(home, 'bots')): string[] {
  if (!existsSync(folder)) return []
  return readdirSync(folder).flatMap((name) => {
    const path = join(folder, name)
    if (statSync(path).isDirectory()) return readable(path)
    const bytes = readFileSync(path)
    return ['utf8', 'utf16le', 'base64'].some((form) => bytes.includes(form === 'base64' ? Buffer.from(TEXT).toString('base64').slice(0, 24) : Buffer.from(TEXT, form as BufferEncoding))) ? [name] : []
  })
}
const unprotected: [string, () => SecretCodec][] = [
  ['no vault', () => ({ canEncrypt: () => false, encrypt: () => null, decrypt: () => null })],
  ['a vault with a password everyone knows', () => ({ ...osVault(), osProtected: () => false })],
  ['a vault that cannot be asked', () => ({ ...osVault(), osProtected: () => { throw new Error('gone') } })]
]

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'group-notes-')))
  state = {}
  vault = osVault(state)
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

describe('notes of a Group', () => {
  it('are on disk only encrypted, after each change, and open again after a restart', () => {
    const first = notes().save(here, TEXT)
    expect(readable()).toEqual([])
    notes().save(here, `${TEXT} From Friday 8 January 2027.`, 'g1')
    notes().save(here, 'Kept.')
    notes().forget(here, 'g3')
    expect(readable()).toEqual([])
    expect(first).toHaveProperty('note')
    expect(texts()).toEqual([`${TEXT} From Friday 8 January 2027.`])
    expect(readdirSync(dirname(file(here)))).toEqual(['notes.sealed'])
  })

  it('do not open in the place of another Group, bot or account, nor for another user', () => {
    notes().save(here, TEXT)
    for (const place of others) {
      expect(texts(place)).toEqual([])
      put(file(place), readFileSync(file(here)))
      expect(() => notes().list(place), JSON.stringify(place)).toThrow('another place')
    }
    expect(() => texts(here, osVault())).toThrow('do not open')
  })

  it.each(unprotected)('are neither kept nor written in any form with %s', (_name, codec) => {
    const there = notes(codec())
    expect(there.protects()).toBe(false)
    expect(there.save(here, TEXT)).toHaveProperty('refused')
    expect(there.list(here)).toEqual([])
    expect(existsSync(join(home, 'bots'))).toBe(false)
  })

  it.each([
    ['is locked', () => void (state.answers = false)],
    ['is gone', () => void (state.protects = false)]
  ])('stay as they are while the vault %s, and are back with it', (_how, lose) => {
    notes().save(here, TEXT)
    const before = readFileSync(file(here))
    lose()
    expect(() => notes().list(here)).toThrow()
    try {
      expect(notes().save(here, 'Written over?')).toHaveProperty('refused')
    } catch (error) {
      expect(String(error)).not.toContain('Porto')
    }
    expect(() => notes().forget(here, 'g1')).toThrow()
    notes().convert()
    expect(readFileSync(file(here)).equals(before)).toBe(true)
    state.answers = state.protects = true
    expect(texts()).toEqual([TEXT])
  })

  it('stay as they are when damaged, and say nothing of what they hold', () => {
    notes().save(here, TEXT)
    const cut = readFileSync(file(here)).subarray(0, -5)
    writeFileSync(file(here), cut)
    expect(() => notes().list(here)).toThrow()
    expect(() => notes().save(here, 'Written over?')).toThrow()
    expect(readFileSync(file(here)).equals(cut)).toBe(true)
    writeFileSync(file(here), vault.encrypt(`${TEXT} not JSON`)!)
    let said = ''
    try {
      notes().list(here)
    } catch (error) {
      said = String(error)
    }
    expect(said).toContain('Unreadable')
    expect(said).not.toContain('Porto')
  })

  it('are deleted by their owner without a vault, and with the bot, and nothing else is', () => {
    for (const place of [here, ...others]) notes().save(place, TEXT)
    state.protects = false
    notes().clear(here)
    expect(existsSync(dirname(file(here)))).toBe(false)
    notes().purge('bot-1')
    state.protects = true
    expect([here, ...others].map((place) => texts(place).length)).toEqual([0, 1, 0, 0])
    expect(readable()).toEqual([])
  })
})

describe('notes an earlier form left readable', () => {
  it('are encrypted at the start, in every place, and the readable file goes', () => {
    for (const place of [here, ...others]) put(file(place, 'notes.json'), plainForm)
    put(file(here, 'notes.json.tmp'), plainForm)
    expect(readable()).toHaveLength(5)
    notes().convert()
    expect(readable()).toEqual([])
    expect([here, ...others].map((place) => texts(place))).toEqual([[TEXT], [TEXT], [TEXT], [TEXT]])
    // Numbered on from where they were.
    expect(notes().save(here, 'Next.')).toMatchObject({ note: { id: 'g3' } })
  })

  it('are encrypted at their first use too, when the start could not', () => {
    put(file(here, 'notes.json'), plainForm)
    expect(texts()).toEqual([TEXT])
    expect(readable()).toEqual([])
  })

  it('wait unused and unchanged without a vault, and are encrypted once there is one', () => {
    put(file(here, 'notes.json'), plainForm)
    put(file(others[2]!, 'notes.json'), plainForm)
    state.protects = false
    expect(() => notes().convert()).toThrow()
    expect(() => notes().list(here)).toThrow()
    expect(notes().save(here, 'More.')).toHaveProperty('refused')
    expect(readFileSync(file(here, 'notes.json'), 'utf8')).toBe(plainForm)
    expect(existsSync(file(here))).toBe(false)
    state.protects = true
    notes().convert()
    expect(readable()).toEqual([])
    expect([texts(), texts(others[2]!)]).toEqual([[TEXT], [TEXT]])
  })

  it('keep the readable file until what replaced it opens', () => {
    put(file(here, 'notes.json'), plainForm)
    const real = vault.decrypt.bind(vault)
    vault.decrypt = () => null
    expect(() => notes().convert()).toThrow()
    expect(readFileSync(file(here, 'notes.json'), 'utf8')).toBe(plainForm)
    vault.decrypt = real
    notes().convert()
    expect(readable()).toEqual([])
    expect(texts()).toEqual([TEXT])
  })

  it('are encrypted when damaged too, and never taken for an empty file', () => {
    put(file(here, 'notes.json'), plainForm.slice(0, -10))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    notes().convert()
    expect(readable()).toEqual([])
    expect(() => notes().list(here)).toThrow('Unreadable')
    expect(() => notes().save(here, 'Written over?')).toThrow()
    expect(vault.decrypt(readFileSync(file(here)))).toContain('Porto')
    warn.mockRestore()
  })

  it('of one place that fails do not keep the others readable', () => {
    put(file(here, 'notes.json'), plainForm)
    put(file(others[2]!, 'notes.json'), plainForm)
    // Something else sits where the encrypted file goes.
    mkdirSync(file(here), { recursive: true })
    expect(() => notes().convert()).toThrow()
    expect(existsSync(file(here, 'notes.json'))).toBe(true)
    expect(existsSync(file(others[2]!, 'notes.json'))).toBe(false)
    expect(texts(others[2]!)).toEqual([TEXT])
  })
})
