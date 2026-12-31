import { useEffect, useRef } from 'react'
import { useDiffThemeType } from '../lib/diffTheme'
import { useMotionScale } from '../lib/motion'
import type { AudioLevels } from '../speech/audioLevels'
import type { VoiceSessionState } from '../voice/VoiceSession'
import { VoiceLight, type Rgb, type VoiceInk, type VoicePose } from './voiceLight'

const POSE: Record<VoiceSessionState, VoicePose> = {
  starting: 'thinking',
  listening: 'listening',
  hearing: 'hearing',
  thinking: 'thinking',
  speaking: 'speaking',
  'needs-you': 'listening',
  muted: 'muted',
  ended: 'muted'
}

/** Drawing at most about 100 times a second: a faster screen gets every second or third of its frames. */
const FRAME_MS = 9
/** Waiting for you to speak, the light only drifts: about this many milliseconds between frames look as smooth. */
const DRIFT_MS = 33
/** A state has melted into the next by now: then listening may slow down, and muted stands still. */
const MELT_MS = 2_000
/** With motion off the bars change height this often. */
const STILL_MS = 250
/** After a long gap (the window was hidden) the motion goes on from where it was. */
const LONGEST_STEP = 0.05

/** Theme colours as painted: each one laid over the last, whatever notation or transparency it has. */
function painted(...colours: string[]): Rgb {
  const pixel = new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true })
  if (!pixel) return [128, 128, 128]
  for (const colour of colours) {
    pixel.fillStyle = colour
    pixel.fillRect(0, 0, 1, 1)
  }
  const [red, green, blue] = pixel.getImageData(0, 0, 1, 1).data
  return [red!, green!, blue!]
}

/** The bars' colour in the state the bar shows (pill.css) and the pill's own. */
function readInk(wave: HTMLElement, pill: Element): VoiceInk {
  const surface = getComputedStyle(pill).backgroundColor
  return { bars: painted(surface, getComputedStyle(wave).color), pill: painted(surface) }
}

/**
 * Voice chat's wave in the pill: soft bars that move with your voice or the bot's, under a light that drifts over the
 * pill (`voiceLight.ts`). It draws while something moves: slower while it only waits for you, and not at all once muted.
 * With motion off (Animation speed Off or the OS setting) the light stands still and only the bars follow the voice, a
 * few times a second.
 */
export function PillVoiceWave({ state, levels, height, mirrored }: {
  state: VoiceSessionState
  levels: AudioLevels | null
  /** The pill's height, and its side: both move the wave within the pill. */
  height: number
  mirrored: boolean
}) {
  const still = useMotionScale() === 0
  // Read again when the theme turns light or dark: the shadows are the pill's own colour.
  const scheme = useDiffThemeType()
  const waveRef = useRef<HTMLSpanElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const lightRef = useRef<VoiceLight>(null)
  const pose = POSE[state]

  useEffect(() => {
    const wave = waveRef.current
    const canvas = canvasRef.current
    const pill = wave?.closest('.pill-voice')
    const context = canvas?.getContext('2d')
    if (!wave || !canvas || !pill || !context) return
    const light = (lightRef.current ??= new VoiceLight())
    light.show(pose, readInk(wave, pill))
    const talking = pose === 'hearing' || pose === 'speaking'
    const heard = () => (talking && levels ? levels() : [])

    // The canvas covers the pill as far as the light reaches, and never past its left end.
    const middle = wave.offsetLeft + wave.offsetWidth / 2
    const left = Math.max(0, Math.round(middle - VoiceLight.reach))
    const width = Math.round(middle + VoiceLight.reach) - left
    const scale = window.devicePixelRatio || 1
    canvas.style.left = `${left}px`
    canvas.style.width = `${width}px`
    // Setting its size clears it, which would show as a blink between two states.
    if (canvas.width !== Math.round(width * scale)) canvas.width = Math.round(width * scale)
    if (canvas.height !== Math.round(height * scale)) canvas.height = Math.round(height * scale)
    context.setTransform(scale, 0, 0, scale, (middle - left) * scale, 0)
    const draw = () => {
      context.clearRect(left - middle, 0, width, height)
      light.draw(context, height)
    }

    let frame = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    if (still) {
      const update = () => {
        light.hold(heard())
        draw()
        if (talking) timer = setTimeout(update, STILL_MS)
      }
      update()
    } else {
      const start = performance.now()
      let last = start
      const tick = (now: number) => {
        const melted = now - start >= MELT_MS
        if (now - last >= FRAME_MS) {
          light.step(heard(), Math.min(LONGEST_STEP, (now - last) / 1000))
          last = now
          draw()
        }
        if (melted && pose === 'muted') {
          // Late frames can leave some light: the picture that stays is the muted one.
          light.hold([])
          draw()
          return
        }
        if (melted && pose === 'listening') timer = setTimeout(() => { frame = requestAnimationFrame(tick) }, DRIFT_MS - FRAME_MS)
        else frame = requestAnimationFrame(tick)
      }
      frame = requestAnimationFrame(tick)
    }
    return () => {
      cancelAnimationFrame(frame)
      clearTimeout(timer)
    }
  }, [pose, levels, height, mirrored, scheme, still])

  return (
    <span ref={waveRef} className="pill-voice-wave" aria-hidden="true">
      <canvas ref={canvasRef} className="pill-voice-light" />
    </span>
  )
}
