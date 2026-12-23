import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'
import { BotFileMenu } from './botFileMenu'
import { ChevronLeft, ChevronRight, Download, FolderOpen, Image as ImageIcon } from '../../lib/icons'
import { asPictureInfo, pictureBox, type PictureInfo } from '../../../shared/pictureInfo'
import type { BotChatMessage } from '../../../shared/bots/personal/chat'
import { useNearViewport } from '../../lib/nearViewport'
import { useImageGallery } from '../../chat/components/agent-elements/image-gallery'
import type { LightboxImage } from '../../chat/components/agent-elements/image-lightbox'
import { botFileImageUrl, useFileImage } from './BotImages'
import { fileActions, useBotFiles } from './BotFiles'
import type { ReplyImage } from './botReplyImages'
import { pictureFailureLine, webPictureFailureLine } from '../../lib/pictureLoad'
import { useWebPicture, webPictureLink, webPictureUrl } from '../../lib/webPictures'
import { readBotWebPicture } from '../../stores/botsStore'
import { WebPictureNotShown } from '../../chat/components/agent-elements/picture-not-shown'
import { UNKNOWN_COMPUTER_NAME } from '../../lib/computers'
import { botWebOriginalUrl, pictureRequestWidth, remoteBotOriginalUrl, remoteBotPictureUrl, retryRemotePicture, useRemoteBotPicture, useRemoteCopyFailure } from './remoteBotPictures'
import { useHeldShape, type PictureShape } from './heldShape'
import { PictureRetry } from './PictureRetry'

/**
 * A bot's pictures as a messenger shows them: above the reply's words, one at a good size, several side by side in a
 * carousel that scrolls with snap (arrows on hover, Left and Right once it has the focus, "2/4" while they don't all
 * fit). A click opens the app's preview, which steps through the reply's pictures and offers Save and Show in folder;
 * a right-click (or the menu key) offers Open, Save as…, Show in folder and Copy image.
 */

/** The picture's address once it can show: a file's once read, a `data:` image's own. */
const urlOf = (image: ReplyImage, read?: string) => image.url ?? read
/**
 * The picture's address once read: a file's here, one of a bot of another computer (`botId`) from there, as the bytes
 * its message names (`hash`) show, or one on the web from the computer that keeps it.
 */
const readUrl = (image: ReplyImage, botId?: string, hash?: string): string | undefined =>
  image.url ?? (image.path ? botFileImageUrl(image.path)
    : image.remote && botId ? remoteBotPictureUrl(botId, image.remote, hash)
      : image.web && botId ? webPictureUrl({ kind: 'bot', id: botId }, image.web.messageId, image.web.src) : undefined)
/**
 * A picture of a bot of another computer, or on the web, as the preview opens it: the drawing the chat shows at once,
 * the picture as its file is once read from there (`original`), in a box of the picture's own size when it is known.
 */
const originalOf = (image: ReplyImage, botId: string | undefined, info?: PictureInfo): Partial<LightboxImage> =>
  image.web && botId ? { original: () => botWebOriginalUrl(botId, image.web!.messageId, image.web!.src) }
  : image.remote && botId ? { original: () => remoteBotOriginalUrl(botId, image.remote!, info?.hash), ...(info ? { size: { width: info.width, height: info.height } } : {}) } : {}
/** The reply's pictures that can show now, for the preview's Previous and Next. */
const lightboxSet = (images: readonly ReplyImage[], botId?: string, infoOf?: (image: ReplyImage) => PictureInfo | undefined): LightboxImage[] => images.flatMap((image) => {
  const info = infoOf?.(image)
  const url = readUrl(image, botId, info?.hash)
  return url ? [{ id: image.key, url, filename: image.name, ...(image.path ? { path: image.path } : {}), ...originalOf(image, botId, info) }] : []
})

/** Save and Show in folder beside the preview's Close, for a picture that is a file of this computer. */
export function BotPictureActions({ image }: { image: LightboxImage }) {
  const host = useBotFiles()
  if (!image.path) return null
  const path = image.path
  const look = 'inline-flex h-9 items-center gap-1.5 rounded-full bg-white/10 px-3 text-xs font-medium text-white/85 transition-colors hover:bg-white/20 hover:text-white focus-visible:bg-white/25 outline-none'
  return <>
    <button type="button" className={look} aria-label="Save" title="Save a copy" onClick={() => fileActions.saveAs(path, host?.failed)}><Download size={14} aria-hidden />Save</button>
    <button type="button" className={look} aria-label="Show in folder" title="Show in folder" onClick={() => fileActions.showInFolder(path, host?.failed)}><FolderOpen size={14} aria-hidden />Show in folder</button>
  </>
}

/** Where the menu opens, and for which picture. */
/** `open`: opens the picture in the preview as a click on it does (the menu's Open). */
type MenuAt = { image: ReplyImage; url?: string; x: number; y: number; open(): void }

/** The right-click menu on a picture: the chat's one file menu (`BotFileMenu`), at the pointer. */
function PictureMenu({ at, onOpen, onClose }: { at: MenuAt; onOpen(): void; onClose(): void }) {
  const image = at.image
  return <BotFileMenu at={at} target={{ kind: 'image', name: image.name, ...(image.path ? { path: image.path } : {}), ...(image.url || !image.remote ? {} : { remote: image.remote }), ...(at.url ? { imageUrl: at.url } : {}), onOpen }} onClose={onClose} />
}

/** The most a picture alone takes; in a carousel, its height and the width it may take. */
const SINGLE_BOUNDS = { maxWidth: 420, maxHeight: 420 }
const CAROUSEL_HEIGHT = 220
const CAROUSEL_WIDTH = { min: 120, max: 340 }

/**
 * The box a picture takes before and after it is drawn, from what its message says it is (`PictureInfo`): its own
 * shape, so nothing moves when the bytes come. Without one (an older computer, or not read yet) the box is a fixed
 * size the picture is fitted into (`is-unsized`), and still nothing moves.
 */
/** How wide the box is, in CSS pixels: its picture is drawn that wide. */
function boxWidth(info: PictureShape | undefined, single: boolean): number {
  const width = pictureBoxStyle(info, single)?.width
  return typeof width === 'number' ? width : single ? SINGLE_BOUNDS.maxWidth : CAROUSEL_WIDTH.max
}

export function pictureBoxStyle(info: PictureShape | undefined, single: boolean): CSSProperties | undefined {
  if (!info) return undefined
  if (!single) return { width: Math.max(CAROUSEL_WIDTH.min, Math.min(CAROUSEL_WIDTH.max, Math.round((CAROUSEL_HEIGHT * info.width) / info.height))) }
  const box = pictureBox(info, SINGLE_BOUNDS)
  return { width: box.width, aspectRatio: `${box.width} / ${box.height}` }
}

/**
 * One picture: a click opens the preview, a right-click or the menu key its menu. It is read once it is near the
 * chat's view; until then, and while it is read, its box waits empty at the picture's size. One that can't be read
 * never shows (the reply keeps its chip). Its name is its alt text and label, never a tooltip, which would cover what is
 * above it.
 */
function Picture({ image, images, single, infoOf, onMenu }: { image: ReplyImage; images: readonly ReplyImage[]; single: boolean; infoOf(image: ReplyImage): PictureInfo | undefined; onMenu(at: MenuAt): void }) {
  const info = infoOf(image)
  const [box, setBox] = useState<HTMLElement | null>(null)
  // The reply's pictures as one: a picture a carousel scrolls out of sight sideways is read with the ones in it.
  const near = useNearViewport(box?.closest<HTMLElement>('.bot-reply-media') ?? box)
  // A copy of a file of a bot of another computer is read again by its message's bytes where it is copied, not here.
  const file = useFileImage(image.path, near, image.place ? undefined : info?.hash)
  // A file a bot of another computer sent whose copy here could not be read: why, with Retry.
  const host = useBotFiles()
  const copyFailed = useRemoteCopyFailure(host?.botId, !image.path ? image.place : undefined)
  const why = copyFailed ? pictureFailureLine(copyFailed, host?.computer ?? UNKNOWN_COMPUTER_NAME) : undefined
  const retry = copyFailed && host && image.place ? () => retryRemotePicture(host.botId, image.place!) : undefined
  return <PictureButton image={image} images={images} single={single} info={info} infoOf={infoOf} boxRef={setBox} onMenu={onMenu} url={urlOf(image, file?.url)} hidden={!urlOf(image, file?.url) && !!file?.failed} why={why} onRetry={retry} />
}

/**
 * A picture a bot of another computer names in its words, read from there once it is near the chat's view: its box
 * waits empty while it is read, and one that can't be shown says why in the same box.
 */
function RemotePicture({ image, remote, images, single, infoOf, onMenu }: { image: ReplyImage; remote: string; images: readonly ReplyImage[]; single: boolean; infoOf(image: ReplyImage): PictureInfo | undefined; onMenu(at: MenuAt): void }) {
  const info = infoOf(image)
  // The box keeps its shape while it shows (`useHeldShape`), and so does the width it is read at.
  const shape = useHeldShape(image.key, info)
  const host = useBotFiles()
  const [box, setBox] = useState<HTMLElement | null>(null)
  // The reply's pictures as one: a picture a carousel scrolls out of sight sideways is read with the ones in it.
  const near = useNearViewport(box?.closest<HTMLElement>('.bot-reply-media') ?? box)
  // Drawn as wide as its box by the bot's computer: a few pages, not the whole file.
  // By the bytes its message names: the same place written again since shows as it is now.
  const state = useRemoteBotPicture(host?.botId ?? '', remote, near, boxWidth(shape, single), info?.hash)
  const why = state.step === 'failed' ? pictureFailureLine(state.reason, host?.computer ?? UNKNOWN_COMPUTER_NAME) : undefined
  return <PictureButton image={image} images={images} single={single} info={info} infoOf={infoOf} boxRef={setBox} onMenu={onMenu} url={state.step === 'ready' ? state.url : undefined} why={why} />
}

/**
 * A picture on the web that a gallery card shows: fetched and kept by the bot's computer, never by this window. Its box
 * waits empty until it is near the chat's view and read; one that can't be shown says why beside its link, in the same
 * box.
 */
function WebPicture({ image, web, images, single, onMenu }: { image: ReplyImage; web: { messageId: string; src: string }; images: readonly ReplyImage[]; single: boolean; onMenu(at: MenuAt): void }) {
  const host = useBotFiles()
  const botId = host?.botId ?? ''
  const [box, setBox] = useState<HTMLElement | null>(null)
  // The card's pictures as one: a picture a carousel scrolls out of sight sideways is read with the ones in it.
  const near = useNearViewport(box?.closest<HTMLElement>('.bot-reply-media') ?? box)
  const drawn = pictureRequestWidth(boxWidth(undefined, single))
  const state = useWebPicture({ kind: 'bot', id: botId }, web.messageId, web.src, () => readBotWebPicture(botId, web.messageId, web.src, drawn), near)
  const link = webPictureLink(web.src)
  if (state.step === 'failed') return <span ref={setBox} className={`bot-picture is-failed is-linked is-unsized${single ? ' is-single' : ''}`}>
    {link ? <WebPictureNotShown label={image.name} href={link} why={webPictureFailureLine(state.reason, host?.computer ?? UNKNOWN_COMPUTER_NAME)} /> : image.name}
  </span>
  return <PictureButton image={image} images={images} single={single} boxRef={setBox} onMenu={onMenu} url={state.step === 'ready' ? state.url : undefined} />
}

function PictureButton({ image, images, single, info, infoOf, boxRef, onMenu, url, hidden = false, why, onRetry }: { image: ReplyImage; images: readonly ReplyImage[]; single: boolean; info?: PictureInfo; infoOf?: (image: ReplyImage) => PictureInfo | undefined; boxRef?: (element: HTMLElement | null) => void; onMenu(at: MenuAt): void; url?: string; hidden?: boolean; why?: string; onRetry?: () => void }) {
  const gallery = useImageGallery()
  const botId = useBotFiles()?.botId
  // Its shape when it first drew, kept through a description that comes later; its colour as described now.
  const shape = useHeldShape(image.key, info)
  const open = () => {
    if (!url || !gallery) return
    const set = lightboxSet(images, botId, infoOf)
    gallery.open({ id: image.key, url, filename: image.name, ...(image.path ? { path: image.path } : {}), ...originalOf(image, botId, info) }, set.length ? set : undefined)
  }
  // The menu's Open opens the picture as it is when chosen, though it changed since the menu opened.
  const openNow = useRef(open)
  openNow.current = open
  const openFromMenu = useCallback(() => openNow.current(), [])
  const menu = (event: MouseEvent<HTMLElement>) => { event.preventDefault(); onMenu({ image, url, x: event.clientX, y: event.clientY, open: openFromMenu }) }
  const keys = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return
    event.preventDefault()
    const box = event.currentTarget.getBoundingClientRect()
    onMenu({ image, url, x: box.left + 12, y: box.top + 12, open: openFromMenu })
  }
  if (hidden) return null
  const box = pictureBoxStyle(shape, single)
  const sized = `${single ? ' is-single' : ''}${box ? ' is-sized' : ' is-unsized'}`
  // Until it is drawn, the box has the picture's colour.
  const style = !url && info?.color ? { ...box, backgroundColor: info.color } : box
  // Can't be shown: why, in the picture's own box, and Retry when reading it again may help.
  if (why) return <span ref={boxRef} className={`bot-picture is-failed${sized}`} style={box} role={onRetry ? 'group' : 'img'} aria-label={`${image.name} (can't be shown: ${why})`}>
    <ImageIcon size={16} aria-hidden /><span>{image.name}</span><span className="bot-picture-why">{why}</span>
    {onRetry && <PictureRetry name={image.name} onRetry={onRetry} />}
  </span>
  const className = `bot-picture${sized}${url ? '' : ' is-empty'}`
  return <button ref={boxRef} type="button" className={className} style={style} aria-label={url ? `Open picture: ${image.name}` : `${image.name} (loading)`} aria-busy={url ? undefined : true} disabled={!url}
    onClick={open} onContextMenu={menu} onKeyDown={keys}>
    {url && <img src={url} alt={image.name} loading="lazy" decoding="async" draggable={false} />}
  </button>
}

/** Several pictures side by side: snap scrolling, arrows on hover, Left and Right once focused, a count while they overflow. */
/** `menuOpen`: a picture's menu is open, and the arrows step aside for it. */
function Carousel({ images, menuOpen = false, children }: { images: readonly ReplyImage[]; menuOpen?: boolean; children: ReactNode }) {
  const track = useRef<HTMLDivElement>(null)
  const [index, setIndex] = useState(0)
  const [overflows, setOverflows] = useState(false)
  // Which edges have more pictures past them: those fade out, rather than cut a picture hard.
  const [more, setMore] = useState({ before: false, after: false })
  const edges = useCallback(() => {
    const element = track.current
    if (!element) return
    const before = element.scrollLeft > 2
    const after = element.scrollLeft + element.clientWidth < element.scrollWidth - 2
    setMore((was) => (was.before === before && was.after === after ? was : { before, after }))
  }, [])
  const measure = useCallback(() => {
    const element = track.current
    if (element) setOverflows(element.scrollWidth > element.clientWidth + 1)
    edges()
  }, [edges])
  useLayoutEffect(() => {
    measure()
    const element = track.current
    if (!element || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [measure, images.length])
  const slides = () => [...(track.current?.children ?? [])] as HTMLElement[]
  const go = (next: number) => {
    const target = Math.max(0, Math.min(images.length - 1, next))
    const slide = slides()[target]
    const element = track.current
    if (slide && element) {
      if (typeof element.scrollTo === 'function') element.scrollTo({ left: slide.offsetLeft, behavior: 'smooth' })
      else element.scrollLeft = slide.offsetLeft
    }
    setIndex(target)
  }
  // Which picture is at the start, as the owner scrolls.
  const scrolled = () => {
    const element = track.current
    if (!element) return
    const all = slides()
    let nearest = 0
    all.forEach((slide, at) => { if (Math.abs(slide.offsetLeft - element.scrollLeft) < Math.abs(all[nearest]!.offsetLeft - element.scrollLeft)) nearest = at })
    // The last pictures can't reach the start: scrolled to the end, the count is at the last.
    if (all.length && element.scrollLeft + element.clientWidth >= element.scrollWidth - 2) nearest = all.length - 1
    setIndex(nearest)
    edges()
  }
  const keys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return
    event.preventDefault()
    go(index + (event.key === 'ArrowRight' ? 1 : -1))
  }
  const fades = `${overflows && more.before ? ' fades-before' : ''}${overflows && more.after ? ' fades-after' : ''}`
  return <div className={`bot-carousel${overflows ? ' is-overflowing' : ''}${menuOpen ? ' is-menu-open' : ''}`} role="group" aria-roledescription="carousel" aria-label={`${images.length} pictures`} tabIndex={0} onKeyDown={keys}>
    <div className={`bot-carousel-strip${fades}`}>
      <div className="bot-carousel-track" ref={track} onScroll={scrolled}>{children}</div>
      {/* An arrow only where there is more to see. */}
      {overflows && (index > 0 || more.before) && <button type="button" className="bot-carousel-arrow is-previous" aria-label="Previous picture" tabIndex={-1} onClick={() => go(index - 1)}><ChevronLeft size={16} aria-hidden /></button>}
      {overflows && more.after && index < images.length - 1 && <button type="button" className="bot-carousel-arrow is-next" aria-label="Next picture" tabIndex={-1} onClick={() => go(index + 1)}><ChevronRight size={16} aria-hidden /></button>}
    </div>
    {/* Under the strip, never on a picture. */}
    {overflows && <span className="bot-carousel-count" aria-live="polite">{index + 1}/{images.length}</span>}
  </div>
}

/**
 * A reply's pictures, above its words: one alone, or several in a carousel. `onMenuOpen`: a picture's menu opened or
 * closed, so what sits beside the bubble steps aside for it.
 */
export function BotReplyMedia({ images, pictures, onMenuOpen }: { images: readonly ReplyImage[]; pictures?: BotChatMessage['pictures']; onMenuOpen?: (open: boolean) => void }) {
  const [menu, setMenu] = useState<MenuAt | null>(null)
  const closeMenu = useCallback(() => setMenu(null), [])
  const menuOpen = menu !== null
  useEffect(() => { onMenuOpen?.(menuOpen) }, [menuOpen, onMenuOpen])
  if (!images.length) return null
  // What the message says each picture is, by the file's path here or its place on the bot's computer.
  const infoOf = (image: ReplyImage) => asPictureInfo(pictures?.[image.remote ?? image.place ?? image.path ?? ''])
  const shown = images.map((image) => image.remote
    ? <RemotePicture key={image.key} image={image} remote={image.remote} images={images} single={images.length === 1} infoOf={infoOf} onMenu={setMenu} />
    : image.web ? <WebPicture key={image.key} image={image} web={image.web} images={images} single={images.length === 1} onMenu={setMenu} />
    : <Picture key={image.key} image={image} images={images} single={images.length === 1} infoOf={infoOf} onMenu={setMenu} />)
  return <div className="bot-reply-media">
    {images.length === 1 ? shown : <Carousel images={images} menuOpen={menuOpen}>{shown}</Carousel>}
    {menu && <PictureMenu at={menu} onOpen={menu.open} onClose={closeMenu} />}
  </div>
}
