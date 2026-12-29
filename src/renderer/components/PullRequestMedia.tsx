import { createContext, useCallback, useContext, useId, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react'
import { ImageGalleryProvider, useImageGallery } from '../chat/components/agent-elements/image-gallery'
import type { LightboxImage } from '../chat/components/agent-elements/image-lightbox'
import { ExternalLink, Pause, Play } from '../lib/icons'
import { useMotionScale } from '../lib/motion'
import { inlineMediaUrl, openExternalUrl, safeWebUrl, signedAddressEnded } from './pullRequestPanelLogic'

/** The images and videos of a page's remarks: drawn where they stand when they come from GitHub, else a link. */

interface RemarkMedia {
  /** Where GitHub serves what remarks name (`PullRequestDetail.imageProxies`). */
  copies?: Readonly<Record<string, string>>
  /** Reads the page again, for new signed addresses when one ended. */
  onRefresh: () => void
  refreshing: boolean
}

const RemarkMediaContext = createContext<RemarkMedia>({ onRefresh: () => undefined, refreshing: false })

/** Whether what is drawn stands in a link: a click there follows it, so an image does not open. */
export const InLinkContext = createContext(false)

/** Gives the remarks inside it their images and videos, and one preview that steps through all of the page's images. */
export function RemarkMediaProvider({ copies, onRefresh, refreshing, children }: RemarkMedia & { children: ReactNode }) {
  const refresh = useRef(onRefresh)
  refresh.current = onRefresh
  const media = useMemo(() => ({ copies, refreshing, onRefresh: () => refresh.current() }), [copies, refreshing])
  const page = useRef<HTMLDivElement>(null)
  const sources = useRef(new Map<string, string>())
  const images = useCallback((): LightboxImage[] => {
    const drawn = [...page.current?.querySelectorAll<HTMLImageElement>('img[data-remark-image]') ?? []]
      // One not loaded yet whose address ended meanwhile gets a new one when it is scrolled to.
      .filter((image) => image.complete ? image.naturalWidth > 0 : !signedAddressEnded(image.src, Date.now()))
    sources.current = new Map(drawn.map((image) => [image.dataset.remarkImage!, image.dataset.source!]))
    return drawn.map((image) => ({ id: image.dataset.remarkImage!, url: image.src, ...(image.alt ? { filename: image.alt } : {}) }))
  }, [])
  const openInBrowser = useCallback((image: LightboxImage) => {
    const source = sources.current.get(image.id)
    return source && (
      <button
        type="button"
        className="inline-flex h-9 items-center gap-1.5 rounded-full bg-white/10 px-3 text-xs font-medium text-white/85 transition-colors outline-none hover:bg-white/20 hover:text-white focus-visible:bg-white/25"
        onClick={() => openExternalUrl(source)}
      >
        <ExternalLink size={14} aria-hidden="true" />Open in browser
      </button>
    )
  }, [])
  return (
    <RemarkMediaContext.Provider value={media}>
      <ImageGalleryProvider images={images} actions={openInBrowser}>
        <div ref={page} className="pr-panel-body">{children}</div>
      </ImageGalleryProvider>
    </RemarkMediaContext.Provider>
  )
}

interface Loaded {
  /** The address it loaded from. Each read of the page signs new ones; changing to one would load it all again. */
  address: string
  width: number
  height: number
}

/** What was drawn so far, by its address in the remark, so a panel that comes back leaves room for it and keeps its place. In memory only. */
const loadedMedia = new Map<string, Loaded>()
const MAX_LOADED = 500

function rememberLoaded(source: string, loaded: Loaded): void {
  loadedMedia.delete(source)
  if (loadedMedia.size >= MAX_LOADED) loadedMedia.delete(loadedMedia.keys().next().value!)
  loadedMedia.set(source, loaded)
}

/** The address to load `source` from now, and what to do when it loads or fails; `address` is null when it may only be linked. */
function useRemarkMedia(source: string): {
  address: string | null
  animated: boolean
  size: { width: number; height: number } | null
  /** It failed for good; one whose signed address ended is `waiting` for a new one instead. */
  failed: boolean
  waiting: boolean
  onLoaded: (width: number, height: number) => void
  onFailed: () => void
} {
  const { copies, onRefresh, refreshing } = useContext(RemarkMediaContext)
  const known = loadedMedia.get(source)
  const served = inlineMediaUrl(source, copies)
  const address = known?.address ?? served
  const [failure, setFailure] = useState<{ address: string; ended: boolean } | null>(null)
  const [size, setSize] = useState(known ?? null)
  const failing = failure !== null && failure.address === address
  return {
    address,
    // An attachment's own address does not say what it is; GitHub's copy does.
    animated: [source, served].some((name) => name !== null && isGif(name)),
    size,
    failed: failing && !(failure.ended && refreshing),
    waiting: failing && failure.ended && refreshing,
    onLoaded: (width, height) => {
      if (!address) return
      // An SVG may have no size of its own.
      if (!width || !height) return
      rememberLoaded(source, { address, width, height })
      setSize({ address, width, height })
    },
    onFailed: () => {
      if (!address) return
      loadedMedia.delete(source)
      const ended = signedAddressEnded(address, Date.now())
      setFailure({ address, ended })
      if (ended) onRefresh()
    }
  }
}

/** What stands for an image or video that is not drawn: what it is, why, and its page in the browser. */
function MediaLink({ label, reason, source, what }: { label: string; reason: string; source: string; what: 'image' | 'video' }) {
  const linked = useContext(InLinkContext)
  if (linked) return <span className="pr-panel-image-omitted">{label}</span>
  return (
    <span>
      {label} · {reason} ·{' '}
      <a
        href={source}
        target="_blank"
        rel="noopener noreferrer"
        onClick={(event) => {
          event.preventDefault()
          openExternalUrl(source)
        }}
      >
        Open {what} in browser
      </a>
    </span>
  )
}

/** A width or height as HTML has it (`300`, `300px`, `50%`), as CSS; undefined for anything else. */
function htmlLength(value: string | number | undefined): string | undefined {
  const match = /^\s*(\d{1,4})(px|%)?\s*$/.exec(String(value ?? ''))
  return match && Number(match[1]) > 0 ? `${Number(match[1])}${match[2] ?? 'px'}` : undefined
}

/** The box of an image whose author gave it a size; none for one that has its own. */
function imageBox(width?: string | number, height?: string | number): { box?: CSSProperties; image?: CSSProperties } {
  const wide = htmlLength(width)
  const high = htmlLength(height)
  const ratio = wide?.endsWith('px') && high?.endsWith('px') ? { aspectRatio: `${parseInt(wide, 10)} / ${parseInt(high, 10)}` } : {}
  if (wide) return { box: { width: wide }, image: { width: '100%', ...ratio } }
  return high?.endsWith('px') ? { image: { height: high, width: 'auto' } } : {}
}

export interface RemarkImageProps {
  src?: string
  alt?: string
  width?: string | number
  height?: string | number
  /** Its address in the app's dark and light looks (`<picture>`). */
  dark?: string
  light?: string
}

/** An image of a remark: in place when GitHub serves it, and a click opens the preview. A GIF can be stopped and started. */
export function RemarkImage({ dark, light, ...image }: RemarkImageProps) {
  return dark || light ? <ThemedImage {...image} dark={dark} light={light} /> : <PlainImage {...image} />
}

function ThemedImage({ dark, light, ...image }: RemarkImageProps) {
  const { copies } = useContext(RemarkMediaContext)
  const themed = useDarkLook() ? dark : light
  return <PlainImage {...image} src={themed && inlineMediaUrl(themed, copies) ? themed : image.src} />
}

function PlainImage({ src, alt, width, height }: RemarkImageProps) {
  const source = safeWebUrl(src)
  const label = alt ? `Image: ${alt}` : 'Image'
  if (!source) return <span className="pr-panel-image-omitted">{label} (not shown)</span>
  return <LoadedImage key={source} source={source} alt={alt} label={label} width={width} height={height} />
}

function LoadedImage({ source, alt, label, width, height }: { source: string; alt?: string; label: string; width?: string | number; height?: string | number }) {
  const { address, animated, size, failed, waiting, onLoaded, onFailed } = useRemarkMedia(source)
  const gallery = useImageGallery()
  const linked = useContext(InLinkContext)
  const id = useId()
  const image = useRef<HTMLImageElement>(null)
  const still = useMotionScale() === 0
  const [loaded, setLoaded] = useState(false)
  // What the person chose for this GIF; until then it moves, unless motion is off.
  const [chosen, setChosen] = useState<'playing' | 'stopped' | null>(null)
  if (!address || failed) return <MediaLink label={label} reason={address ? 'Preview unavailable' : 'External image not loaded'} source={source} what="image" />
  const stopped = animated && (chosen ? chosen === 'stopped' : still)
  const { box, image: style } = imageBox(width, height)
  // A badge or an icon is part of its line: there is nothing to see larger. Until it has loaded, a drawing counts as one.
  const opens = !linked && (size ? size.height >= PREVIEW_HEIGHT : !isSvg(source))
  const drawing = (
    <>
      <img
        ref={image}
        src={waiting ? undefined : address}
        alt={alt ?? ''}
        {...(size ? { width: size.width, height: size.height } : {})}
        style={style}
        loading="lazy"
        decoding="async"
        referrerPolicy="no-referrer"
        data-remark-image={opens ? id : undefined}
        data-source={source}
        data-stopped={stopped || undefined}
        onLoad={(event) => {
          setLoaded(true)
          onLoaded(event.currentTarget.naturalWidth, event.currentTarget.naturalHeight)
        }}
        onError={onFailed}
      />
      {stopped && loaded && <StillFrame of={image} />}
    </>
  )
  if (!opens) return <span className="pr-panel-image" data-sized={box && ''} style={box}>{drawing}</span>
  return (
    <span className="pr-panel-image" data-sized={box && ''} style={box}>
      <button
        type="button"
        className="pr-panel-image-open"
        title={alt || undefined}
        aria-label={alt ? `Open image: ${alt}` : 'Open image'}
        onClick={() => gallery?.open({ id, url: address, ...(alt ? { filename: alt } : {}) })}
      >
        {drawing}
      </button>
      {animated && loaded && (
        <button
          type="button"
          className="pr-panel-gif"
          title={stopped ? 'Play' : 'Pause'}
          aria-label={stopped ? 'Play GIF' : 'Pause GIF'}
          onClick={() => setChosen(stopped ? 'playing' : 'stopped')}
        >
          {stopped ? <Play size={11} strokeWidth={2} aria-hidden="true" /> : <Pause size={11} strokeWidth={2} aria-hidden="true" />}
          GIF
        </button>
      )}
    </span>
  )
}

/** The first frame of a GIF, over the one that keeps moving. */
function StillFrame({ of }: { of: { readonly current: HTMLImageElement | null } }) {
  const draw = useCallback((canvas: HTMLCanvasElement | null) => {
    const image = of.current
    if (!canvas || !image?.naturalWidth) return
    canvas.width = image.naturalWidth
    canvas.height = image.naturalHeight
    canvas.getContext('2d')?.drawImage(image, 0, 0)
  }, [of])
  return <canvas ref={draw} aria-hidden="true" />
}

/** The smallest height worth a preview; badges are 16 to 32 pixels high. */
const PREVIEW_HEIGHT = 48

const endsWith = (ending: RegExp) => (address: string) => ending.test(new URL(address).pathname)
const isGif = endsWith(/\.gif$/i)
const isSvg = endsWith(/\.svg$/i)
const isVideo = endsWith(/\.(?:mp4|mov|webm)$/i)

/** Whether the file attached at `href` is a video, as GitHub's copy of it says. */
export function useAttachedVideo(href: string | undefined): boolean {
  const { copies } = useContext(RemarkMediaContext)
  const address = inlineMediaUrl(href, copies)
  return address !== null && isVideo(address)
}

/** The tallest a video is drawn. */
const VIDEO_HEIGHT = 480

/** A video of a remark. Only its size and length are read until it is played; one the app can't play opens in the browser. */
export function RemarkVideo({ src, width }: { src?: string; width?: string | number }) {
  const source = safeWebUrl(src)
  if (!source) return <span className="pr-panel-image-omitted">Video (not shown)</span>
  return <LoadedVideo key={source} source={source} width={width} />
}

function LoadedVideo({ source, width }: { source: string; width?: string | number }) {
  const { address, size, failed, onLoaded, onFailed } = useRemarkMedia(source)
  // Where it was when its address ended, to go on from there with the new one.
  const resume = useRef<{ at: number; playing: boolean } | null>(null)
  if (!address) return <MediaLink label="Video" reason="External video not loaded" source={source} what="video" />
  if (failed) return <MediaLink label="Video" reason="Can’t be played here" source={source} what="video" />
  const wide = htmlLength(width) ?? (size ? `${Math.min(size.width, Math.round(VIDEO_HEIGHT * size.width / size.height))}px` : '100%')
  return (
    <span className="pr-panel-video" style={{ width: `min(100%, ${wide})`, aspectRatio: size ? `${size.width} / ${size.height}` : '16 / 9' }}>
      <video
        src={address}
        controls
        playsInline
        preload="metadata"
        aria-label="Video"
        onLoadedMetadata={(event) => {
          const video = event.currentTarget
          // Sound without a picture: the app has no decoder for this video.
          if (!video.videoWidth) return onFailed()
          onLoaded(video.videoWidth, video.videoHeight)
          if (!resume.current) return
          video.currentTime = resume.current.at
          if (resume.current.playing) void video.play().catch(() => undefined)
          resume.current = null
        }}
        onError={(event) => {
          resume.current ??= { at: event.currentTarget.currentTime, playing: !event.currentTarget.paused }
          onFailed()
        }}
      />
    </span>
  )
}

const LIGHT = '(prefers-color-scheme: light)'

function subscribeLook(listener: () => void): () => void {
  const look = new MutationObserver(listener)
  look.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
  const system = window.matchMedia(LIGHT)
  system.addEventListener('change', listener)
  return () => {
    look.disconnect()
    system.removeEventListener('change', listener)
  }
}

function darkLook(): boolean {
  const { theme } = document.documentElement.dataset
  return theme !== 'light' && !(theme === 'system' && window.matchMedia(LIGHT).matches)
}

/** Whether the app is dark now; it is drawn so before its theme is known. */
function useDarkLook(): boolean {
  return useSyncExternalStore(subscribeLook, darkLook, () => true)
}
