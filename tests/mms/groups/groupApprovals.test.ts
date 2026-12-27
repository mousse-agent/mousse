import { describe, expect, it } from 'vitest'
import sharp from 'sharp'
import { describeFile, prepareAnswer } from '../../../src/mms/groups/approvals/answer'

describe('private draft bytes', () => {
  it('keeps the complete text, strips photo metadata even with a misleading name and flags other files', async () => {
    const image = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'white' } })
      .withExif({ IFD0: { Make: 'PRIVATE CAMERA' } }).jpeg().toBuffer()
    expect((await sharp(image).metadata()).exif).toBeDefined()
    const text = '😀'.repeat(4000)
    const answer = await prepareAnswer(text, [{ name: 'photo.bin', bytes: image }, { name: 'note.txt', bytes: Buffer.from('ok') }])
    expect(answer.text).toBe(text)
    expect(answer.files).toHaveLength(2)
    const photo = Buffer.from(answer.files[0].base64, 'base64')
    expect((await sharp(photo).metadata()).exif).toBeUndefined()
    expect(describeFile(answer.files[0]).preview).toBe('data:image/png;base64,' + photo.toString('base64'))
    expect(describeFile(answer.files[1]).hiddenDetails).toBe(true)
    expect(Buffer.from(answer.files[1].base64, 'base64').toString()).toBe('ok')
  })

  it.each(['a\u202eb', 'a\u200bb', 'a\ufe0fb', '\ud800', ' ', 'x'.repeat(4001)])('does not offer unsafe or oversized text %#', async text => {
    expect(await prepareAnswer(text, [])).toMatchObject({ nothing: expect.any(String), text: '', files: [] })
  })

  it('refuses the whole answer for an unsafe file or too many files', async () => {
    const file = { name: 'ok.txt', bytes: Buffer.from('content') }
    expect((await prepareAnswer('', Array(10).fill(file))).files).toHaveLength(10)
    for (const files of [Array(11).fill(file), [{ ...file, name: 'a\u202eb' }], [{ ...file, name: 'bad.jpg' }]]) {
      expect(await prepareAnswer('safe', files)).toMatchObject({ nothing: expect.any(String), text: '', files: [] })
    }
  })
})
