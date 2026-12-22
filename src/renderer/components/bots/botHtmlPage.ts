/**
 * The page an HTML card is drawn on (`BotHtmlCard.tsx`), and what goes between the two.
 *
 * The page is Mousse's own and the same for every card. Its frame shares no origin with the window, so Chromium gives it
 * a process apart: a layout that never ends, or that breaks its page, stops there. Its policy comes first and loads
 * nothing: no address, no script but the one below. That one puts in what the window hands it and says how large it is.
 */

/** What the window hands the page, each when it is there or changes. */
export interface CardPageInput {
  /** Styles of the page's root by name: the chat's colour scheme, font and theme tokens. */
  look?: Record<string, string>
  /** The cleaned source, where `blob:card/<n>` stands for the picture `n`. */
  html?: string
  /** With `html`: its pictures, by those numbers. */
  pictures?: Blob[]
  /** With `html`: the app's own font, as a `data:` address. */
  font?: string
}

/** What the page says back once a card is in it, and whenever its size may have changed. */
export interface CardPageSize {
  height: number
  /** As wide as what is in it, which is no less than `inner`, the width it was given. */
  width: number
  inner: number
}

/** The place of a card's picture `index` in its source. */
export const cardPicturePlace = (index: number): string => `blob:card/${index}`

export const cardPageSize = (data: unknown): CardPageSize | null => {
  const size = data as CardPageSize | null
  return typeof size === 'object' && size && [size.height, size.width, size.inner].every((value) => Number.isFinite(value) && value >= 0) ? size : null
}

/**
 * How often a card is measured again at one width. What is in it changes its height as its pictures and its font come in
 * and as the theme changes. One whose styles follow their frame's height would change it on every turn, and the chat
 * with it.
 */
const TURNS = 64

const SCRIPT = `
const root = document.documentElement, body = document.body
let shown = [], ready, held = false, at = -1, turns = 0
const measure = () => parent.postMessage({
  height: Math.ceil(Math.max(root.getBoundingClientRect().height, body.getBoundingClientRect().top + body.scrollHeight)),
  width: root.scrollWidth, inner: innerWidth
}, '*')
const turn = () => {
  if (!held) return
  if (innerWidth !== at) { at = innerWidth; turns = ${TURNS} }
  if (turns-- > 0) measure()
}
const dress = async (font) => { if (font) try { document.fonts.add(await new FontFace('Geist', 'url(' + font + ')', { weight: '100 900' }).load()) } catch {} }
addEventListener('message', ({ source, data }) => {
  if (source !== parent) return
  for (const name in data.look) root.style.setProperty(name, data.look[name])
  // In its font from the start, or a line that can't wrap is measured in another.
  if (data.html !== undefined) (ready ??= dress(data.font)).then(() => {
    const old = shown
    shown = data.pictures.map((picture) => URL.createObjectURL(picture))
    body.innerHTML = data.html.replace(/blob:card\\/(\\d+)/g, (place, index) => shown[index] ?? place)
    for (const url of old) URL.revokeObjectURL(url)
    held = true
    turns = ${TURNS}
    turn()
  })
  turn()
})
addEventListener('resize', turn)
document.addEventListener('load', turn, true)
new ResizeObserver(turn).observe(body)
`

/**
 * The page. The card is as tall as what is in it, so nothing in it has the frame's height, and what is fixed is placed in
 * the card (`transform`) and counts too; and it is still, so motion goes straight to its end, where what fades in is there.
 */
export const cardPage = (nonce: string): string => `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; img-src blob: data:; font-src data:; style-src 'unsafe-inline'; form-action 'none'"><style>
html{overflow:hidden;background:transparent;font-family:var(--card-font);font-size:var(--card-font-size);line-height:1.5;color:var(--text-primary)}
html,body{height:auto!important;min-height:0!important}
body{margin:0;position:relative;transform:translate(0)!important;display:flow-root;overflow-wrap:break-word}
*,*::before,*::after{box-sizing:border-box;animation-duration:0s!important;animation-delay:0s!important;animation-iteration-count:1!important;transition:none!important}
img,svg{max-width:100%}img{height:auto}
table{border-collapse:collapse}th{text-align:start}
</style></head><body></body><script nonce="${nonce}">${SCRIPT}</script></html>`
