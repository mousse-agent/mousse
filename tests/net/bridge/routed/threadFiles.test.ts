/**
 * Files another device sends with a message to a thread (`files`): which are taken, where they are kept, and which a
 * device may read back (`thread.attachedFile`).
 *
 * Inputs the rules are held to (the rows below):
 * - type by name: on the list (document, text, code, data, archive, video), off it (program, script host, SVG, other
 *   video containers), no extension
 * - bytes: what the name says, something else under that name (a program as .pdf, binary as .txt, SVG as .xml, a
 *   program or text as a video, another Matroska file as .webm even if "webm" is in its header, an AVIF or HEIC image
 *   as a video, a box larger than the file), empty
 * - shape: count 0 / 1 / over the limit, size at / over the limit together, extra keys, bad base64, no name
 * - names: a path in the name, a reserved Windows name, the same name twice
 * - reading: a kept file, in pages; another thread's folder; `..`; a relative path; a file gone; SVG; a hard link;
 *   a file rewritten while its page is read; a file swapped for another and back while its page is read;
 *   size at / over 25 MiB (a bot's file may be larger; a thread's stays at that)
 */
import { linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

/**
 * Runs while a page is being read: `before` just before the file is opened, `run` after its bytes are taken. A test
 * rewrites or swaps the file there.
 */
const duringRead = vi.hoisted(() => ({ before: undefined as undefined | (() => void), run: undefined as undefined | (() => void) }))
vi.mock('../../../../src/mms/bridge/remote/botFiles', async (actual) => {
  const real = await actual<typeof import('../../../../src/mms/bridge/remote/botFiles')>()
  return {
    ...real,
    readBotFilePage: async (...args: Parameters<typeof real.readBotFilePage>) => {
      duringRead.before?.()
      const page = await real.readBotFilePage(...args)
      duringRead.run?.()
      return page
    }
  }
})
/**
 * Armed with `{ path, other }`: the next look at `path` sees the file at `other` instead, once, as a file swapped in for
 * that moment and back would show.
 */
const swapOnce = vi.hoisted(() => ({ armed: undefined as undefined | { path: string; other: string } }))
vi.mock('node:fs/promises', async (actual) => {
  const real = await actual<typeof import('node:fs/promises')>()
  const lstat = ((path: string, ...rest: unknown[]) => {
    const armed = swapOnce.armed
    if (armed && path === armed.path) {
      swapOnce.armed = undefined
      return (real.lstat as (...args: unknown[]) => unknown)(armed.other, ...rest)
    }
    return (real.lstat as (...args: unknown[]) => unknown)(path, ...rest)
  }) as typeof real.lstat
  return { ...real, default: { ...real, lstat }, lstat }
})
import { checkThreadFiles, keepThreadFiles, readThreadFilePage, sentThreadFilesRoot, withAttachedFiles } from '../../../../src/mms/bridge/routed/threadFiles'
import { THREAD_FILES_MAX, THREAD_FILES_MAX_BYTES, isThreadAttachmentPath, threadFilesInfo } from '../../../../src/shared/bridge/threadFiles'
import { attachedFilesIn } from '../../../../src/shared/attachedFilesMarker'
import { REMOTE_BOT_FILE_PAGE_BYTES } from '../../../../src/shared/bots/personal/remoteFiles'

const roots: string[] = []
afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true })
})
const root = () => {
  const path = mkdtempSync(join(tmpdir(), 'thread-files-'))
  roots.push(path)
  return path
}

const b64 = (bytes: Buffer | string) => Buffer.from(bytes).toString('base64')
const PDF = Buffer.from('%PDF-1.4\n1 0 obj << >> endobj\ntrailer << >>\n%%EOF\n')
const DOCX = Buffer.concat([Buffer.from('504b0304', 'hex'), Buffer.alloc(60, 1)])
const DOC = Buffer.concat([Buffer.from('d0cf11e0a1b11ae1', 'hex'), Buffer.alloc(60, 2)])
const GZIP = Buffer.concat([Buffer.from('1f8b08', 'hex'), Buffer.alloc(20, 3)])
const TAR = (() => {
  const bytes = Buffer.alloc(1024)
  bytes.write('a.txt', 0)
  bytes.write('ustar', 257, 'latin1')
  return bytes
})()
const PROGRAM = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(200, 0)])
const SVG = Buffer.from('<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
const UTF16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('hello, world', 'utf16le')])
/** An ISO base media / QuickTime box: 32-bit size, type, then its body. */
const box = (type: string, body: Buffer, size = 8 + body.length) => {
  const header = Buffer.alloc(8)
  header.writeUInt32BE(size, 0)
  header.write(type, 4, 'latin1')
  return Buffer.concat([header, body])
}
const ftyp = (brand: string) => box('ftyp', Buffer.from(`${brand}\0\0\0\0${brand}isom`, 'latin1'))
const MDAT = box('mdat', Buffer.alloc(64, 7))
const MP4 = Buffer.concat([ftyp('isom'), MDAT])
const M4V = Buffer.concat([ftyp('M4V '), MDAT])
const MOV = Buffer.concat([ftyp('qt  '), MDAT])
/** A QuickTime file from before `ftyp`: a padding atom, then the media. */
const OLD_MOV = Buffer.concat([box('wide', Buffer.alloc(0)), MDAT])
/** An MP4 whose first box has a 64-bit size. */
const MP4_LARGE = (() => {
  const header = Buffer.alloc(16)
  header.writeUInt32BE(1, 0)
  header.write('ftyp', 4, 'latin1')
  header.writeBigUInt64BE(32n, 8)
  return Buffer.concat([header, Buffer.from('isom\0\0\0\0isommp41', 'latin1'), MDAT])
})()
/** An EBML element: its id, a one-byte size, its data. */
const element = (id: string, data: Buffer) => Buffer.concat([Buffer.from(id, 'hex'), Buffer.from([0x80 | data.length]), data])
/** An EBML header of document type `docType` (after `before`, other header elements), then a Segment. */
const ebml = (docType: string, before: Buffer = Buffer.alloc(0)) => {
  const body = Buffer.concat([before, element('4282', Buffer.from(docType, 'latin1'))])
  return Buffer.concat([Buffer.from('1a45dfa3', 'hex'), Buffer.from([0x80 | body.length]), body, Buffer.from('18538067', 'hex'), Buffer.alloc(40, 5)])
}
/** A Matroska header that says "webm" in a Void element before its document type. */
const MATROSKA_SAYING_WEBM = ebml('matroska', element('ec', Buffer.from('webm', 'latin1')))
/** A WebM header whose document type element runs past the header's end. */
const WEBM_PAST_HEADER = (() => {
  const bytes = ebml('webm')
  bytes[4] = 0x80 | 5
  return bytes
})()
/** An `ftyp` box of `major` and these compatible brands. */
const brands = (major: string, ...compatible: string[]) => Buffer.concat([box('ftyp', Buffer.from(`${major}\0\0\0\0${compatible.join('')}`, 'latin1')), MDAT])
const WEBM = ebml('webm')
const OGV = Buffer.concat([Buffer.from('OggS', 'latin1'), Buffer.from([0, 2]), Buffer.alloc(22, 0), Buffer.from('\x80theora', 'latin1'), Buffer.alloc(40, 4)])

describe('which files a thread takes from another device', () => {
  const taken: Array<[string, Buffer]> = [
    ['report.pdf', PDF],
    ['notes.txt', Buffer.from('plain text\n')],
    ['README.md', Buffer.from('# Title\n\nText with ünïcödé.\n')],
    ['table.csv', Buffer.from('a,b\n1,2\n')],
    ['data.json', Buffer.from('{"a":1}')],
    ['main.py', Buffer.from('print("hi")\n')],
    ['page.html', Buffer.from('<!doctype html><html><body>hi</body></html>')],
    ['letter.docx', DOCX],
    ['sheet.xls', DOC],
    ['logs.tar', TAR],
    ['logs.tgz', GZIP],
    ['windows.txt', UTF16],
    ['screen.mp4', MP4],
    ['long.mp4', MP4_LARGE],
    ['clip.m4v', M4V],
    ['Screen Recording.mov', MOV],
    ['old.mov', OLD_MOV],
    ['capture.webm', WEBM],
    ['padded.webm', ebml('webm', element('ec', Buffer.alloc(3)))],
    ['other major brand.mp4', brands('abcd', 'abcd', 'mp42')],
    ['iPhone.mov', brands('qt  ', 'qt  ')],
    ['clip.ogv', OGV]
  ]
  for (const [name, bytes] of taken)
    it(`takes ${name}`, () => {
      expect(checkThreadFiles([{ name, data: b64(bytes) }])).toEqual([{ name, bytes }])
    })

  const refused: Array<[string, string, Buffer, string]> = [
    ['a program', 'setup.exe', PROGRAM, 'file_unsupported'],
    ['a Windows script', 'run.bat', Buffer.from('echo hi'), 'file_unsupported'],
    ['a macro-enabled document', 'macro.docm', DOCX, 'file_unsupported'],
    ['SVG by name', 'logo.svg', SVG, 'file_unsupported'],
    ['a file with no extension', 'Makefile', Buffer.from('all:\n'), 'file_unsupported'],
    ['a program named as a PDF', 'invoice.pdf', PROGRAM, 'file_unsupported'],
    ['a program named as text', 'notes.txt', PROGRAM, 'file_unsupported'],
    ['bytes that are not UTF-8 named as text', 'notes.txt', Buffer.from([0xc3, 0x28, 0x41]), 'file_unsupported'],
    ['SVG named as XML', 'image.xml', SVG, 'file_unsupported'],
    ['a PDF named as a Word file', 'letter.docx', PDF, 'file_unsupported'],
    ['an empty file', 'empty.txt', Buffer.alloc(0), 'file_unsupported'],
    ['a program named as a video', 'clip.mp4', PROGRAM, 'file_unsupported'],
    ['text named as a video', 'clip.mov', Buffer.from('not really a movie, just text\n'), 'file_unsupported'],
    ['a ZIP named as a video', 'clip.m4v', DOCX, 'file_unsupported'],
    ['an Ogg file named as WebM', 'clip.webm', OGV, 'file_unsupported'],
    ['a Matroska file that is not WebM', 'clip.webm', ebml('matroska'), 'file_unsupported'],
    ['a Matroska file that says "webm" elsewhere in its header', 'clip.webm', MATROSKA_SAYING_WEBM, 'file_unsupported'],
    ['a document type that only starts with "webm"', 'clip.webm', ebml('webmx'), 'file_unsupported'],
    ['a document type past the end of the header', 'clip.webm', WEBM_PAST_HEADER, 'file_unsupported'],
    ['an AVIF image named as a video', 'photo.mp4', brands('avif', 'avif', 'mif1', 'miaf'), 'file_unsupported'],
    ['a HEIC image named as a video', 'photo.mov', brands('heic', 'mif1', 'heic'), 'file_unsupported'],
    ['an image brand that lists an ISO brand', 'photo.m4v', brands('mif1', 'mif1', 'isom'), 'file_unsupported'],
    ['an ftyp box of no video brand', 'clip.mp4', brands('abcd', 'abcd', 'wxyz'), 'file_unsupported'],
    ['an old QuickTime file named as MP4', 'clip.mp4', OLD_MOV, 'file_unsupported'],
    ['a video whose first box is larger than the file', 'clip.mp4', box('ftyp', Buffer.from('isom'), 4096), 'file_unsupported'],
    ['a first box shorter than its header', 'clip.mov', box('ftyp', Buffer.from('qt  '), 4), 'file_unsupported'],
    ['a video container not on the list', 'clip.mkv', ebml('matroska'), 'file_unsupported'],
    ['an AVI', 'clip.avi', Buffer.concat([Buffer.from('RIFF\0\0\0\0AVI LIST', 'latin1'), Buffer.alloc(40)]), 'file_unsupported']
  ]
  for (const [what, name, bytes, code] of refused)
    it(`refuses ${what}`, () => {
      expect(() => checkThreadFiles([{ name, data: b64(bytes) }])).toThrow(expect.objectContaining({ code }))
    })

  it('refuses a malformed list', () => {
    const one = { name: 'a.txt', data: b64('a') }
    for (const bad of [
      undefined,
      [],
      'a.txt',
      Array.from({ length: THREAD_FILES_MAX + 1 }, (_, i) => ({ name: `${i}.txt`, data: b64('a') })),
      [{ ...one, mimeType: 'text/plain' }],
      [{ name: 'a.txt' }],
      [{ name: '  ', data: one.data }],
      [{ name: 'x'.repeat(300) + '.txt', data: one.data }],
      [{ name: 'a.txt', data: 'not base64!' }],
      [{ name: 'a.txt', data: 'YQ' }]
    ])
      expect(() => checkThreadFiles(bad), JSON.stringify(bad)?.slice(0, 80)).toThrow(expect.objectContaining({ code: 'invalid_params' }))
    expect(checkThreadFiles(Array.from({ length: THREAD_FILES_MAX }, (_, i) => ({ name: `${i}.txt`, data: b64('a') })))).toHaveLength(THREAD_FILES_MAX)
  })

  it('takes files up to the limit together, and refuses one byte more before decoding any', () => {
    const half = THREAD_FILES_MAX_BYTES / 2
    const text = (size: number) => b64(Buffer.alloc(size, 0x61))
    expect(checkThreadFiles([{ name: 'a.txt', data: text(half) }, { name: 'b.txt', data: text(half) }])).toHaveLength(2)
    expect(() => checkThreadFiles([{ name: 'a.txt', data: text(half) }, { name: 'b.txt', data: text(half + 1) }])).toThrow(
      expect.objectContaining({ code: 'file_too_large' })
    )
  })

  it('makes a name safe: no folders, no reserved Windows name', () => {
    expect(checkThreadFiles([{ name: '../../etc/notes.txt', data: b64('a') }])[0]!.name).toBe('notes.txt')
    expect(checkThreadFiles([{ name: 'C:\\Users\\me\\con.txt', data: b64('a') }])[0]!.name).toBe('_con.txt')
  })

  it('advertises what it takes', () => {
    const info = threadFilesInfo()
    // `maxBytes` stays the limit of `files` (base64), which older phones read; files sent raw have their own.
    expect(info).toMatchObject({ v: 1, maxFiles: THREAD_FILES_MAX, maxBytes: THREAD_FILES_MAX_BYTES, sentFiles: { maxFileBytes: 2 * 1024 ** 3, maxBytes: 4 * 1024 ** 3 } })
    expect(info.extensions).toEqual(expect.arrayContaining(['pdf', 'txt', 'md', 'docx', 'xlsx', 'csv', 'json', 'zip', 'mp4', 'm4v', 'mov', 'webm', 'ogv']))
    for (const never of ['exe', 'bat', 'cmd', 'msi', 'svg', 'docm', 'lnk', 'dmg', 'app', 'jar']) expect(info.extensions).not.toContain(never)
  })
})

describe('where they are kept', () => {
  it('writes each into the thread’s folder under a name of its own, and the message names their paths', async () => {
    const at = root()
    const files = checkThreadFiles([
      { name: 'report.pdf', data: b64(PDF) },
      { name: 'report.pdf', data: b64(PDF) }
    ])
    const kept = await keepThreadFiles('thread-1', files, { root: at })
    const names = readdirSync(join(at, 'thread-1'))
    expect(names).toHaveLength(2)
    for (const name of names) {
      expect(name).toMatch(/^[0-9a-f]{8}-report\.pdf$/)
      expect(readFileSync(join(at, 'thread-1', name)).equals(PDF)).toBe(true)
    }
    const content = withAttachedFiles('  Read these  ', kept.entries)
    expect(content.startsWith('Read these\n\n[Attached files: ')).toBe(true)
    expect(attachedFilesIn(content)).toEqual(kept.entries)
    expect(kept.entries.map((entry) => entry.path).sort()).toEqual(names.map((name) => join(at, 'thread-1', name)).sort())
    // A refused message takes them back.
    await kept.discard()
    expect(readdirSync(join(at, 'thread-1'))).toEqual([])
  })

  it('refuses a thread id that would leave the folder', async () => {
    const at = root()
    const files = checkThreadFiles([{ name: 'a.txt', data: b64('a') }])
    for (const id of ['..', '../x', 'a/b', 'a\\b', ''])
      await expect(keepThreadFiles(id, files, { root: at }), id).rejects.toMatchObject({ code: 'invalid_params' })
    expect(readdirSync(at)).toEqual([])
  })

  it('removes thread folders untouched for a week, as a paste here does', async () => {
    const at = root()
    mkdirSync(join(at, 'old-thread'))
    writeFileSync(join(at, 'old-thread', 'x.txt'), 'x')
    const weekAgo = Date.now() / 1000 - 8 * 24 * 60 * 60
    utimesSync(join(at, 'old-thread'), weekAgo, weekAgo)
    await keepThreadFiles('new-thread', checkThreadFiles([{ name: 'a.txt', data: b64('a') }]), { root: at })
    expect(readdirSync(at)).toEqual(['new-thread'])
  })
})

describe('which a device may read back', () => {
  it('reads a kept file in pages, by the name it was sent with', async () => {
    const at = root()
    const big = Buffer.from('x'.repeat(REMOTE_BOT_FILE_PAGE_BYTES + 100))
    const [entry] = (await keepThreadFiles('t1', checkThreadFiles([{ name: 'big.txt', data: b64(big) }]), { root: at })).entries
    const first = await readThreadFilePage('t1', entry!.path, 0, at)
    expect(first).toMatchObject({ name: 'big.txt', mime: 'text/plain', size: big.length, offset: 0 })
    const second = await readThreadFilePage('t1', entry!.path, REMOTE_BOT_FILE_PAGE_BYTES, at)
    expect(Buffer.concat([Buffer.from(first.dataB64, 'base64'), Buffer.from(second.dataB64, 'base64')]).equals(big)).toBe(true)
  })

  it('reads a file of up to 25 MiB, not the larger files a bot of another computer takes', async () => {
    const at = root()
    mkdirSync(join(at, 't1'))
    const path = join(at, 't1', 'clip.mov')
    writeFileSync(path, '')
    truncateSync(path, 25 * 1024 * 1024)
    expect(await readThreadFilePage('t1', path, 0, at)).toMatchObject({ size: 25 * 1024 * 1024, offset: 0 })
    truncateSync(path, 25 * 1024 * 1024 + 1)
    await expect(readThreadFilePage('t1', path, 0, at)).rejects.toMatchObject({ code: 'file_too_large' })
  })

  it('says on each page when the file was written, so a copy elsewhere can tell it changed', async () => {
    const at = root()
    const [entry] = (await keepThreadFiles('t1', checkThreadFiles([{ name: 'a.txt', data: b64('a') }]), { root: at })).entries
    const before = await readThreadFilePage('t1', entry!.path, 0, at)
    expect(before.mtimeMs).toBe(statSync(entry!.path).mtimeMs)
    const later = new Date(Date.now() + 60_000)
    utimesSync(entry!.path, later, later)
    expect((await readThreadFilePage('t1', entry!.path, 0, at)).mtimeMs).not.toBe(before.mtimeMs)
  })

  it('refuses a page whose file was rewritten while it was read, rather than send old bytes with the new time', async () => {
    const at = root()
    const [entry] = (await keepThreadFiles('t1', checkThreadFiles([{ name: 'a.txt', data: b64('old!') }]), { root: at })).entries
    duringRead.run = () => {
      writeFileSync(entry!.path, 'new!')
      const later = new Date(Date.now() + 60_000)
      utimesSync(entry!.path, later, later)
    }
    try {
      await expect(readThreadFilePage('t1', entry!.path, 0, at)).rejects.toMatchObject({ code: 'file_changed' })
    } finally {
      duringRead.run = undefined
    }
    expect(Buffer.from((await readThreadFilePage('t1', entry!.path, 0, at)).dataB64, 'base64').toString()).toBe('new!')
  })

  it('never sends a page with the time of a file swapped in for a moment after the read', async () => {
    const at = root()
    const [entry] = (await keepThreadFiles('t1', checkThreadFiles([{ name: 'a.txt', data: b64('mine') }]), { root: at })).entries
    const other = join(at, 't1', 'other.txt')
    writeFileSync(other, 'them')
    const later = new Date(Date.now() + 60_000)
    utimesSync(other, later, later)
    duringRead.run = () => {
      swapOnce.armed = { path: entry!.path, other }
    }
    try {
      await expect(readThreadFilePage('t1', entry!.path, 0, at)).rejects.toMatchObject({ code: 'file_changed' })
    } finally {
      duringRead.run = undefined
      swapOnce.armed = undefined
    }
  })

  it('refuses a page read from a file swapped in and back again, whose path looks unchanged before and after', async () => {
    const at = root()
    const [entry] = (await keepThreadFiles('t1', checkThreadFiles([{ name: 'a.txt', data: b64('mine') }]), { root: at })).entries
    const aside = `${entry!.path}.aside`
    const other = join(at, 't1', 'other.txt')
    writeFileSync(other, 'them')
    duringRead.before = () => {
      renameSync(entry!.path, aside)
      renameSync(other, entry!.path)
    }
    duringRead.run = () => {
      renameSync(entry!.path, other)
      renameSync(aside, entry!.path)
    }
    try {
      await expect(readThreadFilePage('t1', entry!.path, 0, at)).rejects.toMatchObject({ code: 'file_changed' })
    } finally {
      duringRead.before = undefined
      duringRead.run = undefined
    }
    expect(Buffer.from((await readThreadFilePage('t1', entry!.path, 0, at)).dataB64, 'base64').toString()).toBe('mine')
  })

  it("reads a file sent raw from the thread's own folder too, never another thread's, and a large one not at all", async () => {
    const temp = root()
    const threadDir = root()
    const sent = join(sentThreadFilesRoot(threadDir), 't1')
    mkdirSync(sent, { recursive: true })
    const path = join(sent, '0123abcd-notes.md')
    writeFileSync(path, 'notes')
    const roots = [temp, sentThreadFilesRoot(threadDir)]
    expect(await readThreadFilePage('t1', path, 0, roots)).toMatchObject({ name: 'notes.md', size: 5 })
    // Another thread's sent files, or the thread's folder above them: not this thread's attachments.
    await expect(readThreadFilePage('t2', path, 0, roots)).rejects.toMatchObject({ code: 'file_not_found' })
    writeFileSync(join(threadDir, 'meta.json'), '{}')
    await expect(readThreadFilePage('t1', join(threadDir, 'meta.json'), 0, roots)).rejects.toMatchObject({ code: 'file_not_found' })
    // A long video there is refused before any of it is read.
    const video = join(sent, '0123abcd-clip.mp4')
    writeFileSync(video, '')
    truncateSync(video, 2 * 1024 ** 3)
    await expect(readThreadFilePage('t1', video, 0, roots)).rejects.toMatchObject({ code: 'file_too_large' })
  })

  it('reads nothing outside the thread’s own folder', async () => {
    const at = root()
    const [entry] = (await keepThreadFiles('t1', checkThreadFiles([{ name: 'a.txt', data: b64('a') }]), { root: at })).entries
    const outside = join(at, 'secret.txt')
    writeFileSync(outside, 'secret')
    for (const [threadId, path] of [
      ['t2', entry!.path],
      ['t1', outside],
      ['t1', join(at, 't1', '..', 'secret.txt')],
      ['t1', 'a.txt'],
      ['t1', join(at, 't1', 'gone.txt')],
      ['..', outside]
    ] as const)
      await expect(readThreadFilePage(threadId, path, 0, at), `${threadId} ${path}`).rejects.toMatchObject({ code: 'file_not_found' })
  })

  it('refuses SVG put in the folder, and a file with another name outside it', async () => {
    const at = root()
    mkdirSync(join(at, 't1'))
    writeFileSync(join(at, 't1', 'pic.txt'), SVG)
    await expect(readThreadFilePage('t1', join(at, 't1', 'pic.txt'), 0, at)).rejects.toMatchObject({ code: 'file_refused' })
    const outside = join(at, 'secret.txt')
    writeFileSync(outside, 'secret')
    linkSync(outside, join(at, 't1', 'linked.txt'))
    expect(statSync(join(at, 't1', 'linked.txt')).nlink).toBe(2)
    await expect(readThreadFilePage('t1', join(at, 't1', 'linked.txt'), 0, at)).rejects.toMatchObject({ code: 'file_refused' })
  })
})

describe('which path a window takes for a file of a thread’s attachment folder', () => {
  it.each([
    [String.raw`C:\Users\me\AppData\Local\Temp\mousse-attachments\t1\0123abcd-clip.mp4`, true],
    ['/tmp/mousse-attachments/t1/0123abcd-notes.pdf', true],
    ['C:/Temp/mousse-attachments/t1/a.txt', true],
    [String.raw`\\server\share\Temp\mousse-attachments\t1\a.txt`, true],
    // A share with no folder named, and a POSIX path that starts like one.
    [String.raw`\\server\mousse-attachments`, false],
    ['//tmp/mousse-attachments/t1/a.txt', false],
    // Another thread's folder, the folder itself, a file below it, a relative path, a way out.
    ['/tmp/mousse-attachments/t2/a.txt', false],
    ['/tmp/mousse-attachments/t1', false],
    ['/tmp/mousse-attachments/t1/sub/a.txt', false],
    ['mousse-attachments/t1/a.txt', false],
    ['/tmp/mousse-attachments/t1/..', false],
    ['/home/me/project/clip.mp4', false]
  ])('%s → %s', (path, expected) => {
    expect(isThreadAttachmentPath('t1', path)).toBe(expected)
  })
})
