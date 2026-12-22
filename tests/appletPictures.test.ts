/**
 * Which addresses in an applet's source Mousse fetches as its pictures (`appletWebPictures`). A row per place an address
 * can be written. A wrong yes makes Mousse open a link nobody clicked (an unsubscribe, a confirm); a wrong no leaves a
 * picture blank.
 */
import { expect, it } from 'vitest'
import { APPLET_WEB_PICTURES, appletWebPictures, withPicturesInside } from '../src/shared/appletPictures'

const source = (part: { html?: string; css?: string; js?: string; data?: unknown }) => ({ html: '', css: '', js: '', ...part })
const A = 'https://a.example/1'
const B = 'https://a.example/2'

it.each<[string, Parameters<typeof source>[0], string[]]>([
  // Markup
  ['an img, whatever else its tag holds', { html: `<img alt="a > b" class=x src="${A}">` }, [A]],
  ['an img with no quotes', { html: `<img src=${A}>` }, [A]],
  ['an escaped &amp; in an attribute', { html: `<img src="${A}?w=1&amp;h=2">` }, [`${A}?w=1&h=2`]],
  ['each picture of a srcset', { html: `<img srcset="${A} 1x, ${B} 2x">` }, [A, B]],
  ['an svg image and a poster', { html: `<svg><image href="${A}"/></svg><video poster="${B}"></video>` }, [A, B]],
  ['a link, though it ends as a picture does', { html: `<a href="https://a.example/unsubscribe.png">x</a>` }, []],
  ['an address in the words', { html: `<p>${A}.png</p>` }, []],
  ['an http: address and one with a password', { html: '<img src="http://a.example/1.png"><img src="https://u:p@a.example/1.png">' }, []],
  // Styles
  ['a CSS url()', { css: `.a{background:url(${A})}.b{background-image:url( "${B}" )}` }, [A, B]],
  ['a style sheet and a font', { css: `@import url(${A});@font-face{font-family:x;src:url("${B}")}` }, []],
  // JavaScript and data
  ['a string a script gives to src', { js: `img.src="${A}"` }, [A]],
  ['a list named for pictures', { js: `const photos=['${A}','${B}']` }, [A, B]],
  ['a field named for a picture, not the link beside it', { js: `const items=[{title:'x',image:'${A}',link:'${B}'}]` }, [A]],
  ['a string that ends as a picture does', { js: `draw('https://a.example/x.webp')` }, ['https://a.example/x.webp']],
  ['a plain address', { js: `const site='${A}';fetch('${B}')` }, []],
  ['a link that ends as a picture does', { js: `a.href='https://a.example/x.png'` }, []],
  ['markup and a style in a string', { js: `el.innerHTML='<img src="${A}">';el.style.background='url(${B})'` }, [A, B]],
  ['an address put together', { js: 'img.src=`https://a.example/${id}.png`;img.src="https://a.example/x.png?q="+typed' }, ['https://a.example/x.png?q=']],
  ['one in a comment', { js: `// const photo='${A}'\n/* photo="${B}" */` }, []],
  ['one after a regular expression with a quote in it', { js: `const r=/['"]/g; // it's\nconst cover='${A}'` }, [A]],
  ['data, by its field', { data: { posters: [{ year: 1, u: A }], site: B } }, [A]]
])('%s', (_label, part, addresses) => {
  expect(appletWebPictures(source(part))).toEqual(addresses)
})

it('lists each address once and no more than the cap', () => {
  const images = Array.from({ length: APPLET_WEB_PICTURES + 5 }, (_, index) => `<img src="https://a.example/${index}">`).join('')
  expect(appletWebPictures(source({ html: images + images }))).toHaveLength(APPLET_WEB_PICTURES)
})

it('writes pictures into the source of a file that opens without Mousse, and nothing else', () => {
  const picture = 'data:image/png;base64,AA'
  expect(withPicturesInside(source({ html: `<img src="${A}"><a href="${A}">`, css: `.a{background:url(${B})}`, js: `img.src='${A}'`, data: { photo: A, note: 'say "hi"' } }), (address) => (address === A ? picture : undefined))).toEqual({
    html: `<img src="${picture}"><a href="${A}">`,
    // One Mousse has no bytes for stays as it is.
    css: `.a{background:url(${B})}`,
    js: `img.src='${picture}'`,
    data: { photo: picture, note: 'say "hi"' }
  })
})
