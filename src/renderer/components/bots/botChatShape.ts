import { compareLaunched, launchedActive, launchedRecent, launchedGoing, type BotAskCard, type BotChatMessage, type BotChip, type BotLaunchedThread, type BotSummary, type BotWorkItem } from '../../../shared/bots/personal/chat'
import { guardTextCharacters } from '../../../shared/bots/personal/modelSlots'
import { botGroupTime } from './messageGroups'
import { askNoticeText } from '../../../shared/bots/personal/askText'
import type { BotChatCard, BotSettingsCard, BotWatcherCard } from '../../../shared/bots/personal/cards'
import { botMessageFrom, type BotMessageFrom } from '../../../shared/bots/personal/botMessages'
import { WAKE_LINE_PREFIX } from '../../../shared/bots/personal/wakes'
import type { BotTagDelivery } from '../../../shared/bots/personal/botOutbox'
import type { TaggableBot } from '../../lib/composerBotChips'
import { presenceWaitsForInternet, type BotPresence } from '../../../shared/bots/personal/presence'
import { showChatOnly } from '../../../shared/chatOnly'
import { replyPreviewText } from '../../../shared/threadPreview'
import type { BotLiveRow } from '../../stores/botLiveReplies'

/**
 * How a bot's chat reads as a messenger: what the renderer infers from the chat's rows alone (`bot_messages`), with
 * nothing new from the engine. Browser-safe and pure.
 */

/** A chip of work the chat handed off: "started <title>" (or "will start", when it waits its turn). */
export function isWorkStart(chip: BotChip): boolean {
  return chip.icon === 'think' && (chip.text === 'started' || chip.text === 'will start') && Boolean(chip.highlight)
}

/** A chip of a note the chat passed to running work (`work_note`): "passed on your note", or "noted" as later services word it. */
export function isNotePassed(chip: BotChip): boolean {
  return chip.icon === 'think' && (chip.text === 'passed on your note' || chip.text === 'noted')
}

/** A chip of a memory the reply saved ("remembered …"), which shows as a "Saved to memory" tag under its bubble. */
export function savedMemory(chip: BotChip): boolean {
  return chip.icon === 'memory' && chip.text.startsWith('remembered')
}

/** The title of handed-off work, without the model a chip may add ("Vacuum comparison · Opus 5.5"). */
function workTitle(chip: BotChip): string {
  return chip.highlight!.split(' · ')[0]!
}

/**
 * What a bot's message did with work, which the chat also shows outside its steps: the work it started (a 👍 on the
 * owner's message; the work's live bubble, then its report, say the rest), whether it noted something for work ("Noted"
 * under the owner's message), and `only`: the message has no words and nothing else on it but its steps (a memory it
 * saved counts as something), so it shows no bubble: a bubble of steps alone reads as an empty reply. A reply with any
 * words always stays a message: a reaction never carries it. `details`: those chips' own hover text (the model of work
 * on a model of its own, the job a note is for), kept on the mark. Null for a message that did neither.
 */
export function workSignalsOf(message: BotChatMessage): { titles: string[]; queued: boolean; noted: boolean; only: boolean; details: string[] } | null {
  if (message.author !== 'bot') return null
  const starts = message.chips.filter(isWorkStart)
  const noted = message.chips.some(isNotePassed)
  if (!starts.length && !noted) return null
  // A memory it saved keeps the message: its "Saved to memory" tag hangs off it.
  const only = message.kind === 'text' && !message.text.trim() && !message.ask && !message.error && !message.question &&
    !message.attachments?.length && !message.cards?.length && !message.applets?.length && !message.chips.some(savedMemory)
  const details = message.chips.filter((chip) => isWorkStart(chip) || isNotePassed(chip)).flatMap((chip) => (chip.title ? [chip.title] : []))
  return { titles: starts.map(workTitle), queued: starts.length > 0 && starts.every((chip) => chip.text === 'will start'), noted, only, details }
}

/**
 * One row of the transcript: a message, or a quiet centred line between messages. `sending`: the owner's message is on its
 * way. `live`: words of a running turn not posted yet, by the key they are drawn under (`withLive`). `of`: the message a
 * line stands in for (an answer the owner tapped), so a reply to it, or a quote of it, finds it there.
 */
export type BotChatRow =
  | { kind: 'message'; message: BotChatMessage; sending?: true; live?: string }
  | { kind: 'system'; id: string; at: string; text: string; title?: string; of?: string; note?: 'info' | 'error'; expiredReviews?: BotChatMessage[]; actionHistory?: BotChatMessage[]; secretShare?: string; settings?: BotSettingsCard }

/** A row of this window only: a `/` command's line. */
export interface BotWindowLine { id: string; at: string; text: string; error?: true; expiredReviews?: BotChatMessage[]; actionHistory?: BotChatMessage[] }

/**
 * `rows` with this window's own lines (`notes`, oldest first: the owner's `/` commands) among them by time: each
 * before the first row that came after it, the newest at the end.
 */
export function withNotes(rows: readonly BotChatRow[], notes: readonly BotWindowLine[]): BotChatRow[] {
  if (!notes.length) return rows as BotChatRow[]
  const merged: BotChatRow[] = []
  let next = 0
  const at = (row: BotChatRow) => Date.parse(row.kind === 'message' ? row.message.at : row.at)
  for (const row of rows) {
    while (next < notes.length && Date.parse(notes[next]!.at) < at(row)) merged.push(noteRow(notes[next++]!))
    merged.push(row)
  }
  while (next < notes.length) merged.push(noteRow(notes[next++]!))
  return merged
}

const noteRow = (note: BotWindowLine): BotChatRow => ({ kind: 'system', id: note.id, at: note.at, text: note.text, note: note.error ? 'error' : 'info' })

/**
 * `rows` with the words of running turns that are not posted yet, each where its message will stand (`BotStore.placeAbove`):
 * above the first message its owner sent after its words began, else at the end. `quoteOf`: what it answers, as its
 * message will quote it.
 */
export function withLive(rows: BotChatRow[], live: readonly BotLiveRow[], quoteOf: (id: string) => BotChatMessage['replyTo']): BotChatRow[] {
  if (!live.length) return rows
  const merged = [...rows]
  for (const { key, activationId, answers, since, seenAt } of live) {
    const replyTo = answers === undefined ? undefined : quoteOf(answers)
    const row: BotChatRow = {
      kind: 'message', live: key,
      message: { id: `live:${key}`, seq: -1, at: new Date(Number.isNaN(since) ? seenAt : since).toISOString(), author: 'bot', kind: 'text', text: '', chips: [], activationId, ...(replyTo ? { replyTo } : {}) }
    }
    const next = merged.findIndex((other) => (other.kind === 'system' ? other.of !== undefined && Date.parse(other.at) > since
      : other.message.author === 'owner' && Date.parse(other.message.at) > (other.sending ? seenAt : since)))
    merged.splice(next < 0 ? merged.length : next, 0, row)
  }
  return merged
}

/** Who sent a message in a run: another of the owner's bots (`botId`, as `botMessageFrom` has it), or an agent thread (`threadId`). */
export interface BotExchangeSender { name: string; botId?: string; computer?: string; threadId?: string }

/**
 * A run of messages the owner's other bots or agent threads sent this bot, one after another (`botMessageFrom`,
 * `fromThread`), which the chat folds behind one quiet line ("Coxy sent 2 messages") so they don't crowd out the
 * owner's own conversation. `id`: its first message's id, which stays as the run grows; `start` and `end`: its rows
 * (`end` exclusive); `senders`: each sender once, in the order they first wrote.
 */
export interface BotExchange { id: string; start: number; end: number; senders: BotExchangeSender[] }

/** The sender of a row another bot or an agent thread sent this bot, else undefined. */
function exchangeSender(row: BotChatRow): BotExchangeSender | undefined {
  if (row.kind !== 'message') return undefined
  const { message } = row
  const from: BotMessageFrom | undefined = message.author === 'bot' ? botMessageFrom(message) : undefined
  if (from) return { name: from.name, ...(from.botId ? { botId: from.botId } : {}), ...(from.computer ? { computer: from.computer } : {}) }
  // Only a message an agent thread sent the bot (`thread_send` to it): the report of the bot's own work is its reply to
  // the owner, and a question from work waits on them, so neither folds.
  const thread = threadMessageRow(message) ? message.fromThread : undefined
  return thread ? { name: thread.title?.trim() || 'A thread', threadId: thread.threadId } : undefined
}

/**
 * The agent thread a bubble names above its words: the thread that sent the bot a message, or that asks the owner a
 * question. The report of the bot's own work names none: the bot did that work, so it reads as the bot's reply.
 */
export function threadSenderOf(message: BotChatMessage): BotChatMessage['fromThread'] | NonNullable<BotChatMessage['question']>['thread'] {
  return message.kind === 'run_report' ? undefined : message.fromThread ?? message.question?.thread
}

/** A row an agent thread's message to the bot left (`BotEngine.threadMessage`): `bm_wake_threadmsg_<thread>_<turn>`. */
const threadMessageRow = (message: BotChatMessage) => message.kind === 'text' && message.id.startsWith(`${WAKE_LINE_PREFIX}threadmsg_`)

/**
 * The runs of other bots' messages among `rows`. Any other row ends a run (the bot's reply, the owner's message, a
 * quiet line), and so does a new day (`days[i]`: the day line above row i, when it has one), so a day line never hides
 * inside a fold.
 */
export function botExchanges(rows: readonly BotChatRow[], days: ReadonlyArray<{ day?: string } | undefined>): BotExchange[] {
  const runs: BotExchange[] = []
  let run: BotExchange | undefined
  rows.forEach((row, index) => {
    const from = exchangeSender(row)
    if (!from) { run = undefined; return }
    if (run && !days[index]?.day) {
      run.end = index + 1
      if (!run.senders.some((sender) => sameSender(sender, from))) run.senders.push(from)
      return
    }
    run = { id: (row as Extract<BotChatRow, { kind: 'message' }>).message.id, start: index, end: index + 1, senders: [from] }
    runs.push(run)
  })
  return runs
}

/** The most a quiet line says before it opens into its message. */
const QUIET_LINE_CHARS = 240

/**
 * The quiet line a message shows as (docs/plans/bot-asks-one-thing.md): what the bot said of its own accord (`aside`), in
 * words alone. One short paragraph is the line; more than that shows its opening line (`line`), which opens into the
 * message. Undefined for every other message: an answer to the owner, one that asks or carries something (a card, a
 * file, a picture), what a schedule or a reminder they set brought, an error, and another bot's or thread's message.
 */
export function quietLine(row: BotChatRow): { line?: string } | undefined {
  if (row.kind !== 'message' || !row.message.aside || row.message.author !== 'bot' || row.message.kind === 'error' || exchangeSender(row)) return undefined
  const { message } = row
  if (message.scheduled || message.systemLine || message.error || message.ask || message.action || message.browserAsk || message.question || message.reminder ||
    message.cards?.length || message.applets?.length || message.attachments?.length) return undefined
  const words = showChatOnly(message.text).trim()
  if (!words || /!\[[^\]]*\]\(/.test(words)) return undefined
  return words.length <= QUIET_LINE_CHARS && !words.includes('\n') ? {} : { line: openingLine(message) }
}

/** A message's opening line, in plain words. */
export function openingLine(message: Pick<BotChatMessage, 'text' | 'plainFrom'>): string {
  const words = showChatOnly(message.plainFrom !== undefined ? message.text.slice(0, message.plainFrom) : message.text).replace(/```[\s\S]*?(```|$)/g, '\n')
  return words.split('\n').map((line) => replyPreviewText(line, QUIET_LINE_CHARS)).find(Boolean) ?? 'An update'
}

/** One thread by its id; one bot by its id when both rows keep it, else by the name (and computer, for offered rows) each holds. */
const sameSender = (a: BotExchangeSender, b: BotExchangeSender) => (a.threadId || b.threadId
  ? a.threadId === b.threadId
  : a.botId && b.botId ? a.botId === b.botId : a.name === b.name && a.computer === b.computer)

/** The quiet line an answer the owner tapped leaves in place of their bubble: "You answered “Flat B”". */
export function tappedAnswerLine(label: string): string {
  return `You answered “${label}”`
}

/**
 * What a bot's handling left on an owner's message: a 👍 for work it started, "Noted" for a note; `title`: the note's
 * hover text (the job a note is for). The 👍's hover text only says who reacted; the reply's words never move here.
 */
export interface OwnerMarks { reaction?: string; passedOn?: boolean; title?: string }

/**
 * The quiet mark under the owner's message that tagged a bot of another computer (`bots.reach.list`'s `sent`), only when
 * it was not delivered: refused there, or not picked up within 24 hours. Waiting and delivered show nothing beyond the
 * message and its chip, and no line in the chat says it.
 */
export function tagDeliveryMark(delivery: Pick<BotTagDelivery, 'state' | 'name' | 'computer' | 'reason'>): { text: string; title: string } | undefined {
  const where = delivery.computer ?? 'its computer'
  // A tag this computer carried on knows why it went nowhere: said in full, since nothing else in the chat says it.
  if (delivery.state === 'refused' && delivery.reason) return { text: `Not delivered. ${delivery.reason}`, title: delivery.reason }
  if (delivery.state === 'refused') return { text: 'Not delivered', title: `${delivery.name} on ${where} didn't take it.` }
  if (delivery.state === 'expired') return { text: 'Not delivered', title: `${where} didn't pick it up within 24 hours.` }
  return undefined
}

/**
 * A bot's message that says nothing but its ask ("Plusy wants to run commands.", `askNoticeText`): a second ask of a
 * turn, or a run's. A message with more, or one renamed since, shows as written.
 */
export function askOnlyNotice(message: BotChatMessage, botName: string): boolean {
  return message.author === 'bot' && !!message.ask && message.text === askNoticeText(botName, message.ask.title) &&
    !message.error && !message.question && !message.attachments?.length && !message.cards?.length && !message.applets?.length
}

/** The quiet line an answered ask leaves: "You let alpha use the browser". */
export function askAnsweredLine(botName: string, ask: Pick<BotAskCard, 'title' | 'status'> & Partial<Pick<BotAskCard, 'note'>>): string | undefined {
  if (ask.status === 'allowed') return ask.title.startsWith('let ‘') ? `You let ${botName}’s automation ${ask.title.slice(4)}` : `You let ${botName} ${ask.title}`
  if (ask.status === 'not_now') return `You said not now to ${botName}: ${ask.title}`
  if (ask.status === 'withdrawn') return ask.title.startsWith('let ‘') && ask.note?.includes('Nothing was allowed.') ? ask.note : `${botName} no longer needs to ${ask.title}`
  return undefined
}

/** Older services sent start cards without a marker. Keep their history when no result or live command replaces it. */
export function watcherInSteps(card: BotChatCard, hidden?: ReadonlySet<string>): card is BotWatcherCard {
  return card.type === 'watcher' && (Boolean(card.result) || (!card.started && !hidden?.has(card.watcherId)))
}

/**
 * The transcript's rows: each message (a reply that only started work, with no words, left out: the work's live bubble
 * and then its report stand for it), each answered ask followed by its line, and each answer the owner tapped to a
 * question as a quiet line where their bubble would be (its hover text the question). `marks` holds what replies left on
 * the owner's messages: the 👍 of started work and "Noted" of a note, on the message the reply answers, else the owner's
 * last message before it. A mark's hover text is the chips' own hover text (the model of the work, the job a note is
 * for), so nothing a chip said is lost; a reply's words always show in its own bubble.
 */
export function chatRows(messages: readonly BotChatMessage[], botName: string, answerTip?: (message: BotChatMessage) => string | undefined, hiddenWatchers?: ReadonlySet<string>): { rows: BotChatRow[]; marks: Map<string, OwnerMarks> } {
  const rows: BotChatRow[] = []
  const marks = new Map<string, OwnerMarks>()
  let lastOwner: string | undefined
  let expired: { schedule: string; count: number; row: Extract<BotChatRow, { kind: 'system' }> } | undefined
  const latestAction = new Map<string, BotChatMessage>()
  for (const message of messages) if (message.action) {
    const first = latestAction.get(message.action.actionId)
    latestAction.set(message.action.actionId, { ...message, action: { ...message.action, askedAt: message.action.askedAt ?? first?.action?.askedAt ?? first?.at ?? message.at } })
  }
  const foldedActions = new Set(messages.filter(message => message.expiredActionSchedule && message.action).map(message => message.action!.actionId))
  const earlierLine = (message: BotChatMessage): Extract<BotChatRow, { kind: 'system' }> => ({
    kind: 'system', id: message.id, at: message.at, of: message.id,
    text: `${guardTextCharacters(message.action!.title).replace(/\s+/g, ' ')} · Asked ${botGroupTime(message.at)}`
  })
  for (const message of messages) {
    if (message.expiredActionSchedule) {
      if (expired?.schedule === message.expiredActionSchedule) expired.count++
      else {
        const line: Extract<BotChatRow, { kind: 'system' }> = { kind: 'system', id: message.id, at: message.at, text: 'Expired · not sent', of: message.id }
        expired = { schedule: message.expiredActionSchedule, count: 1, row: line }
        rows.push(line)
      }
      if (message.action) {
        const newest = latestAction.get(message.action.actionId) ?? message
        ;(expired.row.expiredReviews ??= []).push({ ...newest, action: { ...message.action, askedAt: message.action.askedAt ?? message.at } })
      }
      const reviews = expired.row.expiredReviews
      const names = reviews?.map(review => guardTextCharacters(review.action!.title).replace(/\s+/g, ' '))
      const name = names?.length === expired.count && names.every(title => title === names[0]) ? `: ${names[0]}` : ''
      expired.row.text = `${expired.count === 1 ? 'Expired' : `${expired.count} expired`} · not sent${name}`
      continue
    }
    expired = undefined
    if (message.action && latestAction.get(message.action.actionId)?.id !== message.id) {
      rows.push(earlierLine(message))
      continue
    }
    if (message.author === 'owner') lastOwner = message.id
    // A tapped answer is the bot's own label, so it reads as a quiet line, as an answered ask does.
    if (message.author === 'owner' && message.answers?.tapped) {
      const question = message.replyTo && !message.replyTo.gone ? message.replyTo.text : ''
      rows.push({ kind: 'system', id: `${message.id}:answered`, at: message.at, text: tappedAnswerLine(message.text), of: message.id, ...(question ? { title: question } : {}) })
      continue
    }
    if (message.systemLine) {
      // The same quiet line twice in a row ("Older messages summarised" from two folds with nothing between) shows once.
      const previous = rows.at(-1)
      if (previous?.kind === 'system' && previous.text === message.text && previous.title === message.systemTitle && message.systemTitle) continue
      const settings = message.cards?.find((card) => card.type === 'settings')
      rows.push({ kind: 'system', id: message.id, at: message.at, text: message.text, of: message.id, ...(settings ? { settings } : {}), ...(message.systemTitle ? { title: message.systemTitle } : {}), ...(message.secretShare ? { secretShare: message.secretShare.shareId } : {}) })
      continue
    }
    // A launch with nothing else to show lives above the composer. Old completed cards still have a Steps fold.
    if (message.author === 'bot' && message.kind === 'text' && message.cards?.length &&
      message.cards.every((card) => card.type === 'watcher' && !watcherInSteps(card, hiddenWatchers)) &&
      !message.text.slice(0, message.plainFrom).trim() && !message.chips.length && !message.ask && !message.question &&
      !message.error && !message.action && !message.actionSentAt && !message.reaction && !message.attachments?.length &&
      !message.applets?.length && !message.pictures?.length) continue
    const signals = workSignalsOf(message)
    if (signals) {
      const target = message.replyTo?.author === 'owner' ? message.replyTo.id : lastOwner
      const tip = signals.details.join('\n')
      if (target) {
        const mark = { ...marks.get(target) }
        if (signals.titles.length) mark.reaction = '👍'
        if (signals.noted) mark.passedOn = true
        if (tip) mark.title = tip
        marks.set(target, mark)
      }
      if (signals.only) continue
    }
    // A message that is only an ask shows the ask alone, as on a reply; once answered, only the line the answer leaves.
    if (askOnlyNotice(message, botName)) {
      if (message.ask!.status === 'open') {
        rows.push({ kind: 'message', message: { ...message, text: '' } })
        continue
      }
      const answered = askAnsweredLine(botName, message.ask!)
      if (answered) {
        const tip = answerTip?.(message)
        rows.push({ kind: 'system', id: `${message.id}:answered`, at: message.at, text: answered, of: message.id, ...(tip ? { title: tip } : {}) })
        continue
      }
    }
    rows.push({ kind: 'message', message: message.action ? latestAction.get(message.action.actionId)! : message })
    const answered = message.ask ? askAnsweredLine(botName, message.ask) : undefined
    if (answered) {
      const tip = answerTip?.(message)
      rows.push({ kind: 'system', id: `${message.id}:answered`, at: message.at, text: answered, ...(tip ? { title: tip } : {}) })
    }
  }
  return { rows, marks }
}

/**
 * One step as a line of plain words: "Searched the web · vacuum prices", "Started thread: Fix the login page". Mousse
 * writes these from the calls it allowed (shared/bots/personal/chips.ts), never from model text.
 */
export function stepText(chip: BotChip): string {
  const text = chip.text.charAt(0).toUpperCase() + chip.text.slice(1)
  return chip.highlight ? `${text}${chip.thread ? ': ' : ' · '}${chip.highlight}` : text
}

/**
 * The line beside a bot's typing dots: only the bot's own words (`status`, its latest line before a slow step). Mousse
 * adds none of its own ("Reading your message", "Writing a reply", the live step): without the bot's words, the dots
 * show alone (`idle`, an empty line).
 */
export function botDoingLine(now: { status?: string }): { text: string; own?: true; idle?: true } {
  return now.status ? { text: now.status, own: true } : { text: '', idle: true }
}

/**
 * A bot's work in the order its list shows it: what runs now first (waiting for the internet included), then what waits
 * (held, on a time or an event, or on the owner's answer), then what waits its turn; each in the order it started. Work
 * held for hours never goes ahead of work that runs.
 */
export function orderedWork(work: readonly BotWorkItem[]): BotWorkItem[] {
  const rank = (item: BotWorkItem) => (item.status === 'queued' ? 2 : item.status === 'paused' ? 1 : 0)
  return [...work].sort((a, b) => rank(a) - rank(b) || a.startedAt.localeCompare(b.startedAt))
}

/** "+2 more": the other things a bot runs beside the one its presence names. */
export function moreText(more: number): string {
  return `+${more} more`
}

/**
 * The threads a bot started that keep it busy now (working, queued, held, waiting on subagents or on the owner's
 * answer), in list order. The one source for "Managing 2 threads" under its name and the threads its hover card lists.
 */
export function botActiveThreads(bot: Pick<BotSummary, 'threads'>): BotLaunchedThread[] {
  return (bot.threads ?? []).filter(launchedActive).sort(compareLaunched)
}

/** How a bot's line in the sidebar reads: `working` in purple, `needs` (it waits on its owner) in amber, `idle` in grey. */
export type BotRowTone = 'working' | 'needs' | 'idle'

/**
 * How a bot's presence reads as a line in the sidebar's Bots list and its hover card: its line ("Asked: Which flat?",
 * "Working on System check +1 more", "Typing…", "Paused", "Waiting for internet"), coloured by `tone`, and "Idle" when
 * it is free with nothing to say. `resting` (only then): its face sleeps.
 */
export function presenceRow(presence: BotPresence): { tone: BotRowTone; text: string; resting: boolean } {
  const { state, line, more } = presence
  if (state === 'needs_you' || state === 'stuck') return { tone: 'needs', text: line || 'Needs you', resting: false }
  if (state === 'typing') return { tone: 'working', text: line || 'Typing…', resting: false }
  if (state === 'working') return { tone: 'working', text: more ? `${line} ${moreText(more)}` : line, resting: false }
  if (line) return { tone: 'idle', text: line, resting: false }
  return { tone: 'idle', text: 'Idle', resting: true }
}

/**
 * What the header says under a bot's name, from its presence: what it does now, with how many more things run ("Typing…",
 * "Working on Price check +1", "Managing Flat hunt", "Starting soon · Train times", "Waiting on Build logs"), or what it
 * waits on you for ("Asked: Which flat?"), in its sidebar row's tone (`typing` in green). A line about you has no "+N": it
 * names none of what runs (the list the line opens has it). "free", quiet, while nothing of it runs. Nothing while it is
 * paused (the line above the composer says so, with Resume) or waiting for the internet (the chat's live bubble says
 * so): the header never says either twice.
 */
export function presenceHeader(presence: BotPresence): { tone: BotRowTone | 'typing'; text: string } | undefined {
  const { state, line, more } = presence
  if (state === 'free' && !line) return { tone: 'idle', text: 'free' }
  if (!line || state === 'paused' || presenceWaitsForInternet(presence)) return undefined
  if (state === 'needs_you' || state === 'stuck') return { tone: 'needs', text: line }
  const text = more ? `${line} +${more}` : line
  if (state === 'typing') return { tone: 'typing', text }
  return { tone: state === 'working' ? 'working' : 'idle', text }
}

/** How a thread the bot started looks in its list: the tint of its row (`working` blue, `waiting` amber, `done` green, `failed` red), and its label. */
export type LaunchedTone = 'working' | 'waiting' | 'idle' | 'done' | 'failed'

/**
 * The tone and the words for where a thread the bot started stands: "working", "waiting on subagents", "waiting on you"
 * (a question, or on hold until the owner continues it), "done", "stopped".
 */
export function launchedLook(status: BotLaunchedThread['status']): { tone: LaunchedTone; label: string } {
  if (status === 'needs_input' || status === 'on_hold') return { tone: 'waiting', label: 'waiting on you' }
  if (status === 'queued') return { tone: 'working', label: 'queued' }
  if (status === 'paused') return { tone: 'working', label: 'held' }
  if (status === 'subagents') return { tone: 'working', label: 'waiting on subagents' }
  if (status === 'idle') return { tone: 'idle', label: 'idle' }
  if (status === 'done') return { tone: 'done', label: 'done' }
  if (status === 'failed') return { tone: 'failed', label: 'failed' }
  if (status === 'stopped') return { tone: 'failed', label: 'stopped' }
  return { tone: 'working', label: 'working' }
}

/**
 * The threads the bot started, split for its list: those that keep it busy (`active`: working first, then waiting on
 * your answer), counted by "Managing 2 threads" under its name; those on hold until you continue them (`held`), listed
 * apart since they no longer keep it busy; and the rest under "Recent" (idle, then ended, the most recently updated
 * first), in the summary's order (`compareLaunched`). "Recent" keeps only those updated in the six hours before `now`
 * (`launchedRecent`): one drops off by itself while the list is open, still counted by "See all".
 */
export function launchedGroups(threads: readonly BotLaunchedThread[], now: number): { active: BotLaunchedThread[]; held: BotLaunchedThread[]; ended: BotLaunchedThread[] } {
  const ordered = [...threads].sort(compareLaunched)
  return {
    active: ordered.filter(launchedActive),
    held: ordered.filter((thread) => launchedGoing(thread) && !launchedActive(thread)),
    ended: ordered.filter((thread) => !launchedGoing(thread) && launchedRecent(thread, now))
  }
}

/** What the sticker on the header's face shows. */
export type BotStickerKind = 'typing' | 'browser' | 'web' | 'search' | 'command' | 'file' | 'schedule' | 'memory' | 'working' | 'paused'

/**
 * The sticker for what the bot does now: a pen while it types, its lead job's live activity (its chip) while it works,
 * a pause when paused; none when it is free, waits on the owner or waits for the internet. Work whose activity is
 * unknown (no chip yet, a job without a bubble, or a kind with no picture of its own) shows "working".
 */
export function stickerOf(presence: BotPresence, chip: BotChip | undefined): BotStickerKind | undefined {
  if (presence.state === 'typing') return 'typing'
  if (presence.state === 'paused') return 'paused'
  if (presence.state !== 'working') return undefined
  if (!chip || presence.lead?.kind !== 'work' || presence.lead.waiting) return 'working'
  if (/browser/.test(chip.text)) return 'browser'
  if (/command/.test(chip.text)) return 'command'
  if (chip.icon === 'search') return 'search'
  if (chip.icon === 'web') return 'web'
  if (chip.icon === 'read' || chip.icon === 'edit') return 'file'
  if (chip.icon === 'schedule') return 'schedule'
  if (chip.icon === 'memory') return 'memory'
  return 'working'
}

/**
 * What the `@` list of the chat of bot `botId`, which lives on computer `node`, offers besides the bots of that computer:
 * the bots this computer lists on a third computer. That computer can't list them: the owner's tag waits there for this
 * computer, which passes it on (`BotCarrier`), so each row says so. Their ids are already `<node>:<botId>`, so the chip
 * names exactly one bot there. One whose computer is offline is offered too, marked: the tag waits until it is back.
 * This computer's own bots are not offered: their plain ids would name no bot there.
 */
export function carriedTaggable(bots: readonly BotSummary[], botId: string, node: string): TaggableBot[] {
  return bots
    .filter((other): other is BotSummary & { lives: NonNullable<BotSummary['lives']> } => other.id !== botId && Boolean(other.lives) && other.lives!.node !== node)
    .map((other): TaggableBot => ({
      id: other.id, name: other.name, look: other.look, across: true, computer: other.lives.name, via: 'passed on by this computer',
      ...(other.description ? { description: other.description } : {}),
      ...(other.lives.offline ? { offline: true as const } : {})
    }))
}

/** One voice chat's questions of the bot's own accord: those that waited `before` it, and the last one `said` in it. */
export interface AskedAloud { before: ReadonlySet<string>; said?: string }

/**
 * Which of the messages that wait on the owner a voice chat says next: nobody reads a list while they talk. One at a
 * time, the next once the last one said is answered (one still waiting never came into the chat: it is tried again);
 * what waited before the voice chat stays on the list.
 */
export function nextAloud({ before, said }: AskedAloud, open: readonly BotChatMessage[]): string | undefined {
  if (open.some((message) => message.id === said && !message.waiting)) return undefined
  return open.find((message) => message.waiting && !before.has(message.id))?.id
}
