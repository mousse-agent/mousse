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
  ['an address with &#38; for its &', { html: `<img src="${A}?w=1&#38;h=2">` }, [`${A}?w=1&h=2`]],
  ['markup the page only quotes', { html: `<!-- <img src="${A}"> --><textarea><img src="${A}"></textarea><img src="${B}">` }, [B]],
  ['a style sheet and a style in the markup', { html: `<style>.a>b{background:url(${A})}</style><p style="background:url('${B}')">` }, [A, B]],
  // Styles
  ['a CSS url()', { css: `.a{background:url(${A})}.b{background-image:url( "${B}" )}` }, [A, B]],
  ['two pictures in one background', { css: `.a{background:url(${A}),url(${B})}` }, [A, B]],
  ['one in a comment of the styles', { css: `/* .a{background:url(${A})} */.b{background:url(${B})}` }, [B]],
  ['one after a comment mark in a string', { css: `.a::before{content:"/*"}.b{background:url(${A})}` }, [A]],
  ['a style sheet and a font', { css: `@import url(${A});@font-face{font-family:x;src:url("${B}")}` }, []],
  // JavaScript and data
  ['a string a script gives to src', { js: `img.src="${A}"` }, [A]],
  ['a list named for pictures', { js: `const photos=['${A}','${B}']` }, [A, B]],
  ['a field named for a picture, not the link beside it', { js: `const items=[{title:'x',image:'${A}',link:'${B}'}]` }, [A]],
  ['a string that ends as a picture does', { js: `draw('https://a.example/x.webp')` }, ['https://a.example/x.webp']],
  ['a plain address', { js: `const site='${A}';fetch('${B}')` }, []],
  ['a link that ends as a picture does', { js: `a.href='https://a.example/x.png'` }, []],
  ['markup and a style in a string', { js: `el.innerHTML='<img src="${A}">';el.style.background='url(${B})'` }, [A, B]],
  ['an address put together', { js: 'img.src=`https://a.example/${id}.png`;img.src="https://a.example/x.png?q="+typed;img.src=base+"https://a.example/x.png"' }, []],
  ['one in a comment', { js: `// const photo='${A}'\n/* photo="${B}" */` }, []],
  ['one after a regular expression with a quote in it', { js: `const r=/['"]/g; // it's\nconst cover='${A}'` }, [A]],
  ['markup in a comment of the script', { js: `// <img src="${A}">\nel.innerHTML="<img src=\\"${B}\\">"` }, [B]],
  ['markup put together', { js: `a.innerHTML='<img src="https://a.example/'+id+'">';b.innerHTML='<img src=https://a.example/'+id+'>';c.style.background='url(https://a.example/'+id+')'` }, []],
  ['markup in a template, with code and a template inside it', { js: `el.innerHTML=\`<img alt="\${t}" src="${A}">\${rows.map((r)=>\`<b style="background:url(${B})">\${r}</b>\`)}\`;const cover='${A}3'` }, [A, B, `${A}3`]],
  ['an address in the code of a template', { js: `el.innerHTML=\`<img src="\${big?'https://a.example/big.png':'https://a.example/small.png'}">\`` }, ['https://a.example/big.png', 'https://a.example/small.png']],
  ['a link and a style in the code of a template', { js: `el.innerHTML=\`<a href="\${old?'https://a.example/1.png':'https://a.example/2.png'}"></a><p style="\${on?"background:url(${A})":''}"></p><img src="\${old?'${A}':'${B}'}">\`` }, [A, B]],
  ['statements that end with their line', { js: `const cover='${A}' // the cover\nfetch('${B}')\nconst photos=[1]\nopen('${B}')` }, [A]],
  ['a link in a function named for pictures', { js: `const showPhoto=(p)=>{note.textContent='${B}';img.src='${A}'}` }, [A]],
  ['data, by its field', { data: { posters: [{ year: 1, u: A }], site: B } }, [A]]
])('%s', (_label, part, addresses) => {
  expect(appletWebPictures(source(part))).toEqual(addresses)
})

/** Source that never closes what it opens, half a megabyte of it: any part of it read again and again takes seconds, or for ever. */
it.each<[string, 'html' | 'css' | 'js', string, string]>([
  ['brackets in a regular expression', 'js', 'x=/', '[a]'],
  ['regular expressions', 'js', '', '=/[a'],
  ['escaped quotes', 'js', '"', '\\"'],
  ['comments of a script', 'js', '', '/*'],
  ['templates', 'js', '', '`${'],
  ['lists', 'js', '', `['${A}'`],
  ['tags', 'html', '', '<img src="'],
  ['one long attribute', 'html', '<img ', 'a'],
  ['style tags', 'html', '', '<style>'],
  ['urls', 'css', '', `url("${A}`]
])('reads %s that never end in step with their length', (_label, part, start, again) => {
  const text = start + again.repeat(Math.ceil(500_000 / again.length))
  const began = performance.now()
  // The address at the front of every part keeps it from being passed over unread.
  appletWebPictures(source({ [part]: `${part === 'js' ? `const cover='${A}';` : part === 'css' ? `a{background:url(${A})}` : `<img src="${A}">`}${text}` }))
  expect(performance.now() - began).toBeLessThan(2000)
})

it('lists each address once and no more than the cap', () => {
  const images = Array.from({ length: APPLET_WEB_PICTURES + 5 }, (_, index) => `<img src="https://a.example/${index}">`).join('')
  expect(appletWebPictures(source({ html: images + images }))).toHaveLength(APPLET_WEB_PICTURES)
})

it('writes pictures into the source of a file that opens without Mousse, and nothing else', () => {
  const picture = 'data:image/png;base64,AA'
  expect(withPicturesInside(source({ html: `<img src="${A}"><a href="${A}">`, css: `.a{background:url(${B})}`, js: `img.src='${A}';el.style.background="url(\\"${A}\\")";el.innerHTML="<img src=\\"${A}\\">"`, data: { photo: A, note: 'say "hi"' } }), (address) => (address === A ? picture : undefined))).toEqual({
    html: `<img src="${picture}"><a href="${A}">`,
    // One Mousse has no bytes for stays as it is.
    css: `.a{background:url(${B})}`,
    js: `img.src='${picture}';el.style.background="url(\\"${picture}\\")";el.innerHTML="<img src=\\"${picture}\\">"`,
    data: { photo: picture, note: 'say "hi"' }
  })
})
