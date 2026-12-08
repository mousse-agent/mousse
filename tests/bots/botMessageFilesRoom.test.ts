/**
 * What waits for a bot activation's next message: a tool's pictures (at most `MAX_IMAGES_PER_MESSAGE`) and the files the
 * bot handed over (`files_attach`), never more than `MAX_FILES_PER_MESSAGE` together. Ordinary files don't count against
 * the pictures' allowance, and room is decided when files are kept, so pictures queued meanwhile count.
 */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { keepToolFiles, keepToolImages, MAX_FILES_PER_MESSAGE, MAX_IMAGES_PER_MESSAGE, resetToolImages, takeToolImages, toolFilesRoom } from '../../src/mms/bots/chat/toolImages'

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
const folders: string[] = []
afterEach(() => {
  resetToolImages()
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true })
})
const filesFolder = () => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-bot-room-')))
  folders.push(folder)
  return folder
}
const files = (n: number, from = 0) => Array.from({ length: n }, (_, index) => ({ name: `f${from + index}.txt`, path: `/files/f${from + index}.txt` }))
const pictures = (activationId: string, folder: string, n: number) =>
  keepToolImages({ activationId, filesFolder: folder, source: 'browser-screenshot', images: Array.from({ length: n }, () => ({ data: PNG })) })

describe('room on a bot message', () => {
  it('does not count ordinary files against the pictures\' allowance', () => {
    const folder = filesFolder()
    expect(keepToolFiles('act', files(4))).toHaveLength(4)
    pictures('act', folder, MAX_IMAGES_PER_MESSAGE)
    expect(takeToolImages('act')).toHaveLength(4 + MAX_IMAGES_PER_MESSAGE)
  })

  it('limits pictures by both their allowance and what the message holds', () => {
    const folder = filesFolder()
    keepToolFiles('act', files(MAX_FILES_PER_MESSAGE - 2))
    const note = pictures('act', folder, 3)
    expect(note).toContain(`1 picture past the ${MAX_FILES_PER_MESSAGE} files one message holds`)
    expect(takeToolImages('act')).toHaveLength(MAX_FILES_PER_MESSAGE)
  })

  it('decides files\' room when they are kept, counting pictures queued since the room was read', () => {
    const folder = filesFolder()
    keepToolFiles('act', files(MAX_FILES_PER_MESSAGE - 3))
    expect(toolFilesRoom('act')).toBe(3)
    // Pictures arrive while the files are being copied.
    pictures('act', folder, 2)
    expect(keepToolFiles('act', files(3, 100)).map((file) => file.name)).toEqual(['f100.txt'])
    expect(takeToolImages('act')).toHaveLength(MAX_FILES_PER_MESSAGE)
  })
})
