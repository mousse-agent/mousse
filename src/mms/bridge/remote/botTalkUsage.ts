import type { ProviderUsage } from '../../../shared/providerAuth'
import type { LlmProviderOption } from '../../../shared/settings'
import type { BotModelPick, BotModelSlots } from '../../../shared/bots/personal/definition'
import { isPinned } from '../../../shared/bots/personal/modelSlots'
import { botTalkUsageOf, nextReading, talkPickOf, type BotTalkUsage } from '../../../shared/bots/personal/talkUsage'
import type { MmsProfileServices } from '../../MmsProfileServices'
import { cachedUsage, onUsageKept, usageSlotList } from '../../protocol/usageReads'
import { usageWatch } from '../../protocol/usageWatch'

/**
 * The usage a bot's chat stream tells another device (`bots.usage`): of the provider entry the bot talks on, from the
 * readings this computer keeps for its own windows. While a device shows the chat it is read every 5 minutes through
 * the same watch a window's ring uses (`usageWatch.ts`), so the provider's cadence, cache and backoff hold and a device
 * adds no reads of its own. Only `BotTalkUsage` leaves: never the reading.
 */

export interface BotTalkUsageDeps {
  /** The bot's rows; throws for a bot that is gone. */
  slots(botId: string): BotModelSlots
  /** The entries and models this computer offers, for the logo of the one the bot talks on. */
  listing(): Promise<LlmProviderOption[]>
  /** The providers the usage page lists (`usageSlotList`). */
  usageSlots(): ReadonlyArray<{ id: string; instanceId?: string }>
  /** A provider's kept reading (`cachedUsage`). */
  cached(id: string): ProviderUsage | undefined
  /** Keeps a provider read for a lease (`UsageWatch.watch`). */
  watch(id: string): boolean
  /** Hears each reading kept (`onUsageKept`). */
  onKept(listener: (id: string) => void): () => void
  /** Hears a bot's change (its rows may have changed): `changed` and `message` of the bots' events. */
  onBotChanged(listener: (botId: string) => void): () => void
  clock?: () => number
}

/** How often an open stream renews its provider's lease (a lease is 7 minutes), as a window's ring does. */
export const TALK_WATCH_ASK_MS = 4 * 60_000
/** How long the offered entries are taken as they were, unless the bot moves to one not among them. */
const LISTING_FRESH_MS = 60_000

const pickKey = (pick: BotModelPick | null): string => (pick && isPinned(pick) ? `${pick.instanceId}\u0000${pick.model}` : '')

export class BotTalkUsages {
  private listing: LlmProviderOption[] | undefined
  private listingAt = 0
  private listingRead: Promise<void> | undefined
  /** The reading shown of each provider: a failed read keeps the numbers before it (`nextReading`). */
  private readonly shown = new Map<string, ProviderUsage>()

  constructor(private readonly deps: BotTalkUsageDeps) {}

  private now(): number {
    return (this.deps.clock ?? Date.now)()
  }

  private talk(botId: string): BotModelPick | null {
    try {
      return talkPickOf(this.deps.slots(botId))
    } catch {
      return null
    }
  }

  /** The usage page's provider of the entry `instanceId`. */
  private slotOf(pick: BotModelPick | null): string | undefined {
    if (!pick || !isPinned(pick)) return undefined
    return this.deps.usageSlots().find((slot) => slot.instanceId === pick.instanceId || slot.id === pick.instanceId)?.id
  }

  private reading(id: string): ProviderUsage | undefined {
    const kept = this.deps.cached(id)
    if (!kept) return this.shown.get(id)
    const next = nextReading(this.shown.get(id), kept)
    this.shown.set(id, next)
    return next
  }

  /** What the stream tells now; `reading` while the offered entries have not been read yet. */
  usage(botId: string): BotTalkUsage {
    const pick = this.talk(botId)
    if (!pick || !isPinned(pick)) return { state: 'no_model' }
    if (!this.listing) return { state: 'reading' }
    const listing = this.listing.find((entry) => entry.instanceId === pick.instanceId)
    if (!listing?.models.some((model) => model.id === pick.model)) return { state: 'no_model' }
    const slot = this.slotOf(pick)
    if (!slot) return { state: 'no_info', provider: listing.id }
    return botTalkUsageOf(this.reading(slot), pick.model, this.now(), listing.id)
  }

  /** Reads the offered entries when they are older than a minute, or when `pick` is not among them. */
  private freshListing(pick: BotModelPick | null): Promise<void> {
    const known = !pick || !isPinned(pick) || this.listing?.some((entry) => entry.instanceId === pick.instanceId && entry.models.some((model) => model.id === pick.model))
    if (this.listing && known && this.now() - this.listingAt < LISTING_FRESH_MS) return Promise.resolve()
    return (this.listingRead ??= this.deps.listing().then(
      (listing) => { this.listing = listing; this.listingAt = this.now() },
      () => { this.listing ??= [] }
    ).finally(() => { this.listingRead = undefined }))
  }

  /**
   * Tells `push` each change of the bot's usage while a device shows its chat: a new reading of its provider, a change
   * of the row it talks on, the offered entries read. Keeps its provider read while it rings (or has no reading yet).
   * The offered entries are read (when not fresh, or the pick is not among them) right after the stream opens and when
   * the bot moves to another entry, maybe before the device listens to its display-only notes: a change that read makes
   * goes to `refresh` instead (the stream's snapshot is made again, and kept).
   */
  watch(botId: string, push: (usage: BotTalkUsage) => void, refresh: (usage: BotTalkUsage) => void = push): () => void {
    let stopped = false
    let last = JSON.stringify(this.usage(botId))
    let pick = this.talk(botId)
    let leased: string | undefined
    const lease = (force: boolean): void => {
      const slot = this.slotOf(pick)
      if (!slot || (!force && leased === slot)) return
      const state = this.usage(botId).state
      if (state !== 'shown' && state !== 'reading') return
      leased = slot
      this.deps.watch(slot)
    }
    const update = (tell = push): void => {
      if (stopped) return
      const next = JSON.stringify(this.usage(botId))
      if (next !== last) {
        last = next
        tell(JSON.parse(next) as BotTalkUsage)
      }
      lease(false)
    }
    void this.freshListing(pick).then(() => update(refresh))
    const offKept = this.deps.onKept((id) => {
      if (id === this.slotOf(pick)) update()
    })
    const offChanged = this.deps.onBotChanged((changed) => {
      if (changed !== botId || stopped) return
      const now = this.talk(botId)
      if (pickKey(now) === pickKey(pick)) return
      pick = now
      leased = undefined
      update()
      // What reading the entries again changes is kept as a fresh snapshot: a device that opens the stream meanwhile may
      // not hear a note yet.
      void this.freshListing(pick).then(() => update(refresh))
    })
    const timer = setInterval(() => lease(true), TALK_WATCH_ASK_MS)
    timer.unref?.()
    return () => {
      stopped = true
      clearInterval(timer)
      offKept()
      offChanged()
    }
  }
}

const sources = new WeakMap<object, BotTalkUsages>()

/** The profile's bot usage for its bots' chat streams, made on first use; none without bots. */
export function botTalkUsages(mms: MmsProfileServices): BotTalkUsages | undefined {
  const bots = mms.personalBots
  if (!bots) return undefined
  let source = sources.get(mms)
  if (!source) {
    source = new BotTalkUsages({
      slots: (botId) => bots.ownerSlots(botId),
      listing: async () => (await mms.harness?.llmProviders({ kind: 'device' })) ?? [],
      usageSlots: () => usageSlotList(mms),
      cached: (id) => cachedUsage(mms, id),
      watch: (id) => usageWatch(mms).watch(id),
      onKept: (listener) => onUsageKept(mms, listener),
      onBotChanged: (listener) => {
        const heard = (event: { botId?: unknown }): void => {
          if (typeof event?.botId === 'string') listener(event.botId)
        }
        bots.events.on('changed', heard)
        bots.events.on('message', heard)
        return () => {
          bots.events.off('changed', heard)
          bots.events.off('message', heard)
        }
      }
    })
    sources.set(mms, source)
  }
  return source
}
