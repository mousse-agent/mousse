import type { CSSProperties, MouseEvent } from 'react'
import { ChevronDown, MoreHorizontal } from '../lib/icons'
import { PillBead } from './PillBead'
import { PillBotMenu, PillMoreMenu } from './PillMenus'
import { currentPillBot, MOUSSE_FACE } from './pillBots'
import { BEAD_INSET, BOT_MENU_WIDTH, MORE_MENU_WIDTH, beadBox, beadDiameter, menuPlacement } from './pillLayout'
import { pillMenuHeight, usePillStore } from './pillStore'

const run = (action: () => Promise<void>, what: string) => {
  void action().catch((error: unknown) => console.error(`The pill could not ${what}:`, error))
}

/**
 * The pill at rest: the bot's face in the bead. Hovered, the bead grows into a capsule with the arrow that opens the bot
 * list and More. Nothing here takes focus (rule 10), and nothing moves while it rests (rule 11).
 */
export function PillApp() {
  const state = usePillStore()
  const { look, signs, hovered, menu, bots, content } = state
  const box = beadBox(look.size)
  const diameter = beadDiameter(look.size)
  const bot = currentPillBot(bots, look.botId)
  const face = bot ?? MOUSSE_FACE
  // Expanded parts show once main has made the window room for them, so they never draw clipped.
  const expanded = (hovered || menu !== null) && content.width > box
  // A menu shows once main has returned the window for it, which names the side it goes on.
  const menuShown = menu !== null && content.menuSide !== undefined
  const mirrored = expanded && content.beadX > 0
  // Faded at rest; solid while hovered, while a menu is open, and while it waits for you or records.
  const faded = !hovered && menu === null && !signs.waiting && !signs.recording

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

  return (
    <div
      className="pill-root"
      data-mode={state.mode}
      data-faded={faded ? 'true' : undefined}
      style={{ '--pill-rest-opacity': look.restOpacity, '--pill-bead': `${diameter}px` } as CSSProperties}
      onPointerLeave={() => {
        state.setHovered(false)
        if (menu) closeMenu()
      }}
    >
      {/* The bead's outer ring moves the pill. It goes while a menu is open, so the way to the menu stays inside the page. */}
      {menu === null && <div className="pill-drag" style={{ left: content.beadX, top: content.beadY, width: box, height: box }} />}
      <div
        className="pill-capsule"
        data-expanded={expanded ? 'true' : undefined}
        data-mirrored={mirrored ? 'true' : undefined}
        style={capsuleStyle}
        onPointerEnter={() => state.setHovered(true)}
        onContextMenu={openMore}
      >
        <span className="pill-face-hit" onClick={menu ? closeMenu : undefined}>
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
            {/* Quick chat (B3), voice (C5), dictation (D2) and meeting notes (E5) put their buttons here, before More. */}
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
      </div>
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
