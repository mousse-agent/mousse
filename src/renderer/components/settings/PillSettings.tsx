import { useEffect, useState } from 'react'
import type { BotSummary } from '../../../shared/bots/personal/chat'
import { DEFAULT_BOT_LOOK, type BotLook } from '../../../shared/bots/personal/look'
import { DEFAULT_PILL_SETTINGS, type PillSettings as PillSettingsValue } from '../../../shared/pill'
import type { MousseSettings, MousseSettingsUpdate } from '../../../shared/settings'
import { Bot, Monitor } from '../../lib/icons'
import { createPersonalBotsClient } from '../../services/personalBotsClient'
import { useBotsStore } from '../../stores/botsStore'
import { BotFace } from '../bots/face/BotFace'
import { Select, type SelectOption } from '../ui/Select'
import { SettingsGroup, SettingsRow, Switch } from './SettingsRow'

/** What "Show the pill" says when it cannot be turned off (rule 8). */
export const STOP_RECORDING_FIRST = 'Stop the meeting recording first.'

/**
 * Whether a meeting is recording now. While one is, "Show the pill" cannot be turned off (rule 8 of
 * docs/plans/pill.md). Nothing records yet: slice E5 returns the meeting's real state here.
 */
export function useMeetingRecording(): boolean {
  return false
}

/** The picker's value for Mousse, which is stored as no bot (null) so the choice outlives Mousse's id. */
const MOUSSE = ''

/** Mousse's face before Mousse is made: the service makes it the first time the pill is turned on. */
const MOUSSE_LOOK: BotLook = { ...DEFAULT_BOT_LOOK, kind: 'mousse' }

export type PillBotChoice = { value: string; name: string; look: BotLook; builtIn: boolean }

/**
 * The bots the pill can wear (rule 2): this profile's bots on this computer, the owner's first, then the built-in
 * ones with Mousse always among them. A bot of another computer carries `lives` and is left out.
 */
export function pillBotChoices(bots: readonly BotSummary[]): PillBotChoice[] {
  const here = bots.filter((bot) => !bot.lives)
  const mousse = here.find((bot) => bot.builtIn === 'mousse')
  return [
    ...here.filter((bot) => !bot.builtIn).map((bot) => ({ value: bot.id, name: bot.name, look: bot.look, builtIn: false })),
    { value: MOUSSE, name: mousse?.name ?? 'Mousse', look: mousse?.look ?? MOUSSE_LOOK, builtIn: true },
    ...here.filter((bot) => bot.builtIn && bot.builtIn !== 'mousse').map((bot) => ({ value: bot.id, name: bot.name, look: bot.look, builtIn: true }))
  ]
}

/** The choice the pill shows: the stored bot while it is listed here, else Mousse (unset or deleted). */
export function chosenPillBot(choices: readonly PillBotChoice[], botId: string | null | undefined): string {
  return botId && choices.some((choice) => choice.value === botId) ? botId : MOUSSE
}

function BotChoiceLabel({ choice }: { choice: PillBotChoice }) {
  return (
    <span className="pill-bot-choice">
      <span className="pill-bot-face" aria-hidden="true"><BotFace look={choice.look} state="idle" size={16} view="head" still /></span>
      {choice.name}
    </span>
  )
}

/** This profile's bots, read again whenever one changes. Null until the first read. */
function useBots(listBots: () => Promise<BotSummary[]>): BotSummary[] | null {
  const [bots, setBots] = useState<BotSummary[] | null>(null)
  useEffect(() => {
    let live = true
    const read = () => {
      listBots().then((next) => { if (live) setBots(next) }).catch(() => { if (live) setBots((current) => current ?? []) })
    }
    read()
    const stop = window.mousse.personalBots?.onChanged(read)
    return () => {
      live = false
      stop?.()
    }
  }, [listBots])
  return bots
}

const listProfileBots = () => createPersonalBotsClient(window.mousse.platformRequest).list()

/**
 * Settings › Pill. Every control writes `settings.pill` through the service, which deep-merges the patch, so each
 * control sends only its own field. Main makes the pill window and registers the desktop shortcuts while
 * "Show the pill" is on, and removes both when it is off (rule 12).
 */
export function PillSettings({
  settings,
  onUpdate,
  meetingRecording,
  listBots = listProfileBots
}: {
  settings: MousseSettings
  onUpdate: (partial: MousseSettingsUpdate) => Promise<void>
  /** For tests: a meeting recording, in place of `useMeetingRecording`. */
  meetingRecording?: boolean
  /** This profile's bots; the service's list by default. */
  listBots?: () => Promise<BotSummary[]>
}) {
  const bots = useBots(listBots)
  const recordingNow = useMeetingRecording()
  const recording = meetingRecording ?? recordingNow
  const pill = settings.pill ?? {}
  const enabled = pill.enabled ?? DEFAULT_PILL_SETTINGS.enabled
  const [refused, setRefused] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)

  const save = (patch: PillSettingsValue): void => {
    setSaveError(null)
    onUpdate({ pill: patch }).catch(() => setSaveError('Could not save the setting. Try again.'))
  }

  const setEnabled = (next: boolean): void => {
    if (!next && recording) {
      setRefused(true)
      return
    }
    setRefused(false)
    save({ enabled: next })
  }

  const choices = bots ? pillBotChoices(bots) : null
  const chosen = choices ? chosenPillBot(choices, pill.botId) : MOUSSE
  const botOptions: SelectOption[] = (choices ?? []).map((choice) => ({
    value: choice.value,
    label: <BotChoiceLabel choice={choice} />,
    textValue: choice.name,
    ...(choice.value === MOUSSE ? { description: 'The default' } : {}),
    ...(choice.builtIn ? { group: 'Built in' } : {})
  }))

  return (
    <section id="pill" className="settings-section">
      {saveError && <p className="settings-error" role="alert">{saveError}</p>}
      <SettingsGroup title="Bot" icon={Bot}>
        {choices && choices.length === 1 ? (
          <SettingsRow
            title="Bot for the pill"
            anchor="pill-bot"
            description="Mousse, the default. Make a bot in Chats to give the pill its own."
            control={<button type="button" className="settings-btn" onClick={() => useBotsStore.getState().openNewBot()}>New bot</button>}
          />
        ) : (
          <SettingsRow
            title="Bot for the pill"
            anchor="pill-bot"
            titleId="pill-bot-title"
            description="Quick chat and voice talk to this bot, and the pill wears its face."
            control={choices && (
              <Select
                ariaLabelledBy="pill-bot-title"
                value={chosen}
                options={botOptions}
                align="end"
                onChange={(value) => save({ botId: value === MOUSSE ? null : value })}
              />
            )}
          />
        )}
      </SettingsGroup>
      <SettingsGroup title="On screen" icon={Monitor}>
        <SettingsRow
          title="Show the pill"
          anchor="pill-show"
          htmlFor="pill-show"
          description={refused && recording
            ? <span className="settings-status-warn" role="alert">{STOP_RECORDING_FIRST}</span>
            : 'A small window above your other apps for Quick chat, voice, dictation and meeting notes.'}
          control={<Switch id="pill-show" label="Show the pill" checked={enabled} onChange={setEnabled} />}
        />
      </SettingsGroup>
    </section>
  )
}
