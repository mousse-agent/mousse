/**
 * Proposed pill states for the clay mouse (mockup only, not product code). The shipped `FaceMotion`
 * (src/renderer/components/bots/face/facePoses.ts) knows the bot states; the pill adds four feelings
 * on top of it, each a loop of `PILL_LOOPS[state]` seconds so a baked strip repeats cleanly:
 * - `listening`: ears up, a curious tilt, eyes a little wider, leaning in; an ear twitches now and then.
 * - `hearing`: listening while you talk: small nods.
 * - `thinking`: eyes up and away, head turned; the eyes drift and the tail taps.
 * - `speaking`: facing you, a talking bob in syllable rhythm, a paw moving, and a smile (eyes shut in arcs)
 *   at the end of each phrase. The mouse has no mouth, so the bob and the smile carry the speech.
 * Every other state is the shipped one.
 */
import { FaceMotion, REST_POSE, type FacePose } from '../../../../../../src/renderer/components/bots/face/facePoses'
import type { BotFaceState } from '../../../../../../src/renderer/components/bots/face/BotFace'

export type PillState = BotFaceState | 'listening' | 'hearing' | 'thinking' | 'speaking'
export const PILL_LOOPS: Record<'listening' | 'hearing' | 'thinking' | 'speaking', number> = { listening: 3.2, hearing: 3.6, thinking: 4, speaking: 5.6 }
const PILL_ONLY = new Set(Object.keys(PILL_LOOPS))
const TAU = Math.PI * 2

export class PillMotion extends FaceMotion {
  private pillBlinkAt = 1.2
  private readonly rand: () => number

  constructor(state: PillState, random: () => number = Math.random, t0?: number) {
    super((PILL_ONLY.has(state) ? 'idle' : state) as BotFaceState, random, t0)
    this.rand = random
    this.state = state as BotFaceState
  }

  private tt(t: number): number {
    return t + ((this as unknown as { t0: number }).t0 ?? 0)
  }

  targets(t: number, still = false): FacePose {
    const s = this.state as PillState
    if (!PILL_ONLY.has(s)) return super.targets(t, still)
    const T: FacePose = { ...REST_POSE }
    const w = TAU / PILL_LOOPS[s as keyof typeof PILL_LOOPS]
    const tt = this.tt(t)
    T.tail = still ? 0 : Math.sin(tt * w) * 0.16
    if (s === 'listening' || s === 'hearing') {
      T.earL = -0.34
      T.earR = -0.3
      T.es = 1.08
      T.open = 1.04
      T.pitch = -0.05
      T.hroll = 0.13
      T.lookY = 0.03
      T.lookX = 0.06
      T.yaw = 0.05
    } else if (s === 'thinking') {
      T.lookX = 0.5
      T.lookY = 0.17
      T.yaw = 0.2
      T.pitch = -0.1
      T.hroll = -0.08
      T.open = 0.86
      T.earL = 0.04
      T.earR = -0.12
    } else if (s === 'speaking') {
      const ph = still ? 0 : tt % 2.8
      T.open = 1
      T.closed = ph > 1.95 && ph < 2.55 ? 1 : 0
      T.arc = 1
      T.earL = -0.16
      T.earR = -0.14
      T.armL = 0.55
      T.pitch = -0.02
    }
    return T
  }

  frame(t: number, dt: number, still = false): FacePose {
    const o = super.frame(t, dt, still)
    const s = this.state as PillState
    if (still || !PILL_ONLY.has(s)) return o
    const L = PILL_LOOPS[s as keyof typeof PILL_LOOPS]
    const w = TAU / L
    const tt = this.tt(t)
    if (s === 'listening') {
      const c = tt % L
      if (c < 0.3) o.earR -= 0.22 * Math.sin((Math.PI * c) / 0.3)
      o.hroll += 0.025 * Math.sin(tt * w)
    } else if (s === 'hearing') {
      const nod = w * 3
      o.pitch += 0.05 * Math.max(0, Math.sin(tt * nod))
      o.hroll += 0.03 * Math.sin(tt * w)
      o.earL += 0.06 * Math.sin(tt * nod)
    } else if (s === 'thinking') {
      o.lookX += 0.12 * Math.sin(tt * w)
      o.yaw += 0.04 * Math.sin(tt * w)
      o.tail = Math.max(0, Math.sin(tt * w * 3)) * 0.3
    } else if (s === 'speaking') {
      const phrase = 0.55 + 0.45 * Math.max(0, Math.sin(tt * w))
      const syl = Math.abs(Math.sin((tt * Math.PI * 12) / L)) * phrase
      o.pitch += 0.045 * syl - 0.01
      o.sq *= 1 + 0.025 * syl
      o.hroll += 0.05 * Math.sin(tt * w * 2)
      o.yaw += 0.06 * Math.sin(tt * w)
      o.armL += 0.35 * Math.sin(tt * w * 4) * phrase
      o.earL -= 0.05 * syl
      o.earR -= 0.05 * syl
    }
    if (o.closed < 0.5) {
      if (t > this.pillBlinkAt + 0.17) this.pillBlinkAt = t + (this.rand() < 0.2 ? 0.25 : 2.2 + this.rand() * 2.8)
      const u = (t - this.pillBlinkAt) / 0.17
      if (u > 0 && u < 1) o.open *= 1 - 0.95 * Math.sin(Math.PI * u)
    }
    return o
  }
}
