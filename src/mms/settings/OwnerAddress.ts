import type { MousseConfigStore } from '../config/MousseConfigStore'
import { ownerAddressFromLegacy, ownerNameOf, readOwnerAddress, type OwnerAddressRecord, type OwnerAddressSurface } from '../../shared/ownerAddress'

/** Where the one chat ask stands, from the bot store (`MmsProfileServices` binds it once `bots.db` is open). */
export interface OwnerInvitationLedger {
  /** A reply of the chat activation `deliveryId` was posted: the ask it held reached the owner. */
  posted(deliveryId: string): boolean
  /** The chat activation `deliveryId` can still post (queued, running or waiting); false once it ended or is gone. */
  open(deliveryId: string): boolean
}

/** The record's key under `settings.profile`. */
const KEY = 'ownerAddress'

/**
 * What bots call the owner (docs/plans/what-bots-call-you.md): the only writer of `settings.profile.ownerAddress`.
 * Every change goes through `MousseConfigStore.replaceProfileKey`, which writes the file before it changes the live
 * copy, so a failed write throws and the old value stays in effect. Its methods are synchronous, so the service's one
 * thread runs them one at a time: two bots asking for the chat ask at once get it once.
 */
export class OwnerAddress {
  private ledger: OwnerInvitationLedger | undefined

  constructor(private readonly config: MousseConfigStore, private readonly now: () => string = () => new Date().toISOString()) {}

  /**
   * Once per profile, when the record is missing: it is made from the old `username` as the file holds it (defaults
   * never fill in either key). A name the generator could not have made is kept as written; anything else is unset. The
   * old key itself is left as it is, for older builds. A failed write leaves the record missing, to try again next start.
   */
  migrate(): void {
    const profile = (this.config.getSettingsSection().profile ?? {}) as Record<string, unknown>
    if (Object.hasOwn(profile, KEY)) return
    try {
      this.config.replaceProfileKey(KEY, ownerAddressFromLegacy(profile.username))
    } catch (error) {
      console.warn('[OwnerAddress] what bots call the owner could not be saved', error instanceof Error ? error.message : error)
    }
  }

  /** Binds where the chat ask stands (the bot store opens after this service). */
  bind(ledger: OwnerInvitationLedger): void {
    this.ledger = ledger
  }

  /** The record now; unset when the profile has none (a migration that could not write). */
  get(): OwnerAddressRecord {
    return readOwnerAddress((this.config.getSettingsSection().profile as Record<string, unknown> | undefined)?.[KEY]) ?? { name: null, invitation: null }
  }

  /** The name every bot uses, or null. */
  name(): string | null {
    return this.get().name
  }

  /**
   * The owner's own action (Settings, Set up Mousse, New bot) or their own words in a chat (`save_owner_name`, which
   * checked them). A name is saved as given, without the spaces around it. `null` (or blank) clears it, and opens the
   * chat ask again, once. Throws when the name can't be saved, the old value still in effect.
   */
  setName(given: string | null): OwnerAddressRecord {
    const current = this.get()
    if (given === null || !given.trim()) {
      const next: OwnerAddressRecord = { ...current, name: null, invitation: null }
      this.config.replaceProfileKey(KEY, next)
      return next
    }
    const read = ownerNameOf(given)
    if ('problem' in read) throw new Error(`Not saved: ${read.problem}.`)
    const next: OwnerAddressRecord = { ...current, name: read.name }
    this.config.replaceProfileKey(KEY, next)
    return next
  }

  /** A setup surface showed its field: it is not shown again for this profile. */
  markShown(surface: OwnerAddressSurface): OwnerAddressRecord {
    const current = this.get()
    const flag = surface === 'setup' ? 'setupShown' : 'newBotShown'
    if (current[flag]) return current
    const next: OwnerAddressRecord = { ...current, [flag]: true }
    this.config.replaceProfileKey(KEY, next)
    return next
  }

  /**
   * Whether the chat activation `deliveryId` holds the one chat ask: while the name is unset, the first eligible turn of
   * any bot claims it, and a pack built again for the same turn holds it again until its reply is posted. A claim whose
   * turn ended without posting anything is released here, for this turn to take. Nothing is claimed when the claim
   * can't be saved.
   */
  claimInvitation(botId: string, deliveryId: string): boolean {
    const current = this.get()
    if (current.name !== null) return false
    const held = current.invitation
    if (held) {
      const posted = this.ledger?.posted(held.deliveryId) ?? true
      if (held.deliveryId === deliveryId) return !posted
      // Spent (its reply reached the owner), or still able to post: no other turn asks.
      if (posted || (this.ledger?.open(held.deliveryId) ?? true)) return false
    }
    try {
      this.config.replaceProfileKey(KEY, { ...current, invitation: { deliveryId, botId, at: this.now() } })
      return true
    } catch (error) {
      console.warn('[OwnerAddress] the chat ask could not be saved', error instanceof Error ? error.message : error)
      return false
    }
  }

  /**
   * Whether the reply about to be posted for `deliveryId` carries the ask: the name is still unset, this turn holds the
   * claim, and none of its replies was posted yet.
   */
  asking(deliveryId: string): boolean {
    const current = this.get()
    return current.name === null && current.invitation?.deliveryId === deliveryId && !(this.ledger?.posted(deliveryId) ?? false)
  }
}
