/**
 * A file a person attaches to a message in a window here lasts: the message names a copy kept in the thread's own folder
 * (`thread.keepFile`), made as the message is sent.
 *
 * Inputs, as the rows below:
 * - where the file is: outside the thread's folder, inside it, already kept with the thread, in a folder of sign-ins, a
 *   chat with no folder, reached by a link (to a file outside, to one in a folder of sign-ins);
 * - what it is: a file, a folder, empty, gone; its size at and over the limit; a name Windows refuses;
 * - what happens meanwhile: it changes once, it never stops changing, it is sent again (as it was, or changed), the copy
 *   was edited, the thread is deleted, the disk is nearly full, the disk fills up;
 * - a file an agent hands over (`files_attach`), by the same copying: in its project, changing meanwhile, handed again, in a
 *   folder of sign-ins (also by a link), over the limit, with no room;
 * - who asks: a window here; the CLI, another computer's call and an agent's shell, which never may, by that call or by
 *   naming a path in a message.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/** `read`: runs as the source is read, once per reading. `write`: runs before a piece of the copy is written. */
const during = vi.hoisted(() => ({ read: undefined as undefined | (() => void), write: undefined as undefined | (() => void), free: undefined as undefined | number }))
vi.mock('node:fs/promises', async (actual) => {
  const real = await actual<typeof import('node:fs/promises')>()
  const open = async (...args: Parameters<typeof real.open>): Promise<FileHandle> => {
    const file = await real.open(...args)
    const { read, writeFile } = file
    file.read = (async (...rest: unknown[]) => {
      const answer = await (read as (...args: unknown[]) => Promise<unknown>).apply(file, rest)
      during.read?.()
      return answer
    }) as typeof file.read
    file.writeFile = async (...rest) => {
      during.write?.()
      return writeFile.apply(file, rest)
    }
    return file
  }
  return { ...real, default: { ...real, open }, open }
})
vi.mock('node:fs', async (actual) => {
  const real = await actual<typeof import('node:fs')>()
  const statfsSync = ((...args: Parameters<typeof real.statfsSync>) =>
    during.free === undefined ? real.statfsSync(...args) : { bavail: during.free, bsize: 1 }) as typeof real.statfsSync
  return { ...real, default: { ...real, statfsSync }, statfsSync }
})

import { MousseMainService } from '../src/mms/MousseMainService'
import { forgetResolvedSensitiveFolders } from '../src/mms/files/sensitiveFolders'
import { checkHandedFiles } from '../src/mms/handedFiles/attach'
import { dispatchMethod } from '../src/mms/protocol/handlers'
import type { ProtocolClientType } from '../src/mms/protocol/types'
import { keepAttachedFile, threadFilesFolder } from '../src/mms/threadFiles/keepCopy'
import { formatAttachedFilesMarker, MAX_STAGED_FILE_BYTES } from '../src/shared/attachedFilesMarker'
import { ROUTED_STAGE_DISK_RESERVE_BYTES } from '../src/shared/bridge/routed'

let base: string
let threadDir: string
let project: string
let outside: string
const HOME_VARIABLES = ['HOME', 'USERPROFILE'] as const
const previousHome = HOME_VARIABLES.map((name) => process.env[name])

const write = (path: string, content: string | Buffer = 'clip'): string => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
  return path
}
const folder = () => threadFilesFolder('t-1', threadDir)
const keptFiles = () => (existsSync(folder()) ? readdirSync(folder()) : [])
const keep = (path: string, workspace: string | undefined = project) => keepAttachedFile({ threadId: 't-1', threadDir, path, workspace })

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'keep-attached-')))
  threadDir = join(base, 'home', 'thread')
  project = join(base, 'project')
  outside = join(base, 'Recordings')
  for (const path of [threadDir, project, outside]) mkdirSync(path, { recursive: true })
  for (const name of HOME_VARIABLES) process.env[name] = join(base, 'user')
  forgetResolvedSensitiveFolders()
})
afterEach(() => {
  Object.assign(during, { read: undefined, write: undefined, free: undefined })
  HOME_VARIABLES.forEach((name, index) => { if (previousHome[index] === undefined) delete process.env[name]; else process.env[name] = previousHome[index] })
  forgetResolvedSensitiveFolders()
  rmSync(base, { recursive: true, force: true })
})

describe('a file attached here', () => {
  it('is kept with the thread, and is still there once the original is gone', async () => {
    const source = write(join(outside, 'Recording 2026-12-05.mp4'), Buffer.from([0, 0, 0, 24, 1, 2, 3]))
    const path = await keep(source)
    expect(dirname(path)).toBe(folder())
    expect(basename(path)).toMatch(/^[0-9a-f]{8}-Recording 2026-12-05\.mp4$/)
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(readFileSync(source)).toEqual(Buffer.from([0, 0, 0, 24, 1, 2, 3]))
    rmSync(source)
    expect(readFileSync(path)).toEqual(Buffer.from([0, 0, 0, 24, 1, 2, 3]))
    expect(keptFiles()).toEqual([basename(path)])
  })

  it('is kept up to the largest size, empty, from a chat with no folder, and through a link', async () => {
    const limit = write(join(outside, 'limit.mp4'))
    truncateSync(limit, MAX_STAGED_FILE_BYTES)
    expect(statSync(await keep(limit)).size).toBe(MAX_STAGED_FILE_BYTES)
    expect(statSync(await keep(write(join(outside, 'empty.txt'), ''))).size).toBe(0)
    expect(dirname(await keepAttachedFile({ threadId: 't-1', threadDir, path: write(join(project, 'notes.txt')) }))).toBe(folder())
    if (process.platform === 'win32') return
    // The link's own name, the file's bytes: the copy is a file, whatever becomes of the link.
    const link = join(project, 'link.mp4')
    symlinkSync(write(join(outside, 'target.mp4'), 'target'), link)
    const kept = await keep(link)
    expect(basename(kept)).toMatch(/-link\.mp4$/)
    expect(readFileSync(kept, 'utf8')).toBe('target')
  })

  it.each([
    ['a file in the thread folder', () => write(join(project, 'src', 'a.ts'))],
    ['a file over the limit', () => {
      const path = write(join(outside, 'long.mp4'))
      truncateSync(path, MAX_STAGED_FILE_BYTES + 1)
      return path
    }],
    ['a file already kept with the thread', () => write(join(folder(), '1a2b3c4d-pasted.txt'))],
    ['a folder', () => outside],
    ['a file in a folder of sign-ins', () => write(join(base, 'user', '.ssh', 'id_ed25519'), 'PRIVATE')],
    ...(process.platform === 'win32' ? [] : [['a link to one', () => {
      symlinkSync(write(join(base, 'user', '.aws', 'credentials'), 'PRIVATE'), join(outside, 'notes.txt'))
      return join(outside, 'notes.txt')
    }] as [string, () => string]])
  ])('keeps the own path of %s', async (_label, given) => {
    const path = given()
    const before = keptFiles()
    expect(await keep(path)).toBe(path)
    expect(keptFiles()).toEqual(before)
  })

  it('is refused when it is gone', async () => {
    await expect(keep(join(outside, 'gone.mp4'))).rejects.toMatchObject({ code: 'file_not_found', message: 'gone.mp4 is no longer on this computer.' })
  })

  it('sent again is the same copy, so the message has the same text; changed, or its copy edited, it is a new one', async () => {
    const source = write(join(outside, 'a.txt'), 'one')
    const first = await keep(source)
    expect(await keep(source)).toBe(first)
    // Pasted: the same bytes and name from another place.
    expect(await keep(write(join(outside, 'elsewhere', 'a.txt'), 'one'))).toBe(first)
    writeFileSync(source, 'two')
    const second = await keep(source)
    expect(second).not.toBe(first)
    writeFileSync(first, 'edited by the agent')
    writeFileSync(source, 'one')
    const third = await keep(source)
    expect([first, second, third].map((path) => readFileSync(path, 'utf8'))).toEqual(['edited by the agent', 'two', 'one'])
    expect(keptFiles()).toHaveLength(3)
  })
})

describe('what happens while it is copied', () => {
  it('a file that changes is read again, and one that never stops is kept as last read', async () => {
    const source = write(join(outside, 'a.txt'), 'half')
    during.read = () => {
      during.read = undefined
      writeFileSync(source, 'the whole text')
    }
    expect(readFileSync(await keep(source), 'utf8')).toBe('the whole text')
    let line = 0
    during.read = () => writeFileSync(source, `line ${line += 1}`)
    expect(readFileSync(await keep(source), 'utf8')).toMatch(/^line \d$/)
    expect(keptFiles()).toHaveLength(2)
  })

  it('a thread deleted meanwhile is said, and its folder is not made again', async () => {
    const source = write(join(outside, 'a.txt'))
    during.read = () => rmSync(threadDir, { recursive: true, force: true })
    await expect(keep(source)).rejects.toMatchObject({ code: 'thread_not_found' })
    during.read = undefined
    await expect(keep(source)).rejects.toMatchObject({ code: 'thread_not_found' })
    expect(existsSync(threadDir)).toBe(false)
  })

  it('with too little room, or a disk that fills up, the file keeps its own path and leaves no part behind', async () => {
    const source = write(join(outside, 'a.txt'), 'four')
    during.free = ROUTED_STAGE_DISK_RESERVE_BYTES + 3
    expect(await keep(source)).toBe(source)
    during.free = ROUTED_STAGE_DISK_RESERVE_BYTES + 4
    during.write = () => { throw Object.assign(new Error('no space'), { code: 'ENOSPC' }) }
    expect(await keep(source)).toBe(source)
    expect(keptFiles()).toEqual([])
    during.write = undefined
    expect(dirname(await keep(source))).toBe(folder())
  })
})

describe('a file an agent hands over', () => {
  const shown = () => join(threadDir, 'shown-files')
  const hand = async (path: string) => (await checkHandedFiles({ files: [{ path }] }, { folder: project, threadDir, held: [] })).files[0]!
  const copyOf = (kept: string) => join(shown(), ...kept.split('/'))

  it('is kept under its own name, from the project too, before the call answers; the same file again is that copy', async () => {
    const source = write(join(project, 'out', 'report.md'), '# Report')
    const file = await hand('out/report.md')
    expect(file).toMatchObject({ path: source, size: 8 })
    expect(basename(file.kept!)).toBe('report.md')
    expect(readFileSync(copyOf(file.kept!), 'utf8')).toBe('# Report')
    expect((await hand(source)).kept).toBe(file.kept)
    write(source, '# Report 2')
    expect((await hand(source)).kept).not.toBe(file.kept)
    expect(readFileSync(copyOf(file.kept!), 'utf8')).toBe('# Report')
    expect(readdirSync(shown())).toHaveLength(2)
  })

  it('that changes while it is copied is recorded as the version that was kept', async () => {
    const source = write(join(project, 'a.log'), 'one')
    let grown = false
    during.write = () => { if (!grown) { grown = true; writeFileSync(source, 'one two') } }
    const file = await hand(source)
    expect([file.size, file.modifiedAt]).toEqual([7, statSync(source).mtime.toISOString()])
    expect(readFileSync(copyOf(file.kept!), 'utf8')).toBe('one two')
    expect(readdirSync(shown())).toHaveLength(1)
  })

  it('is a link only, with no part of it left, when it is a sign-in, too large, or does not fit on the disk', async () => {
    const key = write(join(base, 'user', '.ssh', 'id_ed25519'), 'private')
    symlinkSync(join(base, 'user', '.ssh'), join(project, 'notes'), 'junction')
    const large = write(join(project, 'large.bin'), '')
    truncateSync(large, MAX_STAGED_FILE_BYTES + 1)
    for (const path of [key, join(project, 'notes', 'id_ed25519'), large]) {
      const { path: named, kept } = await hand(path)
      expect([named, kept]).toEqual([path, undefined])
    }
    expect(existsSync(shown())).toBe(false)
    const small = write(join(project, 'small.txt'), 'four')
    during.free = ROUTED_STAGE_DISK_RESERVE_BYTES + 3
    expect((await hand(small)).kept).toBeUndefined()
    during.free = undefined
    during.write = () => { throw Object.assign(new Error('no space'), { code: 'ENOSPC' }) }
    expect((await hand(small)).kept).toBeUndefined()
    expect(readdirSync(shown())).toEqual([])
  })
})

describe('who may have a file copied into a thread', () => {
  let mms: MousseMainService
  let threadId: string
  const call = (clientType: ProtocolClientType, bridge: boolean, method: string, params: Record<string, unknown>) => dispatchMethod({
    mms,
    globalSequence: () => 0,
    connection: {
      id: `conn-${clientType}`,
      capabilities: new Set<string>(),
      clientType,
      ...(bridge ? { bridgeCaller: { node: 'other-computer', user: 'me', maxPermissionMode: 'full' as const } } : {})
    }
  } as never, method, params)
  const sent = () => join(mms.threads.getThreadDir(threadId), 'sent-files')

  beforeEach(async () => {
    process.env.MOUSSE_HOME = join(base, 'mousse')
    mms = await MousseMainService.create({ homeDir: join(base, 'mousse'), headless: true, ownerKind: 'test' })
    await mms.start()
    threadId = mms.threads.createThread('Chat').id
  }, 30_000)
  afterEach(async () => {
    await mms.stop()
    delete process.env.MOUSSE_HOME
  })

  it('a window here, and never the CLI, an agent or another computer, by a path in a call or in a message', async () => {
    const secret = write(join(base, 'private', 'secret.txt'), 'secret')
    for (const [clientType, bridge] of [['cli', false], ['test', false], ['unknown', false], ['bridge', true], ['gui', true]] as const) {
      await expect(call(clientType, bridge, 'thread.keepFile', { threadId, path: secret }), clientType).rejects.toMatchObject({ code: 'forbidden' })
      const { item } = await call(clientType, bridge, 'queue.enqueue', { threadId, content: `Look\n\n${formatAttachedFilesMarker([{ name: 'secret.txt', path: secret }])}` }) as { item: { content: string } }
      expect(item.content).toContain(`(${secret})`)
    }
    expect(existsSync(sent())).toBe(false)
    await expect(call('bridge', true, 'thread.attachedFile', { threadId, path: secret })).rejects.toMatchObject({ code: 'file_not_found' })

    const { path } = await call('gui', false, 'thread.keepFile', { threadId, path: secret }) as { path: string }
    expect(path.startsWith(sent())).toBe(true)
    // Now it is the thread's, and its other devices may open it.
    expect(await call('bridge', true, 'thread.attachedFile', { threadId, path })).toMatchObject({ name: 'secret.txt', size: 6 })
  }, 30_000)
})
