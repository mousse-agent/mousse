import { createContext, useContext, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { Image as ImageIcon } from '../../lib/icons'
import type { BotChatMessage } from '../../../shared/bots/personal/chat'
import { useImageGallery } from '../../chat/components/agent-elements/image-gallery'
import { ImageLightbox, type LightboxImage } from '../../chat/components/agent-elements/image-lightbox'
import { useLinkClick } from '../../hooks/useLinkClick'
import { botImageSource, fileNameOf, isImageAttachment } from './imageSources'
import { askFileImageVersion, fileImages, listeners, loadFileImage, type FileImage } from './fileImageCache'
import { useBotFiles } from './botFilesHost'
import { botWebOriginalUrl, pictureRequestWidth, remoteBotOriginalUrl, remoteBotPictureId, remoteBotPictureRef, retryRemotePicture, useRemoteBotPicture, useRemoteCopyFailure } from './remoteBotPictures'
import { PictureRetry } from './PictureRetry'
import { pictureFailureLine, webPictureFailureLine } from '../../lib/pictureLoad'
import { useWebPicture, webPictureLink } from '../../lib/webPictures'
import { readBotWebPicture } from '../../stores/botsStore'
import { webImageAddress } from '../../../shared/replyImages'
import { UNKNOWN_COMPUTER_NAME } from '../../lib/computers'
import { PictureNotShown, WebPictureNotShown } from '../../chat/components/agent-elements/picture-not-shown'
import { asPictureInfo, type PictureInfo } from '../../../shared/pictureInfo'
import { LIKELY_IN_LINE, pictureFrame, type PictureFrame } from '../../lib/pictureFrame'
import { localImagePath } from '../../../shared/replyImages'
import { useNearViewport } from '../../lib/nearViewport'
import { useHeldShape, type PictureShape } from './heldShape'

export { botFileImageUrl, resetBotFileImages } from './fileImageCache'

/**
 * The message a bot's words belong to, for the pictures from the web they show: `{ messageId }` for a posted message of
 * the bot (its computer hands over what that message shows), `pending` for a reply still being written (its pictures
 * wait for the posted message), null elsewhere (the owner's words: a web picture there stays a link).
 */
export type BotWebPictureSource = { messageId: string } | 'pending' | null
export const BotWebPictureContext = createContext<BotWebPictureSource>(null)

/**
 * What the message whose words are drawn says its pictures are (`BotChatMessage.pictures`): each by its file's path
 * here, its place on a bot's computer, or its web address. A picture's box takes its size from it before the bytes come.
 */
export const BotPicturesContext = createContext<BotChatMessage['pictures']>(undefined)

/** The most a picture in a message's words takes: with a few lines of words around it, less than what folds a message (BotMessageFold.tsx). */
const INLINE_BOUNDS = { maxWidth: 320, maxHeight: 260 }

/**
 * An inline picture's box from what its message says it is, with the picture's colour until it is drawn (`--picture`);
 * without a shape, the fixed box (`is-inline`).
 */
function inlineBox(shape?: PictureShape, info?: PictureInfo): PictureFrame {
  const frame = pictureFrame('is-inline', shape, INLINE_BOUNDS)
  return info?.color && frame.style ? { ...frame, style: { ...frame.style, '--picture': info.color } as CSSProperties } : frame
}

/** How the chat's preview names a picture from the web of a bot's message. */
export const botWebPictureId = (messageId: string, src: string): string => `web:${messageId}:${webImageAddress(src) ?? src}`

/**
 * Pictures in a bot's chat, as a messaging app shows them: a rounded thumbnail in a fixed box (so nothing moves
 * when it loads), the name or alt text on hover, and a click opens the chat's preview with Previous and Next.
 */

/**
 * An image file's picture, kept for the window and read again when the file changed (the Files pane shows it too).
 * `near`: it is in or close to the chat's view (`useNearViewport`); one that is not is read once it is. `version`: the
 * content hash the message showing it gives (`PictureInfo.hash`); a new one reads the file again (`loadFileImage`). It
 * counts from the moment the picture is shown, so the first read of the file (whoever asks for it) reads for it.
 */
export function useFileImage(path: string | undefined, near = true, version?: string): FileImage | undefined {
  const [image, setImage] = useState(() => (path ? fileImages.get(path) : undefined))
  useEffect(() => {
    if (!path) return
    const update = () => setImage(fileImages.get(path))
    listeners.add(update)
    update()
    if (near) void loadFileImage(path, version)
    else if (version) askFileImageVersion(path, version)
    return () => { listeners.delete(update) }
  }, [path, near, version])
  return image
}

/**
 * The image files among `paths` that could not be read as a picture (gone, unreadable, or not a picture after all),
 * once each has been tried. A path still being read is not among them.
 */
export function useFailedFileImages(paths: readonly string[]): ReadonlySet<string> {
  // The paths by value: a new array with the same paths reads nothing again.
  const key = paths.join('\n')
  const current = useRef(paths)
  current.current = paths
  const failedNow = () => new Set(current.current.filter((path) => fileImages.get(path)?.failed))
  const [failed, setFailed] = useState<ReadonlySet<string>>(failedNow)
  useEffect(() => {
    const update = () => setFailed((was) => {
      const next = new Set(current.current.filter((path) => fileImages.get(path)?.failed))
      return next.size === was.size && [...next].every((path) => was.has(path)) ? was : next
    })
    listeners.add(update)
    update()
    for (const path of current.current) void loadFileImage(path)
    return () => { listeners.delete(update) }
  }, [key])
  return failed
}


/**
 * One thumbnail. `url` is the picture (a file's once read, or a `data:` image); without one the box shows empty
 * (still reading, or a file not sent yet) or, when the file can't be read, its name.
 */
function Thumb({ id, url, name, failed, className, broken: whenBroken, style, boxRef, why, onRetry, original, size, onShown }: { id: string; url?: string; name?: string; failed?: boolean; className?: string; broken?: ReactNode; style?: CSSProperties; boxRef?: (element: HTMLElement | null) => void; why?: string; onRetry?: () => void; original?: LightboxImage['original']; size?: PictureInfo; onShown?(shape: PictureShape): void }) {
  const gallery = useImageGallery()
  const [open, setOpen] = useState(false)
  // Broken is that picture only: a file read again gives a new one.
  const [brokenUrl, setBrokenUrl] = useState<string>()
  const broken = !!url && brokenUrl === url
  const label = name?.trim() || undefined
  const classes = `bot-image${className ? ` ${className}` : ''}`
  // Bytes that turned out not to draw (a picture from the web cut short, say): its own way of saying so, when it has one.
  if (broken && whenBroken) return <>{whenBroken}</>
  if (!url || broken) {
    const shut = failed || broken || !!why
    return <span ref={boxRef} className={`${classes} is-empty${shut ? ' is-failed' : ''}`} style={style} title={label} role={shut && onRetry ? 'group' : 'img'} aria-busy={shut ? undefined : true} aria-label={shut ? `${label ?? 'Image'} (can't be shown${why ? `: ${why}` : ''})` : `${label ?? 'Image'} (loading)`}>
      {shut && <><ImageIcon size={16} aria-hidden /><span>{label ?? 'Image'}</span>{why && <span className="bot-picture-why">{why}</span>}{onRetry && <PictureRetry name={label ?? 'Image'} onRetry={onRetry} />}</>}
    </span>
  }
  const image: LightboxImage = { id, url, filename: label, ...(original ? { original } : {}), ...(size ? { size: { width: size.width, height: size.height } } : {}) }
  return <>
    <button ref={boxRef} type="button" className={classes} style={style} title={label} aria-label={label ? `Open image: ${label}` : 'Open image'} onClick={() => (gallery ? gallery.open(image) : setOpen(true))}>
      <img src={url} alt={label ?? ''} loading="lazy" decoding="async" draggable={false} onError={() => setBrokenUrl(url)}
        onLoad={onShown && (({ currentTarget }) => onShown({ width: currentTarget.naturalWidth, height: currentTarget.naturalHeight }))} />
    </button>
    {!gallery && <ImageLightbox open={open} onClose={() => setOpen(false)} images={[image]} />}
  </>
}

/**
 * An image file's thumbnail, read once it is near the chat's view. `copy`: the copy here of a file of a bot of another
 * computer, which is read again by its message's bytes where it is copied (`remoteBotFiles.ts`), not here.
 */
function FileThumb({ path, name, inline = false, info, copy = false }: { path: string; name: string; inline?: boolean; info?: PictureInfo; copy?: boolean }) {
  const [box, setBox] = useState<HTMLElement | null>(null)
  const near = useNearViewport(box)
  const image = useFileImage(path || undefined, near, copy ? undefined : info?.hash)
  const shape = useHeldShape(path, info)
  return <Thumb id={path} url={image?.url} name={name} failed={image?.failed} boxRef={setBox} {...(inline ? inlineBox(shape, info) : {})} />
}

/**
 * A picture sent to or by a bot of another computer, until its copy here is read: its box waits, and one whose copy
 * could not be read says why, with Retry.
 */
function RemoteCopyThumb({ remote, name }: { remote: string; name: string }) {
  const host = useBotFiles()
  const failure = useRemoteCopyFailure(host?.botId, remote)
  const why = failure ? pictureFailureLine(failure, host?.computer ?? UNKNOWN_COMPUTER_NAME) : undefined
  return <Thumb id={`remote-file:${remote}`} name={name} why={why} {...(why && host ? { onRetry: () => retryRemotePicture(host.botId, remote) } : {})} />
}

/**
 * A picture in the files folder of a bot of another computer, inline, read from there once it is near the chat's view;
 * one that can't be says why in its box.
 */
function RemoteThumb({ botId, remote, name, computer, info }: { botId: string; remote: string; name: string; computer: string; info?: PictureInfo }) {
  const [box, setBox] = useState<HTMLElement | null>(null)
  const near = useNearViewport(box)
  // Its shape when it first drew, kept while it shows (`useHeldShape`), and the width it is read at with it.
  const frame = inlineBox(useHeldShape(`remote:${remote}`, info), info)
  // Drawn as wide as its box by the bot's computer; the preview reads the picture as its file is.
  // By the bytes its message names: the same place written again since shows as it is now.
  const state = useRemoteBotPicture(botId, remote, near, typeof frame.style?.width === 'number' ? frame.style.width : INLINE_BOUNDS.maxWidth, info?.hash)
  const why = state.step === 'failed' ? pictureFailureLine(state.reason, computer) : undefined
  return <Thumb id={remoteBotPictureId(remote, info?.hash)} url={state.step === 'ready' ? state.url : undefined} name={name} {...frame} boxRef={setBox} why={why}
    original={() => remoteBotOriginalUrl(botId, remote, info?.hash)} size={info} />
}

/**
 * A picture from the web a bot's message shows, inline: fetched and kept by the bot's computer (this one, or the one the
 * bot lives on), never by this window. Loading is the empty box, shown is the picture, and one that can't be read says
 * why beside its link, which opens in the browser.
 */
function WebThumb({ botId, messageId, src, name, computer, info }: { botId: string; messageId: string; src: string; name?: string; computer: string; info?: PictureInfo }) {
  const [box, setBox] = useState<HTMLElement | null>(null)
  const near = useNearViewport(box)
  const held = useHeldShape(botWebPictureId(messageId, src), info)
  // A likely badge waits in its line, and takes the size it turns out to have.
  const [shown, setShown] = useState<PictureShape>()
  const inLine = !held && LIKELY_IN_LINE.test(src)
  const frame = inLine && !shown ? { className: 'is-inline is-in-line' } : inlineBox(held ?? (inLine ? shown : undefined), info)
  // Drawn as wide as its box by the computer that keeps it; the preview reads the picture as it is.
  const drawn = pictureRequestWidth(typeof frame.style?.width === 'number' ? frame.style.width : INLINE_BOUNDS.maxWidth)
  const state = useWebPicture({ kind: 'bot', id: botId }, messageId, src, () => readBotWebPicture(botId, messageId, src, drawn), near)
  const link = webPictureLink(src)
  // One that can't be shown says why beside its link, in the same box it had while it was read, so nothing moves.
  const framed = (why: string) => <span ref={setBox} className={`bot-image ${frame.className} is-empty is-failed is-linked`} style={frame.style}>
    <WebPictureNotShown label={name} href={link!} why={why} />
  </span>
  if (state.step === 'failed' && link) return framed(webPictureFailureLine(state.reason, computer))
  const broken = link ? framed(webPictureFailureLine('not_picture', computer)) : undefined
  return <Thumb id={botWebPictureId(messageId, src)} url={state.step === 'ready' ? state.url : undefined} name={name} failed={state.step === 'failed'} {...frame} broken={broken} boxRef={setBox} onShown={inLine ? setShown : undefined}
    original={() => botWebOriginalUrl(botId, messageId, src)} size={info} />
}

type BotFiles = NonNullable<BotChatMessage['attachments']>

/**
 * A message's attached images as thumbnails: one large, several in a small grid. A file still on its way has no
 * copy yet: its box waits empty, the size the picture will take.
 */
export function BotImageFiles({ files, pictures }: { files: BotFiles; pictures?: BotChatMessage['pictures'] }) {
  const images = files.filter(isImageAttachment)
  if (!images.length) return null
  return <div className="bot-images" data-count={Math.min(images.length, 4)}>
    {images.map((file, index) => (!file.path && file.previewUrl
      ? <Thumb key={`${index}:${file.name}`} id={file.previewUrl} url={file.previewUrl} name={file.name} />
      : !file.path && file.remote
      ? <RemoteCopyThumb key={`${index}:${file.name}`} remote={file.remote} name={file.name} />
      : <FileThumb key={`${index}:${file.path || file.name}`} path={file.path} name={file.name} info={asPictureInfo(pictures?.[file.remote ?? file.path])} copy={!!file.remote} />))}
  </div>
}

/**
 * An image in a message's text. A `data:` image (PNG, JPEG, GIF, WebP) or an image file of this computer shows as a
 * thumbnail; a picture from the web in a bot's message shows the same way, fetched by the bot's computer (`WebThumb`);
 * one in the owner's words, and an `http:` one, show as a link; anything else is left out. A
 * bot of another computer names files there, never here: one in its files folder, or one its posted message shows, is
 * read from there; any other shows its name and that it is not in the bot's folder.
 */
export function BotMarkdownImage({ src, alt }: { src?: string; alt?: string }) {
  const host = useBotFiles()
  const follow = useLinkClick()
  const web = useContext(BotWebPictureContext)
  const pictures = useContext(BotPicturesContext)
  const source = botImageSource(src)
  const infoOf = (key: string | undefined) => (key ? asPictureInfo(pictures?.[key]) : undefined)
  if (source.kind === 'data') return <Thumb id={source.url} url={source.url} name={alt} {...inlineBox()} />
  if (source.kind === 'web' && host && web) {
    if (web === 'pending') return <Thumb id={`pending:${source.url}`} name={alt} {...inlineBox()} />
    return <WebThumb botId={host.botId} messageId={web.messageId} src={source.url} name={alt} computer={host.computer ?? UNKNOWN_COMPUTER_NAME} info={infoOf(webImageAddress(source.url) ?? undefined)} />
  }
  if (source.kind === 'file' && host?.remote) {
    const name = alt?.trim() || fileNameOf(source.path)
    // A posted message of the bot names its pictures anywhere on its computer; other words only those in its folder.
    const ref = remoteBotPictureRef(host.botId, source.path, web && web !== 'pending' ? web.messageId : undefined)
    if (!ref) return <PictureNotShown label={name} title={source.path} why={pictureFailureLine('outside', host.computer ?? UNKNOWN_COMPUTER_NAME)} />
    return <RemoteThumb botId={host.botId} remote={ref} name={name} computer={host.computer ?? UNKNOWN_COMPUTER_NAME} info={infoOf(ref)} />
  }
  if (source.kind === 'file') return <FileThumb path={source.path} name={alt?.trim() || fileNameOf(source.path)} inline info={infoOf(localImagePath(source.path) ?? source.path)} />
  if (source.kind === 'link' || source.kind === 'web') {
    const label = alt?.trim() || new URL(source.url).hostname
    return <a className="bot-image-link" href={source.url} title={source.url} onClick={(event) => follow(source.url, event)}>
      <ImageIcon size={13} aria-hidden /><span>{label}</span>
    </a>
  }
  return <span className="bot-image-link is-blocked" title="This image can't be shown"><ImageIcon size={13} aria-hidden /><span>{alt?.trim() || 'Image'}</span></span>
}
