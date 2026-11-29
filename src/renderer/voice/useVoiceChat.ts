import { useCallback, useEffect, useRef, useState } from 'react'
import { ipcErrorMessage } from '../utils/voiceErrors'
import type { VoiceSession, VoiceSessionSnapshot } from './VoiceSession'
import type { VoiceTarget } from './voiceTarget'

/** The conversation a composer offers voice chat for. */
export interface VoiceChatSource {
  /** The thread or bot on screen. Voice chat ends when it changes, so it never listens for one that is not shown. */
  key: string
  /** Made when voice chat starts, from the conversation's own Send path (rule 6). */
  target: () => VoiceTarget | Promise<VoiceTarget>
}

export interface VoiceChat {
  /** What the running session shows; null when voice chat is not running. */
  snapshot: VoiceSessionSnapshot | null
  /** Why voice chat stopped or a turn failed, until dismissed. */
  error: string | null
  start: () => void
  end: () => void
  setMuted: (muted: boolean) => void
  sendNow: () => void
  interrupt: () => void
  dismissError: () => void
}

/**
 * One voice chat for one composer. The session's code loads on the first start, so a composer that never starts voice
 * chat costs nothing (rule 11). It ends on End, Esc, a change of conversation and unmount.
 */
export function useVoiceChat(source: VoiceChatSource | undefined): VoiceChat {
  const [snapshot, setSnapshot] = useState<VoiceSessionSnapshot | null>(null)
  const [error, setError] = useState<string | null>(null)
  const sessionRef = useRef<VoiceSession | null>(null)
  // Bumped by every start and end: a start that finishes loading after an end, or after a newer start, does nothing.
  const generationRef = useRef(0)
  const shownErrorRef = useRef<string | undefined>(undefined)
  const sourceRef = useRef(source)
  sourceRef.current = source

  const end = useCallback(() => {
    generationRef.current++
    const session = sessionRef.current
    sessionRef.current = null
    session?.end()
    setSnapshot(null)
  }, [])

  const start = useCallback(() => {
    const current = sourceRef.current
    if (!current || sessionRef.current) return
    const generation = ++generationRef.current
    shownErrorRef.current = undefined
    setError(null)
    setSnapshot({ state: 'starting', partial: '', levels: null })
    void (async () => {
      try {
        const [{ VoiceSession }, target, settings] = await Promise.all([
          import('./VoiceSession'),
          current.target(),
          window.mousse.settings.get().catch(() => undefined)
        ])
        if (generation !== generationRef.current) return
        const session: VoiceSession = new VoiceSession({
          target,
          ...(settings?.pill?.voice ? { settings: settings.pill.voice } : {}),
          onChange: (next) => {
            if (sessionRef.current !== session) return
            if (next.error !== shownErrorRef.current) {
              shownErrorRef.current = next.error
              setError(next.error ?? null)
            }
            if (next.state === 'ended') {
              sessionRef.current = null
              setSnapshot(null)
            } else setSnapshot(next)
          }
        })
        sessionRef.current = session
        await session.start()
      } catch (cause) {
        if (generation !== generationRef.current) return
        sessionRef.current?.end()
        sessionRef.current = null
        setSnapshot(null)
        setError(ipcErrorMessage(cause) || 'Voice chat could not start')
      }
    })()
  }, [])

  // A different conversation, or none: the old one's voice chat ends.
  const key = source?.key
  useEffect(() => end, [key, end])

  const active = snapshot !== null
  useEffect(() => {
    if (!active) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) end()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [active, end])

  return {
    snapshot,
    error,
    start,
    end,
    setMuted: useCallback((muted: boolean) => sessionRef.current?.setMuted(muted), []),
    sendNow: useCallback(() => sessionRef.current?.sendNow(), []),
    interrupt: useCallback(() => sessionRef.current?.interrupt(), []),
    dismissError: useCallback(() => setError(null), [])
  }
}
