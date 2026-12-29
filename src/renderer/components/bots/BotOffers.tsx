import { useEffect, useState } from 'react'
import { botsClient, useBotsStore } from '../../stores/botsStore'
import { errorText } from '../../services/personalBotsClient'
import { Switch } from '../settings/SettingsRow'

/** What the switch lets in (`BotDetail.offers`). */
const OFFERS_TIP = "A bot you chat with from here can offer this bot a message, which you send yourself. Bots on computers this bot isn't shared with can also answer its messages, and you can reach it by typing @its name in their chats. Text only. Off stops all of it."

/** About's switch for messages that bots of other computers offer this one (issue #2490), of a bot that lives here. */
export function BotOffersRow({ botId, name, offers }: { botId: string; name: string; offers: boolean | undefined }) {
  const [open, setOpen] = useState(offers)
  const [error, setError] = useState<string | null>(null)
  const client = botsClient()
  // What the service says now, for another bot too: Make private turns it off.
  useEffect(() => { setOpen(offers); setError(null) }, [botId, offers])
  if (open === undefined) return null
  const save = async (next: boolean) => {
    setError(null)
    setOpen(next)
    try {
      await client.setOffers(botId, next)
      void useBotsStore.getState().loadDetail(botId)
      // The switch also decides what the chat's `@` list offers from other computers.
      void useBotsStore.getState().loadReach(botId)
    } catch (cause) {
      setOpen(open)
      setError(errorText(cause))
    }
  }
  return <div className="bot-about-rows">
    <div className="settings-item bot-about-item" data-testid="bot-about-offers">
      <div className="settings-item-text">
        <span className="settings-item-title" title={OFFERS_TIP}>Messages from other computers’ bots</span>
      </div>
      <div className="settings-item-control">
        <Switch label={`${name} takes messages your bots on other computers offer`} checked={open} onChange={(on) => void save(on)} />
      </div>
    </div>
    {error ? <p className="bot-about-empty" role="alert">{error}</p> : null}
  </div>
}
