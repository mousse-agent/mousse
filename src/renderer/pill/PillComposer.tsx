import { useEffect, useLayoutEffect, useRef, type CSSProperties, type KeyboardEvent } from 'react'
import { ArrowUp, Square } from '../lib/icons'
import type { BotLook } from '../../shared/bots/personal/look'
import { PillBead } from './PillBead'
import { usePillStore, type PillSigns } from './pillStore'
import { closeQuickChat, quickChatBotChanged, recallQuickChatToast, sendQuickChat, stopQuickChat, useQuickChatStore } from './quickChatStore'

/**
 * Quick chat's composer: the bot composer with the bot's face in its left slot, the field, and Send (Stop while the
 * reply runs). It grows taller with the words, never wider, up to seven lines. A click on the face or Esc ends Quick
 * chat. The field takes focus when it opens: the pill asked main for it (rule 10).
 */
export function PillComposer({ name, look, builtIn, signs, diameter, height, mirrored, alignEnd, style, onHeight }: {
  name: string
  look: BotLook
  /** The built-in Mousse says "Ask anything"; a bot of the owner's says "Message <name>". */
  builtIn: boolean
  signs: PillSigns
  diameter: number
  /** The composer's height, as the pill asked main for it. */
  height: number
  /** The pill is at the right of the screen: the face is on the right and the composer grows to its left. */
  mirrored: boolean
  /** The composer grows upward: the face and Send stay on the last line, as in the bot composer. */
  alignEnd: boolean
  style: CSSProperties
  /** The field's height for its words, measured as they change. */
  onHeight(height: number): void
}) {
  const draft = useQuickChatStore((state) => state.draft)
  const setDraft = useQuickChatStore((state) => state.setDraft)
  const toast = useQuickChatStore((state) => state.toast)
  const creating = useQuickChatStore((state) => state.creating)
  const botId = useQuickChatStore((state) => state.botId ?? state.chatBotId)
  // A reply still running for a bot the pill no longer shows is not this Quick chat's: Send starts the new bot's.
  const botChanged = usePillStore((pill) => quickChatBotChanged(botId, pill))
  const field = useRef<HTMLTextAreaElement>(null)
  const running = toast?.status === 'working' && !botChanged
  const ready = draft.trim().length > 0 && !running && !creating

  useEffect(() => {
    field.current?.focus()
  }, [])

  // The field's height for its words: shrunk to nothing, it reports what its words need.
  useLayoutEffect(() => {
    const element = field.current
    if (!element) return
    const shown = element.style.height
    element.style.height = '0px'
    const wanted = element.scrollHeight
    element.style.height = shown
    onHeight(wanted)
  }, [draft, onHeight])

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return
    event.preventDefault()
    void sendQuickChat()
  }

  return (
    <div
      className="pill-composer"
      data-mirrored={mirrored ? 'true' : undefined}
      data-align={alignEnd ? 'end' : 'start'}
      style={{ ...style, height }}
    >
      <button type="button" className="pill-composer-face" aria-label="End Quick chat" title="End Quick chat · Esc" onClick={closeQuickChat}>
        <PillBead name={name} look={look} signs={signs} diameter={diameter} />
      </button>
      <textarea
        ref={field}
        className="pill-composer-field"
        aria-label={builtIn ? 'Ask anything' : `Message ${name}`}
        placeholder={builtIn ? 'Ask anything' : `Message ${name}`}
        rows={1}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={onKeyDown}
        onFocus={recallQuickChatToast}
      />
      {running ? (
        <button type="button" className="pill-send" data-stop="true" aria-label="Stop" title="Stop" onClick={stopQuickChat}>
          <Square size={14} strokeWidth={2} fill="currentColor" aria-hidden="true" />
        </button>
      ) : (
        <button
          type="button"
          className="pill-send"
          data-ready={ready ? 'true' : undefined}
          aria-label="Send"
          title="Send"
          disabled={!ready}
          onClick={() => void sendQuickChat()}
        >
          <ArrowUp size={16} strokeWidth={2} aria-hidden="true" />
        </button>
      )}
    </div>
  )
}
