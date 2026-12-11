import { useState, type CSSProperties, type ReactNode, type SyntheticEvent } from 'react'
import { DelayedLoader } from '../ui/DelayedLoader'
import './videoPlayer.css'

const CANT_PLAY = "This video can't be played here."

/** Why the player stopped a video, in plain words, from its `MediaError` code. */
export function videoFailureText(code: number | undefined): string {
  switch (code) {
    case 4: return "This video's format or codec isn't supported here."
    case 3: return "This video's codec can't be decoded here."
    case 2: return 'This video stopped loading.'
    default: return CANT_PLAY
  }
}

/** What the player knows of the stream it was given: whether it has started, its picture's shape, why it stopped. */
interface Played { url: string; ready: boolean; width?: number; height?: number; failed?: string; noPicture?: boolean }

/**
 * The side panels' video player (a thread's Files panel and a bot's file pane): the player's own controls in a frame that
 * fits its slot. The picture keeps its shape, and a very wide or short one (a 720 × 68 strip) still gets a frame tall
 * enough for the controls. It shows the app's loader until the video's first details arrive, and says plainly when the
 * stream can't be opened or its format or codec can't be played; `actions` (Show in folder) follow that line.
 */
export function VideoPlayer({ url, label, failure, actions }: {
  /** The stream: undefined while it opens, null when it couldn't be opened. */
  url: string | null | undefined
  /** The file's name, for the player and its loader. */
  label: string
  /** Said when the stream couldn't be opened. */
  failure?: string
  /** Shown under a failure. */
  actions?: ReactNode
}) {
  const [played, setPlayed] = useState<Played | null>(null)
  // What was learned of an earlier stream is dropped when another one comes.
  const now = played && played.url === url ? played : null
  const failed = url === null ? failure ?? CANT_PLAY : now?.failed
  if (failed !== undefined) {
    return <div className="video-player-failed">
      <p role="status">{failed}</p>
      {actions}
    </div>
  }
  const loaded = ({ currentTarget: video }: SyntheticEvent<HTMLVideoElement>) => {
    const { videoWidth: width, videoHeight: height } = video
    // A file whose sound plays but whose picture has no decoder here reports no size.
    setPlayed({ url: url!, ready: true, ...(width && height ? { width, height } : { noPicture: true }) })
  }
  const stopped = ({ currentTarget: video }: SyntheticEvent<HTMLVideoElement>) => {
    setPlayed({ url: url!, ready: false, failed: videoFailureText(video.error?.code) })
  }
  const ready = now?.ready === true
  const shape = now?.width && now.height ? { '--video-aspect': `${now.width} / ${now.height}` } as CSSProperties : undefined
  return <div className="video-player">
    <div className="video-player-frame" style={shape}>
      {url && <video
        key={url}
        src={url}
        aria-label={label}
        controls={ready}
        playsInline
        preload="metadata"
        tabIndex={0}
        onLoadedMetadata={loaded}
        onError={stopped}
      />}
      {!ready && <DelayedLoader label={`Loading ${label}`} className="video-player-loader" />}
    </div>
    {now?.noPicture && <p className="video-player-note" role="status">This video's picture uses a codec that isn't supported here.</p>}
  </div>
}
