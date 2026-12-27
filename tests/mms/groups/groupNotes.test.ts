/**
 * What a bot noted of a Group while it answered there, on disk: only as the OS vault encrypted it, for one account, bot
 * and Group. Nothing adds to it now; its owner can still count and delete it.
 *
 * Vaults: this user's; none; one that says it protects and does not answer (a locked keyring); one without a key of its
 * own (`basic_text`, plain node); another user's. Files: none, sealed, damaged, copied from another place, and the first
 * form's `notes.json`, whole, damaged or cut short. Each is looked at as bytes, everywhere below the notes' folder.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GroupNotes, type GroupNotesPlace } from '../../../src/mms/bots/memory/GroupNotes'
import { atomicWriteFileSync } from '../../../src/mms/data/AtomicFs'
import type { SecretCodec } from '../../../src/mms/providers/secretCodec'
import { MmsProfileServices } from '../../../src/mms/MmsProfileServices'
import { MousseConfigStore } from '../../../src/mms/config/MousseConfigStore'
import { DomainHandlerRegistry } from '../../../src/mms/protocol/domainRegistry'
import { ProviderAuthService } from '../../../src/mms/providers/ProviderAuthService'
import { osVault } from '../../fixtures/osVault'

vi.mock('../../../src/mms/data/AtomicFs', { spy: true })
const service = vi.hoisted(() => ({ codec: undefined as unknown }))
vi.mock('../../../src/mms/providers/secretCodec', async (original) => ({
  ...(await original<typeof import('../../../src/mms/providers/secretCodec')>()),
  createSecretCodec: () => service.codec
}))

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
/** The notes as an earlier version kept them: in the first form, encrypted by a start. */
function keep(place: GroupNotesPlace, ...notesOf: string[]) {
  put(file(place, 'notes.json'), JSON.stringify({ v: 1, next: notesOf.length + 1, notes: notesOf.map((text, n) => ({ id: `g${n + 1}`, text, at: '2026-12-22T10:00:00.000Z' })) }))
  notes().list(place)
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
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'group-notes-')))
  state = {}
  vault = osVault(state)
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

describe('notes of a Group', () => {
  it('are on disk only encrypted, and open again after a restart', () => {
    keep(here, TEXT, 'Kept.')
    expect(readable()).toEqual([])
    expect(texts()).toEqual([TEXT, 'Kept.'])
    expect(readdirSync(dirname(file(here)))).toEqual(['notes.sealed'])
  })

  it('are found by the account and Group they are of, also when they can’t be read', () => {
    expect(notes().bots(here.account, here.groupId)).toEqual([])
    for (const place of [here, ...others]) keep(place, TEXT)
    state.answers = false
    expect(notes().bots(here.account, here.groupId).sort()).toEqual(['bot-1', 'bot-2'])
    expect(notes().bots(hex('2'), here.groupId)).toEqual(['bot-1'])
    expect(notes().bots(here.account, hex('b'))).toEqual(['bot-1'])
    for (const [account, groupId] of [['..', here.groupId], [here.account, '../..'], [hex('9'), here.groupId]]) expect(notes().bots(account!, groupId!)).toEqual([])
  })

  it('do not open in the place of another Group, bot or account, nor for another user', () => {
    keep(here, TEXT)
    for (const place of others) {
      expect(texts(place)).toEqual([])
      put(file(place), readFileSync(file(here)))
      expect(() => notes().list(place), JSON.stringify(place)).toThrow('another place')
    }
    expect(() => texts(here, osVault())).toThrow('do not open')
  })

  it.each([
    ['is locked', () => void (state.answers = false)],
    ['is gone', () => void (state.protects = false)]
  ])('stay as they are while the vault %s, and are back with it', (_how, lose) => {
    keep(here, TEXT)
    const before = readFileSync(file(here))
    lose()
    expect(() => notes().list(here)).toThrow()
    notes().convert()
    expect(readFileSync(file(here)).equals(before)).toBe(true)
    state.answers = state.protects = true
    expect(texts()).toEqual([TEXT])
  })

  it('stay as they are when damaged, and say nothing of what they hold', () => {
    keep(here, TEXT)
    const cut = readFileSync(file(here)).subarray(0, -5)
    writeFileSync(file(here), cut)
    expect(() => notes().list(here)).toThrow()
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

  it.each([
    ['only whose they are', (of: string) => [of]],
    ['nothing for the notes', (of: string) => [of, null]],
    ['a note without its text', (of: string) => [of, { v: 1, next: 2, notes: [{ id: 'g1' }] }]],
    ['a number the next note would take', (of: string) => [of, { v: 1, next: 1, notes: [{ id: 'g1', text: 'One.', at: '' }] }]],
    ['one number twice', (of: string) => [of, { v: 1, next: 3, notes: [{ id: 'g1', text: 'One.', at: '' }, { id: 'g1', text: 'Two.', at: '' }] }]],
    ...[0, -1, 1.5, Number.MAX_SAFE_INTEGER, 2 ** 53].map((next): [string, (of: string) => unknown] => [`no notes and ${next} as the next number`, (of) => [of, { v: 1, next, notes: [] }]]),
    ['no list at all', () => 'x']
  ])('are damaged, not absent, when the file opens and holds %s', (_what, holds) => {
    const left = vault.encrypt(JSON.stringify(holds(`${here.botId}/${here.account}/${here.groupId}`)))!
    put(file(here), left)
    expect(() => notes().list(here)).toThrow('Unreadable')
    expect(readFileSync(file(here)).equals(left)).toBe(true)
  })

  it('are deleted by their owner without a vault, and with the bot, and nothing else is', () => {
    for (const place of [here, ...others]) keep(place, TEXT)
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
    expect(vault.decrypt(readFileSync(file(here)))).toContain('Porto')
    warn.mockRestore()
  })

  it('are added to the encrypted ones when both are there, and none is lost', () => {
    keep(here, 'Kept.', 'Also kept.')
    put(file(here, 'notes.json'), plainForm)
    notes().convert()
    expect(readable()).toEqual([])
    expect(existsSync(file(here, 'notes.json'))).toBe(false)
    // Both had a g2: the added one is numbered on.
    expect(notes().list(here).map(({ id, text }) => [id, text])).toEqual([['g1', 'Kept.'], ['g2', 'Also kept.'], ['g3', TEXT]])
    // The same file again, as after a stop just before it was removed: nothing twice.
    const before = readFileSync(file(here))
    put(file(here, 'notes.json'), plainForm)
    notes().convert()
    expect(existsSync(file(here, 'notes.json'))).toBe(false)
    expect(readFileSync(file(here)).equals(before)).toBe(true)
  })

  it('damaged beside good ones are kept encrypted, whichever of the two is damaged', () => {
    const cut = plainForm.slice(0, -10)
    keep(here, 'Kept.')
    put(file(here, 'notes.json'), cut)
    notes().convert()
    expect(texts()).toEqual(['Kept.'])
    expect(vault.decrypt(readFileSync(file(here)))).toContain('Porto')

    const other = others[2]!
    put(file(other, 'notes.json'), cut)
    notes().convert()
    put(file(other, 'notes.json'), JSON.stringify({ v: 1, next: 2, notes: [{ id: 'g1', text: 'Whole.', at: '2026-12-22T10:00:00.000Z' }] }))
    notes().convert()
    expect(texts(other)).toEqual(['Whole.'])
    expect(vault.decrypt(readFileSync(file(other)))).toContain('Porto')
    expect(readable()).toEqual([])
  })

  it('stay while the encrypted ones beside them do not open', () => {
    keep(here, 'Kept.')
    put(file(here, 'notes.json'), plainForm)
    state.answers = false
    expect(() => notes().convert()).toThrow()
    expect(readFileSync(file(here, 'notes.json'), 'utf8')).toBe(plainForm)
    state.answers = true
    notes().convert()
    expect(texts()).toEqual(['Kept.', TEXT])
  })

  it('stay, as do the encrypted ones, when the write fails', () => {
    keep(here, 'Kept.')
    put(file(here, 'notes.json'), plainForm)
    const before = readFileSync(file(here))
    vi.mocked(atomicWriteFileSync).mockImplementationOnce(() => { throw new Error('disk full') })
    expect(() => notes().convert()).toThrow('disk full')
    expect(readFileSync(file(here, 'notes.json'), 'utf8')).toBe(plainForm)
    expect(readFileSync(file(here)).equals(before)).toBe(true)
    expect(texts()).toEqual(['Kept.', TEXT])
  })

  it('stay, as do the encrypted ones, when what would be written holds less', () => {
    keep(here, 'Kept.')
    put(file(here, 'notes.json'), plainForm)
    const before = readFileSync(file(here))
    const real = vault.encrypt.bind(vault)
    for (const lost of [TEXT, 'Kept.']) {
      vault.encrypt = (plain) => real(plain.replace(lost, 'Wrong.'))
      expect(() => notes().convert()).toThrow('read back')
      expect(readFileSync(file(here, 'notes.json'), 'utf8')).toBe(plainForm)
      expect(readFileSync(file(here)).equals(before)).toBe(true)
    }
    vault.encrypt = real
    notes().convert()
    expect(texts()).toEqual(['Kept.', TEXT])
  })

  it.each([['bot', here.botId], ['account', join(here.botId, here.account)]])('of a %s whose folder cannot be read do not keep the others readable', (_what, folder) => {
    // A file where a folder goes: listing it fails.
    put(join(home, 'bots', 'group-notes', folder), 'x')
    const later = { ...here, botId: 'bot-2' }
    put(file(later, 'notes.json'), plainForm)
    expect(() => notes().convert()).toThrow()
    // Looked at before they are read: reading encrypts them too.
    expect(readable()).toEqual([])
    expect(texts(later)).toEqual([TEXT])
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

  it('are encrypted by the start of the service itself, which a vault that does not answer never stops', async () => {
    put(file(here, 'notes.json'), plainForm)
    service.codec = vault
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const start = async () => {
      const auth = new ProviderAuthService(join(home, 'provider-auth.json'))
      const services = new MmsProfileServices(
        MousseConfigStore.loadProfile(home),
        { homeDir: home, repoRoot: home, headless: true },
        null,
        home,
        { providerAuth: auth, domains: new DomainHandlerRegistry(), installationHome: home, profileId: randomUUID() }
      )
      await services.stop()
      auth.stop()
    }
    state.answers = false
    await start()
    expect(readFileSync(file(here, 'notes.json'), 'utf8')).toBe(plainForm)
    const said = warn.mock.calls.filter(([line]) => String(line).startsWith('[groups] some bot notes'))
    expect(said).toHaveLength(1)
    expect(JSON.stringify(said)).not.toContain('Porto')
    state.answers = true
    await start()
    warn.mockRestore()
    expect(readable()).toEqual([])
    expect(texts()).toEqual([TEXT])
  }, 60_000)
})
