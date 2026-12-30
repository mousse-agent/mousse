/** Which links show a preview and what is asked about them, by the table the phone app holds too. */
import { expect, it } from 'vitest'
import vectors from '../test-vectors/link-previews.json'
import { asLinkPreview, copiedLinkText, previewLinkIn, previewLinkOf, textBesidePreview, withoutLinkPreviews } from '../src/shared/linkPreview'

it.each(vectors.links)('$typed', ({ typed, address, tall }) => {
  const found = previewLinkOf(typed)
  expect(found?.address ?? null).toBe(address)
  if (address) {
    expect(found!.tall).toBe(tall)
    // What is asked about names the same link again: a service that is handed it asks for exactly that.
    expect(previewLinkOf(address)?.address).toBe(address)
  }
})

it.each(vectors.messages)('$text', ({ text, link, words, dismissed }) => {
  const found = previewLinkIn(text)
  expect(found?.url ?? null).toBe(link)
  if (found) expect(textBesidePreview(text, found)).toBe(words)
  expect(withoutLinkPreviews(text)).toBe(dismissed)
  // Dismissed, it shows none, and Copy gives what was typed.
  expect(previewLinkIn(dismissed)).toBeNull()
  if (link) expect(copiedLinkText(dismissed)).toBe(text)
})

it('shows only the fields of a preview, cut to size, whatever was sent', () => {
  const image = { mime: 'image/webp', width: 640, height: 360, data: 'AAAA' }
  expect(asLinkPreview({ site: 'youtube', title: ' A\u202e  title\n', author: 'x'.repeat(200), seconds: 61, video: true, image, html: '<iframe>' })).toEqual({
    site: 'youtube', title: 'A title', author: `${'x'.repeat(79)}…`, seconds: 61, video: true, image
  })
  for (const bad of [null, {}, { site: 'evil', title: 'x' }, { site: 'youtube', title: '  ' }]) expect(asLinkPreview(bad)).toBeNull()
  for (const wrong of [{ ...image, mime: 'image/svg+xml' }, { ...image, data: '"><script>' }, { ...image, width: 0 }, { ...image, data: 'A'.repeat(80_000) }]) {
    expect(asLinkPreview({ site: 'youtube', title: 'x', image: wrong })).toEqual({ site: 'youtube', title: 'x', video: false })
  }
})
