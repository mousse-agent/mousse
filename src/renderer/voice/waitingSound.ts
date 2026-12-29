// The quiet sound voice chat makes while it waits for a reply, so a long wait does not sound like a crash. To change the
// sound, change only this file.

/** From the moment the wait begins to the first beep, and from one beep to the next: each gap is longer than the last. */
const FIRST_S = 1.5
const GAP_S = 2.2
const GAP_GROWS = 1.25
const LONGEST_GAP_S = 5
/** The first beep of a wait is a little higher than those after it. */
const FIRST_HZ = 740
const NEXT_HZ = 660
/** How loud it is, of a reply's voice. */
const PEAK = 0.22
const ATTACK_S = 0.012
const DECAY_S = 0.22
const LOW_PASS_HZ = 1600
/** How long it takes to fade out when the reply starts or the person speaks. */
const FADE_S = 0.12

/** Beeps through `context` until the returned stop is called. The audio clock times it, so it keeps its pace in a hidden window. */
export function playWaitingSound(context: BaseAudioContext): () => void {
  const out = context.createGain()
  const lowPass = context.createBiquadFilter()
  lowPass.type = 'lowpass'
  lowPass.frequency.value = LOW_PASS_HZ
  lowPass.connect(out).connect(context.destination)
  let next: OscillatorNode
  const beep = (at: number, hz: number, gap: number) => {
    const tone = context.createOscillator()
    const loudness = context.createGain()
    tone.frequency.value = hz
    loudness.gain.setValueAtTime(0, at)
    loudness.gain.linearRampToValueAtTime(PEAK, at + ATTACK_S)
    loudness.gain.exponentialRampToValueAtTime(0.0001, at + ATTACK_S + DECAY_S)
    tone.connect(loudness).connect(lowPass)
    tone.start(at)
    tone.stop(at + ATTACK_S + DECAY_S)
    tone.onended = () => beep(at + gap, NEXT_HZ, Math.min(gap * GAP_GROWS, LONGEST_GAP_S))
    next = tone
  }
  beep(context.currentTime + FIRST_S, FIRST_HZ, GAP_S)
  return () => {
    const now = context.currentTime
    next.onended = () => out.disconnect()
    next.stop(now + FADE_S)
    out.gain.setTargetAtTime(0, now, FADE_S / 4)
  }
}
