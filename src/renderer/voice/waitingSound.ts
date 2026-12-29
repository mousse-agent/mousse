// The quiet sound voice chat makes while it waits for a reply, so a long wait does not sound like a crash: two soft pips
// and a pause, over and over, on the two notes of a dial tone. To change the sound, change only this file.

/** From the moment the wait begins to the first pip. */
const FIRST_S = 0.5
/** From one pair of pips to the next, and where in it each pip starts. */
const EVERY_S = 1.7
const PIPS_AT_S = [0, 0.28]
/** Notes much lower than these pass for a voice. */
const NOTES_HZ = [350, 440]
/** How loud each note is, of a reply's voice. */
const PEAK = 0.14
const ATTACK_S = 0.03
const DECAY_S = 0.24
/** How long it takes to fade out when the reply starts or the person speaks. */
const FADE_S = 0.12

/** One pair of pips and the pause after it. */
function pair(sampleRate: number): Float32Array<ArrayBuffer> {
  const out = new Float32Array(Math.round(EVERY_S * sampleRate))
  for (const pip of PIPS_AT_S) {
    const from = Math.round(pip * sampleRate)
    for (let at = 0; at < (ATTACK_S + DECAY_S) * sampleRate; at++) {
      const now = at / sampleRate
      const level = PEAK * (now < ATTACK_S ? now / ATTACK_S : 0.001 ** ((now - ATTACK_S) / DECAY_S))
      for (const hz of NOTES_HZ) out[from + at]! += Math.sin(2 * Math.PI * hz * now) * level
    }
  }
  return out
}

/** Sounds through `context` until the returned stop is called. The audio clock times it, so it keeps its pace in a hidden window. */
export function playWaitingSound(context: BaseAudioContext): () => void {
  const sound = pair(context.sampleRate)
  const source = context.createBufferSource()
  source.buffer = context.createBuffer(1, sound.length, context.sampleRate)
  source.buffer.copyToChannel(sound, 0)
  source.loop = true
  const out = context.createGain()
  source.connect(out).connect(context.destination)
  source.start(context.currentTime + FIRST_S)
  return () => {
    const now = context.currentTime
    source.onended = () => out.disconnect()
    source.stop(now + FADE_S)
    out.gain.setTargetAtTime(0, now, FADE_S / 4)
  }
}
