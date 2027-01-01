/**
 * Small cards on a bot's message (`show_card`, issue #1123). Four fixed kinds the app draws from its own components:
 * facts (keys and values), a checklist (read-only), progress (a snapshot) and a gallery of pictures, from the bot's own
 * files folder or from the web. The fifth, `html`, is a layout of the bot's own, drawn as a still picture is: no script
 * runs in it and nothing in it can be clicked. Each reads as plain text too (`plainCard`) for older apps,
 * notifications, other devices, the journal and Forget. Browser-safe.
 */

import { isBotSandboxCard, plainSandboxCard, MAX_SANDBOX_DETAIL_CHARS, type BotSandboxCard } from './sandbox'
import { webImageAddress } from '../../replyImages'
import type { BotScheduleWhen } from '../../scheduleLabel'
import { cardHtmlText, cardSizedByFrame } from './cardHtml'
import { isBotOfferOutcome, isOfferId, isRunToken, offerMessageProblem, plainOffer, MAX_OFFER_TO_CHARS, type BotOfferCard, type BotOfferStored } from './offers'

export type { BotOfferCard } from './offers'
export type { BotSandboxCard } from './sandbox'

export type BotChecklistState = 'done' | 'doing' | 'todo' | 'skipped'

export interface BotFactsCard {
  type: 'facts'
  title?: string
  rows: Array<{ label: string; value: string }>
}

export interface BotChecklistCard {
  type: 'checklist'
  title?: string
  items: Array<{ text: string; state: BotChecklistState }>
}

export interface BotProgressCard {
  type: 'progress'
  label: string
  done: number
  total: number
  note?: string
}

/**
 * Pictures: each `path` is a full path inside the bot's files folder, checked when shown and again when read, or the
 * `https:` address of one on the web (`webImageAddress`'s spelling), which the bot's computer fetches and keeps as it
 * does a reply's (`bots.chat.webPicture`).
 */
export interface BotGalleryCard {
  type: 'gallery'
  title?: string
  files: Array<{ path: string; caption?: string }>
}

/** A layout of the bot's own: HTML with its styles and drawings in it, as written. What of it is drawn: `BotHtmlCard.tsx`. */
export interface BotHtmlCard {
  type: 'html'
  title?: string
  html: string
}

/** What a bot's turn did to an automation or reminder its message shows. Absent on the card: it only listed it. */
export type BotReminderDid = 'set' | 'removed'

/**
 * An automation the bot created (`bot_schedule_add`) or removed (`bot_schedule_remove`), on the message of the turn that
 * did, or one it listed (`bot_schedule_list`). Mousse makes it, never the bot (`show_card` refuses the type); the app
 * draws it as a reminder row with Pause and Cancel, and reads whether it is paused, or gone, from the bot's runs.
 */
export interface BotAutomationCard {
  type: 'automation'
  /** The automation's job in the shared store. */
  jobId: string
  name: string
  /** 'Says “Take your pills” · every weekday · 09:00': its line as one text, cut when long. */
  label: string
  /** The fixed line it says, whole. Absent for one that runs a prompt. */
  say?: string
  /**
   * What each run did, as written, on one the bot removed: nothing else holds it any more. Left out when the message has
   * no room for it.
   */
  does?: string
  /** Its time alone, "every weekday · 09:00". */
  time?: string
  /** Its repeating time, which a row says in the person's own clock, also once the automation is gone. */
  when?: BotScheduleWhen
  did?: BotReminderDid
}

/**
 * A one-off reminder the bot set (`remind`), cancelled (`reminder_cancel`) or listed (`reminder_list`), on the message of
 * that turn. Mousse makes it, never the bot; the app draws it as a reminder row with Cancel, and reads whether it is still waiting from the bot's
 * reminders.
 */
export interface BotReminderCard {
  type: 'reminder'
  /** Its row in `bot_reminders`. */
  reminderId: string
  text: string
  /** When it is said (ISO). */
  dueAt: string
  did?: BotReminderDid
}

/**
 * A background command from Mousse. A start card serves older apps, and a result goes on the reply about the command.
 * Active commands come from `BotSummary.watchers`.
 */
export interface BotWatcherCard {
  type: 'watcher'
  /** Its wake (`bot_reminders.id`), which is also its id in `watch_list` and the summary. */
  watcherId: string
  title: string
  command: string
  started?: true
  result?: { status: string; tail?: string }
}

/** The result stays in the wake. A reply keeps only this reference to it. */
export interface BotWatcherResultRef { type: 'watcher_result'; watcherId: string }

/** What one `settings_set` changed in Mousse's settings, in the words the chat shows. Mousse's own line, with Undo. */
export interface BotSettingsCard {
  type: 'settings'
  changes: Array<{ name: string; from: string; to: string }>
  /** The owner can still take it back (`bots.settings.undo`). */
  undo?: true
  /** They did. */
  undone?: true
  /** The settings that Undo left alone, by name: each was changed again after the bot changed it. */
  left?: string[]
}

/** What Undo goes by, by setting id: what each held before (`from`) and what the bot gave it (`to`). */
export type BotSettingsUndo = Record<string, { from: unknown; to: unknown }>

/** As `bots.db` keeps it: with what Undo goes by, for as long as it can. It stays on this computer. */
export interface BotKeptSettingsCard extends Omit<BotSettingsCard, 'undo'> { kept?: BotSettingsUndo }

/** A settings line as another computer or a window may have it: without what Undo goes by. */
export function withoutSettingsUndo({ type, changes, undone, left }: BotKeptSettingsCard): Omit<BotSettingsCard, 'undo'> {
  return { type, changes, ...(undone ? { undone } : {}), ...(left ? { left } : {}) }
}

/** What an undone line says of its Undo. */
export function settingsUndoneText({ changes, left = [] }: Pick<BotSettingsCard, 'changes' | 'left'>): string {
  if (!left.length) return 'Undone'
  return left.length === changes.length ? 'Not undone: changed since' : `Undone, except what changed since: ${left.join(', ')}`
}

/**
 * A card as the bot made it, or Mousse for it, and `bots.db` keeps it (`bot_messages.cards_json`). An offer
 * (`bot_offer`) is Mousse's, as an automation's and a background command's are.
 */
export type BotCard = BotKeptSettingsCard | BotFactsCard | BotChecklistCard | BotProgressCard | BotGalleryCard | BotHtmlCard | BotAutomationCard | BotReminderCard | BotWatcherCard | BotWatcherResultRef | BotOfferCard | BotSandboxCard

/**
 * A gallery as the app gets it: each picture with its file's name too. `remote`: a picture of a bot of another
 * computer, by its place in that bot's files folder; `path` is then its copy on this computer, empty until read. `web`:
 * a picture on the web, by its address; it has no path.
 */
export interface BotChatGalleryCard extends Omit<BotGalleryCard, 'files'> {
  files: Array<{ path: string; name: string; caption?: string; remote?: string; web?: string }>
}

/** A card on a chat message, as the app draws it. */
export type BotChatCard = BotSettingsCard | BotFactsCard | BotChecklistCard | BotProgressCard | BotChatGalleryCard | BotHtmlCard | BotAutomationCard | BotReminderCard | BotWatcherCard | BotOfferCard | BotSandboxCard

export const BOT_CARD_TYPES = ['facts', 'checklist', 'progress', 'gallery', 'html'] as const
export const BOT_CHECKLIST_STATES: readonly BotChecklistState[] = ['done', 'doing', 'todo', 'skipped']

export const MAX_CARD_TITLE_CHARS = 80
export const MAX_FACT_ROWS = 12
export const MAX_FACT_LABEL_CHARS = 40
export const MAX_FACT_VALUE_CHARS = 300
export const MAX_CHECKLIST_ITEMS = 20
export const MAX_CHECKLIST_TEXT_CHARS = 200
export const MAX_PROGRESS_LABEL_CHARS = 80
export const MAX_PROGRESS_NOTE_CHARS = 200
export const MAX_PROGRESS_TOTAL = 1_000_000
export const MAX_GALLERY_FILES = 8
export const MAX_GALLERY_CAPTION_CHARS = 120
export const MAX_GALLERY_PATH_CHARS = 1024
/** An automation's said line on its card: whole, as a schedule's `say` is at most this long. */
export const MAX_AUTOMATION_SAY_CHARS = 500
/** An automation's instructions in a reminder row's details, from its card (`does`) or the bot's runs: cut when longer. */
export const MAX_AUTOMATION_DOES_CHARS = 4_000
/** A reminder row's text, as kept on its message: whole, as a reminder's own words are at most this long. */
export const MAX_REMINDER_CARD_CHARS = 2_000
/** At most this many bytes of cards on one message, as JSON: with its words, one answer to another device (56 KB) holds it. */
export const MAX_CARDS_JSON_BYTES = 24 * 1024

/** `show_card`'s answer once the card is kept: it shows under the turn's next message. */
export const CARD_SHOWN_TEXT = 'Shown with your next message. Don\'t repeat what it says in your words.'
/** Over `MAX_CARDS_JSON_BYTES` for one message. */
export const CARDS_FULL_TEXT = `Your next message already has as many cards as it can hold (${MAX_CARDS_JSON_BYTES / 1024} KB). Say the rest in words.`

const FIELDS: Record<Exclude<BotCard['type'], 'automation' | 'reminder' | 'watcher' | 'watcher_result' | 'offer' | 'sandbox' | 'settings'>, readonly string[]> = {
  facts: ['type', 'title', 'rows'],
  checklist: ['type', 'title', 'items'],
  progress: ['type', 'label', 'done', 'total', 'note'],
  gallery: ['type', 'title', 'files'],
  html: ['type', 'title', 'html']
}

/** Text that is one line: whitespace runs as one space, trimmed. */
const oneLine = (value: string) => value.replace(/\s+/g, ' ').trim()

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined

/** The keys of `value` that are not in `allowed`, for a refusal that names them. */
function unknownKeys(value: Record<string, unknown>, allowed: readonly string[]): string[] {
  return Object.keys(value).filter((key) => !allowed.includes(key))
}

/** A one-line text field of at most `max` characters, or why not. `optional`: absent or empty is fine. */
function line(value: unknown, name: string, max: number, optional: boolean): string | { problem: string } | undefined {
  if (value === undefined && optional) return undefined
  if (typeof value !== 'string') return { problem: `${name} is text.` }
  const text = oneLine(value)
  if (!text) return optional ? undefined : { problem: `${name} can't be empty.` }
  if (text.length > max) return { problem: `Keep ${name} to ${max} characters.` }
  return text
}

const isProblem = (value: unknown): value is { problem: string } => Boolean(record(value) && typeof (value as { problem?: unknown }).problem === 'string')

/**
 * A card from the bot's arguments, or why not, in words it can act on (`cardProblem`'s work). Strict: one of the five
 * types, only its own fields, each within its limits; text is one line. A gallery's paths are only checked for shape
 * here; the service checks each is a picture inside the bot's files folder.
 */
export function cardOf(value: unknown): BotCard | { problem: string } {
  const given = record(value)
  if (!given) return { problem: 'A card is an object with a type: facts, checklist, progress, gallery or html.' }
  const type = given.type
  if (typeof type !== 'string' || !(BOT_CARD_TYPES as readonly string[]).includes(type)) return { problem: 'A card\'s type is facts, checklist, progress, gallery or html.' }
  const extra = unknownKeys(given, FIELDS[type as keyof typeof FIELDS])
  if (extra.length) return { problem: `A ${type} card has no ${extra.map((key) => `"${key}"`).join(', ')}. It takes ${FIELDS[type as keyof typeof FIELDS].join(', ')}.` }
  const title = type === 'progress' ? undefined : line(given.title, 'the title', MAX_CARD_TITLE_CHARS, true)
  if (isProblem(title)) return title
  const titled = title ? { title } : {}
  if (type === 'facts') {
    if (!Array.isArray(given.rows) || given.rows.length < 1 || given.rows.length > MAX_FACT_ROWS) return { problem: `A facts card has 1 to ${MAX_FACT_ROWS} rows.` }
    const rows: BotFactsCard['rows'] = []
    for (const entry of given.rows) {
      const row = record(entry)
      if (!row || unknownKeys(row, ['label', 'value']).length) return { problem: 'Each row is { label, value }.' }
      const label = line(row.label, 'a row\'s label', MAX_FACT_LABEL_CHARS, false)
      if (isProblem(label)) return label
      const shown = line(typeof row.value === 'number' ? String(row.value) : row.value, 'a row\'s value', MAX_FACT_VALUE_CHARS, false)
      if (isProblem(shown)) return shown
      rows.push({ label: label!, value: shown! })
    }
    return { type, ...titled, rows }
  }
  if (type === 'checklist') {
    if (!Array.isArray(given.items) || given.items.length < 1 || given.items.length > MAX_CHECKLIST_ITEMS) return { problem: `A checklist has 1 to ${MAX_CHECKLIST_ITEMS} items.` }
    const items: BotChecklistCard['items'] = []
    for (const entry of given.items) {
      const item = record(entry)
      if (!item || unknownKeys(item, ['text', 'state']).length) return { problem: 'Each item is { text, state }.' }
      const text = line(item.text, 'an item', MAX_CHECKLIST_TEXT_CHARS, false)
      if (isProblem(text)) return text
      if (typeof item.state !== 'string' || !(BOT_CHECKLIST_STATES as readonly string[]).includes(item.state)) return { problem: 'An item\'s state is done, doing, todo or skipped.' }
      items.push({ text: text!, state: item.state as BotChecklistState })
    }
    return { type, ...titled, items }
  }
  if (type === 'progress') {
    const label = line(given.label, 'the label', MAX_PROGRESS_LABEL_CHARS, false)
    if (isProblem(label)) return label
    const whole = (value: unknown) => typeof value === 'number' && Number.isInteger(value)
    if (!whole(given.total) || (given.total as number) < 1 || (given.total as number) > MAX_PROGRESS_TOTAL) return { problem: `total is a whole number from 1 to ${MAX_PROGRESS_TOTAL}.` }
    if (!whole(given.done) || (given.done as number) < 0 || (given.done as number) > (given.total as number)) return { problem: 'done is a whole number from 0 to total.' }
    const note = line(given.note, 'the note', MAX_PROGRESS_NOTE_CHARS, true)
    if (isProblem(note)) return note
    return { type, label: label!, done: given.done as number, total: given.total as number, ...(note ? { note } : {}) }
  }
  if (type === 'html') {
    if (typeof given.html !== 'string' || !given.html.trim()) return { problem: 'An html card has its html, as text.' }
    const sized = cardSizedByFrame(given.html)
    if (sized.length) return { problem: `The card is as tall as what is in it, so nothing in it can take its height from the window: ${sized.slice(0, 3).join(', ')}. Use pixels, or leave the height out.` }
    const made: BotHtmlCard = { type, ...titled, html: given.html }
    return cardsProblem([made]) ? { problem: `An html card is at most ${MAX_CARDS_JSON_BYTES / 1024} KB.` } : made
  }
  if (!Array.isArray(given.files) || given.files.length < 1 || given.files.length > MAX_GALLERY_FILES) return { problem: `A gallery has 1 to ${MAX_GALLERY_FILES} pictures.` }
  const files: BotGalleryCard['files'] = []
  for (const entry of given.files) {
    const file = record(entry)
    if (!file || unknownKeys(file, ['path', 'caption']).length) return { problem: 'Each picture is { path, caption? }.' }
    if (typeof file.path !== 'string' || !file.path.trim() || file.path.length > MAX_GALLERY_PATH_CHARS) return { problem: 'Each picture\'s path is a file in your files folder, or its https: address on the web.' }
    const web = webImageAddress(file.path)
    if (!web && /^[a-z][a-z0-9+.-]*:\/\//i.test(file.path.trim()) && !/^file:\/\//i.test(file.path.trim())) return { problem: 'A picture on the web needs its https: address.' }
    const caption = line(file.caption, 'a caption', MAX_GALLERY_CAPTION_CHARS, true)
    if (isProblem(caption)) return caption
    files.push({ path: web ?? file.path.trim(), ...(caption ? { caption } : {}) })
  }
  return { type: 'gallery', ...titled, files }
}

const keptDid = ({ did }: Record<string, unknown>): { did?: BotReminderDid } => (did === 'set' || did === 'removed' ? { did } : {})

function keptWhen(value: unknown): { when?: BotScheduleWhen } {
  const given = record(value)
  if (given?.kind === 'interval' && Number.isInteger(given.minutes) && (given.minutes as number) > 0) return { when: { kind: 'interval', minutes: given.minutes as number } }
  if (given?.kind === 'cron' && typeof given.expr === 'string') return { when: { kind: 'cron', expr: oneLine(given.expr).slice(0, 120) } }
  return {}
}

/**
 * A card as `bots.db` kept it: one the bot made (`cardOf`), or one Mousse made (an automation's), each field checked for
 * shape. Undefined for anything else.
 */
export function keptCardOf(value: unknown): BotCard | undefined {
  const given = record(value)
  if (given?.type === 'automation') {
    const { jobId, name, label, say, does, time } = given
    if (typeof jobId !== 'string' || !jobId || typeof name !== 'string' || typeof label !== 'string') return undefined
    return {
      type: 'automation', jobId, name: oneLine(name).slice(0, 120), label: oneLine(label).slice(0, 120),
      ...(typeof say === 'string' ? { say: oneLine(say).slice(0, MAX_AUTOMATION_SAY_CHARS) } : {}),
      ...(typeof does === 'string' && does ? { does: does.slice(0, MAX_AUTOMATION_DOES_CHARS) } : {}),
      ...(typeof time === 'string' ? { time: oneLine(time).slice(0, 120) } : {}), ...keptWhen(given.when), ...keptDid(given)
    }
  }
  if (given?.type === 'reminder') {
    const { reminderId, text, dueAt } = given
    if (typeof reminderId !== 'string' || !reminderId || typeof text !== 'string' || typeof dueAt !== 'string' || !Number.isFinite(Date.parse(dueAt))) return undefined
    return { type: 'reminder', reminderId, text: oneLine(text).slice(0, MAX_REMINDER_CARD_CHARS), dueAt, ...keptDid(given) }
  }
  if (given?.type === 'watcher') {
    const { watcherId, title, command } = given
    if (typeof watcherId !== 'string' || !watcherId || typeof title !== 'string' || typeof command !== 'string') return undefined
    return { type: 'watcher', watcherId, title: oneLine(title).slice(0, 120), command: oneLine(command).slice(0, 300), ...(given.started === true ? { started: true } : {}) }
  }
  if (given?.type === 'watcher_result') return typeof given.watcherId === 'string' && given.watcherId ? { type: 'watcher_result', watcherId: given.watcherId } : undefined
  if (given?.type === 'offer') return keptOfferOf(given)
  if (given?.type === 'settings') {
    const { changes, kept, undone, left } = given
    if (!Array.isArray(changes) || !changes.every((change) => record(change) && [change.name, change.from, change.to].every((word) => typeof word === 'string'))) return undefined
    return { type: 'settings', changes, ...(record(kept) ? { kept: record(kept) as BotSettingsUndo } : {}), ...(undone === true ? { undone } : {}), ...(Array.isArray(left) && left.every((name) => typeof name === 'string') ? { left } : {}) }
  }
  // The command sandbox's card (`botSandboxCard`): Mousse's only, never the bot's (`show_card` refuses the type).
  if (given?.type === 'sandbox') {
    if (!isBotSandboxCard(given)) return undefined
    const { computer, reason, text, repair, provider, entry, detail, launch } = given
    return { type: 'sandbox', computer: oneLine(computer).slice(0, 120), reason, text: oneLine(text).slice(0, 300), repair, ...(typeof provider === 'string' ? { provider: oneLine(provider).slice(0, 60) } : {}), ...(typeof entry === 'string' ? { entry: oneLine(entry).slice(0, 200) } : {}), ...(detail ? { detail: detail.slice(0, MAX_SANDBOX_DETAIL_CHARS) } : {}),
      // The background command the runner keeps for this card (shown in its buttons' tooltips; the bot's computer keeps what runs).
      ...(launch ? { launch: { id: launch.id.slice(0, 200), revision: launch.revision, command: launch.command.slice(0, 2_000) } } : {}) }
  }
  const card = cardOf(value)
  return 'problem' in card ? undefined : card
}

/**
 * An offer as `bots.db` kept it, or as another device's copy of a chat holds it: its id, its words within the limits and
 * the computer it is for; anything else, or a field out of shape, is no offer. `forYou` is kept only as a device was
 * told it; the bot's computer never keeps one.
 */
export function keptOfferOf(given: Record<string, unknown>): BotOfferCard | undefined {
  const { offerId, message, to, computer, node, forYou, run, state, sentTo, stateAt } = given
  if (Object.keys(given).some((key) => !OFFER_KEYS.includes(key))) return undefined
  if (!isOfferId(offerId) || typeof message !== 'string' || offerMessageProblem(message) || typeof computer !== 'string' || !computer.trim()) return undefined
  if (to !== undefined && (typeof to !== 'string' || !to.trim() || to.length > MAX_OFFER_TO_CHARS)) return undefined
  if (node !== undefined && (typeof node !== 'string' || !node)) return undefined
  if (forYou !== undefined && forYou !== true) return undefined
  if (run !== undefined && !isRunToken(run)) return undefined
  if (state !== undefined && state !== 'queued' && state !== 'unsupported' && !isBotOfferOutcome(state)) return undefined
  if (sentTo !== undefined && (state !== 'delivered' || typeof sentTo !== 'string' || !sentTo.trim() || sentTo.length > MAX_OFFER_TO_CHARS)) return undefined
  if (stateAt !== undefined && (typeof stateAt !== 'string' || !Number.isFinite(Date.parse(stateAt)))) return undefined
  return {
    type: 'offer',
    offerId,
    message,
    ...(typeof to === 'string' ? { to: oneLine(to) } : {}),
    computer: oneLine(computer).slice(0, 120),
    ...(typeof node === 'string' ? { node } : {}),
    ...(forYou === true ? { forYou: true as const } : {}),
    ...(typeof run === 'string' ? { run } : {}),
    ...(state !== undefined ? { state: state as BotOfferStored } : {}),
    ...(typeof sentTo === 'string' ? { sentTo: oneLine(sentTo) } : {}),
    ...(typeof stateAt === 'string' ? { stateAt } : {})
  }
}

const OFFER_KEYS = ['type', 'offerId', 'message', 'to', 'computer', 'node', 'forYou', 'run', 'state', 'sentTo', 'stateAt']

/** Why `cards` can't go on one message (too large), or undefined when they can. */
export function cardsProblem(cards: readonly BotCard[]): string | undefined {
  if (new TextEncoder().encode(JSON.stringify(cards)).length > MAX_CARDS_JSON_BYTES) return CARDS_FULL_TEXT
  return undefined
}

/** A file's name from its path, either separator. */
export function cardFileName(path: string): string {
  return path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path
}

/** A gallery picture's name: its file's, or for one on the web the last part of its address, or its site. */
export function galleryPictureName(path: string): string {
  const web = webImageAddress(path)
  if (!web) return cardFileName(path)
  const url = new URL(web)
  return cardFileName(url.pathname) === '/' ? url.hostname : cardFileName(url.pathname)
}

const CHECK_MARKS: Record<BotChecklistState, string> = { done: '[x]', doing: '[~]', todo: '[ ]', skipped: '[-]' }

/** A card its words can be read from: a gallery needs no more than its files' names, as another device has it. */
type WordedCard = BotCard | BotChatCard | { type: 'gallery'; title?: string; files: Array<{ name: string; caption?: string }> }

/**
 * A card as plain text: facts as "Label: value" lines, a checklist as "[x] …" lines, progress as "3 of 5 · label", a
 * gallery as its files' names, HTML as its words. Each under its title when it has one.
 */
export function plainCard(card: WordedCard): string {
  if (card.type === 'automation') return `${card.did === 'removed' ? 'Removed automation' : 'Automation'}: ${card.name} · ${card.label}`
  if (card.type === 'reminder') return `${card.did === 'removed' ? 'Removed reminder' : 'Reminder'}: ${card.text} · ${new Date(card.dueAt).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).replace(',', '')}`
  if (card.type === 'watcher_result') return ''
  if (card.type === 'watcher') return `Background: ${card.title} · ${oneLine(card.command).slice(0, 300)}`
  if (card.type === 'sandbox') return plainSandboxCard(card)
  if (card.type === 'settings') return [...card.changes.map((change) => `${change.name}: ${change.from} → ${change.to}`), ...(card.undone ? [settingsUndoneText(card)] : [])].join('\n')
  if (card.type === 'offer') return plainOffer(card)
  const head = 'title' in card && card.title ? [card.title] : []
  if (card.type === 'facts') return [...head, ...card.rows.map((row) => `${row.label}: ${row.value}`)].join('\n')
  if (card.type === 'checklist') return [...head, ...card.items.map((item) => `${CHECK_MARKS[item.state]} ${item.text}`)].join('\n')
  if (card.type === 'progress') return `${card.done} of ${card.total} · ${card.label}${card.note ? `\n${card.note}` : ''}`
  if (card.type === 'html') return [...head, cardHtmlText(card.html)].filter(Boolean).join('\n') || 'A drawing'
  return [...head, ...card.files.map((file) => `${'name' in file ? file.name : galleryPictureName(file.path)}${file.caption ? ` (${file.caption})` : ''}`)].join('\n')
}

/** A message's cards as plain text, each a paragraph. */
export function plainCards(cards: readonly WordedCard[] | undefined): string {
  return (cards ?? []).map(plainCard).filter(Boolean).join('\n\n')
}
