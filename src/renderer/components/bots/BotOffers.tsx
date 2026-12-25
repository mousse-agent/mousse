import { useEffect, useState } from 'react'
import type { BotDeviceAccessMode } from '../../../shared/bots/personal/deviceAccess'
import { botsClient, useBotsStore } from '../../stores/botsStore'
import { errorText } from '../../services/personalBotsClient'
import { Switch } from '../settings/SettingsRow'

/** What the switch lets in (`BotDevicesView.offers`). */
const OFFERS_TIP = "A bot you chat with from here can offer this bot a message, which you send yourself. Bots on computers this bot isn't shared with can also answer its messages, and you can reach it by typing @its name in their chats. Text only. Off stops all of it."

/**
 * About's switch for messages that bots of other computers offer this one (issue #2490), of a bot that lives here. The
 * row shows once the service has said how it stands, and reads it again when the bot is made private, which turns it off.
 */
export function BotOffersRow({ botId, name, reach }: { botId: string; name: string; reach?: BotDeviceAccessMode | undefined }) {
  const [open, setOpen] = useState<boolean | undefined>(undefined)
  const [error, setError] = useState<string | null>(null)
  const client = botsClient()
  // Another bot: nothing of the last one's switch shows while its own is read.
  useEffect(() => { setOpen(undefined); setError(null) }, [botId])
  useEffect(() => {
    let live = true
    client.devices(botId).then((view) => { if (live) setOpen(view.offers) }, () => undefined)
    return () => { live = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [botId, reach])
  if (open === undefined) return null
  const save = async (next: boolean) => {
    setError(null)
    setOpen(next)
    try {
      setOpen((await client.setOffers(botId, next)).offers)
      // The switch also decides what the chat's `@` list offers from other computers.
      void useBotsStore.getState().loadReach(botId)
    } catch (cause) {
      setOpen(open)
      setError(errorText(cause))
    }
  }
  return <>
    <div className="bot-about-row bot-offers-pick" data-testid="bot-about-offers">
      <span title={OFFERS_TIP}>Messages from other computers' bots</span>
      <Switch label={`${name} takes messages your bots on other computers offer`} checked={open} onChange={(on) => void save(on)} />
    </div>
    {error ? <p className="bot-about-empty" role="alert">{error}</p> : null}
  </>
}
