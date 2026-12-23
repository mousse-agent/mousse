import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MousseMainService } from '../src/mms/MousseMainService'
import { dispatchMethod } from '../src/mms/protocol/handlers'
import type { ProtocolClientType } from '../src/mms/protocol/types'
import { folderAccess } from '../src/mms/files/folderAccess'
import { browsedRootRefusal, browsedSaveRefusal, normalizedBrowsedRoot } from '../src/mms/files/browsedRoot'
import { parseWindowsDrives } from '../src/mms/files/drives'
import { forgetResolvedSensitiveFolders } from '../src/mms/files/sensitiveFolders'
import { classifyRoutedMethod, ROUTED_FORBIDDEN_KEYS, ROUTED_METHODS } from '../src/shared/bridge/routed'

/**
 * The Files panel of a window on this computer can browse any folder of it (`root`), not only the thread's.
 * These tests hold who may name such a folder, which paths it may be, and where a save into it may land.
 */
describe('a folder the Files panel browses outside the thread', () => {
  let base: string
  let home: string
  let browsed: string
  let mms: MousseMainService

  beforeEach(async () => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-files-browse-')))
    home = join(base, 'mousse-home')
    browsed = join(base, 'elsewhere')
    mkdirSync(home)
    mkdirSync(join(browsed, 'notes'), { recursive: true })
    writeFileSync(join(browsed, 'notes', 'todo.md'), 'buy milk\n')
    process.env.MOUSSE_HOME = home
    mms = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'test' })
    await mms.start()
  }, 30_000)

  afterEach(async () => {
    folderAccess.reset()
    vi.restoreAllMocks()
    await mms?.stop()
    delete process.env.MOUSSE_HOME
    rmSync(base, { recursive: true, force: true })
  })

  const as = (clientType: ProtocolClientType, bridge = false) => ({
    mms,
    globalSequence: () => 0,
    connection: {
      id: `conn-${clientType}`,
      capabilities: new Set<string>(),
      clientType,
      ...(bridge ? { bridgeCaller: { node: 'other-computer', user: 'me', maxPermissionMode: 'full' as const } } : {})
    }
  })
  const window = () => as('gui')
  const call = (ctx: ReturnType<typeof as>, method: string, params: Record<string, unknown>) => dispatchMethod(ctx as never, method, params)

  it('saves into the folder the file was opened from, and refuses once its name leads to another', async () => {
    const other = join(base, 'other'), alias = join(base, 'alias')
    mkdirSync(join(other, 'notes'), { recursive: true })
    writeFileSync(join(other, 'notes', 'todo.md'), 'buy milk\n')
    symlinkSync(browsed, alias, 'junction')
    const file = { root: alias, path: 'notes/todo.md' }
    const opened = await call(window(), 'files.read', file) as { folder: string; revision: string }
    expect(opened.folder).toBe(browsed)
    const { revision } = await call(window(), 'files.save', { ...file, ...opened, content: 'buy tea\n' }) as { revision: string }
    expect(readFileSync(join(browsed, 'notes', 'todo.md'), 'utf8')).toBe('buy tea\n')
    writeFileSync(join(other, 'notes', 'todo.md'), 'buy tea\n')
    rmSync(alias)
    symlinkSync(other, alias, 'junction')
    await expect(call(window(), 'files.save', { ...file, folder: opened.folder, revision, content: 'mine\n' })).rejects.toMatchObject({ code: 'file_folder_changed' })
    for (const folder of [browsed, other]) expect(readFileSync(join(folder, 'notes', 'todo.md'), 'utf8')).toBe('buy tea\n')
  })

  it('is refused to the CLI, to an agent shell and to another computer, for reads and saves alike', async () => {
    for (const ctx of [as('cli'), as('test'), as('unknown'), as('bridge', true), as('gui', true)]) {
      for (const [method, params] of [
        ['files.list', { root: browsed, path: '' }],
        ['files.read', { root: browsed, path: 'notes/todo.md' }],
        ['files.readAsset', { root: browsed, path: 'notes/todo.md' }],
        ['files.save', { root: browsed, path: 'notes/todo.md', content: 'x', revision: 'v' }],
        ['files.drives', {}]
      ] as const)
        await expect(call(ctx, method, params), `${ctx.connection.clientType} ${method}`).rejects.toMatchObject({ code: 'forbidden' })
    }
    expect(readFileSync(join(browsed, 'notes', 'todo.md'), 'utf8')).toBe('buy milk\n')
  })
})

describe('the rules for a browsed folder', () => {
  it('takes a drive path on Windows and a / path elsewhere, never a Windows share or device', () => {
    expect(browsedRootRefusal('C:\\Users\\me', 'win32')).toBeUndefined()
    expect(browsedRootRefusal('d:/notes', 'win32')).toBeUndefined()
    for (const root of ['\\\\nas\\media', '//nas/media/notes', '\\\\nas', '//nas/', '//nas/../x', '//nas/pipe/x', '//nas/mailslot/x', '\\\\?\\C:\\x', '\\\\.\\pipe\\mousse', '\\Users', 'C:Users', 'notes'])
      expect(browsedRootRefusal(root, 'win32'), root).toBeDefined()
    expect(browsedRootRefusal('/home/me', 'linux')).toBeUndefined()
    expect(browsedRootRefusal('//srv/share', 'linux')).toBeUndefined()
    for (const root of ['home/me', '~/x', 'C:\\x', '/a\0b']) expect(browsedRootRefusal(root, 'linux'), root).toBeDefined()
    expect(normalizedBrowsedRoot('C:\\a\\..\\..\\b\\.', 'win32')).toBe('C:\\b')
    expect(normalizedBrowsedRoot('/a/../../b/', 'linux')).toBe('/b')
  })

  it('refuses a save into the folders of the user’s sign-ins and keys', () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-browse-keys-')))
    try {
      const environment = { home: base, platform: process.platform, env: {} }
      forgetResolvedSensitiveFolders()
      expect(browsedSaveRefusal(join(base, '.ssh', 'authorized_keys'), [], environment)).toMatch(/SSH keys/)
      expect(browsedSaveRefusal(join(base, 'notes', 'todo.md'), [], environment)).toBeUndefined()
      expect(browsedSaveRefusal(join(base, 'work', 'GIT~1', 'config'), [], environment) !== undefined).toBe(process.platform === 'win32')
    } finally {
      forgetResolvedSensitiveFolders()
      rmSync(base, { recursive: true, force: true })
    }
  })

  it('is never part of a call from another computer', () => {
    expect(ROUTED_FORBIDDEN_KEYS).toContain('root')
    for (const [method, row] of Object.entries(ROUTED_METHODS)) expect(row.keys, method).not.toContain('root')
    expect(ROUTED_METHODS['files.drives']).toBeUndefined()
    expect(classifyRoutedMethod('files.drives')).toMatchObject({ kind: 'local' })
  })
})

describe('the Windows drive list', () => {
  it('keeps ready drives and network drives, and leaves out empty readers', () => {
    expect(parseWindowsDrives('C:\\|Fixed|True\r\nD:\\|CDRom|False\r\nz:\\|Network|Unknown\r\nnoise\r\n')).toEqual([
      { path: 'C:\\', label: 'C:' },
      { path: 'Z:\\', label: 'Z:' }
    ])
    expect(parseWindowsDrives('')).toEqual([])
  })

  it('names local drives by their volume label and network drives by their share, never empty', () => {
    expect(parseWindowsDrives([
      'C:\\|Fixed|True|',
      'E:\\|Fixed|True|WORK',
      'G:\\|Fixed|True|Google Drive',
      'H:\\|Removable|True|A|B',
      'D:\\|CDRom|False|',
      'Y:\\|Network|Unknown|',
      'Z:\\|Network|Unknown|\\\\nas\\media'
    ].join('\r\n'))).toEqual([
      { path: 'C:\\', label: 'C:' },
      { path: 'E:\\', label: 'E:', volume: 'WORK' },
      { path: 'G:\\', label: 'G:', volume: 'Google Drive' },
      { path: 'H:\\', label: 'H:', volume: 'A|B' },
      { path: 'Y:\\', label: 'Y:' },
      { path: 'Z:\\', label: 'Z:', volume: 'nas\\media' }
    ])
  })
})
