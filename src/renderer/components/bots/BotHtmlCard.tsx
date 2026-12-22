import { useEffect, useMemo, useRef, useState } from 'react'
import DOMPurify, { type Config } from 'dompurify'
import type { BotHtmlCard as HtmlCard } from '../../../shared/bots/personal/cards'
import { cardHtmlText, cardWebPictures, cardWithPictures } from '../../../shared/bots/personal/cardHtml'
import { readBotWebPicture } from '../../stores/botsStore'
import { useNearViewport } from '../../lib/nearViewport'
import { usePictures } from '../../lib/remotePictures'
import { webPictureKey } from '../../lib/webPictures'
import { subscribeAppletAppearance } from '../applets/appearance'
import { appletHeightKey, rememberAppletHeight, rememberedAppletHeight } from '../applets/appletHeights'
import { cardPage, cardPageSize, cardPicturePlace, type CardPageInput } from './botHtmlPage'

/**
 * A card of the bot's own HTML (`show_card`, type `html`), drawn as a still picture is.
 *
 * - **It runs nothing and reaches nothing.** It is drawn on a page of Mousse's own (`botHtmlPage.ts`) in a frame, and a
 *   process, apart from the window's. The page loads no address: the bot's computer reads the card's pictures from the
 *   web, as a gallery's (`bots.chat.webPicture`), only those written out in its source, and the window hands them over.
 * - **It holds only what is read.** `STILL` keeps text, tables, lists, pictures and drawings. Links, buttons, fields,
 *   other frames and anything that names an address leave only their words.
 * - **It stays in its place.** The frame clips it, and takes no click, key or wheel, so the chat keeps them all.
 * - **It can't hold up the chat.** One that has no size in time (`ANSWER_MS`) is taken out, and its words are shown, as
 *   they are while it has no height.
 */

/** What a card is made of. A name not here is left out, and its words stay. */
const STILL: Config = {
  ALLOWED_TAGS: [
    'style', 'div', 'span', 'p', 'br', 'wbr', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'section', 'article', 'header', 'footer', 'main', 'nav', 'aside', 'address', 'label', 'figure', 'figcaption', 'blockquote', 'pre', 'center',
    'code', 'kbd', 'samp', 'var', 'b', 'strong', 'i', 'em', 'u', 's', 'del', 'ins', 'mark', 'small', 'sub', 'sup', 'q', 'cite', 'abbr', 'time', 'bdi', 'bdo', 'ruby', 'rt', 'rp',
    'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'table', 'caption', 'colgroup', 'col', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'img', 'progress', 'meter',
    'svg', 'g', 'defs', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'text', 'tspan', 'title', 'desc', 'lineargradient', 'radialgradient', 'stop', 'clippath'
  ],
  FORBID_ATTR: ['href', 'xlink:href', 'srcset', 'background', 'loading'],
  // An address is a picture handed over (`blob:`) or one written into the source. Every other attribute's value is held
  // to this too, so what doesn't begin as an address does (`0 0 40 20`, `url(#fade)`) stays.
  ALLOWED_URI_REGEXP: /^(?:blob:|data:image\/|[^a-z]|[a-z+.-]+(?:[^a-z+.\-:]|$))/i,
  FORCE_BODY: true
}

const PAGE = cardPage(crypto.randomUUID())

/** A card's page says how large it is well within this, its process' start included. */
const ANSWER_MS = 10_000

/** The app's own font, which its stylesheet gives this window alone. */
let chatFont: Promise<string | undefined> | undefined
const loadChatFont = (): Promise<string | undefined> => (chatFont ??= import('../../assets/fonts/geist/Geist-Variable.woff2?inline').then((file) => file.default, () => undefined))

export function BotHtmlCard({ card, botId, messageId, place = 0 }: { card: HtmlCard; botId?: string; messageId?: string; place?: number }) {
  const [section, setSection] = useState<HTMLElement | null>(null)
  const scroller = useRef<HTMLDivElement>(null)
  const frame = useRef<HTMLIFrameElement>(null)
  const heightKey = appletHeightKey(null, botId ?? null, `${messageId ?? ''}#${place}`)
  /** How often the frame's page has loaded: a frame put elsewhere in the window loads its page again, empty. */
  const [loads, setLoads] = useState(0)
  /** Its page never said how large it is. */
  const [lost, setLost] = useState(false)
  /** It has no height as it is now: a picture still to come, or a layout with nothing to see. */
  const [blank, setBlank] = useState(false)

  const pictures = useMemo(() => cardWebPictures(card.html).map((src) => ({ src, key: webPictureKey({ kind: 'bot', id: botId ?? '' }, messageId ?? '', src) })), [card.html, botId, messageId])
  const readers = useMemo(() => new Map(botId && messageId ? pictures.map(({ src, key }) => [key, () => readBotWebPicture(botId, messageId, src)] as const) : []), [pictures, botId, messageId])
  const urls = usePictures(readers, useNearViewport(section))

  // Its size, whenever its page says one. A layout wider than the chat gets its width and scrolls sideways in its box;
  // it is asked for once, at the chat's own width, or one that follows its frame's width would grow with it; and again
  // when what is in it is new.
  useEffect(() => {
    if (lost) return
    const missing = setTimeout(() => setLost(true), ANSWER_MS)
    const hear = ({ source, data }: MessageEvent) => {
      const view = frame.current
      const size = view && source === view.contentWindow ? cardPageSize(data) : null
      if (!view || !size) return
      clearTimeout(missing)
      setBlank(!size.height)
      view.style.height = `${size.height}px`
      rememberAppletHeight(heightKey, size.height)
      const room = scroller.current?.clientWidth ?? 0
      if (size.fresh) view.style.minWidth = ''
      if (!view.style.minWidth && Math.abs(size.inner - room) <= 1 && size.width > size.inner) view.style.minWidth = `${size.width}px`
    }
    window.addEventListener('message', hear)
    return () => { clearTimeout(missing); window.removeEventListener('message', hear) }
  }, [lost, heightKey])

  // At another width of the chat, its own is asked for again.
  useEffect(() => {
    const box = scroller.current
    if (!box || typeof ResizeObserver === 'undefined') return
    let room = box.clientWidth
    const watch = new ResizeObserver(() => {
      if (box.clientWidth === room) return
      room = box.clientWidth
      if (frame.current) frame.current.style.minWidth = ''
    })
    watch.observe(box)
    return () => watch.disconnect()
  }, [lost])

  const say = (input: CardPageInput) => frame.current?.contentWindow?.postMessage(input, '*')
  useEffect(() => {
    if (!loads) return
    // The same scheme as the chat's, or the frame gets a background of its own.
    return subscribeAppletAppearance((now) => say({ look: { ...now.tokens, 'color-scheme': now.colorScheme, '--card-font': now.fontFamily, '--card-font-size': now.fontSize } }))
  }, [loads])

  useEffect(() => {
    if (!loads) return
    let gone = false
    void Promise.all([loadChatFont(), Promise.all(pictures.map(async ({ src, key }) => {
      const url = urls.get(key)
      const picture = url && await fetch(url).then((answer) => answer.blob(), () => undefined)
      return picture ? [{ src, picture }] : []
    }))]).then(([font, read]) => {
      if (gone) return
      const held = read.flat()
      const places = new Map(held.map(({ src }, index) => [src, cardPicturePlace(index)]))
      say({ font, html: DOMPurify.sanitize(cardWithPictures(card.html, (src) => places.get(src)), STILL), pictures: held.map(({ picture }) => picture) })
    })
    return () => { gone = true }
  }, [loads, card.html, pictures, urls])

  return <section ref={setSection} className="bot-card bot-html" aria-label={card.title ?? 'Card'}>
    {card.title && <p className="bot-card-title">{card.title}</p>}
    {(lost || blank) && <p className="bot-html-words">{cardHtmlText(card.html) || 'A drawing'}</p>}
    {!lost && <div ref={scroller} className="bot-html-scroll">
      <iframe ref={frame} sandbox="allow-scripts" srcDoc={PAGE} title={card.title ?? 'Card'} tabIndex={-1} style={{ height: rememberedAppletHeight(heightKey) ?? 0 }} onLoad={() => setLoads((count) => count + 1)} />
    </div>}
  </section>
}
