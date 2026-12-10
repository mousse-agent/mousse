/**
 * The browser partition of a bot: its own persistent session, so its sign-ins and cookies never mix with the owner's
 * thread tabs or another bot's. It is named after the bot's home thread (a random UUID), never its name: a name can be
 * used again after the bot is deleted, and the new bot would inherit the old one's cookies.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const PROFILE_PREFIX = 'persist:mousse-profile-'
const BOT_INFIX = '-bot-'

/** A bot's home thread id: a lowercase UUID. */
export function isBotHomeThreadId(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value)
}

/** The partition of the bot whose home thread is `homeThreadId`, in `profileId`; undefined when either is not a UUID. */
export function botBrowserPartition(profileId: string, homeThreadId: string): string | undefined {
  const profile = typeof profileId === 'string' ? profileId.trim().toLowerCase() : ''
  if (!UUID.test(profile) || !isBotHomeThreadId(homeThreadId)) return undefined
  return `${PROFILE_PREFIX}${profile}${BOT_INFIX}${homeThreadId}`
}

/** The profile and home thread a partition named by `botBrowserPartition` belongs to, or undefined for any other. */
export function parseBotBrowserPartition(partition: unknown): { profileId: string; homeThreadId: string } | undefined {
  if (typeof partition !== 'string' || !partition.startsWith(PROFILE_PREFIX)) return undefined
  const rest = partition.slice(PROFILE_PREFIX.length)
  // `<uuid>-bot-<uuid>`: fixed lengths, so nothing else can hide in either part.
  if (rest.length !== 36 + BOT_INFIX.length + 36 || rest.slice(36, 36 + BOT_INFIX.length) !== BOT_INFIX) return undefined
  const profileId = rest.slice(0, 36), homeThreadId = rest.slice(36 + BOT_INFIX.length)
  return UUID.test(profileId) && UUID.test(homeThreadId) ? { profileId, homeThreadId } : undefined
}

/** The home thread of a bot partition of `profileId`, or undefined for any other partition (another profile's too). */
export function botPartitionHomeThread(profileId: string, partition: unknown): string | undefined {
  const parsed = parseBotBrowserPartition(partition)
  return parsed && parsed.profileId === profileId.trim().toLowerCase() ? parsed.homeThreadId : undefined
}

/** A partition name that tries to be a bot's (it has the bot marker after the profile prefix), valid or not. */
export function looksLikeBotPartition(partition: unknown): boolean {
  return typeof partition === 'string' && partition.startsWith(PROFILE_PREFIX) && partition.includes(BOT_INFIX)
}
