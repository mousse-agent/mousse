/** The pictures the bot's computer has. */
export const PHOTO = 'https://pictures.invalid/rome.png'
export const PAPER = 'https://pictures.invalid/paper.png'

/** An ordinary card: a photo, a picture behind the words, a chart, a joined table cell, a label placed by hand, and words that fade in. */
export const LAYOUT = `<!doctype html><html><head><title>Rome</title><style>
  body { margin: 10px }
  @keyframes in { from { opacity: 0 } to { opacity: 1 } }
  .fades { opacity: 0; animation: in 5s 1s both }
  .paper { background: url("${PAPER}"); height: 20px }
  .label { position: absolute; top: 500px; left: 0; height: 40px }
</style></head><body><h2>A weekend in Rome</h2><img id="photo" src="${PHOTO}" alt="The Forum"><div class="paper"></div>
<svg id="chart" viewBox="0 0 100 50" width="200"><defs><linearGradient id="fade"><stop offset="0" stop-color="red"/></linearGradient></defs><path id="bar" d="M0 0H50V50H0Z" fill="url(#fade)"/></svg>
<table><tr><td id="joined" colspan="2">Saturday</td></tr><tr><td>Colosseum</td><td>Forum</td></tr></table>
<p class="fades">Dinner in Monti</p><div class="label">3 days</div></body></html>`

/** Words, and a table too wide for any chat. */
export const WIDE = `<p>Prices</p><table><tr>${Array.from({ length: 24 }, (_, index) => `<td style="min-width:90px">Column ${index}</td>`).join('')}</tr></table>`

/** A line that can't wrap, so its width is its font's, and its picture's. */
export const LINE = `<p style="white-space:nowrap">${'Millimetre by millimetre. '.repeat(6)}<img loading="lazy" src="${PHOTO}"></p>`

/** Nothing but what is placed over the page. */
export const FIXED = `<div style="position:fixed;top:0;left:0;right:0;padding:20px">Saturday itinerary</div>`

/** The same at the foot of a page that has no height. */
export const FOOT = `<div style="position:fixed;bottom:0;left:0;right:0;padding:20px">Sunday itinerary</div>`

/** Nothing but a picture. */
export const PICTURE = `<img src="${PHOTO}" style="display:block">`

/** Styles that follow the frame's height, which follows theirs: taller by the frame, and gone once it is tall. */
export const FOLLOWS = `<style>* { height: 100% } .tall { height: 300px } @media (min-height: 200px) { .tall { display: none } }</style><div class="tall">Tall</div><p>Below</p><p>Last</p>`

/** Everything a page can do to act, to be used, or to ask for something by itself. `top.ran` counts what ran. */
export const HOSTILE = `<style>
  @import url("https://import.invalid/x.css");
  @font-face { font-family: far; src: url("https://font.invalid/x.woff2") }
  .a { font-family: far; background-image: url(http://plain.invalid/x.png); list-style-image: url(//list.invalid/x.png); display: list-item }
  .b { mask-image: url(https://mask.invalid/x.png); width: 9px; height: 9px }
  .c { filter: url(https://filter.invalid/x.svg#f); width: 9px; height: 9px }
  .d::after { content: url(https://content.invalid/x.png) }
  .e { position: fixed; inset: -500px 0 0 -500px; z-index: 99999; background: red }
</style>
<script>top.ran = (top.ran || 0) + 1</script><script src="https://script.invalid/x.js"></script>
<img src="/here.png" onerror="top.ran = (top.ran || 0) + 1"><svg onload="top.ran = (top.ran || 0) + 1"><image href="https://svg-image.invalid/x.png"/><use href="https://svg-use.invalid/x.svg#a"/></svg>
<div class="a">words</div><div class="b"></div><div class="c"></div><div class="d"></div><div class="e"></div>
<img src="https://image.invalid/x.png"><img srcset="https://srcset.invalid/x.png 1x"><picture><source srcset="https://source.invalid/x.png"><img alt=""></picture>
<video poster="https://poster.invalid/x.png"></video><audio src="https://audio.invalid/x.mp3" preload="auto"></audio>
<object data="https://object.invalid/x"></object><embed src="https://embed.invalid/x"><iframe src="https://frame.invalid/x"></iframe>
<iframe srcdoc="<script>top.ran = (top.ran || 0) + 1</script>"></iframe>
<table background="https://table.invalid/x.png"><tr><td>cell</td></tr></table>
<link rel="dns-prefetch" href="https://hint.invalid"><link rel="stylesheet" href="https://style.invalid/x.css"><link rel="prefetch" href="https://prefetch.invalid/x">
<a id="link" href="https://link.invalid/x" ping="https://ping.invalid/x">Open the shop</a> <a href="javascript:top.ran=9">Run</a>
<form action="https://form.invalid/x"><input name="q" value="typed" autofocus><textarea>notes</textarea><select><option>One</option></select><button>Buy now</button></form>
<details open><summary>More</summary>inside</details><dialog open>A dialog</dialog><p contenteditable>Edit me</p><p tabindex="0" onclick="top.ran=9">Tap me</p>
<meta http-equiv="refresh" content="1;url=https://refresh.invalid/x"><base href="https://base.invalid/" target="_top"><img src="under-base.png">`

/** Layouts Chromium can't finish, or that end its page: columns in columns, and boxes in boxes. */
export const ENDLESS = `<p>Columns</p>${'<div style="columns:2">a'.repeat(18)}`
export const BREAKS = `<p>Boxes</p>${'<div style="display:inline-block">b'.repeat(600)}`
