import type { BotSummary } from '../../shared/bots/personal/chat'
import type { MousseSettings } from '../../shared/settings'
import { applyAppearance } from '../hooks/useTheme'
import { createPersonalBotsClient } from '../services/personalBotsClient'
import { pillBotsOf } from './pillBots'
import { connectPillMeeting } from './pillMeeting'
import { startPillSizing, usePillStore } from './pillStore'
import { connectPillDictation } from './pillDictation'
import { startPillVoiceChat } from './pillVoice'
import { startQuickChat } from './quickChatStore'

/**
 * Connects the pill to the daemon through its window's connection: the settings (the bot, size, opacity and the app's
 * appearance) and this profile's bots, read again when either changes. Sizing starts once the settings are known, so
 * the first size main gets is the right one. Then Quick chat (`startQuickChat`), voice chat (`startPillVoiceChat`) and
 * dictation (`connectPillDictation`) and meeting notes (`connectPillMeeting`).
 * Returns a stop function.
 */
export function startPill(listBots: () => Promise<BotSummary[]> = () => createPersonalBotsClient(window.mousse.platformRequest).list()): () => void {
  const stops: Array<() => void> = []
  let stopped = false
  let liveSettings = false
  let sizing = false

  const apply = (settings: MousseSettings) => {
    if (stopped) return
    applyAppearance(settings.appearance)
    usePillStore.getState().applySettings(settings)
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

  // One read at a time; a change during a read reads once more after it.
  let reading = false
  let again = false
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
          const bots = await listBots()
          if (!stopped) usePillStore.getState().setBots(pillBotsOf(bots))
        } catch (error) {
          console.error('Pill bots could not be read:', error)
        }
      } while (again && !stopped)
    } finally {
      reading = false
    }
  }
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
