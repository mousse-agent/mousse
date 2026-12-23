import { useEffect, useRef, useState, type ReactNode } from 'react'
import { botSetupBlock, botWallTitle } from './botSetup'
import { Eye, EyeOff, Image, Info, Lock, Monitor, MoreHorizontal, Pause, Pencil, Play, Search, Trash2 } from '../../lib/icons'
import type { BotSummary } from '../../../shared/bots/personal/chat'
import { summaryPresence } from '../../../shared/bots/personal/presence'
import { useBotsStore } from '../../stores/botsStore'
import { setBotChecklistHidden, useBotChecklistHidden } from './botChecklistSetting'

/**
 * The bot's one menu (bot-ui §4.8): About this bot, Find in chat, Hide or Show checklist, Rename, Change look, Pause or Resume, Make private
 * (only this computer reaches it; About's Devices in one click), Delete bot. A bot of another computer has the same
 * items, greyed with why where this computer has only Use bot access there or that computer is offline. A built-in bot
 * (Mousse) has no Delete: the daemon refuses it.
 */
export function BotMenu({ bot, onFind }: { bot: BotSummary; onFind?: () => void }) {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const away = (event: MouseEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false) }
    document.addEventListener('mousedown', away)
    return () => document.removeEventListener('mousedown', away)
  }, [open])
  useEffect(() => { if (open) root.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus() }, [open])
  const pick = (action: () => void) => () => { setOpen(false); action() }
  const store = useBotsStore.getState
  const allComputers = useBotsStore((s) => s.allComputers)
  const remoteComputers = useBotsStore((s) => s.remoteComputers)
  const paused = summaryPresence(bot).state === 'paused'
  const checklistHidden = useBotChecklistHidden(bot.id)
  const hasChecklist = Boolean(bot.tasks?.length)
  // Transfer is offered only when the user has multiple computers (hidden completely on a single-computer setup).
  const hasOtherComputers = Boolean(bot.lives) || allComputers.length > 0 || remoteComputers.length > 0
  // Only a service that says which devices reach the bot can set it; one already private has nothing to wall off. A
  // bot of another computer doesn't say which devices reach it here, so Make private is always offered for it.
  const canWall = bot.lives ? true : bot.reach !== undefined && bot.reach !== 'this_computer'
  // A bot of another computer is set up from here only with Full bot access there, while that computer is reached:
  // otherwise its setup items show greyed, saying why.
  const off = botSetupBlock(bot)
  const setupItem = (label: ReactNode, action: () => void, options: { title?: string; danger?: boolean } = {}) => (
    <button type="button" role="menuitem" className={options.danger ? 'is-danger' : undefined} aria-disabled={off ? true : undefined} title={off ?? options.title}
      onClick={off ? undefined : pick(action)}>{label}</button>
  )
  return <div className="bot-menu-root" ref={root} onKeyDown={(event) => {
    if (event.key === 'Escape') { setOpen(false); root.current?.querySelector<HTMLElement>('.bot-header-more')?.focus() }
    if (!open || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) return
    event.preventDefault()
    const items = [...(root.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])]
    const index = items.indexOf(document.activeElement as HTMLElement)
    items[(index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus()
  }}>
    <button type="button" className={`bot-header-more${open ? ' is-open' : ''}`} aria-label="Bot menu" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}><MoreHorizontal size={16} /></button>
    {open && <div className="bot-menu" role="menu" aria-label={`${bot.name} menu`}>
      {/* About reads at Use too: what the bot does, and why it can't be changed from here. */}
      <button type="button" role="menuitem" onClick={pick(() => useBotsStore.setState({ aboutOpen: true }))}><Info size={14} aria-hidden />About this bot</button>
      {onFind && <button type="button" role="menuitem" onClick={pick(onFind)}><Search size={14} aria-hidden />Find in chat</button>}
      {(hasChecklist || checklistHidden) && <button type="button" role="menuitem" onClick={pick(() => setBotChecklistHidden(bot.id, !checklistHidden))}>{checklistHidden ? <Eye size={14} aria-hidden /> : <EyeOff size={14} aria-hidden />}{checklistHidden ? 'Show checklist' : 'Hide checklist'}</button>}
      {setupItem(<><Pencil size={14} aria-hidden />Rename</>, () => useBotsStore.setState({ dialog: { kind: 'rename', botId: bot.id }, error: null }))}
      {setupItem(<><Image size={14} aria-hidden />Change look</>, () => useBotsStore.setState({ dialog: { kind: 'look', botId: bot.id }, error: null }))}
      {setupItem(<>{paused ? <Play size={14} aria-hidden /> : <Pause size={14} aria-hidden />}{paused ? 'Resume' : 'Pause'}</>, () => void (paused ? store().resume(bot.id) : store().pause(bot.id)))}
      {hasOtherComputers && setupItem(<><Monitor size={14} aria-hidden />Move to another computer…</>, () => useBotsStore.setState({ dialog: { kind: 'transfer', botId: bot.id }, error: null }))}
      {canWall && setupItem(<><Lock size={14} aria-hidden />Make private</>, () => void store().makePrivate(bot.id), { title: botWallTitle(bot.lives?.name) })}
      {!bot.builtIn && <>
        <hr />
        {setupItem(<><Trash2 size={14} aria-hidden />Delete bot</>, () => useBotsStore.setState({ dialog: { kind: 'delete', botId: bot.id }, error: null }), { danger: true })}
      </>}
    </div>}
  </div>
}
