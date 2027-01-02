import type { BotSummary } from '../../shared/bots/personal/chat'
import { isQualifiedId } from '../../shared/threadRef'
import type { PersonalBotsClient } from '../services/personalBotsClient'
import type { MousseSettings } from '../../shared/settings'
import { applyAppearance } from '../hooks/useTheme'
import { createPersonalBotsClient } from '../services/personalBotsClient'
import { pillBotsOf, readPillBots } from './pillBots'
import { connectPillMeeting } from './pillMeeting'
import { startPillSizing, usePillStore } from './pillStore'
import { connectPillDictation } from './pillDictation'
import { startPillVoiceChat } from './pillVoice'
import { startQuickChat } from './quickChatStore'

/**
 * Connects the pill to the daemon through its window's connection: the settings (the bot, size, opacity and the app's
 * appearance) and the bots the pill can be (`readPillBots`), read again when they change. Sizing starts once the
 * settings are known, so the first size main gets is the right one. Then Quick chat (`startQuickChat`), voice chat (`startPillVoiceChat`) and
 * dictation (`connectPillDictation`) and meeting notes (`connectPillMeeting`).
 * Returns a stop function.
 */
export function startPill(botsClient: Pick<PersonalBotsClient, 'list' | 'remoteList'> = createPersonalBotsClient(window.mousse.platformRequest)): () => void {
  const stops: Array<() => void> = []
  let stopped = false
  let liveSettings = false
  let sizing = false
  let chosen: string | null = null

  // One read at a time; a change during a read reads once more after it.
  let reading = false
  let again = false
  let known: BotSummary[] = []
  const readBots = async (): Promise<void> => {
    if (reading) {
      again = true
      return
    }
    reading = true
    try {
      do {
        again = false
        try {
          const list = await readPillBots(botsClient, known)
          known = list.bots
          if (!stopped) usePillStore.getState().setBots(pillBotsOf(list.bots), list.elsewhereUnread)
        } catch (error) {
          console.error('Pill bots could not be read:', error)
        }
      } while (again && !stopped)
    } finally {
      reading = false
    }
  }

  const apply = (settings: MousseSettings) => {
    if (stopped) return
    applyAppearance(settings.appearance)
    usePillStore.getState().applySettings(settings)
    // A bot picked elsewhere that is not listed here yet, such as one of a computer that just connected.
    const botId = settings.pill?.botId ?? null
    if (botId && botId !== chosen && !usePillStore.getState().bots.some((bot) => bot.id === botId)) {
      // Until the read answers, a bot of another computer is not known to be gone: no other bot answers for it.
      if (isQualifiedId(botId)) usePillStore.setState({ elsewhereUnread: true })
      void readBots()
    }
    chosen = botId
    if (!sizing) {
      sizing = true
      stops.push(startPillSizing((size) => window.mousse.pill.resize(size), (cb) => window.mousse.pill.onFrame(cb)))
    }
  }

  stops.push(window.mousse.settings.onChanged((settings) => {
    liveSettings = true
    apply(settings)
  }))
  void window.mousse.settings.get().then((settings) => {
    if (!liveSettings) apply(settings)
  }).catch((error: unknown) => console.error('Pill settings could not be read:', error))

  stops.push(window.mousse.personalBots.onChanged(() => void readBots()))
  void readBots()
  stops.push(startQuickChat())
  stops.push(startPillVoiceChat())
  stops.push(connectPillDictation())
  stops.push(connectPillMeeting())

  return () => {
    stopped = true
    for (const stop of stops) stop()
  }
}
