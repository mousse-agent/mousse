import { mkdtemp, open, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, describe, expect, it } from 'vitest'
import { FileService } from '../src/mms/files/FileService'
import { MAX_ASSET_BYTES } from '../src/shared/fileAssets'

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe('FileService rich assets', () => {
  it('reads supported binary previews without UTF-8 decoding', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mousse-assets-'))
    roots.push(root)
    await writeFile(join(root, 'pixel.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 255]))

    const asset = await new FileService().readAsset(root, 'pixel.png')
    expect(asset.mimeType).toBe('image/png')
    expect(asset.size).toBe(6)
    expect([...asset.data]).toEqual([0x89, 0x50, 0x4e, 0x47, 0, 255])
  })

  it.each([
    ['manual.pdf', 'application/pdf'],
    ['proposal.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    ['budget.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
    ['deck.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
    // Sounds stream to a bot chat's small player.
    ['memo.mp3', 'audio/mpeg'],
    ['voice.m4a', 'audio/mp4'],
    ['take.wav', 'audio/wav'],
    ['song.ogg', 'audio/ogg'],
    ['note.opus', 'audio/ogg']
  ])('serves %s as a binary preview asset with MIME %s', async (name, expectedMime) => {
    const root = await mkdtemp(join(tmpdir(), 'mousse-assets-'))
    roots.push(root)
    const payload = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 1, 2, 3])
    await writeFile(join(root, name), payload)

    const service = new FileService()
    const asset = await service.readAsset(root, name)
    expect(asset.mimeType).toBe(expectedMime)
    expect(asset.size).toBe(payload.length)
    expect([...asset.data]).toEqual([...payload])

    const range = await service.readAssetRange(root, name, 2, 4)
    expect(range.mimeType).toBe(expectedMime)
    expect([...range.data]).toEqual([0x03, 0x04, 0, 1])
  })

  it('rejects unsupported assets and paths outside the files root', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mousse-assets-'))
    roots.push(root)
    await writeFile(join(root, 'archive.zip'), 'not really a zip')

    await expect(new FileService().readAsset(root, 'archive.zip')).rejects.toThrow(/does not support/)
    await expect(new FileService().readAsset(root, '../outside.pdf')).rejects.toThrow()
  })

  it('reads a range of an asset, with the size of the whole file, and nothing past its end', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mousse-assets-'))
    roots.push(root)
    await writeFile(join(root, 'pixel.png'), Buffer.from([10, 11, 12, 13, 14, 15]))
    const service = new FileService()

    const middle = await service.readAssetRange(root, 'pixel.png', 2, 3)
    expect([...middle.data]).toEqual([12, 13, 14])
    expect(middle).toMatchObject({ mimeType: 'image/png', size: 6 })
    expect([...(await service.readAssetRange(root, 'pixel.png', 4, 100)).data]).toEqual([14, 15])
    expect((await service.readAssetRange(root, 'pixel.png', 6, 10)).data).toHaveLength(0)
    expect((await service.readAssetRange(root, 'pixel.png', 99, 10)).data).toHaveLength(0)
    const pieces = await Promise.all([0, 2, 4].map((offset) => service.readAssetRange(root, 'pixel.png', offset, 2)))
    expect([...Buffer.concat(pieces.map((piece) => piece.data))]).toEqual([10, 11, 12, 13, 14, 15])
  })

  it('applies the same guards to a range as to the whole asset', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mousse-assets-'))
    roots.push(root)
    await writeFile(join(root, 'archive.zip'), 'not really a zip')
    const service = new FileService()
    await expect(service.readAssetRange(root, 'archive.zip', 0, 4)).rejects.toThrow(/does not support/)
    await expect(service.readAssetRange(root, '../outside.pdf', 0, 4)).rejects.toThrow()
  })

  it('streams byte ranges of videos larger than the whole-file preview cap while keeping that cap on whole reads and images', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mousse-assets-'))
    roots.push(root)
    const largeSize = MAX_ASSET_BYTES + 4096
    const videoPath = join(root, 'recording.mp4')
    const imagePath = join(root, 'huge.png')
    for (const filePath of [videoPath, imagePath]) {
      const handle = await open(filePath, 'w')
      try {
        await handle.truncate(largeSize)
        await handle.write(Buffer.from([1, 2, 3, 4]), 0, 4, largeSize - 4)
      } finally {
        await handle.close()
      }
    }

    const service = new FileService()
    const tail = await service.readAssetRange(root, 'recording.mp4', largeSize - 4, 4)
    expect(tail.mimeType).toBe('video/mp4')
    expect(tail.size).toBe(largeSize)
    expect([...tail.data]).toEqual([1, 2, 3, 4])

    await expect(service.readAsset(root, 'recording.mp4')).rejects.toThrow(/exceeds 100MB limit/)
    await expect(service.readAssetRange(root, 'huge.png', 0, 4)).rejects.toThrow(/exceeds 100MB limit/)
  })
})
