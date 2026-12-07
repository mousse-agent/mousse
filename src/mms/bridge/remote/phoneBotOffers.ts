import type { BotLevel } from '../../../shared/net/local'
import type { PhoneBotOffers } from '../../bots/definitions/PhoneBotOffers'

/**
 * Puts a phone on every bot here (each bot's About → Devices) at the two moments the owner said it may use bots:
 *
 * - **Its bot access turns on.** Settings → Devices goes from Off to Use or Full for a phone (one that joined through
 *   Mousse ID, or a paired phone whose bot access question is answered): it is put on every bot then, as Yes to that
 *   question does. Off to Off, Use to Full and the other way, or any other setting, change nothing.
 * - **It joins with bot access on.** A phone of the account that joined through Mousse ID never sees that question, so
 *   the first time this computer sees it (`phones`) with bot access on, it is put on every bot. A phone seen with bot
 *   access off is only remembered; turning it on later is the first case. A blocked phone waits until it is unblocked.
 *
 * Each phone is remembered once it had its chance (`PhoneBotOffers`), so reconnecting, a restart or a change of the
 * roster never puts it back on a bot the owner turned off for it. The first time this runs on a profile (no offers
 * file), a phone already on some bot is taken as decided by the owner and only remembered; one on no bot is the case
 * this fixes, and is put on every bot.
 *
 * Nothing happens until `ready` (the bots are open and their Devices lists are explicit), nor while the offers file
 * can't be read. Putting a phone on the bots writes their Devices lists, which every stream that lists bots hears at once.
 */
export function offerBotsToPhones(options: {
  offers: Pick<PhoneBotOffers, 'state' | 'add' | 'forget' | 'keep'>
  /** The account's phones that joined without the bot access question, now; undefined when they can't be read. */
  phones(): readonly string[] | undefined
  /** Every other device on the account now, for forgetting phones that left; undefined when it can't be read. */
  present(): readonly string[] | undefined
  /** A phone whose bot access is decided here: one of `phones`, or a paired phone whose question is answered. */
  isPhone(node: string): boolean
  /** Its bot access as stored (Settings → Devices). */
  level(node: string): BotLevel
  blocked(node: string): boolean
  /** Some bot's Devices list names it already. */
  onAnyBot(node: string): boolean
  ready(): boolean
  /** Puts it on every bot (`MmsProfileServices.setPhoneBotAccess`) in one write; throws, having written nothing, when it can't. */
  addToEveryBot(node: string): void
  onPolicy(listener: (event: { node: string; before: { bots: BotLevel }; after: { bots: BotLevel } }) => void): () => void
  /** Anything after which a phone may be seen for the first time, or the bots become ready. */
  changes: Array<(listener: () => void) => () => void>
  warn?(message: string, error: unknown): void
}): { sweep(): void; close(): void } {
  const warn = (message: string, error: unknown): void => {
    try {
      options.warn?.(message, error)
    } catch {
      // A warning never stops the offer.
    }
  }
  let running = false
  let again = false
  const sweep = (): void => {
    // Putting a phone on the bots writes their lists, which is itself one of `changes`: that sweep runs after this one.
    if (running) {
      again = true
      return
    }
    running = true
    try {
      do {
        again = false
        sweepOnce()
      } while (again)
    } finally {
      running = false
    }
  }
  const sweepOnce = (): void => {
    if (!options.ready()) return
    const state = options.offers.state()
    if (state.kind === 'unavailable') return
    const present = options.present()
    if (present) options.offers.keep((node) => present.includes(node))
    const phones = options.phones()
    if (!phones) return
    const seen: string[] = []
    const adding: string[] = []
    for (const node of new Set(phones)) {
      if (state.nodes.has(node) || options.blocked(node)) continue
      seen.push(node)
      // First run on this profile: a phone already on a bot was set by the owner.
      if (state.kind === 'new' && options.onAnyBot(node)) continue
      if (options.level(node) !== 'off') adding.push(node)
    }
    // Remembered before it is put on the bots, so a write that half happened never puts it back on a bot the owner
    // turns off later. Written on the first run even with no phone, so a phone that joins later is a new one.
    if (seen.length || state.kind === 'new') options.offers.add(seen)
    for (const node of adding) {
      try {
        options.addToEveryBot(node)
      } catch (error) {
        // Forgotten again only when nothing was written (it is on no bot), so the next sweep tries again; once on a bot,
        // it stays remembered and a bot the owner turns off for it later stays off.
        warn('a phone could not be put on the bots', error)
        if (!options.onAnyBot(node)) options.offers.forget([node])
      }
    }
  }
  const offPolicy = options.onPolicy((event) => {
    if (event.before.bots !== 'off' || event.after.bots === 'off' || !options.isPhone(event.node)) return
    if (!options.ready()) return warn('a phone could not be put on the bots', new Error('The bots are not open yet.'))
    try {
      options.offers.add([event.node])
      options.addToEveryBot(event.node)
    } catch (error) {
      warn('a phone could not be put on the bots', error)
    }
  })
  const guarded = (): void => {
    try {
      sweep()
    } catch (error) {
      warn('phones could not be put on the bots', error)
    }
  }
  const offs = options.changes.map((subscribe) => subscribe(guarded))
  guarded()
  return {
    sweep: guarded,
    close: () => {
      offPolicy()
      for (const off of offs) off()
    }
  }
}
