import { createHash, randomBytes } from 'node:crypto'
import type { ProviderUsage } from '../../../shared/providerAuth'
import type { LlmProviderOption } from '../../../shared/settings'
import type { BotModelPick, BotModelSlots } from '../../../shared/bots/personal/definition'
import { isPinned } from '../../../shared/bots/personal/modelSlots'
import { botTalkUsageOf, nextReading, talkPickOf, type BotTalkUsage } from '../../../shared/bots/personal/talkUsage'
import type { MmsProfileServices } from '../../MmsProfileServices'
import { cachedUsage, onUsageKept, usageSlotList } from '../../protocol/usageReads'
import { usageWatch } from '../../protocol/usageWatch'
import type { ModelListRevisionPort } from './modelListRevision'

/**
 * The usage a bot's chat stream tells another device (its row's `talk`): of the provider entry the bot talks on, from
 * the readings this computer keeps for its own windows. While a device shows the chat it is read every 5 minutes through
 * the same watch a window's ring uses (`usageWatch.ts`), so the provider's cadence, cache and backoff hold and a device
 * adds no reads of its own. Only `BotTalkUsage` leaves: never the reading.
 */

export interface BotTalkUsageDeps {
  /** The bot's rows; throws for a bot that is gone. */
  slots(botId: string): BotModelSlots
  /** Everything of the bot's models a window sets up (its rows, Images, custom slots), for `rows`; throws for a bot that is gone. */
  setup?(botId: string): unknown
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
  /**
   * Hears this computer's model list change (`ModelListRevision`): an entry added, turned on, signed in or out, its models
   * changed. The offered entries and the usage page's providers are read again then.
   */
  onModelsChanged?(listener: () => void): () => void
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
  /** Makes `rows` opaque: the same rows give the same revision in this run, and it can't be matched to any rows. */
  private readonly salt = randomBytes(16)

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

  /**
   * An opaque revision of the bot's model setup here (`BotTalkRow.rows`): a salted digest that moves whenever a row,
   * Images or a custom slot changes, whether Talk's entry did or not. Undefined when it can't be read.
   */
  rows(botId: string): string | undefined {
    if (!this.deps.setup) return undefined
    try {
      return createHash('sha256').update(this.salt).update(JSON.stringify(this.deps.setup(botId))).digest('base64url').slice(0, 16)
    } catch {
      return undefined
    }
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
   * of the row it talks on, the offered entries read again (also when this computer's model list changed, so an entry
   * that becomes available is found with the bot's pick unchanged). Keeps its provider read while it rings (or has no
   * reading yet).
   */
  watch(botId: string, push: (usage: BotTalkUsage) => void): () => void {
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
    const update = (): void => {
      if (stopped) return
      const next = JSON.stringify(this.usage(botId))
      if (next !== last) {
        last = next
        push(JSON.parse(next) as BotTalkUsage)
      }
      lease(false)
    }
    void this.freshListing(pick).then(update)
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
      void this.freshListing(pick).then(update)
    })
    const offModels = this.deps.onModelsChanged?.(() => {
      if (stopped) return
      // Read the entries again even with the pick unchanged: its entry may have become available, or gone.
      this.listingAt = 0
      update()
      void this.freshListing(pick).then(update)
    })
    const timer = setInterval(() => lease(true), TALK_WATCH_ASK_MS)
    timer.unref?.()
    return () => {
      stopped = true
      clearInterval(timer)
      offKept()
      offChanged()
      offModels?.()
    }
  }
}

const sources = new WeakMap<object, BotTalkUsages>()

/**
 * The profile's bot usage for its bots' chat streams, made on first use; none without bots. `models` is this computer's
 * model-list revision, the one its lists and bots feed carry.
 */
export function botTalkUsages(mms: MmsProfileServices, models?: ModelListRevisionPort): BotTalkUsages | undefined {
  const bots = mms.personalBots
  if (!bots) return undefined
  let source = sources.get(mms)
  if (!source) {
    source = new BotTalkUsages({
      slots: (botId) => bots.ownerSlots(botId),
      setup: (botId) => ({ slots: bots.ownerSlots(botId), image: bots.imagePick(botId), custom: bots.customSlots(botId) }),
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
      },
      ...(models ? { onModelsChanged: (listener: () => void) => models.onChange(listener) } : {})
    })
    sources.set(mms, source)
  }
  return source
}