/**
 * What a picture is, read from its first bytes: the size a window draws it at (a JPEG turned by its EXIF orientation
 * counts as turned) and whether it moves, so a chat gives it its place before the bytes come; and the box it takes.
 */
import { describe, expect, it } from 'vitest'
import { asMessagePictures, asPictureInfo } from '../src/shared/pictureInfo'

describe('a picture as another computer describes it', () => {
  const hash = 'a'.repeat(64)
  it('keeps a believable size, motion and hash, and nothing else', () => {
    expect(asPictureInfo({ width: 10, height: 20, animated: true, hash, extra: 'x' })).toEqual({ width: 10, height: 20, animated: true, hash })
    expect(asPictureInfo({ width: 10, height: 20, hash: 'not-a-hash', animated: 'yes' })).toEqual({ width: 10, height: 20 })
  })
  it.each([[null], ['10x20'], [{ width: 0, height: 5 }], [{ width: 1.5, height: 5 }], [{ width: 10 }], [{ width: 1e9, height: 5 }]])('refuses %j', (value) => {
    expect(asPictureInfo(value)).toBeUndefined()
  })
  it('keeps a message’s good entries, at most 32', () => {
    const many = Object.fromEntries(Array.from({ length: 40 }, (_, n) => [`p${n}.png`, { width: 1, height: 1 }]))
    expect(Object.keys(asMessagePictures(many)!)).toHaveLength(32)
    expect(asMessagePictures({ 'a.png': { width: 2, height: 3 }, 'b.png': { width: -1, height: 3 } })).toEqual({ 'a.png': { width: 2, height: 3 } })
    expect(asMessagePictures([{ width: 2, height: 3 }])).toBeUndefined()
  })
})
