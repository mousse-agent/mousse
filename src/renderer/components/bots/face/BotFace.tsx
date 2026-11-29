import { useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { BotState } from '../../../../shared/bots/personal/chat'
import { BOT_ACCESSORY_HEX, BOT_ACCESSORY_LABELS, BOT_COLOUR_HEX, botEyeColourOf, botEyesOf, botKindOf, normalizeBotLook, type BotLook, type KnownBotLook } from '../../../../shared/bots/personal/look'
import { useMotionScale } from '../../../lib/motion'
import { hexToRgb, holdsPose, VOICE_FACE_STATES, type VoiceFaceState } from './facePoses'
import { sharedFaceRenderer, sharedFaceRendererStatus, subscribeSharedFaceRenderer, type FaceHandle, type FaceSpec } from './faceRenderer'
import { useFaceMode } from './faceMode'
import { HybridFace } from './HybridFace'
import { BOT_FACE_MOON_PATH, BotFaceSleepMark } from './BotFaceSleepMark'
import './face.css'

/**
 * A bot's face (Bot Phase 1 §5.12, bot-ui §4.3): its clay mouse or Mousse, whose pose shows the state.
 * `happy` is the renderer-only "done" moment. `head` shows the head (lists, header, messages: 34 to
 * 48 px); `full` the whole mouse (About, the empty page: 88 to 104 px). `still` draws the pose
 * without motion; reduced motion does the same. `sleep` shows an idle face resting: the paused pose with its
 * floating z, at full colour, since a resting bot is not paused. `listening`, `thinking` and `speaking` are voice
 * chat's (`VOICE_FACE_STATES`).
 */
export type BotFaceState = BotState | 'happy' | VoiceFaceState

export interface BotFaceProps {
  look: BotLook
  state: BotFaceState
  /** CSS pixels, square. */
  size: number
  view: 'head' | 'full'
  still?: boolean
  /** Accessible name; without it the face is decorative. */
  label?: string
  className?: string
  /** An idle face sleeps: eyes shut, head tipped, and its z, without the fade a paused face has. Other states ignore it. */
  sleep?: boolean
  /**
   * The bot's computer can't be reached: whatever its state, the face dozes at full colour with a small moon instead of
   * the z, which drifts slowly a few times and then rests (still with reduced motion).
   */
  away?: boolean
}

/** What the live face and the flat drawing get: a sleeping idle face, or one whose computer is away, reads as paused, marked `resting`. */
type DrawnFaceProps = BotFaceProps & { resting?: boolean }

function drawnProps(props: BotFaceProps): DrawnFaceProps {
  if (props.away === true) return { ...props, state: 'paused', resting: true }
  return props.sleep === true && props.state === 'idle' ? { ...props, state: 'paused', resting: true } : props
}

export const BOT_FACE_STATES: readonly BotFaceState[] = ['idle', 'working', 'needs_you', 'stuck', 'paused', 'happy', ...VOICE_FACE_STATES]
const DEFAULT_SIZE = 40
const MIN_SIZE = 16
const MAX_SIZE = 256

export interface NormalizedFaceProps {
  look: KnownBotLook
  state: BotFaceState
  size: number
  view: 'head' | 'full'
}

/** The face this build draws: unknown looks and states read as the defaults, sizes are whole pixels in range. */
export function normalizeFaceProps(props: Pick<BotFaceProps, 'look' | 'state' | 'size' | 'view'>): NormalizedFaceProps {
  const size = Number.isFinite(props.size) && props.size > 0 ? Math.round(Math.min(MAX_SIZE, Math.max(MIN_SIZE, props.size))) : DEFAULT_SIZE
  return {
    look: normalizeBotLook(props.look),
    state: BOT_FACE_STATES.includes(props.state) ? props.state : 'idle',
    size,
    view: props.view === 'full' ? 'full' : 'head'
  }
}

function a11y(label: string | undefined) {
  return label ? ({ role: 'img', 'aria-label': label } as const) : ({ 'aria-hidden': true } as const)
}

/**
 * The clay mouse, drawn by the shared WebGL renderer (`faceRenderer.ts`), live once its shader is
 * ready. Until then, and when the context is lost or WebGL fails after starting, the face shows the
 * picture of its spec saved in an earlier run, at once; a face that already showed a picture keeps
 * it through a context loss. With no saved picture, and when WebGL is missing or refused, it draws
 * `BotFaceStill`, the flat drawing, at once, and goes live within `READY_POLL_MS` of the shader being
 * ready, keeping the flat drawing over its canvas until the renderer has drawn into it.
 */
export function BotFace(input: BotFaceProps) {
  const props = drawnProps(input)
  const status = useSyncExternalStore(subscribeSharedFaceRenderer, sharedFaceRendererStatus, () => 'unavailable' as const)
  const [broken, setBroken] = useState(false)
  const mode = useFaceMode()
  const motionOff = useMotionScale() === 0
  // The spec whose saved picture turned out missing; its face draws flat until the renderer is live.
  const [noPictureFor, setNoPictureFor] = useState<string | null>(null)
  // Whether this face's canvas has been drawn live, so it holds a real picture through a context loss.
  const drawnRef = useRef(false)
  // Whether the last commit drew this face flat: its canvas then starts under the flat drawing.
  const wasFlatRef = useRef(false)
  const normalized = normalizeFaceProps(props)
  const key = specKey(normalized)
  if (status === 'ready' && noPictureFor !== null) setNoPictureFor(null)
  const flat =
    broken || status === 'unavailable' ||
    (status !== 'ready' && (noPictureFor === key || (!drawnRef.current && sharedFaceRenderer()?.pictureFor(normalized) === 'none')))
  useLayoutEffect(() => {
    wasFlatRef.current = flat
    if (flat) drawnRef.current = false
  })
  // Settings → Labs → Performance (faceMode.ts): a moving face as a kept body picture with flat eyes over it. A voice
  // state already holds a kept picture and moves by CSS, so it stays as it is.
  if (mode === 'hybrid' && status === 'ready' && !broken && !props.still && !motionOff && !holdsPose(normalized.state)) {
    return <HybridFace look={normalized.look} state={normalized.state} size={normalized.size} view={normalized.view} className={props.className} label={props.label} resting={props.resting} away={props.away} />
  }
  if (flat) return <BotFaceStill {...props} />
  return (
    <BotFaceLive
      {...props}
      coverUntilDrawn={wasFlatRef.current}
      onBroken={() => setBroken(true)}
      onNoPicture={() => setNoPictureFor(key)}
      onDrawn={() => {
        drawnRef.current = true
      }}
    />
  )
}

function specKey({ look, state, size, view }: NormalizedFaceProps): string {
  return `${look.colour}|${look.accessory}|${look.kind ?? 'mouse'}|${look.eyes ?? 'pill'}|${botEyeColourOf(look)}|${state}|${view}|${size}`
}

interface BotFaceLiveProps extends DrawnFaceProps {
  /** Shows the flat drawing over the canvas until the renderer first draws into it, so the switch is never blank. */
  coverUntilDrawn: boolean
  onBroken(): void
  onNoPicture(): void
  onDrawn(): void
}

function BotFaceLive({ coverUntilDrawn, onBroken, onNoPicture, onDrawn: drawn, ...props }: BotFaceLiveProps) {
  const [covered, setCovered] = useState(coverUntilDrawn)
  const onDrawn = () => {
    drawn()
    setCovered(false)
  }
  const { look, state, size, view } = normalizeFaceProps(props)
  const motionOff = useMotionScale() === 0
  const still = props.still === true || motionOff
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const handleRef = useRef<FaceHandle | null>(null)
  const spec: FaceSpec = { look, state, size, view, still }
  const specRef = useRef(spec)
  specRef.current = spec
  const eventsRef = useRef({ onNoPicture, onDrawn })
  eventsRef.current = { onNoPicture, onDrawn }

  useLayoutEffect(() => {
    const canvas = canvasRef.current
    const events = { onNoPicture: () => eventsRef.current.onNoPicture(), onDrawn: () => eventsRef.current.onDrawn() }
    const handle = canvas ? sharedFaceRenderer()?.register(canvas, specRef.current, events) ?? null : null
    if (!handle) {
      onBroken()
      return
    }
    handleRef.current = handle
    return () => {
      handle.dispose()
      handleRef.current = null
    }
    // Registered once per mount; changes go through update() below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useLayoutEffect(() => {
    handleRef.current?.update(specRef.current)
  }, [look.colour, look.accessory, look.kind, look.eyes, look.eyeColour, state, size, view, still])

  return (
    <span
      className={`bot-face bot-face-live${props.className ? ` ${props.className}` : ''}`}
      style={{ width: size, height: size }}
      data-state={state}
      data-view={view}
      data-colour={look.colour}
      data-accessory={look.accessory}
      data-kind={botKindOf(look)}
      data-eyes={botEyesOf(look)}
      data-still={still ? 'true' : undefined}
      data-resting={props.resting ? 'true' : undefined}
      {...a11y(props.label)}
    >
      <canvas ref={canvasRef} className="bot-face-canvas" aria-hidden />
      {covered && <BotFaceStill {...props} label={undefined} className="bot-face-cover" />}
      {state === 'paused' && <BotFaceSleepMark size={size} away={props.away} />}
    </span>
  )
}

/**
 * The flat fallback, for a face with no live renderer and no saved picture: the mouse's round head and ears, or the Mousse in its glass, in
 * the look's colour with eyes, and a badge in the accessory's colour. Unknown look values draw as the
 * default.
 */
export function BotFaceStill(input: DrawnFaceProps) {
  const props = drawnProps(input)
  const { look: known, state, size, view } = normalizeFaceProps(props)
  const body = BOT_COLOUR_HEX[known.colour]
  const accessory = BOT_ACCESSORY_HEX[known.accessory]
  const asleep = state === 'paused'
  const mousse = botKindOf(known) === 'mousse'
  const mouseInk = botEyeColourOf(known) === 'white' ? '#f2f2f0' : '#1c1c1f'
  // Listening opens the eyes wide, as needs you does; thinking looks up and away.
  const tall = state === 'needs_you' || state === 'listening'
  const glance = state === 'thinking' ? GLANCE : undefined
  return (
    <svg
      className={`bot-face bot-face-still${props.className ? ` ${props.className}` : ''}`}
      width={size}
      height={size}
      viewBox="0 0 40 40"
      data-state={state}
      data-view={view}
      data-colour={known.colour}
      data-accessory={known.accessory}
      data-kind={botKindOf(known)}
      style={{ flex: 'none', opacity: asleep && !props.resting ? 0.6 : 1 }}
      overflow="visible"
      {...a11y(props.label)}
    >
      {mousse ? (
        <MousseStill colour={body} whiteEyes={botEyeColourOf(known) === 'white'} asleep={asleep} tall={tall} glance={glance} />
      ) : (
        <>
          <circle cx="10" cy="11" r="7" fill={body} />
          <circle cx="30" cy="11" r="7" fill={body} />
          <circle cx="20" cy="23" r="14" fill={body} />
          {asleep ? (
            <g stroke={mouseInk} strokeWidth="1.6" strokeLinecap="round">
              <line x1="13.5" y1="22" x2="17" y2="22" />
              <line x1="23" y1="22" x2="26.5" y2="22" />
            </g>
          ) : (
            <g fill={mouseInk} transform={glance}>
              <ellipse cx="15.5" cy="21.5" rx="1.8" ry={tall ? 3 : 2.4} />
              <ellipse cx="24.5" cy="21.5" rx="1.8" ry={tall ? 3 : 2.4} />
            </g>
          )}
          <circle cx="20" cy="27" r="1.3" fill="#1c1c1f" />
        </>
      )}
      {accessory && (
        <circle cx="33" cy="33" r="5" fill={accessory} stroke="#ffffff" strokeWidth="1.5">
          <title>{BOT_ACCESSORY_LABELS[known.accessory]}</title>
        </circle>
      )}
      {/* Asleep: the live face's z, or its moon, at rest (a flat face has no motion). */}
      {asleep && props.away && (
        <path className="bot-face-z-still" transform="translate(31 -3) scale(0.42)" d={BOT_FACE_MOON_PATH} style={{ fill: 'var(--bot-face-moon, #e3cf86)' }} aria-hidden />
      )}
      {asleep && !props.away && (
        <text className="bot-face-z-still" x="35" y="5" fontSize="10" fontWeight="700" style={{ fill: 'var(--bot-face-z, #b8a9f6)' }} aria-hidden>
          z
        </text>
      )}
    </svg>
  )
}

/** Where a flat face's eyes move to look up and away (thinking), in its 40 × 40 box. */
const GLANCE = 'translate(1.4 -1.6)'

/** Mixes two colours given as 0 to 1 channels, into a hex colour. */
function mixRgb(a: readonly number[], b: readonly number[], t: number): string {
  return `#${a.map((v, i) => Math.round(Math.min(1, v + (b[i] - v) * t) * 255).toString(16).padStart(2, '0')).join('')}`
}

/**
 * The Mousse traced from the face shader's shape: the mousse with its curl (light at the top, deep
 * at the bottom), the glass outline and rim, and flat eyes in white or near-black.
 */
function MousseStill({ colour, whiteEyes, asleep, tall, glance }: { colour: string; whiteEyes: boolean; asleep: boolean; tall: boolean; glance?: string }) {
  const id = useId()
  const c = hexToRgb(colour)
  const white = [1, 1, 1]
  const deep = c.map((v, i) => v * [0.3, 0.26, 0.38][i])
  const glass = mixRgb(c, [0, 0, 0], 0.24)
  const ink = whiteEyes ? '#ffffff' : '#0e0b14'
  return (
    <>
      <defs>
        <linearGradient id={`${id}m`} x1="0" y1="3" x2="0" y2="36.6" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor={mixRgb(c, white, 0.5)} />
          <stop offset="0.35" stopColor={mixRgb(c, white, 0.62)} />
          <stop offset="0.55" stopColor={mixRgb(c, white, 0.3)} />
          <stop offset="0.78" stopColor={mixRgb(c, [0, 0, 0], 0.14)} />
          <stop offset="1" stopColor={mixRgb(c, deep, 0.7)} />
        </linearGradient>
      </defs>
      <path
        d="M20 36.6L23.6 36.2L27 35.5L29.8 33.8L31.6 31.2L32.6 27.9L32.8 24.4L32.5 21.1L32.1 18.2L31.4 16.8L30.7 15.5L29.3 14.2L27.8 13.2L27 12.4L26.7 11.4L26.1 10.6L25.2 9.6L24.1 8.8L23.2 7.9L22.5 6.9L22.2 6.1L22.2 5.1L22.8 4.2L23.3 3.5L23 3.1L22.1 3.5L21.2 4.2L20.3 5.1L19.6 6.1L18.9 6.9L18.4 7.9L18 8.8L18 9.6L17.8 10.6L17.5 11.4L16.6 12.4L15.2 13.2L13.1 14.2L10.5 15.5L8.9 16.8L7.9 18.2L7.5 21.1L7.2 24.4L7.4 27.9L8.4 31.2L10.2 33.8L13 35.5L16.4 36.2Z"
        fill={`url(#${id}m)`}
      />
      <path
        d="M7.8 12.3L7.6 15.1L7.1 17.8L6.6 20.4L6.3 23.6L6.4 25.9L6.7 28.6L7.6 31.2L9.2 33.5L11 35.1L15.1 36.6L20 37L24.9 36.6L29 35.1L30.8 33.5L32.4 31.2L33.3 28.6L33.6 25.9L33.7 23.6L33.4 20.4L32.9 17.8L32.4 15.1L32.2 12.3"
        fill="none"
        stroke={glass}
        strokeWidth="0.9"
        strokeLinejoin="round"
      />
      <line x1="7.4" y1="12.3" x2="32.6" y2="12.3" stroke={mixRgb(c, white, 0.35)} strokeWidth="1.1" strokeLinecap="round" />
      {asleep ? (
        <g stroke={ink} strokeWidth="1.6" strokeLinecap="round">
          <line x1="15" y1="29.4" x2="18.4" y2="29.4" />
          <line x1="21.6" y1="29.4" x2="25" y2="29.4" />
        </g>
      ) : (
        <g fill={ink} transform={glance}>
          <ellipse cx="16.7" cy="29.2" rx="1.9" ry={tall ? 3.2 : 2.6} />
          <ellipse cx="23.3" cy="29.2" rx="1.9" ry={tall ? 3.2 : 2.6} />
        </g>
      )}
    </>
  )
}
