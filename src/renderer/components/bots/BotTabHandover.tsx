import type { BrowserTabState } from '../../../shared/types'
import { Bot, User } from '../../lib/icons'
import { botTabHolder, botTabHolderLabel } from '../../lib/botNativeBrowser'
import { useAppStore } from '../../stores/appStore'
import { useBotsStore } from '../../stores/botsStore'
import './botTabHandover.css'

/** Hands a bot's tab to the bot (it becomes the tab in front, the one its next run uses). */
export function shareTabWithBot(homeThreadId: string, tabId: string): void {
  const store = useAppStore.getState()
  store.updateBrowserTab(tabId, { botHolder: 'bot' })
  store.setActiveBrowserTab(homeThreadId, tabId)
}

/** Takes a bot's tab back: the bot's sessions lose it at once, and its runs leave it alone until it is shared again. */
export function takeTabBack(tabId: string): void {
  useAppStore.getState().updateBrowserTab(tabId, { botHolder: 'user' })
}

/**
 * Who has a bot's tab, in the toolbar of the bot's browser: "You" or the bot's name, and the handover between them.
 * Share with bot hands the tab over; Take back keeps it for the owner. Using the page while the bot acts still takes it
 * over for a moment (the shield), as on any agent's tab.
 */
export function BotTabHandover({ botId, homeThreadId, tab }: { botId: string; homeThreadId: string; tab: Pick<BrowserTabState, 'id' | 'botHolder'> }) {
  const botName = useBotsStore((s) => s.bots.find((bot) => bot.id === botId)?.name) ?? 'Bot'
  const holder = botTabHolder(tab)
  const label = botTabHolderLabel(tab, botName)
  const Icon = holder === 'bot' ? Bot : User
  return <div className="bot-tab-handover" role="group" aria-label="Who has this tab">
    <span className="bot-tab-owner" data-holder={holder} title={holder === 'bot' ? `${botName} has this tab` : 'You have this tab'}>
      <Icon size={13} strokeWidth={2} aria-hidden />
      <span className="bot-tab-owner-name">{label}</span>
    </span>
    {holder === 'bot'
      ? <button type="button" className="bot-tab-handover-btn" title={`Take this tab back from ${botName}`} onClick={() => takeTabBack(tab.id)}>Take back</button>
      : <button type="button" className="bot-tab-handover-btn" title={`Let ${botName} use this tab`} onClick={() => shareTabWithBot(homeThreadId, tab.id)}>Share with bot</button>}
  </div>
}
