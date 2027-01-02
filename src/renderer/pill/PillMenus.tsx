import { useRef, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react'
import { BotFace } from '../components/bots/face/BotFace'
import { useMenuKeyboard } from '../hooks/useMenuKeyboard'
import { AppWindow, Check, EyeOff, Logout, NotebookPen } from '../lib/icons'
import type { BotLook } from '../../shared/bots/personal/look'
import { botListGroups, type PillBot } from './pillBots'
import { BOT_MENU_MAX_HEIGHT, BOT_MENU_WIDTH, MORE_MENU_WIDTH } from './pillLayout'

/** A bot's 16 px face, still: the Threads filter's bot mark. */
function FaceMark({ look }: { look: BotLook }) {
  return <span className="thread-filter-mark thread-filter-face"><BotFace look={look} state="idle" size={16} view="head" still /></span>
}

/**
 * The app's context menu (threads-context-menu), placed by the pill inside its own window. Opening it never moves focus:
 * the pill is not the app in front (rule 10). Arrows move between items once the pill has focus; Escape closes it.
 */
function PillMenu({ label, width, style, onClose, children }: { label: string; width: number; style: CSSProperties; onClose(): void; children: ReactNode }) {
  const menuRef = useRef<HTMLDivElement>(null)
  const onMenuKeyDown = useMenuKeyboard(menuRef, onClose)
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      onClose()
      return
    }
    onMenuKeyDown(event)
  }
  return (
    <div ref={menuRef} className="threads-context-menu thread-filter-menu pill-menu" role="menu" aria-label={label} style={{ ...style, width }} onKeyDown={onKeyDown}>
      {children}
    </div>
  )
}

/**
 * The bot list: every bot the pill can be, with its face and name, the computer of one that lives on another, and a
 * check on the pill's bot.
 */
export function PillBotMenu({ bots, currentId, style, onChoose, onClose }: {
  bots: readonly PillBot[]
  currentId: string | null
  style: CSSProperties
  onChoose(bot: PillBot): void
  onClose(): void
}) {
  const { own, builtIn, elsewhere } = botListGroups(bots)
  const separator = <div className="threads-context-menu-separator thread-filter-menu-separator" role="separator" />
  const row = (bot: PillBot) => {
    const checked = bot.id === currentId
    return (
      <button key={bot.id} type="button" role="menuitemradio" aria-checked={checked} className="threads-context-menu-item thread-filter-menu-item" onClick={() => onChoose(bot)}>
        <span className="thread-filter-check" aria-hidden="true">{checked && <Check size={14} strokeWidth={2.2} />}</span>
        <FaceMark look={bot.look} />
        <span className="thread-filter-option-name">{bot.name}</span>
        {bot.lives && <span className="pill-bot-computer">{bot.lives.name}</span>}
        {bot.lives?.offline && <span className="pill-bot-offline">· Offline</span>}
      </button>
    )
  }
  return (
    <PillMenu label="Bot for the pill" width={BOT_MENU_WIDTH} style={{ ...style, maxHeight: BOT_MENU_MAX_HEIGHT, overflowY: 'auto' }} onClose={onClose}>
      {own.map(row)}
      {own.length > 0 && builtIn.length > 0 && separator}
      {builtIn.map(row)}
      {elsewhere.length > 0 && own.length + builtIn.length > 0 && separator}
      {elsewhere.map(row)}
    </PillMenu>
  )
}

/**
 * More: the bot's face and name, then Meeting notes… (its ellipsis says it asks first: it opens the start card), Open
 * Mousse, Hide the pill and Quit Mousse.
 */
export function PillMoreMenu({ name, look, style, onMeetingNotes, onOpenMousse, onHide, onQuit, onClose }: {
  name: string
  look: BotLook
  style: CSSProperties
  onMeetingNotes(): void
  onOpenMousse(): void
  onHide(): void
  onQuit(): void
  onClose(): void
}) {
  const item = (label: string, icon: ReactNode, onSelect: () => void) => (
    <button type="button" role="menuitem" className="threads-context-menu-item" onClick={onSelect}>
      {icon}
      <span>{label}</span>
    </button>
  )
  return (
    <PillMenu label="More" width={MORE_MENU_WIDTH} style={style} onClose={onClose}>
      <div className="threads-context-menu-label pill-menu-heading" role="presentation">
        <FaceMark look={look} />
        <span className="thread-filter-option-name">{name}</span>
      </div>
      {item('Meeting notes…', <NotebookPen size={16} aria-hidden="true" />, onMeetingNotes)}
      {item('Open Mousse',<AppWindow size={16} aria-hidden="true" />, onOpenMousse)}
      <div className="threads-context-menu-separator thread-filter-menu-separator" role="separator" />
      {item('Hide the pill', <EyeOff size={16} aria-hidden="true" />, onHide)}
      {item('Quit Mousse', <Logout size={16} aria-hidden="true" />, onQuit)}
    </PillMenu>
  )
}
