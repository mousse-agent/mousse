/**
 * Whether a reply shows a picture from the web (`replyWebImage`) or a picture file (`replyFileImage`), as the chat draws
 * it: the service fetches, or hands another computer, only those. Rows: every way a text can name one, drawn as a
 * picture or not.
 */
import { describe, expect, it } from 'vitest'
import { replyFileImage, replyWebImage } from '../src/mms/webPictures/replyWebImage'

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

const W = 'C:\\Users\\me\\shots\\page.png'

describe('replyFileImage', () => {
  it.each([
    ['a Markdown picture', `Here ![a](${W})`, W, W],
    ['a Markdown picture, as a renderer hands it on', `![a](${W})`, 'C:%5CUsers%5Cme%5Cshots%5Cpage.png', W],
    ['a picture in angle brackets with a space', '![a](</home/me/my shots/a.png>)', '/home/me/my shots/a.png', '/home/me/my shots/a.png'],
    ['a file URL', '![a](file:///C:/Users/me/a.png)', 'file:///C:/Users/me/a.png', 'C:/Users/me/a.png'],
    ['a reference-style picture', `![a][pic]\n\n[pic]: <${W}>`, W, W],
    ['an HTML picture', `<img src="${W}" alt="a">`, W, W],
    ['an HTML picture inline, single-quoted', "See <img alt='a' src='/home/me/a.png'> here", '/home/me/a.png', '/home/me/a.png'],
    ['an HTML picture with an entity', '<img src="/home/me/a&amp;b.png">', '/home/me/a&b.png', '/home/me/a&b.png'],
    ['the first of two definitions of a label', `![a][pic]\n\n[pic]: <${W}>\n[pic]: </home/me/other.png>`, W, W],
    ['the second of two definitions of a label', `![a][pic]\n\n[pic]: <${W}>\n[pic]: </home/me/other.png>`, '/home/me/other.png', null],
    ['an HTML picture after a comment in the same block', `<div><!-- note --><img src="${W}"></div>`, W, W],
    ['an HTML picture inside a comment in the middle of a block', `<div>Hi <!-- <img src="${W}"> --></div>`, W, null],
    ['an HTML picture after a comment left open', `<div><!-- open <img src="${W}"></div>`, W, null],
    ['src= inside another attribute of the picture', `<img alt="src='/home/me/other.png'" src="${W}">`, '/home/me/other.png', null],
    ['the picture whose alt holds src=', `<img alt="src='/home/me/other.png'" src="${W}">`, W, W],
    ['> inside another attribute of the picture', `<img title="a > b" src="${W}">`, W, W],
    ['the first of two src attributes', `<img src="${W}" src="/home/me/other.png">`, '/home/me/other.png', null],
    ['a Markdown picture in an HTML comment', `<!-- ![a](${W}) -->`, W, null],
    ['a plain link', `[a](${W})`, W, null],
    ['an HTML picture in a fence', '```\n<img src="' + W + '">\n```', W, null],
    ['an HTML picture in inline code', '`<img src="' + W + '">`', W, null],
    ['an HTML picture in a comment', `<!-- <img src="${W}"> -->`, W, null],
    ['another file', `<img src="${W}">`, 'C:\\Users\\me\\shots\\other.png', null],
    ['a relative path', '<img src="shots/page.png">', 'shots/page.png', null],
    ['not a picture type', '<img src="/home/me/notes.txt">', '/home/me/notes.txt', null],
    ['a network share', '<img src="\\\\server\\share\\a.png">', '\\\\server\\share\\a.png', null]
  ])('%s', (_name, text, src, expected) => {
    expect(replyFileImage(text, src)).toBe(expected)
  })
})
