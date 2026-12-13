import { useEffect, useRef, useState } from 'react'
import type { BotModelPick, BotModelSlotKey } from '../../../shared/bots/personal/definition'
import type { BotShownRows } from '../../../shared/bots/personal/methods'
import type { BotSummary } from '../../../shared/bots/personal/chat'
import { isPinned } from '../../../shared/bots/personal/modelSlots'
import type { ProviderUsage } from '../../../shared/providerAuth'
import type { LlmProviderOption } from '../../../shared/settings'
import { shortModelName } from '../../../shared/modelNames'
import { Brain } from '../../lib/icons'
import { scaleMotionMs } from '../../lib/motion'
import { ProviderIcon } from '../../lib/providerIcons'
import { usageLevel } from '../../lib/subscriptionUsage'
import { botsClient, useBotsStore } from '../../stores/botsStore'
import { errorText } from '../../services/personalBotsClient'
import { SettingsModelPicker } from '../settings/SettingsModelPicker'
import { botSetupBlock } from './botSetup'
import { borrowedRow, borrowedRowTitle, botRowTitle, offeredListing, PICK_A_MODEL, sameAsLabel, severalEntries } from './BotRunsOn'
import { useOwnerModels } from './botOwnerModels'
import { nextReading, remoteUsageReading, usageReading, type BotUsageReading } from './botUsageRing'
import type { BotTalkUsage } from '../../../shared/bots/personal/talkUsage'
import '../../styles/usage.css'

/**
 * The bot header's model button, beside the side-panel toggle: the logo of the provider the bot talks on, ringed by how
 * much of that provider's usage is left, and a menu of the bot's model rows (Talk, Light, Medium and Hard work), each the
 * app's model picker, saving as About → Runs on does.
 */

const ROWS: readonly { key: BotModelSlotKey; label: string; hint: string }[] = [
  { key: 'talk', label: 'Talk', hint: 'Every chat reply' },
  { key: 'light', label: 'Light work', hint: 'Quick lookups and small routine jobs' },
  { key: 'medium', label: 'Medium work', hint: 'Most work' },
  { key: 'hard', label: 'Hard work', hint: 'Research, and long or difficult problems' }
]

/** The pick the bot talks on: Talk's, else the row Talk runs on. */
export function talkPick(slots: BotShownRows): BotModelPick | null {
  if (isPinned(slots.talk)) return slots.talk
  const source = borrowedRow(slots, 'talk')
  return source ? slots[source] : null
}

/** How often a window that shows a ring asks the service to keep reading its provider (its lease is 7 minutes). */
const WATCH_ASK_MS = 4 * 60_000
/** How often the ring and tooltip look at the clock again: limits reset and readings age between readings. */
const CLOCK_MS = 60_000
/** How long the menu takes to fade out at Normal speed; keep in step with bots.css. */
const CLOSE_MS = 120

/** The time, looked at again each minute while the window is visible: limits reset and readings age between readings. */
function useClock(): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const tick = () => { if (document.visibilityState === 'visible') setNow(Date.now()) }
    const timer = window.setInterval(tick, CLOCK_MS)
    document.addEventListener('visibilitychange', tick)
    return () => { window.clearInterval(timer); document.removeEventListener('visibilitychange', tick) }
  }, [])
  return now
}

/**
 * The usage of the provider a bot of another computer talks on, as that computer tells it on the bot's chat stream
 * (`bots.usage`, kept in `talkUsage`): never this computer's readings, which are of other sign-ins.
 */
function useRemoteTalkUsage(bot: BotSummary): { told: BotTalkUsage | null | undefined; reading: BotUsageReading } {
  const told = useBotsStore((state) => state.talkUsage[bot.id])
  const now = useClock()
  return { told, reading: remoteUsageReading(told, now, bot.lives?.name ?? 'its computer') }
}

/**
 * The usage of the provider entry `instanceId`, from the readings the service keeps; it never reads a provider itself.
 * While the window is visible and the reading gives a ring (or there is none yet), it asks the service to read the
 * provider every 5 minutes (`providers.watchUsage`), and each reading kept reaches it as `providers.usage`.
 */
function useTalkUsage(instanceId: string | undefined, model: string): BotUsageReading {
  const [slotId, setSlotId] = useState<string | null>(null)
  const [usage, setUsage] = useState<ProviderUsage | undefined>(undefined)
  const now = useClock()
  useEffect(() => {
    setSlotId(null)
    setUsage(undefined)
    if (!instanceId) return
    let live = true
    window.mousse.providers.usageSlots().then(({ slots }) => {
      const slot = slots.find((entry) => entry.instanceId === instanceId || entry.id === instanceId)
      if (!live || !slot) return
      setSlotId(slot.id)
      setUsage(slot.cached)
    }, () => undefined)
    return () => { live = false }
  }, [instanceId])
  useEffect(() => {
    if (!slotId) return
    return window.mousse.providers.onUsage((event) => { if (event.usage?.id === slotId) setUsage((shown) => nextReading(shown, event.usage)) })
  }, [slotId])
  const reading = usageReading(usage, now, model)
  const watch = slotId !== null && (usage === undefined || reading.left !== undefined)
  useEffect(() => {
    if (!watch || !slotId) return
    let live = true
    const ask = () => {
      if (document.visibilityState !== 'visible') return
      window.mousse.providers.watchUsage(slotId).then((reply) => { if (live && reply.cached) setUsage((shown) => nextReading(shown, reply.cached!)) }, () => undefined)
    }
    ask()
    const timer = window.setInterval(ask, WATCH_ASK_MS)
    document.addEventListener('visibilitychange', ask)
    return () => { live = false; window.clearInterval(timer); document.removeEventListener('visibilitychange', ask) }
  }, [watch, slotId])
  return reading
}

const RING_SIZE = 30
const RING_STROKE = 2
const RING_RADIUS = (RING_SIZE - RING_STROKE) / 2
const RING_LENGTH = 2 * Math.PI * RING_RADIUS

/** A thin ring, filled clockwise from the top to the share left, in the usage level's colour over a faint track. */
function UsageRing({ left }: { left: number }) {
  const share = Math.max(0, Math.min(100, left)) / 100
  const centre = RING_SIZE / 2
  return <svg className="bot-model-ring" width={RING_SIZE} height={RING_SIZE} viewBox={`0 0 ${RING_SIZE} ${RING_SIZE}`} aria-hidden data-usage-level={usageLevel(left)}>
    <circle className="bot-model-ring-track" cx={centre} cy={centre} r={RING_RADIUS} strokeWidth={RING_STROKE} />
    {share > 0 && <circle className="bot-model-ring-fill" cx={centre} cy={centre} r={RING_RADIUS} strokeWidth={RING_STROKE}
      strokeDasharray={`${RING_LENGTH * share} ${RING_LENGTH}`} transform={`rotate(-90 ${centre} ${centre})`} />}
  </svg>
}

/**
 * A bot of another computer has its rows there, set from here with Full bot access while that computer is reached;
 * otherwise the button shows greyed, saying why. Its ring is of the provider it talks on there, as that computer tells it.
 */
export function BotModelButton({ bot }: { bot: BotSummary }) {
  const blocked = botSetupBlock(bot)
  if (blocked) return bot.lives && !bot.lives.offline ? <BotUsageOnlyButton bot={bot} blocked={blocked} /> : <BlockedButton bot={bot} blocked={blocked} />
  return <BotModelMenu bot={bot} />
}

function BlockedButton({ bot, blocked }: { bot: BotSummary; blocked: string }) {
  return <div className="bot-model-root">
    <button type="button" className="bot-header-model" aria-disabled="true" aria-label={`${bot.name}'s models: ${blocked}`} title={blocked}><Brain size={15} aria-hidden="true" /></button>
  </div>
}

/**
 * A bot of another computer reached here without Full bot access (Use): its models are set up there, so there is no
 * menu, but its ring shows what its computer tells of the provider it talks on, with why the models can't be changed.
 * Until its computer has told anything it is the greyed button.
 */
function BotUsageOnlyButton({ bot, blocked }: { bot: BotSummary; blocked: string }) {
  const { told, reading } = useRemoteTalkUsage(bot)
  if (told === undefined) return <BlockedButton bot={bot} blocked={blocked} />
  const title = `${reading.tooltip}\n${blocked}`
  return <div className="bot-model-root">
    <button type="button" className="bot-header-model" aria-disabled="true" data-usage-only="true" aria-label={`${bot.name}'s usage: ${title}`} title={title}>
      {reading.left !== undefined && <UsageRing left={reading.left} />}
      {told?.provider ? <ProviderIcon providerId={told.provider} size={15} /> : <Brain size={15} aria-hidden="true" />}
    </button>
  </div>
}

function BotModelMenu({ bot }: { bot: BotSummary }) {
  const botId = bot.id
  const remote = Boolean(bot.lives)
  const info = useBotsStore((state) => state.modelInfo[botId])
  const [error, setError] = useState<string | null>(null)
  const [open, setOpen] = useState(false)
  // Mounted while it shows or fades out; `shown` turns on a frame after mounting so it fades in.
  const [mounted, setMounted] = useState(false)
  const [shown, setShown] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  // Read again when the bot has done something (it may have changed its rows with `use_model`), and on opening.
  const refresh = `${bot.last?.at ?? ''}|${bot.lastOutcome ?? ''}`
  useEffect(() => { void useBotsStore.getState().loadModelInfo(botId) }, [botId, refresh])
  // A bot of another computer: also when that computer's models change, or it is reached again.
  useOwnerModels(bot)
  useEffect(() => {
    if (open) {
      void useBotsStore.getState().loadModelInfo(botId)
      setMounted(true)
      const frame = requestAnimationFrame(() => setShown(true))
      return () => cancelAnimationFrame(frame)
    }
    setShown(false)
    const timer = window.setTimeout(() => setMounted(false), scaleMotionMs(CLOSE_MS))
    return () => window.clearTimeout(timer)
  }, [open, botId])
  useEffect(() => {
    if (!open) return
    // A row's model menu floats in a layer of its own: a press there is not away.
    const away = (event: MouseEvent) => {
      const path = event.composedPath()
      if (root.current && !path.includes(root.current) && !path.some((node) => node instanceof Element && node.classList.contains('composer-model-picker-shell'))) setOpen(false)
    }
    document.addEventListener('mousedown', away)
    return () => document.removeEventListener('mousedown', away)
  }, [open])

  const providers = info?.providers ?? []
  const slots = info?.slots
  const talk = slots ? talkPick(slots) : null
  const listing = offeredListing(providers, talk)
  const here = useTalkUsage(listing && !remote ? talk?.instanceId : undefined, talk?.model ?? '')
  const there = useRemoteTalkUsage(bot)
  // A bot of another computer: what that computer tells, never this one's readings of its own sign-ins.
  const { left, tooltip } = remote ? there.reading : here
  // The logo of the provider the bot talks on: for a bot of another computer, as that computer tells it with the usage,
  // so a Talk change there shows at once with its ring, before its rows are read again here.
  const logo = remote && there.told ? there.told.provider : listing?.id
  // An older service without rows has nothing to show here.
  if (!info || !slots || !info.providers) return null

  const save = async (rows: Partial<BotShownRows>) => {
    const before = useBotsStore.getState().modelInfo[botId]
    setError(null)
    if (before?.slots) {
      const next = { ...before.slots, ...rows }
      useBotsStore.setState((state) => ({ modelInfo: { ...state.modelInfo, [botId]: { ...before, slots: next, model: next.talk?.model ?? null } } }))
    }
    try {
      await botsClient().setSlots(botId, { slots: rows })
    } catch (cause) {
      if (before) useBotsStore.setState((state) => ({ modelInfo: { ...state.modelInfo, [botId]: before } }))
      setError(errorText(cause))
    }
    void useBotsStore.getState().loadModelInfo(botId)
  }
  const entries = severalEntries(providers)
  const modelName = listing && talk ? shortModelName(talk.model) : PICK_A_MODEL
  return <div className="bot-model-root" ref={root} onKeyDown={(event) => {
    // A row's open model menu takes Escape first.
    if (event.key !== 'Escape' || !open || root.current?.querySelector('.settings-model-btn.open')) return
    event.stopPropagation()
    setOpen(false)
    button.current?.focus()
  }}>
    <button ref={button} type="button" className={`bot-header-model${open ? ' is-open' : ''}`} aria-haspopup="dialog" aria-expanded={open}
      aria-label={`${bot.name}'s models: talks on ${modelName}. ${tooltip}`} title={tooltip} onClick={() => setOpen(!open)}>
      {left !== undefined && <UsageRing left={left} />}
      {logo ? <ProviderIcon providerId={logo} size={15} /> : <Brain size={15} aria-hidden="true" />}
    </button>
    {mounted && <div className="bot-model-pop" role="dialog" aria-label={`${bot.name}'s models`} data-shown={shown} data-tooltip-placement="outside" inert={!open || undefined}>
      {/* About's own rows, so the menu looks and reads as Runs on does. */}
      <div className="bot-model-picker"><div className="bot-model-rows">
        {ROWS.map((row) => {
          const pick = slots[row.key]
          const rowListing = offeredListing(providers, pick)
          const picked = rowListing && pick ? pick : null
          const source = borrowedRow(slots, row.key)
          return <div className="bot-model-row" key={row.key}>
            <span className="bot-model-row-label" title={row.hint}>{row.label}</span>
            <SettingsModelPicker
              ariaLabel={`${bot.name}'s ${row.label} model`}
              providers={providers as LlmProviderOption[]}
              unavailableProviders={info.unavailableProviders}
              providerId={rowListing?.id ?? ''}
              instanceId={picked?.instanceId}
              modelId={picked?.model ?? ''}
              effort={picked?.effort}
              placeholder={isPinned(pick) && !rowListing ? `${shortModelName(pick.model)} · not available` : source ? sameAsLabel(source) : PICK_A_MODEL}
              title={source ? borrowedRowTitle(providers, slots, source) : botRowTitle(providers, pick, info.named?.[row.key])}
              entry={entries && rowListing ? rowListing.label : undefined}
              // A bot of another computer: that computer's offer, as it lists it.
              {...(bot.lives ? { offeredBy: bot.lives.node } : {})}
              // Every pick is sent, also the one the row has: saving it again accepts an entry whose sign-in changed.
              onSelect={(_providerId, choice, instanceId) => {
                if (instanceId) void save({ [row.key]: { instanceId, model: choice.model, ...(choice.effort ? { effort: choice.effort } : {}) } })
              }}
            />
          </div>
        })}
      </div></div>
      {error && <p className="bot-model-pop-error" role="alert">{error}</p>}
    </div>}
  </div>
}
