import { closeSync, openSync, readSync, realpathSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { isAbsolute, join, relative } from 'node:path'
import { MAX_BOT_IMAGE_BYTES } from '../../../shared/bots/personal/definition'
import { BOT_CARD_TYPES, cardsProblem, type BotCard, type BotGalleryCard } from '../../../shared/bots/personal/cards'
import { webImageAddress } from '../../../shared/replyImages'
import { imageTypeOf } from '../images/pictures'

/**
 * Cards a bot's turn made with `show_card` (issue #1123), kept for the activation's next message as the pictures a tool
 * hands a turn are (`toolImages.ts`): its reply, or its work's report. In memory only: after a restart the turn that made
 * them has ended, and its message was posted without them. At most `MAX_CARDS_JSON_BYTES` per message (`cardsProblem`).
 */

/** Activations whose cards wait for a message; the oldest are let go first. */
const MAX_WAITING_ACTIVATIONS = 64

const waiting = new Map<string, BotCard[]>()

/** The bot's own cards (`show_card`): only these count toward its limit on a message; Mousse's never do. */
const botMade = (card: BotCard) => (BOT_CARD_TYPES as readonly string[]).includes(card.type)

/** Keeps `card` for `activationId`'s next message; why not, when that message holds as many cards as it can. */
export function keepReplyCard(activationId: string, card: BotCard): { kept: true } | { problem: string } {
  const held = waiting.get(activationId) ?? []
  const problem = cardsProblem([...held.filter(botMade), card])
  if (problem) return { problem }
  waiting.delete(activationId)
  waiting.set(activationId, [...held, card])
  while (waiting.size > MAX_WAITING_ACTIVATIONS) waiting.delete(waiting.keys().next().value as string)
  return { kept: true }
}

/** The automation or reminder a card names, so one listed twice in a turn shows once. */
const rowKey = (card: BotCard): string | undefined =>
  card.type === 'automation' ? `automation:${card.jobId}` : card.type === 'reminder' ? `reminder:${card.reminderId}` : undefined

const didTo = (card: BotCard) => (card.type === 'automation' || card.type === 'reminder' ? card.did : undefined)

/** At most this many reminder rows (automations and reminders) on one message, however many calls made or listed them. */
export const MAX_ROW_CARDS = 40
/** And at most this many bytes of them, as JSON: their own budget, apart from the bot's cards (`MAX_CARDS_JSON_BYTES`). */
export const MAX_ROW_CARDS_BYTES = 24 * 1024

/** An automation's card without the instructions of one the turn removed. */
const withoutDoes = (card: BotCard): BotCard => {
  if (card.type !== 'automation' || card.does === undefined) return card
  const { does: _does, ...rest } = card
  return rest
}

const jsonBytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length

/**
 * Keeps a card Mousse made (an automation or reminder the turn created, removed or listed, a background command) for
 * `activationId`'s next message, whatever the bot's own cards there: it never counts toward their limit. One that names
 * an automation or reminder already waiting there is kept once: a listed one says so once it is removed, and one the
 * message would say was set goes when it is removed before the message is posted. Reminder rows have their own limits on
 * the message (`MAX_ROW_CARDS`, `MAX_ROW_CARDS_BYTES`): instructions make room for rows, and past the limits a row is
 * left out. Whether the message shows it.
 */
export function keepMousseCard(activationId: string, card: BotCard): boolean {
  const held = waiting.get(activationId) ?? []
  const key = rowKey(card)
  const same = key ? held.find((kept) => rowKey(kept) === key) : undefined
  if (same && didTo(card) !== 'removed') return true
  if (same && didTo(same) === 'set') {
    waiting.set(activationId, held.filter((kept) => kept !== same))
    return true
  }
  let next = same ? held.map((kept) => (kept === same ? card : kept)) : [...held, card]
  if (key) {
    const rows = (cards: BotCard[]) => cards.filter((kept) => rowKey(kept) !== undefined)
    const fits = [next, next.map((kept) => (kept === card ? withoutDoes(kept) : kept)), next.map(withoutDoes)].find((cards) => jsonBytes(rows(cards)) <= MAX_ROW_CARDS_BYTES)
    if (!same && (!fits || rows(next).length > MAX_ROW_CARDS)) return false
    next = fits ?? next.map(withoutDoes)
  }
  waiting.delete(activationId)
  waiting.set(activationId, next)
  while (waiting.size > MAX_WAITING_ACTIVATIONS) waiting.delete(waiting.keys().next().value as string)
  return true
}

/** Whether cards wait for `activationId`'s next message. */
export function hasReplyCards(activationId: string | undefined): boolean {
  return Boolean(activationId && waiting.get(activationId)?.length)
}

/** A watcher start by itself is activity, so it does not quote the owner's message or send a notification. */
export function onlyWatcherStartCards(activationId: string): boolean {
  const cards = waiting.get(activationId)
  return Boolean(cards?.length && cards.every((card) => card.type === 'watcher' && card.started))
}

/** The cards waiting for `activationId`'s next message, now taken by it. */
export function takeReplyCards(activationId: string | undefined): BotCard[] {
  if (!activationId) return []
  const kept = waiting.get(activationId) ?? []
  waiting.delete(activationId)
  return kept
}

/** Lets go of an activation's waiting cards (it ended with no message to carry them). */
export function dropReplyCards(activationId: string): void {
  waiting.delete(activationId)
}

/** Forgets every waiting card (tests). */
export function resetReplyCards(): void {
  waiting.clear()
}

const inside = (root: string, path: string): boolean => {
  const child = relative(root, path)
  return child !== '' && !isAbsolute(child) && child !== '..' && !child.startsWith(`..`)
}

/**
 * A picture a gallery shows, as its full path inside the bot's files folder (`filesFolder`), or why not. A path may be
 * full, a `file://` address, or relative to the folder; links are followed, and the file they reach must be inside the
 * folder, a PNG, JPEG, GIF or WebP by its first bytes (never SVG) and at most `MAX_BOT_IMAGE_BYTES`. Checked when the
 * card is made, and the folder again whenever another device reads the picture (`bots.chat.file`).
 */
export function galleryPicture(filesFolder: string, given: string): { path: string } | { problem: string } {
  let path = given.trim()
  try {
    if (/^file:\/\//i.test(path)) path = fileURLToPath(path)
  } catch {
    return { problem: `${given} is not a file path.` }
  }
  const full = isAbsolute(path) ? path : join(filesFolder, path)
  let real: string
  let root: string
  try {
    root = realpathSync.native(filesFolder)
    real = realpathSync.native(full)
  } catch {
    return { problem: `${given} is not in your files folder.` }
  }
  if (!inside(root, real)) return { problem: `${given} is outside your files folder: copy it there first.` }
  let fd: number | undefined
  try {
    const stat = statSync(real)
    if (!stat.isFile()) return { problem: `${given} is not a file.` }
    if (stat.size > MAX_BOT_IMAGE_BYTES) return { problem: `${given} is too large to show.` }
    fd = openSync(real, 'r')
    const head = Buffer.alloc(16)
    const read = readSync(fd, head, 0, head.length, 0)
    if (!imageTypeOf(head.subarray(0, read))) return { problem: `${given} is not a PNG, JPEG, GIF or WebP picture.` }
  } catch {
    return { problem: `${given} can't be read.` }
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
  return { path: real }
}

/**
 * A gallery with each picture of the files folder checked (`galleryPicture`) and named by its full path; one on the web
 * keeps its address and is fetched when the chat shows it. Any other card as it is.
 */
export function checkedCard(filesFolder: string, card: BotCard): BotCard | { problem: string } {
  if (card.type !== 'gallery') return card
  const files: BotGalleryCard['files'] = []
  for (const file of card.files) {
    const found = webImageAddress(file.path) ? { path: file.path } : galleryPicture(filesFolder, file.path)
    if ('problem' in found) return found
    if (!files.some((kept) => kept.path === found.path)) files.push({ ...file, path: found.path })
  }
  return { ...card, files }
}
