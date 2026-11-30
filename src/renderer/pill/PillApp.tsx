import { useCallback, useEffect, useState, type CSSProperties, type FocusEvent, type KeyboardEvent, type MouseEvent } from 'react'
import { AudioWave, ChevronDown, MessageSquare, Mic, MoreHorizontal } from '../lib/icons'
import { PillBead } from './PillBead'
import { PillComposer } from './PillComposer'
import { PillDictationBar } from './PillDictationBar'
import { PillDictationToast } from './PillDictationToast'
import { PillBotMenu, PillMoreMenu } from './PillMenus'
import { PillToast } from './PillToast'
import { PillVoiceBar, PillVoiceNotice } from './PillVoiceBar'
import { currentPillBot, MOUSSE_FACE } from './pillBots'
import {
  BEAD_INSET, BOT_MENU_WIDTH, COMPOSER_WIDTH, MORE_MENU_WIDTH, beadBox, beadDiameter, composerHeightOf, menuPlacement, quickChatPlacement
} from './pillLayout'
import { cancelPillDictation, startPillDictation, usePillDictationStore } from './pillDictation'
import { pillMenuHeight, usePillStore } from './pillStore'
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
  const due = shown && !held && toast?.status === 'done' && !toast.ask
  useEffect(() => {
    if (!due) return
    const timer = setTimeout(timeOutQuickChatToast, seconds * 1000)
    return () => clearTimeout(timer)
  }, [due, seconds])
}

/**
 * The pill at rest: the bot's face in the bead. Hovered, the bead grows into a capsule with the arrow that opens the bot
 * list, Quick chat and More. Nothing here takes focus (rule 10), and nothing moves while it rests (rule 11). Quick chat
 * (a click on the face, its hover button or its shortcut) grows the bead into the composer, with the reply toast on the
 * side main gives room on; a reply that comes after Quick chat closed shows beside the bead. Voice chat (its hover
 * button or its shortcut) puts the voice bar in the composer's place, with the same toast, and takes no focus.
 * Dictation (its hover button or its shortcut) puts the recorder there, takes no focus either, and says how it ended in
 * a toast beside the bead.
 */
export function PillApp() {
  const state = usePillStore()
  const { look, signs, hovered, menu, bots, content, panel } = state
  const toast = useQuickChatStore((quick) => quick.toast)
  const quickChat = state.mode === 'quickChat'
  const voice = usePillVoiceStore((store) => (state.mode === 'voice' ? store.snapshot : null))
  const notice = usePillVoiceStore((store) => store.notice)
  const dictating = state.mode === 'dictation'
  const dictationToast = usePillDictationStore((store) => store.toast)
  const keptText = usePillDictationStore((store) => store.kept)
  // How dictation ended, or why it could not start, shows at once in the reply's place: beside the bead at rest, above
  // Quick chat's composer or voice chat's bar otherwise (rules 7 and 14).
  const dictationToastShown = (dictationToast !== null || keptText !== null) && !dictating && menu === null
  // Quick chat's composer or the voice bar: the toast sits beside it.
  const panelOpen = quickChat || voice !== null
  // The pointer or focus on the toast, or focus anywhere in the pill (the composer), keeps a reply on screen.
  const [toastHeld, setToastHeld] = useState(false)
  const [focusInside, setFocusInside] = useState(false)
  // Closing gives focus back to the app behind; the field it was in is gone, which a blur does not always say.
  useEffect(() => {
    if (!quickChat) setFocusInside(false)
  }, [quickChat])
  // A voice notice takes the toast's place beside the bead.
  const toastShown = toast?.shown === 'shown' && (panelOpen || menu === null) && !notice && !dictating && !dictationToastShown
  // Voice chat holds the reply on screen as the composer's focus does: it is still being spoken, or answered aloud.
  useToastTimer(toast, toastShown, toastHeld || focusInside || voice !== null, look.toastSeconds)
  const onToastHeight = useCallback((height: number) => usePillStore.getState().setPanel({ toastHeight: height }), [])
  const onComposerHeight = useCallback((height: number) => usePillStore.getState().setPanel({ composerHeight: height }), [])
  const box = beadBox(look.size)
  const diameter = beadDiameter(look.size)
  const bot = currentPillBot(bots, look.botId)
  const face = bot ?? MOUSSE_FACE
  // Expanded parts show once main has made the window room for them, so they never draw clipped.
  const expanded = (hovered || menu !== null) && content.width > box
  // A menu shows once main has returned the window for it, which names the side it goes on.
  const menuShown = menu !== null && content.menuSide !== undefined
  const mirrored = expanded && content.beadX > 0
  // Faded at rest; solid while hovered, while a menu is open, while it waits for you, records or dictates.
  const faded = !hovered && menu === null && !signs.waiting && !signs.recording && !dictating

  const capsuleStyle: CSSProperties = mirrored
    ? { top: content.beadY + BEAD_INSET, right: content.width - content.beadX - box + BEAD_INSET }
    : { top: content.beadY + BEAD_INSET, left: content.beadX + BEAD_INSET }
  const menuStyle = (width: number): CSSProperties => {
    const { left, top } = menuPlacement(content, box, width, pillMenuHeight(state))
    return { position: 'absolute', left, top }
  }
  const closeMenu = () => state.toggleMenu(null)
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
    }
  }
  const onBlur = (event: FocusEvent) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocusInside(false)
  }

  // Quick chat's composer and toast, placed on the side main chose; a toast at rest sits beside the bead as a menu does.
  const quickPlace = quickChatPlacement(content, look.size, voice || dictating ? 0 : panel.composerHeight, panel.toastHeight)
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
      onPointerLeave={() => {
        state.setHovered(false)
        if (menu) closeMenu()
      }}
      onKeyDown={onKeyDown}
      onFocus={() => setFocusInside(true)}
      onBlur={onBlur}
    >
      {/* The bead's outer ring moves the pill. It goes while a menu or the composer is open, so the way to them stays inside the page. */}
      {menu === null && !panelOpen && !dictating && <div className="pill-drag" style={{ left: content.beadX, top: content.beadY, width: box, height: box }} />}
      {toast && toastShown && (
        <PillToast toast={toast} style={toastStyle} placed={toastPlaced} onHeight={onToastHeight} onHold={setToastHeld} />
      )}
      {notice && !panelOpen && menu === null && !dictating && !dictationToastShown && (
        <PillVoiceNotice notice={notice} style={toastStyle} placed={toastPlaced} onHeight={onToastHeight} />
      )}
      {dictationToastShown && (
        <PillDictationToast
          toast={dictationToast}
          kept={keptText}
          style={toastStyle}
          placed={toastPlaced}
          seconds={look.toastSeconds}
          transient={state.mode !== 'rest'}
          onHeight={onToastHeight}
        />
      )}
      {quickChat ? (
        <PillComposer
          name={face.name}
          look={face.look}
          builtIn={!bot || bot.builtIn === 'mousse'}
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
      ) : <div
        className="pill-capsule"
        data-expanded={expanded ? 'true' : undefined}
        data-mirrored={mirrored ? 'true' : undefined}
        style={capsuleStyle}
        onPointerEnter={() => state.setHovered(true)}
        onContextMenu={openMore}
      >
        <span className="pill-face-hit" onClick={menu ? closeMenu : openQuickChat}>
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
            {/* Meeting notes (E5) puts its button here, after Dictate and before More. */}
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
          onOpenMousse={() => { closeMenu(); run(() => window.mousse.pill.openMousse(), 'open Mousse') }}
          onHide={() => { closeMenu(); run(() => window.mousse.pill.hide(), 'hide') }}
          onQuit={() => { closeMenu(); run(() => window.mousse.pill.quit(), 'quit Mousse') }}
          onClose={closeMenu}
        />
      )}
    </div>
  )
}
