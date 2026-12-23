import { useEffect, useLayoutEffect, useRef } from 'react'
import { watchOffscreen } from '../lib/offscreenMotion'

/**
 * The empty thread's glow (ambient-glow.css): a box pinned to the composer that holds the two wave layers.
 * While no one can see it (lib/offscreenMotion.ts: the window hidden or not focused, or a dialog, the search palette or
 * first-run setup over the chat), it marks the chat data-ambient-rest, which holds the glow, the composer's rim and the
 * logo's swirl and liquid where they are and drops the waves' will-change, so their layers can be let go. An unfocused
 * window then draws nothing, and a dialog's full-window blur is not drawn again on every frame of the glow. It also rests after
 * IDLE_REST_MS without pointer or keyboard input, so a focused window left on an empty thread stops drawing;
 * the next input starts it again.
 */
const IDLE_REST_MS = 30_000
const ACTIVITY_EVENTS = ['pointermove', 'pointerdown', 'keydown', 'wheel'] as const

export function AmbientGlow({ since }: { since?: number } = {}) {
  const ref = useRef<HTMLDivElement>(null)

  // A glow that takes another's place (the real chat after the warm start's) carries on its loop from `since`
  // (performance.now()), so the waves and the composer's rim do not jump back to their start.
  useLayoutEffect(() => {
    const chat = ref.current?.closest<HTMLElement>('.chat--empty')
    if (!chat || since === undefined) return
    chat.style.setProperty('--ambient-glow-delay', `${-Math.max(0, performance.now() - since)}ms`)
    return () => { chat.style.removeProperty('--ambient-glow-delay') }
  }, [since])

  useEffect(() => {
    const glow = ref.current
    const chat = glow?.closest('.chat--empty')
    if (!glow || !chat) return
    let idle = false
    let unseen = false
    let idleTimer: ReturnType<typeof setTimeout> | undefined
    const update = () => chat.toggleAttribute('data-ambient-rest', idle || unseen)
    const startIdleTimer = () => {
      clearTimeout(idleTimer)
      idleTimer = setTimeout(() => { idle = true; update() }, IDLE_REST_MS)
    }
    const onActivity = () => {
      startIdleTimer()
      if (idle) { idle = false; update() }
    }
    update()
    startIdleTimer()
    for (const name of ACTIVITY_EVENTS) window.addEventListener(name, onActivity, { capture: true, passive: true })
    const unwatch = watchOffscreen(glow, (offscreen) => { unseen = offscreen; update() })
    return () => {
      clearTimeout(idleTimer)
      for (const name of ACTIVITY_EVENTS) window.removeEventListener(name, onActivity, { capture: true })
      unwatch()
      chat.removeAttribute('data-ambient-rest')
    }
  }, [])

  return (
    <div ref={ref} className="ambient-glow" aria-hidden="true">
      <span className="ambient-glow-wave ambient-glow-wave--a" />
      <span className="ambient-glow-wave ambient-glow-wave--b" />
    </div>
  )
}
