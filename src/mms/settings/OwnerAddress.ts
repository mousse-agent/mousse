import type { MousseConfigStore } from '../config/MousseConfigStore'
import { ownerAddressFromLegacy, ownerNameFieldDue, ownerNameOf, readOwnerAddress, type OwnerAddressRecord, type OwnerAddressSurface } from '../../shared/ownerAddress'

/** Whether a chat turn can still post the name question (`MmsProfileServices` binds it once the bot engine is up). */
export interface OwnerInvitationLedger {
  /** The chat activation `deliveryId` can still post: it runs or waits, or its reply waits for its final words. */
  live(deliveryId: string): boolean
}

/** A name `setName` can't take; the message is why, in a few plain words, for each surface to say in its own. */
export class OwnerNameRefused extends Error {}

/** The record's key under `settings.profile`. */
const KEY = 'ownerAddress'

/**
 * What bots call the owner (docs/plans/what-bots-call-you.md): the only writer of `settings.profile.ownerAddress`.
 * Every change goes through `MousseConfigStore.replaceProfileKey`, which writes the file before it changes the live
 * copy, so a failed write throws and the old value stays in effect. Its methods are synchronous, so the service's one
 * thread runs them one at a time: two bots asking for the chat ask at once get it once, and so do two windows claiming
 * a setup field.
 */
export class OwnerAddress {
  private ledger: OwnerInvitationLedger | undefined

  /** `changed`: a bot's turn took or spent the chat ask, which windows read as settings. */
  constructor(private readonly config: MousseConfigStore, private readonly now: () => string = () => new Date().toISOString(), private readonly changed: () => void = () => {}) {}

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

  /** Binds whether a chat turn can still post (the bot engine starts after this service). */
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
   * chat ask again, once. `setup` (Set up Mousse and New bot): saved only while no name is set, or while it is still
   * `replaces`, the name that field saved itself before (a correction after Back), so a draft never overwrites a name
   * saved elsewhere since; a blank one saves nothing. Whether it was saved. Throws `OwnerNameRefused` for a name it
   * can't take, and the write's error when the file can't be written, the old value still in effect.
   */
  setName(given: string | null, setup = false, replaces?: string): boolean {
    const current = this.get()
    const blank = given === null || !given.trim()
    if (setup && (blank || (current.name !== null && current.name !== replaces))) return false
    if (blank) {
      this.config.replaceProfileKey(KEY, { ...current, name: null, invitation: null })
      return true
    }
    const read = ownerNameOf(given)
    if ('problem' in read) throw new OwnerNameRefused(read.problem)
    this.config.replaceProfileKey(KEY, { ...current, name: read.name })
    return true
  }

  /**
   * A setup surface claims its field: true for the one caller that gets to show it, while it is due (no name, not shown
   * there yet, and the chat ask unspent). False for every other caller, and when the claim can't be saved.
   */
  claimField(surface: OwnerAddressSurface): boolean {
    const current = this.get()
    if (!ownerNameFieldDue(current, surface)) return false
    try {
      this.config.replaceProfileKey(KEY, { ...current, [surface === 'setup' ? 'setupShown' : 'newBotShown']: true })
      return true
    } catch (error) {
      console.warn('[OwnerAddress] a setup field could not be marked shown', error instanceof Error ? error.message : error)
      return false
    }
  }

  /**
   * Whether the chat activation `deliveryId` holds the one chat ask: while the name is unset and the ask unspent, the
   * first eligible turn of any bot takes it and holds it until its name question is posted (spent) or it can post
   * nothing more (`OwnerInvitationLedger.live`: ended, its final words not on their way). A pack built again for the
   * same turn holds it again. Nothing is held when the claim can't be saved.
   */
  claimInvitation(botId: string, deliveryId: string): boolean {
    const current = this.get()
    if (current.name !== null) return false
    const held = current.invitation
    if (held?.spentAt) return false
    if (held?.deliveryId === deliveryId) return true
    if (held && (this.ledger?.live(held.deliveryId) ?? true)) return false
    try {
      this.config.replaceProfileKey(KEY, { ...current, invitation: { deliveryId, botId, at: this.now() } })
    } catch (error) {
      console.warn('[OwnerAddress] the chat ask could not be saved', error instanceof Error ? error.message : error)
      return false
    }
    this.changed()
    return true
  }

  /** Whether a reply of the chat activation `deliveryId` should carry the name question: no name, and it holds the unspent ask. */
  asking(deliveryId: string): boolean {
    const current = this.get()
    return current.name === null && current.invitation?.deliveryId === deliveryId && !current.invitation.spentAt
  }

  /**
   * The name question of `deliveryId` is about to be posted: the ask is spent, before it shows, so no crash can let a
   * second turn ask. False (post no question) when it isn't this turn's to ask or can't be saved.
   */
  spend(deliveryId: string): boolean {
    if (!this.asking(deliveryId)) return false
    const current = this.get()
    try {
      this.config.replaceProfileKey(KEY, { ...current, invitation: { ...current.invitation!, spentAt: this.now() } })
    } catch (error) {
      console.warn('[OwnerAddress] the chat ask could not be marked asked', error instanceof Error ? error.message : error)
      return false
    }
    this.changed()
    return true
  }
}
