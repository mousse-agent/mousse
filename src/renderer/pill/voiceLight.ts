/**
 * The light of voice chat's bar ("Passing sun"): nine soft bars that move with the voice, and a small sun above the
 * pill that drifts over them. It lights the pill and its rim, and the bars throw shadows. Warm is you, cool is the bot.
 * Coordinates are CSS pixels from the middle of the bars (x) and the top of the pill (y).
 */

export type VoicePose = 'listening' | 'hearing' | 'thinking' | 'speaking' | 'muted'
export type Rgb = readonly [number, number, number]
/** The theme's part of the picture: the bars' colour in this state and the pill's own. */
export interface VoiceInk { bars: Rgb; pill: Rgb }

const BARS = 9
const BAR_WIDTH = 3
/** From one bar's middle to the next: nine bars across the 56 px the wave has. */
const PITCH = (56 - BAR_WIDTH) / (BARS - 1)
const TALLEST = 22
/** The sun stands this far above the pill's top edge, for the shadows it throws. */
const SUN_Y = -9
const GLOW_X = 60
const GLOW_Y = 66
const RIM = 52
const BANDS = 4

type Tone = 'you' | 'bot' | 'rest'
/** The light's own colours; `hot` is the brightest a bar gets. */
const GLOW: Record<'dark' | 'light', Record<Tone, Rgb>> = {
  dark: { you: [255, 229, 206], bot: [142, 172, 255], rest: [202, 211, 226] },
  light: { you: [246, 176, 116], bot: [110, 140, 226], rest: [142, 154, 180] }
}
const HOT: Record<'dark' | 'light', Record<Tone, Rgb>> = {
  dark: { you: [255, 251, 243], bot: [214, 226, 255], rest: [226, 232, 242] },
  light: { you: [78, 54, 42], bot: [62, 86, 158], rest: [86, 97, 120] }
}
/** On a light pill a shadow is a faint grey; on a dark one it is the pill without the light. */
const DAY_SHADE: Rgb = [70, 76, 92]
const DAY_SHADOW = 0.12

const { abs, cos, exp, max, min, pow, sin } = Math
/** Moves a value toward another at a rate per second, the same at any frame rate. */
const near = (from: number, to: number, dt: number, rate: number) => from + (to - from) * (1 - exp(-dt * rate))
const bell = (x: number) => exp(-x * x)
const mix = (a: Rgb, b: Rgb, share: number): Rgb => [a[0] + (b[0] - a[0]) * share, a[1] + (b[1] - a[1]) * share, a[2] + (b[2] - a[2]) * share]
const nearRgb = (from: Rgb, to: Rgb, dt: number, rate: number) => mix(from, to, 1 - exp(-dt * rate))
const css = (rgb: Rgb, alpha = 1) => `rgba(${Math.round(rgb[0])},${Math.round(rgb[1])},${Math.round(rgb[2])},${min(1, alpha).toFixed(3)})`
const barX = (index: number) => (index - (BARS - 1) / 2) * PITCH
const barHeight = (value: number) => BAR_WIDTH + (TALLEST - BAR_WIDTH) * value

export class VoiceLight {
  /** How far the light reaches to each side of the bars' middle: the sun's furthest swing and its glow. */
  static readonly reach = 92

  private pose: VoicePose = 'muted'
  private ink: VoiceInk = { bars: [176, 182, 190], pill: [18, 18, 18] }
  private day = false
  private time = 0
  // How much of each state shows, 0 to 1, so one state melts into the next.
  private voice = 0
  private listening = 0
  private thinking = 0
  private muted = 0
  /** The loudness, quick (the light) and slow (how far the sun leans in). */
  private loud = 0
  private slow = 0
  private readonly bands = new Array<number>(BANDS).fill(0)
  private readonly bars = new Array<number>(BARS).fill(0)
  private readonly sun = { x: 0, speed: 0, light: 0.3 }
  private colour = { bars: this.ink.bars, glow: GLOW.dark.rest, hot: HOT.dark.rest }

  /** The state to show from now on, and the theme's colours in it. */
  show(pose: VoicePose, ink: VoiceInk): void {
    this.pose = pose
    this.ink = ink
    this.day = (ink.pill[0] + ink.pill[1] + ink.pill[2]) / 3 > 128
  }

  /** Moves on by `dt` seconds with the voice's `levels` (none outside `hearing` and `speaking`). */
  step(levels: readonly number[], dt: number): void {
    const is = (pose: VoicePose) => (this.pose === pose ? 1 : 0)
    const talk = is('hearing') + is('speaking')
    this.time += dt
    this.voice = near(this.voice, talk, dt, 7)
    this.listening = near(this.listening, is('listening'), dt, 5)
    this.thinking = near(this.thinking, is('thinking'), dt, 5)
    this.muted = near(this.muted, is('muted'), dt, 7)
    let loud = 0
    for (let band = 0; band < BANDS; band += 1) {
      const level = talk * (levels[band] ?? 0)
      loud = max(loud, level)
      this.bands[band] = near(this.bands[band]!, level, dt, level > this.bands[band]! ? 34 : 9)
    }
    this.loud = near(this.loud, loud, dt, loud > this.loud ? 30 : 7)
    this.slow = near(this.slow, loud, dt, loud > this.slow ? 6 : 1.7)
    const to = this.tones()
    this.colour = {
      bars: nearRgb(this.colour.bars, to.bars, dt, 9), glow: nearRgb(this.colour.glow, to.glow, dt, 7), hot: nearRgb(this.colour.hot, to.hot, dt, 7)
    }
    for (let index = 0; index < BARS; index += 1) {
      const height = this.barTarget(index)
      this.bars[index] = near(this.bars[index]!, height, dt, height > this.bars[index]! ? 32 : 11)
    }
    this.moveSun(dt)
  }

  /** Motion off: the state as it stands, at once. The bars take the voice's height; the sun and its light keep still. */
  hold(levels: readonly number[]): void {
    const talk = this.pose === 'hearing' || this.pose === 'speaking'
    this.time = 0
    this.voice = talk ? 1 : 0
    this.listening = this.pose === 'listening' ? 1 : 0
    this.thinking = this.pose === 'thinking' ? 1 : 0
    this.muted = 0
    for (let band = 0; band < BANDS; band += 1) this.bands[band] = talk ? levels[band] ?? 0 : 0
    for (let index = 0; index < BARS; index += 1) this.bars[index] = this.barTarget(index)
    this.colour = this.tones()
    this.sun.x = this.voice * this.side() * 13
    this.sun.speed = 0
    this.sun.light = this.voice * 0.7 + this.listening * 0.42 + this.thinking * 0.6
  }

  private tones() {
    const tone: Tone = this.pose === 'hearing' ? 'you' : this.pose === 'speaking' ? 'bot' : 'rest'
    const scheme = this.day ? 'light' : 'dark'
    return { bars: this.ink.bars, glow: GLOW[scheme][tone], hot: HOT[scheme][tone] }
  }

  /** The sun stands to the left of the bars for you and to the right for the bot. */
  private side(): number {
    return this.pose === 'speaking' ? 1 : -1
  }

  /** How tall a bar wants to be, 0 to 1: the voice's low bands in the middle, or the state's own quiet motion. */
  private barTarget(index: number): number {
    const t = this.time
    const out = abs(index - 4) / 4
    const at = out * (BANDS - 1)
    const low = min(BANDS - 1, Math.floor(at))
    const band = this.bands[low]! + (this.bands[min(BANDS - 1, low + 1)]! - this.bands[low]!) * (at - low)
    const talk = pow(band, 0.8) * (1.28 - 0.62 * out) * (0.8 + 0.2 * sin(t * 11 + index * 2.4) * cos(t * 4.3 - index * 1.3))
    return min(1, this.voice * talk
      + this.listening * (0.07 + 0.06 * sin(t * 1.9 - out * 1.6))
      + this.thinking * 0.6 * exp(-((index - 4 - 4.8 * sin(t * 2.5)) ** 2) / 1.9))
  }

  private moveSun(dt: number): void {
    const { sun, time: t } = this
    let weight = 0
    let lean = 0
    this.bars.forEach((height, index) => {
      weight += height ** 3
      lean += height ** 3 * (index - 4)
    })
    lean = weight > 0.001 ? lean / weight * PITCH : 0
    const side = this.side()
    const to = this.voice * (side * 13 + lean * 0.8 - side * 9 * this.slow + 3 * sin(t * 1.1))
      + this.listening * 21 * sin(t * 0.55) + this.thinking * 30 * sin(t * 2.5) + this.muted * 30
    const pull = this.thinking > 0.5 ? 120 : 26
    const drag = this.thinking > 0.5 ? 20 : 9.5
    sun.speed += (pull * (to - sun.x) - drag * sun.speed) * dt
    sun.x += sun.speed * dt
    const breath = 0.5 + 0.5 * sin(t * 1.5)
    const light = this.voice * (0.36 + 0.64 * this.loud) + this.listening * (0.38 + 0.08 * breath) + this.thinking * 0.6
    sun.light = near(sun.light, light, dt, this.loud > sun.light ? 18 : 4)
  }

  /** Draws the pill's light, the shadows and the bars. `context` is clear, with x 0 at the bars' middle. */
  draw(c: CanvasRenderingContext2D, height: number): void {
    const { sun, colour } = this
    const middle = height / 2
    const lit = min(1, sun.light * 3)
    // The sun's light on the pill.
    if (sun.light > 0.004) {
      const glow = c.createRadialGradient(0, 0, 0, 0, 0, 1)
      for (let stop = 0; stop <= 6; stop += 1) glow.addColorStop(stop / 6, css(colour.glow, 0.27 * sun.light * (1 - stop / 6) ** 2))
      c.save()
      c.translate(sun.x, 1)
      c.scale(GLOW_X, GLOW_Y)
      c.fillStyle = glow
      c.fillRect(-1, -1, 2, 2)
      c.restore()
      this.drawShadows(c, height, lit)
      // And on its rim, along the top.
      const rim = c.createLinearGradient(sun.x - RIM, 0, sun.x + RIM, 0)
      for (let stop = -8; stop <= 8; stop += 1) rim.addColorStop((stop + 8) / 16, css(colour.glow, 0.75 * sun.light * (1 - abs(stop) / 8) ** 2))
      c.fillStyle = rim
      c.fillRect(sun.x - RIM, 0, 2 * RIM, 1)
    }
    for (let index = 0; index < BARS; index += 1) {
      const value = this.bars[index]!
      const tall = barHeight(value)
      const x = barX(index)
      const light = min(1, (0.25 + 0.95 * bell((x - sun.x) / 19)) * (0.35 + 0.9 * sun.light))
      const plain = 0.5 + 0.5 * min(1, value * 1.6)
      const fill = c.createLinearGradient(0, middle - tall / 2, 0, middle + tall / 2)
      fill.addColorStop(0, css(mix(colour.bars, colour.hot, lit * light), plain + (1 - plain) * lit * light))
      fill.addColorStop(1, css(mix(colour.bars, colour.glow, lit * 0.4), plain * (1 - lit * (0.66 - 0.3 * light))))
      c.fillStyle = fill
      c.beginPath()
      c.roundRect(x - BAR_WIDTH / 2, middle - tall / 2, BAR_WIDTH, tall, BAR_WIDTH / 2)
      c.fill()
    }
  }

  /** Each bar keeps the light off the pill behind it, further out the lower you go. */
  private drawShadows(c: CanvasRenderingContext2D, height: number, lit: number): void {
    const { sun } = this
    const shade = this.day ? DAY_SHADE : this.ink.pill
    const depth = this.day ? DAY_SHADOW : 1
    const bottom = height - 1
    for (let index = 0; index < BARS; index += 1) {
      const x = barX(index)
      const top = height / 2 - barHeight(this.bars[index]!) / 2 + 1.5
      const spread = (bottom - SUN_Y) / (top - SUN_Y)
      const dark = lit * depth * (0.25 + 0.75 * bell((x - sun.x) / 40))
      const fill = c.createLinearGradient(0, top, 0, height)
      fill.addColorStop(0, css(shade, 0.95 * dark))
      fill.addColorStop(0.6, css(shade, 0.75 * dark))
      fill.addColorStop(1, css(shade, 0.4 * dark * depth))
      c.fillStyle = fill
      c.beginPath()
      c.moveTo(x - 1.4, top)
      c.lineTo(x + 1.4, top)
      c.lineTo(sun.x + (x + 1.4 - sun.x) * spread, bottom)
      c.lineTo(sun.x + (x - 1.4 - sun.x) * spread, bottom)
      c.fill()
    }
  }
}
