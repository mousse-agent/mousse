/**
 * Whether a reply shows a picture from the web, as the chat draws it (`replyWebImage`): the service fetches only those.
 * Rows: every way a text can name an address, drawn as a picture or not.
 */
import { describe, expect, it } from 'vitest'
import { replyWebImage } from '../src/mms/webPictures/replyWebImage'

const A = 'https://pics.example/a.png'

describe('replyWebImage', () => {
  it.each([
    ['a Markdown picture', `Here ![a](${A})`, A, A],
    ['a picture with a title', `![a](${A} "the title")`, A, A],
    ['a picture in angle brackets', `![a](<${A}>)`, A, A],
    ['a reference-style picture', `![a][pic]\n\n[pic]: ${A}`, A, A],
    ['an address with balanced parentheses', '![t](https://pics.example/Tower_(1889).png)', 'https://pics.example/Tower_(1889).png', 'https://pics.example/Tower_(1889).png'],
    ['an address with an entity, as the chat decodes it', '![a](https://pics.example/a.png?w=1&amp;h=2)', 'https://pics.example/a.png?w=1&h=2', 'https://pics.example/a.png?w=1&h=2'],
    ['an HTML picture', `<img src="${A}" alt="a">`, A, A],
    ['an HTML picture inline, with an entity', 'See <img alt="a" src=\'https://pics.example/a.png?x=1&amp;y=2\'> here', 'https://pics.example/a.png?x=1&y=2', 'https://pics.example/a.png?x=1&y=2'],
    ['a fragment the reply has', `![a](${A}#top)`, A, A],
    ['a plain link', `[a](${A})`, A, null],
    ['a bare address', `Look: ${A}`, A, null],
    ['an escaped picture', `\\![a](${A})`, A, null],
    ['a picture in a fence', '```\n![a](' + A + ')\n```', A, null],
    ['a picture in indented code', `Example:\n\n    ![a](${A})`, A, null],
    ['a picture in inline code', '`![a](' + A + ')`', A, null],
    ['a picture in an HTML comment', `<!-- ![a](${A}) <img src="${A}"> -->`, A, null],
    ['another address', `![a](${A})`, 'https://pics.example/b.png', null],
    ['an http picture', '![a](http://pics.example/a.png)', 'http://pics.example/a.png', null],
    ['an address with credentials', '![a](https://me:pw@pics.example/a.png)', 'https://me:pw@pics.example/a.png', null]
  ])('%s', (_name, text, src, expected) => {
    expect(replyWebImage(text, src)).toBe(expected)
  })
})
