/**
 * What bots call the owner (docs/plans/what-bots-call-you.md): one record on the profile, `settings.profile.ownerAddress`.
 * `name: null` is unset; a string is a name the owner gave. Nothing else ever supplies a name: the random two-word name
 * older builds wrote into `settings.profile.username` is read once, by the migration, and never again.
 */

/**
 * The one chat ask: held by one chat turn (its activation's id is the delivery id) until that turn posts its name
 * question as a message of its own, or ends without posting it.
 */
export interface OwnerInvitation {
  deliveryId: string
  botId: string
  at: string
  /** When the name question was posted: spent, until the name is cleared in Settings. Clearing a chat or removing a bot never undoes it. */
  spentAt?: string
}

export interface OwnerAddressRecord {
  name: string | null
  /** Set up Mousse's Welcome page showed its field. */
  setupShown?: boolean
  /** New bot's What it does step showed its field. */
  newBotShown?: boolean
  /** The one chat ask, once a chat turn took it. Clearing the name in Settings resets it. */
  invitation: OwnerInvitation | null
}

/** The setup surfaces that ask once each. */
export type OwnerAddressSurface = 'setup' | 'newBot'

/** The longest name the owner may give (a migrated name is kept as it was, whatever its length). */
export const OWNER_NAME_MAX = 64

/** What Mousse posts as the name question when the turn that holds the ask marked none. */
export const OWNER_NAME_FALLBACK_QUESTION = 'What should I call you?'

/** Starts the line a bot writes its name question on, on the one turn that holds the ask. */
export const OWNER_NAME_QUESTION_MARKER = '[[ask-name]]'

/**
 * A reply's words without the bot's marked name question, and that question: the words after the last
 * `OWNER_NAME_QUESTION_MARKER`, to the end of its line. Every marker is taken out, on any turn, so none ever shows.
 */
export function takeNameQuestion(text: string): { text: string; question?: string } {
  if (!text.includes(OWNER_NAME_QUESTION_MARKER)) return { text }
  let question: string | undefined
  const kept: string[] = []
  for (const line of text.split('\n')) {
    const at = line.indexOf(OWNER_NAME_QUESTION_MARKER)
    if (at === -1) { kept.push(line); continue }
    const before = line.slice(0, at).trimEnd()
    const after = line.slice(at + OWNER_NAME_QUESTION_MARKER.length).replaceAll(OWNER_NAME_QUESTION_MARKER, '').trim()
    if (before) kept.push(before)
    if (after) question = after
  }
  return { text: kept.join('\n').replace(/\n{3,}/g, '\n\n').trim(), ...(question ? { question } : {}) }
}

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
      ? {
          deliveryId: invitation.deliveryId, botId: invitation.botId, at: typeof invitation.at === 'string' ? invitation.at : '',
          ...(typeof invitation.spentAt === 'string' ? { spentAt: invitation.spentAt } : {})
        }
      : null
  }
}

/** Whether a setup surface shows its field now: the name unset, that surface not shown yet, and the chat ask unspent. */
export function ownerNameFieldDue(record: OwnerAddressRecord | undefined, surface: OwnerAddressSurface): boolean {
  if (!record || record.name !== null || record.invitation?.spentAt) return false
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

const WORD = /[\p{L}\p{N}]/u
/**
 * Scripts written without spaces between words, and Korean, whose endings join the name: a name in them is any run of
 * its letters ("请叫我小明", "私の名前は太郎です").
 */
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}\p{Script=Tibetan}]/u

/** Whether the letter beside a name (`outside`) and the name's own letter at that end (`edge`) make one longer word. */
const joins = (outside: string | undefined, edge: string): boolean =>
  outside !== undefined && WORD.test(outside) && !UNSPACED.test(outside) && !UNSPACED.test(edge)

/**
 * Whether `name` stands in `text` as words of its own: letter case and spacing aside, and not inside a longer word
 * ("Sam" is in "call me Sam", not in "same" or "Samantha"). In scripts without spaces the letters around it don't
 * count ("小明" is in "请叫我小明").
 */
export function nameSaidIn(text: string, name: string): boolean {
  const haystack = FOLD(text)
  const needle = FOLD(name).trim()
  if (!needle) return false
  const letters = Array.from(needle)
  for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + 1)) {
    const before = Array.from(haystack.slice(Math.max(0, at - 2), at)).at(-1)
    const after = Array.from(haystack.slice(at + needle.length, at + needle.length + 2))[0]
    if (!joins(before, letters[0]!) && !joins(after, letters.at(-1)!)) return true
  }
  return false
}
