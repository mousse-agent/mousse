import { useCallback, useEffect, useRef, useState, type CSSProperties, type FocusEvent, type KeyboardEvent, type MouseEvent } from 'react'
import { AudioWave, ChevronDown, MessageSquare, Mic, MoreHorizontal } from '../lib/icons'
import { PillBead } from './PillBead'
import { PillComposer } from './PillComposer'
import { PillDictationBar } from './PillDictationBar'
import { PillDictationToast } from './PillDictationToast'
import { PillMeetingBar } from './PillMeetingBar'
import { PillMeetingCard } from './PillMeetingCard'
import { PillMeetingNotice } from './PillMeetingNotice'
import { PillBotMenu, PillMoreMenu } from './PillMenus'
import { PillToast } from './PillToast'
import { PillVoiceBar, PillVoiceNotice } from './PillVoiceBar'
import { currentPillBot, MOUSSE_FACE } from './pillBots'
import {
  BEAD_INSET, BOT_MENU_WIDTH, COMPOSER_WIDTH, MEETING_CARD_WIDTH, MORE_MENU_WIDTH, beadBox, beadDiameter, composerHeightOf, menuPlacement, quickChatPlacement
} from './pillLayout'
import { cancelPillDictation, startPillDictation, usePillDictationStore } from './pillDictation'
import { closeMeetingCard, openMeetingCard, usePillMeetingStore } from './pillMeeting'
import { useFaceDrag } from './pillDrag'
import { pillLayoutIn, pillMenuHeight, pillSizeRequest, usePillStore } from './pillStore'
import { usePillShape } from './pillShape'
import { endPillVoice, startPillVoice, usePillVoiceStore } from './pillVoice'
import { closeQuickChat, openQuickChat, timeOutQuickChatToast, useQuickChatStore, type QuickChatToast } from './quickChatStore'

const run = (action: () => Promise<void>, what: string) => {
  void action().catch((error: unknown) => console.error(`The pill could not ${what}:`, error))
}

/**
 * A finished reply's toast leaves after `seconds` (`settings.pill.toastSeconds`) while nobody is on it. The timer
 * exists only while such a toast shows (rule 11).
 */
function useToastTimer(toast: QuickChatToast | null, shown: boolean, held: boolean, seconds: number): void {
  const due = shown && !held && toast?.status === 'done' && !toast.ask && !toast.waiting
  useEffect(() => {
    if (!due) return
    const timer = setTimeout(timeOutQuickChatToast, seconds * 1000)
    return () => clearTimeout(timer)
  }, [due, seconds])
}

/** Whether keyboard focus, not a click, is on something inside the element. */
function keyboardIn(element: Element): boolean {
  const active = document.activeElement
  if (!active || !element.contains(active) || !document.hasFocus()) return false
  try {
    return active.matches(':focus-visible')
  } catch {
    return false
  }
}

/**
 * The pill at rest: the bot's face in the bead. Hovered, the bead grows into a capsule with the arrow that opens the bot
 * list, Quick chat and More. Nothing here takes focus (rule 10), and nothing moves while it rests (rule 11). Quick chat
 * (a click on the face, its hover button or its shortcut) grows the bead into the composer, with the reply toast on the
 * side main gives room on; a reply that comes after Quick chat closed shows beside the bead. Voice chat (its hover
 * button or its shortcut) puts the voice bar in the composer's place, with the same toast, and takes no focus.
 * Dictation (its hover button or its shortcut) puts the recorder there, takes no focus either, and says how it ended in
 * a toast beside the bead. Meeting notes (More, or its shortcut) opens the start card beside the bead; Start puts the
 * recording bar in the composer's place, and how it ended shows in a toast.
 *
 * The window is a fixed frame around the bead (main's `placeFrame`) and never moves or resizes for any of this: the page
 * lays each state out on a stage inside the frame, on the side with room, with the bead at its spot. The window takes
 * clicks only on what the stage draws (`usePillShape`).
 */
export function PillApp() {
  const state = usePillStore()
  const { look, signs, hovered, menu, bots, frame, panel } = state
  const toast = useQuickChatStore((quick) => quick.toast)
  const quickChat = state.mode === 'quickChat'
  const voice = usePillVoiceStore((store) => (state.mode === 'voice' ? store.snapshot : null))
  const notice = usePillVoiceStore((store) => store.notice)
  const meetingPhase = usePillMeetingStore((store) => (state.mode === 'meeting' ? store.phase : null))
  const meetingNotice = usePillMeetingStore((store) => store.notice)
  // Meeting notes: the start card beside the bead (Start pressed and still starting, too), then the recording bar.
  const meetingCard = meetingPhase === 'card' || meetingPhase === 'starting'
  const meetingBar = meetingPhase !== null && !meetingCard
  const dictating = state.mode === 'dictation'
  const dictationToast = usePillDictationStore((store) => store.toast)
  const keptText = usePillDictationStore((store) => store.kept)
  const missingSpeech = usePillDictationStore((store) => store.missing.at(-1))
  const hearingMissing = usePillDictationStore((store) => store.hearing)
  // A meeting notice takes the place of every other toast beside the pill; the start card says its own errors.
  const meetingNoticeShown = meetingNotice !== null && menu === null && !meetingCard && !dictating
  // How dictation ended, or why it could not start, shows at once in the reply's place: beside the bead at rest, above
  // Quick chat's composer or voice chat's bar otherwise (rules 7 and 14).
  const dictationToastShown = (dictationToast !== null || keptText !== null || missingSpeech !== undefined) && !dictating && menu === null && !meetingNoticeShown
  // Quick chat's composer, the voice bar or the meeting bar: the toast sits beside it.
  const panelOpen = quickChat || voice !== null || meetingBar
  // The pointer or focus on the toast, or focus anywhere in the pill (the composer), keeps a reply on screen.
  const [toastHeld, setToastHeld] = useState(false)
  const [focusInside, setFocusInside] = useState(false)
  // Closing gives focus back to the app behind; the field it was in is gone, which a blur does not always say.
  useEffect(() => {
    if (!quickChat) setFocusInside(false)
  }, [quickChat])
  // A voice notice takes the toast's place beside the bead.
  const toastShown = toast?.shown === 'shown' && (panelOpen || menu === null) && !notice && !dictating && !dictationToastShown && !meetingNoticeShown
  // Voice chat holds the reply on screen as the composer's focus does: it is still being spoken, or answered aloud.
  useToastTimer(toast, toastShown, toastHeld || focusInside || voice !== null, look.toastSeconds)
  const onToastHeight = useCallback((height: number) => usePillStore.getState().setPanel({ toastHeight: height }), [])
  const onComposerHeight = useCallback((height: number) => usePillStore.getState().setPanel({ composerHeight: height }), [])
  const onCardHeight = useCallback((height: number) => usePillStore.getState().setPanel({ cardHeight: height }), [])
  const box = beadBox(look.size)
  const diameter = beadDiameter(look.size)
  const bot = currentPillBot(bots, look.botId, state.elsewhereUnread)
  const face = bot ?? MOUSSE_FACE
  // This state's stage in the frame, laid out as main once laid out the window: the bead stays at its frame spot.
  const stage = pillLayoutIn(frame, pillSizeRequest(state), window.devicePixelRatio || 1)
  const content = stage.content
  const stageRef = useRef<HTMLDivElement>(null)
  usePillShape(stageRef)
  // The start card keeps the bead as it is: its buttons would only lead away from the card.
  const expanded = (hovered || menu !== null) && content.width > box && !meetingCard
  const menuShown = menu !== null && content.menuSide !== undefined
  const mirrored = expanded && content.beadX > 0
  // Faded at rest; solid while hovered, while a menu is open, while it waits for you, records or dictates, and while
  // meeting notes show.
  const faded = !hovered && menu === null && !signs.waiting && !signs.recording && !dictating && meetingPhase === null

  const capsuleStyle: CSSProperties = mirrored
    ? { top: content.beadY + BEAD_INSET, right: content.width - content.beadX - box + BEAD_INSET }
    : { top: content.beadY + BEAD_INSET, left: content.beadX + BEAD_INSET }
  const menuStyle = (width: number): CSSProperties => {
    const { left, top } = menuPlacement(content, box, width, pillMenuHeight(state))
    return { position: 'absolute', left, top }
  }
  const closeMenu = () => state.toggleMenu(null)
  // Pressing the face and moving it drags the pill, as the ring around it does; a press alone is the face's click.
  const faceDrag = useFaceDrag(menu === null && !meetingCard, menu ? closeMenu : meetingCard ? closeMeetingCard : openQuickChat)
  // The ring drags the same way. A native drag region would stop at the screen's edge with the frame, short of the bead.
  const ringDrag = useFaceDrag(true, () => undefined)
  const openMore = (event: MouseEvent) => {
    event.preventDefault()
    state.toggleMenu('more')
  }
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || event.defaultPrevented) return
    if (quickChat) {
      event.preventDefault()
      closeQuickChat()
    } else if (voice) {
      event.preventDefault()
      endPillVoice()
    } else if (dictating) {
      event.preventDefault()
      cancelPillDictation()
    } else if (meetingPhase === 'card') {
      event.preventDefault()
      closeMeetingCard()
    }
  }
  const onBlur = (event: FocusEvent) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocusInside(false)
  }

  // Quick chat's composer and toast, placed on the side main chose; a toast at rest sits beside the bead as a menu does.
  const quickPlace = quickChatPlacement(content, look.size, voice || dictating || meetingBar ? 0 : panel.composerHeight, panel.toastHeight)
  const cardPlace = menuPlacement(content, box, MEETING_CARD_WIDTH, panel.cardHeight)
  const toastPlaced = content.menuSide !== undefined
  const restToast = menuPlacement(content, box, COMPOSER_WIDTH, panel.toastHeight)
  const toastStyle: CSSProperties = panelOpen
    ? { position: 'absolute', left: quickPlace.left, top: quickPlace.toastTop, width: COMPOSER_WIDTH }
    : { position: 'absolute', left: restToast.left, top: restToast.top, width: COMPOSER_WIDTH }

  return (
    <div
      className="pill-root"
      data-mode={state.mode}
      data-faded={faded ? 'true' : undefined}
      style={{
        '--pill-rest-opacity': look.restOpacity,
        '--pill-bead': `${diameter}px`,
        '--pill-composer-min': `${composerHeightOf(look.size, 0)}px`
      } as CSSProperties}
    >
      <div
        ref={stageRef}
        className="pill-stage"
        style={{ left: stage.left, top: stage.top, width: content.width, height: content.height }}
        onPointerLeave={(event) => {
          // A keyboard on the buttons keeps them, wherever the pointer goes.
          if (!keyboardIn(event.currentTarget)) state.hoverOut()
        }}
        onKeyDown={onKeyDown}
        onFocus={() => setFocusInside(true)}
        onBlur={(event) => {
          onBlur(event)
          const root = event.currentTarget
          if (!root.contains(event.relatedTarget as Node | null) && !root.matches(':hover')) state.hoverOut()
        }}
      >
        {/* The bead's outer ring moves the pill, as the face does. It goes while a menu or the composer is open, so the way to them stays inside the page. */}
        {menu === null && !panelOpen && !dictating && <div className="pill-drag" style={{ left: content.beadX, top: content.beadY, width: box, height: box }} {...ringDrag} />}
        {toast && toastShown && (
          <PillToast toast={toast} style={toastStyle} placed={toastPlaced} onHeight={onToastHeight} onHold={setToastHeld} />
        )}
        {notice && !panelOpen && menu === null && !dictating && !dictationToastShown && !meetingNoticeShown && (
          <PillVoiceNotice notice={notice} style={toastStyle} placed={toastPlaced} onHeight={onToastHeight} />
        )}
        {dictationToastShown && (
          <PillDictationToast
            toast={dictationToast}
            kept={keptText}
            missing={missingSpeech}
            hearing={hearingMissing}
            style={toastStyle}
            placed={toastPlaced}
            seconds={look.toastSeconds}
            transient={state.mode !== 'rest'}
            onHeight={onToastHeight}
          />
        )}
        {meetingNotice && meetingNoticeShown && (
          <PillMeetingNotice notice={meetingNotice} style={toastStyle} placed={toastPlaced} onHeight={onToastHeight} />
        )}
        {meetingCard && (
          <PillMeetingCard style={{ position: 'absolute', left: cardPlace.left, top: cardPlace.top }} placed={content.menuSide !== undefined} onHeight={onCardHeight} />
        )}
        {quickChat ? (
          <PillComposer
            name={face.name}
            look={face.look}
            builtIn={!bot || (bot.builtIn === 'mousse' && !bot.lives)}
            signs={signs}
            diameter={diameter}
            height={composerHeightOf(look.size, panel.composerHeight)}
            mirrored={content.beadX > 0}
            alignEnd={content.menuSide === 'above'}
            style={{ position: 'absolute', left: quickPlace.left, top: quickPlace.composerTop, width: COMPOSER_WIDTH }}
            onHeight={onComposerHeight}
          />
        ) : voice ? (
          <PillVoiceBar
            name={face.name}
            look={face.look}
            signs={signs}
            diameter={diameter}
            height={composerHeightOf(look.size, 0)}
            mirrored={content.beadX > 0}
            snapshot={voice}
            style={{ position: 'absolute', left: quickPlace.left, top: quickPlace.composerTop, width: COMPOSER_WIDTH }}
          />
        ) : dictating ? (
          <PillDictationBar
            name={face.name}
            look={face.look}
            signs={signs}
            diameter={diameter}
            height={composerHeightOf(look.size, 0)}
            mirrored={content.beadX > 0}
            style={{ position: 'absolute', left: quickPlace.left, top: quickPlace.composerTop, width: COMPOSER_WIDTH }}
          />
        ) : meetingBar ? (
          <PillMeetingBar
            name={face.name}
            look={face.look}
            signs={signs}
            diameter={diameter}
            height={composerHeightOf(look.size, 0)}
            mirrored={content.beadX > 0}
            style={{ position: 'absolute', left: quickPlace.left, top: quickPlace.composerTop, width: COMPOSER_WIDTH }}
          />
        ) : <div
          className="pill-capsule"
          data-expanded={expanded ? 'true' : undefined}
          data-mirrored={mirrored ? 'true' : undefined}
          style={capsuleStyle}
          onPointerEnter={() => state.hoverIn()}
          onFocus={(event) => { if (keyboardIn(event.currentTarget)) state.hoverIn(true) }}
          onContextMenu={openMore}
        >
          <span className="pill-face-hit" {...faceDrag}>
            <PillBead name={face.name} look={face.look} signs={signs} diameter={diameter} />
          </span>
          {expanded && (
            <>
              <button
                type="button"
                className="pill-arrow"
                aria-label="Choose the pill's bot"
                aria-haspopup="menu"
                aria-expanded={menu === 'bots'}
                title="Choose the pill's bot"
                onClick={() => state.toggleMenu('bots')}
              >
                <ChevronDown size={12} strokeWidth={2} aria-hidden="true" />
              </button>
              <button type="button" className="pill-button" aria-label="Quick chat" title="Quick chat" onClick={openQuickChat}>
                <MessageSquare size={16} strokeWidth={1.8} aria-hidden="true" />
              </button>
              <button type="button" className="pill-button" aria-label="Voice chat" title="Voice chat" onClick={startPillVoice}>
                <AudioWave size={16} strokeWidth={1.8} aria-hidden="true" />
              </button>
              <button type="button" className="pill-button" aria-label="Dictate" title="Dictate into the app in front" onClick={startPillDictation}>
                <Mic size={16} strokeWidth={1.8} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="pill-button"
                aria-label="More"
                aria-haspopup="menu"
                aria-expanded={menu === 'more'}
                title="More"
                onClick={() => state.toggleMenu('more')}
              >
                <MoreHorizontal size={16} strokeWidth={1.8} aria-hidden="true" />
              </button>
            </>
          )}
        </div>}
        {menuShown && menu === 'bots' && (
          <PillBotMenu bots={bots} currentId={bot?.id ?? null} style={menuStyle(BOT_MENU_WIDTH)} onChoose={(chosen) => void state.chooseBot(chosen)} onClose={closeMenu} />
        )}
        {menuShown && menu === 'more' && (
          <PillMoreMenu
            name={face.name}
            look={face.look}
            style={menuStyle(MORE_MENU_WIDTH)}
            onMeetingNotes={() => { closeMenu(); openMeetingCard() }}
            onOpenMousse={() => { closeMenu(); run(() => window.mousse.pill.openMousse(), 'open Mousse') }}
            onHide={() => { closeMenu(); run(() => window.mousse.pill.hide(), 'hide') }}
            onQuit={() => { closeMenu(); run(() => window.mousse.pill.quit(), 'quit Mousse') }}
            onClose={closeMenu}
          />
        )}
      </div>
    </div>
  )
}
