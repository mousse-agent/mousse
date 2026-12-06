import { useEffect, useRef, useState, type CSSProperties } from 'react'
import type { BotSummary } from '../../../shared/bots/personal/chat'
import type { ShortcutOverrides } from '../../../shared/commands'
import { DEFAULT_BOT_LOOK, type BotLook } from '../../../shared/bots/personal/look'
import { DEFAULT_PILL_SETTINGS, type PillSettings as PillSettingsValue, type PillSize } from '../../../shared/pill'
import type { MousseSettings, MousseSettingsUpdate } from '../../../shared/settings'
import { Bot, Mic, Monitor, NotebookPen, Palette } from '../../lib/icons'
import { createPersonalBotsClient } from '../../services/personalBotsClient'
import { useBotsStore } from '../../stores/botsStore'
import { BotFace } from '../bots/face/BotFace'
import { Select, type SelectOption } from '../ui/Select'
import { PillShortcuts } from './PillShortcuts'
import { Segmented, SettingsGroup, SettingsRow, Switch } from './SettingsRow'

/** What "Show the pill" says when it cannot be turned off (rule 8). */
export const STOP_RECORDING_FIRST = 'Stop the meeting recording first.'

/**
 * Whether a meeting is recording or paused now, as the daemon says. While one is, "Show the pill" cannot be turned off
 * (rule 8 of docs/plans/pill.md). It is read once, then again each time the daemon says it changed.
 */
export function useMeetingRecording(): boolean {
  const [recording, setRecording] = useState(false)
  useEffect(() => {
    const meetings = window.mousse?.meetings
    if (!meetings) return
    let live = true
    // Reads can overlap when changes come close together: only the latest one's answer is kept.
    let latest = 0
    const read = () => {
      const mine = ++latest
      meetings.active().then((active) => { if (live && mine === latest) setRecording(active) }, (error: unknown) => {
        console.error('Could not read whether a meeting is recording:', error)
      })
    }
    const stop = meetings.onActiveChanged(read)
    read()
    return () => {
      live = false
      stop()
    }
  }, [])
  return recording
}

/** The picker's value for Voice bot, which is stored as no bot (null) so the choice outlives its id. */
const MOUSSE = ''

/** Voice bot's face before it is made: the service makes it the first time the pill is turned on. */
const MOUSSE_LOOK: BotLook = { ...DEFAULT_BOT_LOOK, kind: 'mousse' }

export type PillBotChoice = { value: string; name: string; look: BotLook; builtIn: boolean }

/**
 * The bots the pill can wear (rule 2): this profile's bots on this computer, the owner's first, then the built-in
 * ones with Voice bot always among them. A bot of another computer carries `lives` and is left out.
 */
export function pillBotChoices(bots: readonly BotSummary[]): PillBotChoice[] {
  const here = bots.filter((bot) => !bot.lives)
  const mousse = here.find((bot) => bot.builtIn === 'mousse')
  return [
    ...here.filter((bot) => !bot.builtIn).map((bot) => ({ value: bot.id, name: bot.name, look: bot.look, builtIn: false })),
    { value: MOUSSE, name: mousse?.name ?? 'Voice bot', look: mousse?.look ?? MOUSSE_LOOK, builtIn: true },
    ...here.filter((bot) => bot.builtIn && bot.builtIn !== 'mousse').map((bot) => ({ value: bot.id, name: bot.name, look: bot.look, builtIn: true }))
  ]
}

/** The choice the pill shows: the stored bot while it is listed here, else Voice bot (unset or deleted). */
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

const SIZES: ReadonlyArray<{ value: PillSize; label: string }> = [
  { value: 'small', label: 'Small' },
  { value: 'medium', label: 'Medium' },
  { value: 'large', label: 'Large' }
]

/** How long a reply toast stays, in seconds; a value saved elsewhere joins the list. */
const TOAST_SECONDS = [5, 8, 15, 30, 60]
const toastOptions = (current: number): SelectOption[] =>
  [...new Set([...TOAST_SECONDS, current])].sort((a, b) => a - b).map((seconds) => ({ value: String(seconds), label: `${seconds} seconds` }))

/** The quiet that ends a spoken turn, in milliseconds (0.5–1.5 s); a value saved elsewhere joins the list. */
const END_OF_TURN_MS = [500, 800, 1000, 1200, 1500]
const endOfTurnOptions = (current: number): SelectOption[] =>
  [...new Set([...END_OF_TURN_MS, current])].sort((a, b) => a - b).map((ms) => ({ value: String(ms), label: `${ms / 1000} s` }))

/** The pause before a slider's value is saved, so dragging sends one save, not one per step. */
const SLIDER_SAVE_MS = 200

/**
 * A 10–100% slider over `restOpacity`: it shows each step at once and saves once the thumb rests. Leaving the page
 * mid-drag still saves the last value.
 */
function OpacitySlider({ value, onSave }: { value: number; onSave: (next: number) => void }) {
  const [shown, setShown] = useState(Math.round(value * 100))
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pending = useRef<(() => void) | null>(null)
  useEffect(() => setShown(Math.round(value * 100)), [value])
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current)
    pending.current?.()
  }, [])
  const fill = ((shown - 10) / 90) * 100
  return (
    <>
      <input
        id="pill-rest-opacity"
        type="range"
        className="acrylic-intensity-dial"
        min={10}
        max={100}
        step={5}
        value={shown}
        aria-valuetext={`${shown}%`}
        style={{ '--fill': `${fill}%` } as CSSProperties}
        onChange={(event) => {
          const next = Number(event.currentTarget.value)
          setShown(next)
          if (timer.current) clearTimeout(timer.current)
          pending.current = () => {
            pending.current = null
            onSave(next / 100)
          }
          timer.current = setTimeout(() => {
            timer.current = null
            pending.current?.()
          }, SLIDER_SAVE_MS)
        }}
      />
      <span className="acrylic-intensity-value">{shown}%</span>
    </>
  )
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
  listBots = listProfileBots
}: {
  settings: MousseSettings
  onUpdate: (partial: MousseSettingsUpdate) => Promise<void>
  /** This profile's bots; the service's list by default. */
  listBots?: () => Promise<BotSummary[]>
}) {
  const bots = useBots(listBots)
  const recording = useMeetingRecording()
  const pill = settings.pill ?? {}
  const enabled = pill.enabled ?? DEFAULT_PILL_SETTINGS.enabled
  const toastSeconds = pill.toastSeconds ?? DEFAULT_PILL_SETTINGS.toastSeconds
  const endOfTurnMs = pill.voice?.endOfTurnMs ?? DEFAULT_PILL_SETTINGS.voice.endOfTurnMs
  const sources = pill.meeting?.sources ?? DEFAULT_PILL_SETTINGS.meeting.sources
  const [refused, setRefused] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)

  const save = (patch: PillSettingsValue): void => {
    setSaveError(null)
    onUpdate({ pill: patch }).catch(() => setSaveError('Could not save the setting. Try again.'))
  }

  /** Saves desktop shortcut changes; the service merges them into `pill.shortcuts` and drops defaults. True once saved. */
  const saveShortcuts = async (patch: ShortcutOverrides): Promise<boolean> => {
    setSaveError(null)
    try {
      await onUpdate({ pill: { shortcuts: patch } })
      return true
    } catch {
      setSaveError('Could not save the shortcut. Try again.')
      return false
    }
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

  // New bot is offered while the owner has no bot of their own. The picker shows once they do, and whenever the pill
  // wears a bot other than Voice bot (a built-in one such as Meeting notes), so the row names that bot and Voice bot is a
  // choice away.
  const ownBots = Boolean(choices?.some((choice) => !choice.builtIn))
  const newBot = <button type="button" className="settings-btn" onClick={() => useBotsStore.getState().openNewBot()}>New bot</button>

  return (
    <section id="pill" className="settings-section">
      {saveError && <p className="settings-error" role="alert">{saveError}</p>}
      <SettingsGroup title="Bot" icon={Bot}>
        {choices && !ownBots && chosen === MOUSSE ? (
          <SettingsRow
            title="Bot for the pill"
            anchor="pill-bot"
            description="Voice bot, the default. Make a bot in Chats to give the pill its own."
            control={newBot}
          />
        ) : (
          <SettingsRow
            title="Bot for the pill"
            anchor="pill-bot"
            titleId="pill-bot-title"
            description="Quick chat and voice talk to this bot, and the pill wears its face."
            control={choices && (
              <>
                <Select
                  ariaLabelledBy="pill-bot-title"
                  value={chosen}
                  options={botOptions}
                  align="end"
                  onChange={(value) => save({ botId: value === MOUSSE ? null : value })}
                />
                {!ownBots && newBot}
              </>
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
        <SettingsRow
          title="Reply toast"
          anchor="pill-toast"
          titleId="pill-toast-title"
          description="How long a reply stays above the pill once it has finished."
          control={
            <Select
              ariaLabelledBy="pill-toast-title"
              value={String(toastSeconds)}
              options={toastOptions(toastSeconds)}
              align="end"
              onChange={(value) => save({ toastSeconds: Number(value) })}
            />
          }
        />
      </SettingsGroup>
      <SettingsGroup title="Look" icon={Palette}>
        <SettingsRow
          title="Size"
          anchor="pill-size"
          titleId="pill-size-title"
          control={<Segmented ariaLabelledBy="pill-size-title" value={pill.size ?? DEFAULT_PILL_SETTINGS.size} options={SIZES} onChange={(size) => save({ size })} />}
        />
        <SettingsRow
          title="Opacity at rest"
          anchor="pill-rest-opacity"
          htmlFor="pill-rest-opacity"
          description="Solid again on hover, in use and when it needs you."
          control={<OpacitySlider value={pill.restOpacity ?? DEFAULT_PILL_SETTINGS.restOpacity} onSave={(restOpacity) => save({ restOpacity })} />}
        />
      </SettingsGroup>
      <PillShortcuts overrides={pill.shortcuts ?? {}} onSave={saveShortcuts} />
      <SettingsGroup title="Voice chat" icon={Mic}>
        <SettingsRow
          title="Pause before sending"
          anchor="pill-voice-pause"
          titleId="pill-voice-pause-title"
          description="How long you stay quiet before what you said is sent."
          control={
            <Select
              ariaLabelledBy="pill-voice-pause-title"
              value={String(endOfTurnMs)}
              options={endOfTurnOptions(endOfTurnMs)}
              align="end"
              onChange={(value) => save({ voice: { endOfTurnMs: Number(value) } })}
            />
          }
        />
        <SettingsRow
          title="Interrupt by voice"
          anchor="pill-voice-interrupt"
          htmlFor="pill-voice-interrupt"
          description="Talking while a reply is spoken stops it."
          control={
            <Switch
              id="pill-voice-interrupt"
              label="Interrupt by voice"
              checked={pill.voice?.interruptByVoice ?? DEFAULT_PILL_SETTINGS.voice.interruptByVoice}
              onChange={(interruptByVoice) => save({ voice: { interruptByVoice } })}
            />
          }
        />
        <SettingsRow
          title="Say when a reply is slow"
          anchor="pill-voice-processing-cues"
          htmlFor="pill-voice-processing-cues"
          description="Short spoken updates such as “Let me check that” while a reply takes a while to start. They are not added to the chat."
          control={
            <Switch
              id="pill-voice-processing-cues"
              label="Say when a reply is slow"
              checked={pill.voice?.processingCues ?? DEFAULT_PILL_SETTINGS.voice.processingCues}
              onChange={(processingCues) => save({ voice: { processingCues } })}
            />
          }
        />
      </SettingsGroup>
      <SettingsGroup title="Meeting notes" icon={NotebookPen}>
        <SettingsRow
          title="Record computer audio"
          anchor="pill-meeting-computer-audio"
          htmlFor="pill-meeting-computer-audio"
          description="The others on a call, as well as your microphone. The start card can change it each time."
          control={
            <Switch
              id="pill-meeting-computer-audio"
              label="Record computer audio"
              checked={sources.includes('computerAudio')}
              onChange={(on) => save({ meeting: { sources: on ? ['microphone', 'computerAudio'] : ['microphone'] } })}
            />
          }
        />
      </SettingsGroup>
    </section>
  )
}
