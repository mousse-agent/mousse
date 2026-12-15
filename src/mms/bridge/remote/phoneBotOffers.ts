import type { BotLevel } from '../../../shared/net/local'
import type { PhoneBotOffers } from '../../bots/definitions/PhoneBotOffers'

/**
 * Puts a phone on every bot here (each bot's About → Devices) at the two moments the owner said it may use bots:
 *
 * - **Its bot access turns on.** Settings → Devices goes from Off to Use or Full for a phone (one that joined the
 *   account elsewhere, or a paired phone whose bot access question is answered): it is put on every bot then, as Yes to that
 *   question does. Off to Off, Use to Full and the other way, or any other setting, change nothing. A device not known
 *   here as a phone yet is looked up first (`resolveKind`: the authority's record), and put on the bots once that says
 *   phone, if its bot access is still on.
 * - **It joins with bot access on.** A phone that joined the account from another computer never sees that question, so
 *   the first time this computer sees it (`phones`) with bot access on, it is put on every bot. A phone seen with bot
 *   access off is only remembered; turning it on later is the first case. A blocked phone waits until it is unblocked.
 *
 * Each phone is remembered once it had its chance (`PhoneBotOffers`), so reconnecting, a restart or a change of the
 * roster never puts it back on a bot the owner turned off for it. The first time this runs on a profile (no offers
 * file, or one that is not JSON or not a version this build knows), every phone already on the account is only
 * remembered: one the owner took off every bot looks the same as one never put on them. Such a phone gets every bot
 * when its bot access goes from Off to Use or Full. Only a phone the authority recorded as a phone counts
 * (`accountPhones`). On the owner's other computers that is what the authority last told them (`AuthorityNodeKinds`),
 * so a phone already on the account with bot access on, never seen as a phone here, is put on the bots once the
 * authority's answer arrives, as if it had just joined, unless some bot here already lists it (`learned`): the owner
 * chose its bots here by hand before, and a bot left off then may have been turned off on purpose, so it is only
 * remembered (Off to Use still gives it every bot).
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
  /**
   * For a device whose bot access just went from Off to Use or Full and that `isPhone` does not know: what the authority
   * recorded it is, asking it first (`NetService.deviceKind`). Undefined, or a failure, is "not a phone".
   */
  resolveKind?(node: string): Promise<'phone' | 'computer' | undefined>
  /**
   * Whether this computer knows its phones only from the authority's answers (it does not keep the list), so a phone
   * one of its bots already lists was given bots here by hand, before this computer could tell it was a phone.
   */
  learned?(): boolean
  /** Its bot access as stored (Settings → Devices). */
  level(node: string): BotLevel
  blocked(node: string): boolean
  /** Some bot's Devices list names it already: after a failed add, whether anything was written. */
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
  /** Each Off to Use waiting on its lookup; `put` once a sweep put that phone on every bot meanwhile. */
  const lookups = new Set<{ node: string; put: boolean }>()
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
      // First run on this profile (or a file that was not ours to read): a phone already on the account may have been
      // taken off its bots by the owner, which looks the same as never put on them, so it is only remembered.
      if (state.kind === 'new') continue
      if (options.level(node) === 'off') continue
      // Known only from the authority, and already on a bot here: its bots were chosen by hand, so they stay as chosen.
      if (options.learned?.() && options.onAnyBot(node)) continue
      adding.push(node)
    }
    // Remembered before it is put on the bots, so a write that half happened never puts it back on a bot the owner
    // turns off later. Written on the first run even with no phone, so a phone that joins later is a new one.
    if (seen.length || state.kind === 'new') options.offers.add(seen)
    for (const node of adding) {
      try {
        options.addToEveryBot(node)
        // An Off to Use waiting on its lookup for this phone has nothing left to do.
        for (const waiting of lookups) if (waiting.node === node) waiting.put = true
      } catch (error) {
        // Forgotten again only when nothing was written (it is on no bot), so the next sweep tries again; once on a bot,
        // it stays remembered and a bot the owner turns off for it later stays off.
        warn('a phone could not be put on the bots', error)
        if (!options.onAnyBot(node)) options.offers.forget([node])
      }
    }
  }
  let closed = false
  /** Whether a phone given bot access can be put on the bots now; warns when it can't. */
  const canPut = (): boolean => {
    if (!options.ready()) {
      warn('a phone could not be put on the bots', new Error('The bots are not open yet.'))
      return false
    }
    // Only once it can be remembered: else a later sweep could not tell it was put on them.
    if (options.offers.state().kind === 'unavailable') {
      warn('a phone could not be put on the bots', new Error('The phones put on the bots can not be read.'))
      return false
    }
    return true
  }
  const putOn = (node: string): void => {
    try {
      options.offers.add([node])
      options.addToEveryBot(node)
    } catch (error) {
      warn('a phone could not be put on the bots', error)
    }
  }
  const offPolicy = options.onPolicy((event) => {
    if (event.before.bots !== 'off' || event.after.bots === 'off') return
    const node = event.node
    if (options.isPhone(node)) {
      if (canPut()) putOn(node)
      return
    }
    // Not known here as a phone (on a computer that is not the authority, before it heard what the device is): ask.
    if (!options.resolveKind) return
    // Every failure, of the lookup or of reading the owner's choice after it, is caught here: none escapes unhandled.
    const waiting = { node, put: false }
    lookups.add(waiting)
    let lookup: Promise<'phone' | 'computer' | undefined>
    try {
      lookup = options.resolveKind(node)
    } catch (error) {
      lookups.delete(waiting)
      return warn('a phone could not be put on the bots', error)
    }
    void lookup
      .then((kind) => {
        if (closed || kind !== 'phone') return
        // Only while the owner's choice still stands: bot access still on, not blocked, still on the account.
        if (options.level(node) === 'off' || options.blocked(node)) return
        const present = options.present()
        if (present && !present.includes(node)) return
        // A sweep that learned it is a phone meanwhile and put it on every bot did this already; never twice. One that
        // only remembered it (its bots chosen by hand) did not: Off to Use asks for every bot, so it still gets them.
        if (waiting.put) return
        if (canPut()) putOn(node)
      })
      .catch((error: unknown) => warn('a phone could not be put on the bots', error))
      .finally(() => lookups.delete(waiting))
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
      closed = true
      offPolicy()
      for (const off of offs) off()
    }
  }
}
