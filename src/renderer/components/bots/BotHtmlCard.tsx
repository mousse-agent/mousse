import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import DOMPurify, { type Config } from 'dompurify'
import type { BotHtmlCard as HtmlCard } from '../../../shared/bots/personal/cards'
import { cardWebPictures, cardWithPictures } from '../../../shared/bots/personal/cardHtml'
import { readBotWebPicture } from '../../stores/botsStore'
import { useNearViewport } from '../../lib/nearViewport'
import { usePictures } from '../../lib/remotePictures'
import { webPictureKey } from '../../lib/webPictures'
import { subscribeAppletAppearance } from '../applets/appearance'

/**
 * A card of the bot's own HTML (`show_card`, type `html`), drawn as a still picture is.
 *
 * - **It runs nothing and reaches nothing.** It is drawn in a frame of its own whose `sandbox` lets no script run and no
 *   form send, and whose policy loads nothing but pictures this window already holds. The bot's computer reads its
 *   pictures from the web, as a gallery's (`bots.chat.webPicture`), and only those written out in its source.
 * - **It holds only what is read.** `STILL` keeps text, tables, lists, pictures and drawings. Links, buttons, fields,
 *   other frames and anything that names an address leave only their words.
 * - **It stays in its place.** The frame clips it, and takes no click, key or wheel, so the chat keeps them all.
 */

/** What a card is made of. A name not here is left out, and its words stay. */
const STILL: Config = {
  ALLOWED_TAGS: [
    'style', 'div', 'span', 'p', 'br', 'wbr', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'section', 'article', 'header', 'footer', 'main', 'aside', 'figure', 'figcaption', 'blockquote', 'pre', 'center',
    'code', 'kbd', 'samp', 'var', 'b', 'strong', 'i', 'em', 'u', 's', 'del', 'ins', 'mark', 'small', 'sub', 'sup', 'q', 'cite', 'abbr', 'time', 'bdi', 'bdo', 'ruby', 'rt', 'rp',
    'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'table', 'caption', 'colgroup', 'col', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'img', 'progress', 'meter',
    'svg', 'g', 'defs', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'text', 'tspan', 'title', 'desc', 'lineargradient', 'radialgradient', 'stop', 'clippath'
  ],
  FORBID_ATTR: ['href', 'xlink:href', 'srcset', 'background'],
  // A picture this window holds (`blob:`), or one written into the source.
  ALLOWED_URI_REGEXP: /^(?:blob:|data:image\/)/i,
  FORCE_BODY: true,
  RETURN_DOM_FRAGMENT: true
}

/** The frame's page before the card is put in it. Its first rule is its policy: nothing loads but pictures held here. */
const PAGE = `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src blob: data:; style-src 'unsafe-inline'"><style>
html{overflow:hidden;background:transparent;font-family:var(--card-font);font-size:var(--card-font-size);line-height:1.5;color:var(--text-primary)}
body{margin:0;display:flow-root;overflow-wrap:break-word}
*,*::before,*::after{box-sizing:border-box}
img,svg{max-width:100%}img{height:auto}
table{border-collapse:collapse}th{text-align:start}
</style></head><body></body></html>`

export function BotHtmlCard({ card, botId, messageId }: { card: HtmlCard; botId?: string; messageId?: string }) {
  const [section, setSection] = useState<HTMLElement | null>(null)
  const scroller = useRef<HTMLDivElement>(null)
  const frame = useRef<HTMLIFrameElement>(null)
  /** The frame's document once it holds `PAGE`. */
  const [page, setPage] = useState<Document | null>(null)

  const readers = useMemo(() => new Map(botId && messageId
    ? cardWebPictures(card.html).map((src) => [webPictureKey({ kind: 'bot', id: botId }, messageId, src), () => readBotWebPicture(botId, messageId, src)] as const)
    : []), [card.html, botId, messageId])
  const urls = usePictures(readers, useNearViewport(section))

  // Written at once, before the chat is painted, so the message has its height from the start. A frame put elsewhere in
  // the page starts empty again, and is written again.
  const write = () => {
    const doc = frame.current?.contentDocument
    if (!doc || doc.querySelector('meta')) return
    doc.open()
    doc.write(PAGE)
    doc.close()
    setPage(doc)
  }
  useLayoutEffect(write, [])

  useEffect(() => page ? subscribeAppletAppearance((look) => {
    const root = page.documentElement
    // The same scheme as the chat's, or the frame gets a background of its own.
    root.style.colorScheme = look.colorScheme
    root.style.setProperty('--card-font', look.fontFamily)
    root.style.setProperty('--card-font-size', look.fontSize)
    for (const [name, value] of Object.entries(look.tokens)) if (value) root.style.setProperty(name, value)
  }) : undefined, [page])

  useLayoutEffect(() => {
    const view = frame.current
    if (!page || !view) return
    const source = cardWithPictures(card.html, (src) => urls.get(webPictureKey({ kind: 'bot', id: botId ?? '' }, messageId ?? '', src)))
    page.body.replaceChildren(DOMPurify.sanitize(source, STILL) as unknown as DocumentFragment)
    // As tall as what is in it, and as wide when that is wider than the chat, which then scrolls sideways around it.
    const fit = () => {
      view.style.width = '100%'
      const wide = page.documentElement.scrollWidth
      if (wide > view.clientWidth) view.style.width = `${wide}px`
      view.style.height = `${Math.ceil(page.body.getBoundingClientRect().height)}px`
    }
    fit()
    const watch = new ResizeObserver(fit)
    watch.observe(page.body)
    if (scroller.current) watch.observe(scroller.current)
    return () => watch.disconnect()
  }, [page, card.html, urls, botId, messageId])

  return <section ref={setSection} className="bot-card bot-html" aria-label={card.title ?? 'Card'}>
    {card.title && <p className="bot-card-title">{card.title}</p>}
    <div ref={scroller} className="bot-html-scroll">
      <iframe ref={frame} sandbox="allow-same-origin" title={card.title ?? 'Card'} tabIndex={-1} onLoad={write} />
    </div>
  </section>
}
