/**
 * What bots call the owner (docs/plans/what-bots-call-you.md): one record on the profile, `settings.profile.ownerAddress`.
 * `name: null` is unset; a string is a name the owner gave. Nothing else ever supplies a name: the random two-word name
 * older builds wrote into `settings.profile.username` is read once, by the migration, and never again.
 */

/** The one chat ask: the reply that carries it is posted with this delivery id (the chat activation's id). */
export interface OwnerInvitation {
  deliveryId: string
  botId: string
  at: string
}

export interface OwnerAddressRecord {
  name: string | null
  /** Set up Mousse's Welcome page showed its field. */
  setupShown?: boolean
  /** New bot's What it does step showed its field. */
  newBotShown?: boolean
  /** The one chat ask was given out. It stays spent until the name is cleared in Settings. */
  invitation: OwnerInvitation | null
}

/** The setup surfaces that ask once each. */
export type OwnerAddressSurface = 'setup' | 'newBot'

/** The longest name the owner may give (a migrated name is kept as it was, whatever its length). */
export const OWNER_NAME_MAX = 64

/** What Mousse adds to the end of the reply that holds the ask when the bot left the question out. */
export const OWNER_NAME_FALLBACK_QUESTION = 'What should I call you?'

/** A name as the owner gave it, without the spaces around it; why it can't be saved, or the name. */
export function ownerNameOf(value: unknown): { name: string } | { problem: string } {
  if (typeof value !== 'string') return { problem: 'the name is not text' }
  const name = value.trim()
  if (!name) return { problem: 'the name is empty' }
  if (name.length > OWNER_NAME_MAX) return { problem: `the name is longer than ${OWNER_NAME_MAX} characters` }
  // One line of plain text: no line breaks, tabs or other control characters.
  if (/\p{Cc}/u.test(name)) return { problem: 'the name has line breaks or control characters' }
  return { name }
}

/** A record read from a settings file: anything else there reads as unset. */
export function readOwnerAddress(value: unknown): OwnerAddressRecord | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  const invitation = raw.invitation as Partial<OwnerInvitation> | null | undefined
  return {
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name : null,
    ...(raw.setupShown === true ? { setupShown: true } : {}),
    ...(raw.newBotShown === true ? { newBotShown: true } : {}),
    invitation: invitation && typeof invitation === 'object' && typeof invitation.deliveryId === 'string' && typeof invitation.botId === 'string'
      ? { deliveryId: invitation.deliveryId, botId: invitation.botId, at: typeof invitation.at === 'string' ? invitation.at : '' }
      : null
  }
}

/** Whether a setup surface shows its field now: the name unset, that surface not shown yet, and the chat ask unspent. */
export function ownerNameFieldDue(record: OwnerAddressRecord | undefined, surface: OwnerAddressSurface): boolean {
  if (!record || record.name !== null || record.invitation) return false
  return surface === 'setup' ? !record.setupShown : !record.newBotShown
}

// The two word lists the removed generator picked from (one adjective, a space, one noun), unchanged since the first
// commit. Kept only to tell a generated name from a typed one when a profile is upgraded.
const GENERATED_ADJECTIVES = ['Cosmic', 'Velvet', 'Neon', 'Sleepy', 'Turbo', 'Misty', 'Golden', 'Pixel', 'Wobbly', 'Silent', 'Brave', 'Fuzzy', 'Electric', 'Lucky', 'Midnight', 'Sunny', 'Rusty', 'Clever', 'Dapper', 'Spicy']
const GENERATED_NOUNS = ['Waffle', 'Badger', 'Comet', 'Penguin', 'Noodle', 'Phoenix', 'Otter', 'Rocket', 'Mango', 'Wizard', 'Fox', 'Panda', 'Cactus', 'Bison', 'Kraken', 'Pickle', 'Falcon', 'Gizmo', 'Llama', 'Sprout']

/** Exactly one of the removed generator's 400 outputs: same capitals, one space, nothing around it. */
export function wasGeneratedUsername(value: string): boolean {
  const parts = value.split(' ')
  return parts.length === 2 && GENERATED_ADJECTIVES.includes(parts[0]!) && GENERATED_NOUNS.includes(parts[1]!)
}

/**
 * The record a profile without one starts with, from its old `settings.profile.username` as the file holds it: a
 * non-blank name the generator could not have made is kept as written; a generated, blank or missing one is unset.
 */
export function ownerAddressFromLegacy(username: unknown): OwnerAddressRecord {
  const kept = typeof username === 'string' && username.trim() && !wasGeneratedUsername(username) ? username : null
  return { name: kept, invitation: null }
}

const FOLD = (text: string) => text.normalize('NFKC').toLocaleLowerCase().replace(/\s+/g, ' ')

/**
 * Whether `name` stands in `text` as words of its own: letter case and spacing aside, and not inside a longer word
 * ("Sam" is in "call me Sam", not in "same").
 */
export function nameSaidIn(text: string, name: string): boolean {
  const haystack = FOLD(text)
  const needle = FOLD(name).trim()
  if (!needle) return false
  for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + 1)) {
    const before = haystack.slice(0, at)
    const after = haystack.slice(at + needle.length)
    if (!/[\p{L}\p{N}]$/u.test(before) && !/^[\p{L}\p{N}]/u.test(after)) return true
  }
  return false
}
