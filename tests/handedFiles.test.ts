/**
 * The check behind `files_attach` (docs/plans/handed-files.md): what becomes a handed file, and what is refused with
 * which reason. Inputs: a full path, a path in the thread's folder, a relative path with no folder, a missing file, a
 * folder, an empty file, the same file twice in one call, a file the reply already holds, more files than a reply holds,
 * a name and caption, and the file kinds a chip tells apart by bytes (a picture, a renamed picture, a PDF, an SVG).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { checkHandedFiles, HandedFilesArgumentsError } from '../src/mms/handedFiles/attach'
import { handedFilesOf, MAX_HANDED_FILES, type HandedFile } from '../src/shared/handedFiles'

const folder = mkdtempSync(join(tmpdir(), 'mousse-handed-files-'))
afterAll(() => rmSync(folder, { recursive: true, force: true }))

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13])
const at = (name: string, bytes: string | Buffer = 'hello') => {
  const path = join(folder, name)
  writeFileSync(path, bytes)
  return path
}
const report = at('report.md', '# Report\n')
mkdirSync(join(folder, 'out'))
let ids = 0
const check = (files: unknown[], held: HandedFile[] = [], withFolder = true) =>
  checkHandedFiles({ files }, { ...(withFolder ? { folder } : {}), held, newId: () => `hf_${++ids}` })

describe('files_attach checks each file', () => {
  it('attaches a file by its full path, with its name, size and type', () => {
    const { files, answer } = check([{ path: report }])
    expect(files).toEqual([expect.objectContaining({ name: 'report.md', path: report, size: 9, type: 'text' })])
    expect(Date.parse(files[0]!.modifiedAt)).not.toBeNaN()
    expect(answer).toEqual({ attached: [{ id: files[0]!.id, name: 'report.md', size: 9 }], refused: [] })
  })

  it.each([
    ['a path in the thread\'s folder', { path: 'report.md' }, true, undefined],
    ['a relative path with no folder', { path: 'report.md' }, false, 'Give the file\'s full path.'],
    ['a missing file', { path: join(folder, 'gone.md') }, true, 'There is no file at that path.'],
    ['a folder', { path: join(folder, 'out') }, true, 'That is a folder. Attach the files in it instead.']
  ])('%s', (_label, file, withFolder, reason) => {
    const { files, answer } = check([file], [], withFolder)
    if (reason) {
      expect(files).toEqual([])
      expect(answer.refused).toEqual([{ path: file.path, reason }])
    } else {
      expect(files.map((handed) => handed.path)).toEqual([report])
    }
  })

  it('attaches an empty file', () => {
    expect(check([{ path: at('empty.txt', '') }]).files[0]).toMatchObject({ size: 0, type: 'text' })
  })

  it('keeps the name and caption the model gave', () => {
    expect(check([{ path: report, name: 'Weekly report', caption: 'Numbers to 3 Dec' }]).files[0])
      .toMatchObject({ name: 'Weekly report', caption: 'Numbers to 3 Dec', path: report })
  })

  it('refuses the same file twice in one call, and a file the reply already holds', () => {
    const first = check([{ path: report }, { path: 'report.md' }])
    expect(first.files).toHaveLength(1)
    expect(first.answer.refused).toEqual([{ path: 'report.md', reason: 'That file is already attached to this reply.' }])
    expect(check([{ path: report }], first.files).answer.refused[0]?.reason).toBe('That file is already attached to this reply.')
  })

  it(`holds at most ${MAX_HANDED_FILES} files on a reply`, () => {
    const held = Array.from({ length: MAX_HANDED_FILES - 1 }, (_, index) => check([{ path: at(`held-${index}.txt`) }]).files[0]!)
    const { files, answer } = check([{ path: at('last.txt') }, { path: at('over.txt') }], held)
    expect(files.map((file) => file.name)).toEqual(['last.txt'])
    expect(answer.refused).toEqual([{ path: join(folder, 'over.txt'), reason: `This reply already holds ${MAX_HANDED_FILES} files.` }])
  })

  it.each([
    ['a picture by its bytes', 'shot.png', PNG, 'image'],
    ['a picture renamed to text', 'shot.txt', PNG, 'image'],
    ['text named as a picture', 'fake.png', 'not a picture', 'other'],
    ['a PDF by its bytes', 'paper.bin', '%PDF-1.7\n', 'pdf'],
    ['an SVG, which is text', 'logo.svg', '<svg/>', 'text'],
    ['a spreadsheet', 'sheet.xlsx', 'PK', 'document']
  ])('tells %s', (_label, name, bytes, type) => {
    expect(check([{ path: at(name, bytes) }]).files[0]?.type).toBe(type)
  })

  it.each([
    ['no files', {}],
    ['an empty list', { files: [] }],
    ['a file without a path', { files: [{ name: 'x' }] }],
    ['too many files', { files: Array.from({ length: MAX_HANDED_FILES + 1 }, () => ({ path: report })) }]
  ])('refuses arguments with %s', (_label, args) => {
    expect(() => checkHandedFiles(args, { folder, held: [] })).toThrow(HandedFilesArgumentsError)
  })
})

describe('a reply\'s stored handed files', () => {
  it('keeps the well-formed ones and drops the rest', () => {
    const good = check([{ path: report }]).files[0]!
    expect(handedFilesOf([good, { id: 'x' }, null, { ...good, id: 'hf_other', type: 'unknown' }])).toEqual([good, { ...good, id: 'hf_other', type: 'other' }])
    expect(handedFilesOf('nope')).toEqual([])
  })
})
