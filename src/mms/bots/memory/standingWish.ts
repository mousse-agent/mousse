import { MAX_BOT_MEMORY_TEXT_CHARS, type BotMemoryEntry } from '../../../shared/bots/personal/memory'
import type { BotJournalRow, BotMemoryStore } from './BotMemoryStore'
import { isMousseContext } from '../../../shared/mousseContext'

/**
 * The missed-wish fallback: when the owner tells the bot in the chat how it should behave from now
 * on ("from now on don't use em dashes") and the turn ends without any `memory_save`, the message
 * is saved as an owner entry, verbatim, so it outlives the chat window. It stays in About → Memory
 * like any other entry, removable there.
 *
 * The match is deliberately narrow; a message the bot should have kept but this misses costs one
 * repeat, a one-off saved by mistake shapes every later turn. A message is a standing wish when it
 * - is short (one or two sentences, at most 240 characters), not a question, not a Mousse notice;
 * - names no single occasion ("this email", "right now", "tomorrow", "for now");
 * - and either says it lasts ("from now on", "going forward", "in future", "every time",
 *   "whenever", or opens with "always"/"never", or "you always/never…") and is addressed to the bot
 *   or is a directive, or opens with a directive ("don't", "do not", "stop", "quit", "no more",
 *   "please don't") and names how the bot writes or behaves (em dashes, emoji, tone, replies…).
 *
 * A wish that reverses a saved one replaces it, as a new version, only when the journal shows that the
 * owner stated that same rule earlier (`reversalOf`).
 */

const MAX_WISH_CHARS = 240

/** Cumulative fallback refusals; chat packs acknowledge only the count they carried. */
export const WISH_OVER_CAP_KEY = 'wish_over_cap'

const LASTING = /\b(from now on|going forward|in (the )?future|from today on|every time|whenever)\b|^(please\s+)?(always|never)\b|\byou\s+(should\s+|must\s+)?(always|never)\b/
const DIRECTIVE = /^(please\s+)?(don'?t|do not|stop|quit|no more|never|always)\b/
const ADDRESSED = /\b(you|your)\b/
const STYLE = new RegExp(String.raw`\b(` + [
  'em[ -]?dash(es)?', 'dash(es)?', 'emojis?', 'exclamation( marks?)?', 'tone', 'formal(ly)?', 'casual(ly)?', 'style', 'format(ting)?',
  'bullets?( points?)?', 'markdown', 'headings?', 'caps', 'capitals?', 'lowercase', 'uppercase', 'jargon', 'slang', 'swear(ing)?',
  'repl(y|ies|ying)', 'respond(ing)?', 'responses?', 'answers?', 'words?', 'sentences?', 'paragraphs?',
  'long', 'short', 'brief', 'concise', 'verbose', 'wordy', 'length', 'summar(y|ies|ize|ise)', 'apologi[sz](e|ing)', 'sorry',
  'call me', 'address me', 'sign[ -]?off', 'greetings?', 'english', 'language', 'ask me', 'check with me', 'ping me', 'interrupt'
].join('|') + String.raw`)\b`)
/** A single occasion: the message is about this once, not about how the bot behaves. */
const ONE_OFF = /\b(this|that) (one|once|email|message|reply|answer|response|draft|time|thread|file|run|task|page|doc(ument)?)\b|\b(just once|right now|for now|just now|today|tonight|tomorrow|yesterday|this (morning|afternoon|evening|week)|next week|yet|until|never mind|nevermind)\b/

/** Lower case, straight quotes, single spaces. */
const plain = (text: string): string => text.trim().toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, ' ')

/** Whether an owner message is a lasting instruction about the bot's behaviour or style. */
export function isStandingWish(message: string): boolean {
  const text = message.trim()
  if (text.length < 8 || text.length > MAX_WISH_CHARS || isMousseContext(text)) return false
  if (text.includes('?') || text.split(/\n\s*\n/).length > 1) return false
  if ((text.match(/[.!](\s|$)/g) ?? []).length > 2) return false
  const lower = plain(text)
  if (ONE_OFF.test(lower)) return false
  const directive = DIRECTIVE.test(lower)
  if (LASTING.test(lower)) return directive || ADDRESSED.test(lower) || STYLE.test(lower)
  return directive && STYLE.test(lower)
}

/** Words that frame a wish rather than say it ("The owner wants…", "From now on, please never…"). */
const FRAMING = new Set(("the a an owner owner's wants want wanted asked asks i i'd i'm me my mine you you're your yours to in on of for at by "
  + 'use using used please always never no not don\'t dont do does stop quit more from now going forward future be is are it its and or with any ever so too').split(' '))
const NEGATION = /\b(never|no|not|don'?t|do not|stop|quit|no more)\b/

/** The words that carry a text's meaning, for comparing entries. */
function contentWords(text: string): Set<string> {
  const words = plain(text).replace(/[^\p{L}\p{N}' ]+/gu, ' ').split(/\s+/)
  return new Set(words.filter((word) => word && !FRAMING.has(word)))
}

/**
 * Whether `text` says what an existing entry says: the same polarity (both "never…" or both
 * "always…", so a reversal is kept) and the same content words, one set inside the other, or at
 * least 80% of them shared. "From now on, no em dashes" duplicates "The owner wants no em dashes".
 */
export function nearDuplicate(text: string, existing: readonly string[]): boolean {
  const mine = contentWords(text)
  if (!mine.size) return true
  const negative = NEGATION.test(plain(text))
  return existing.some((entry) => {
    if (NEGATION.test(plain(entry)) !== negative) return false
    const theirs = contentWords(entry)
    if (!theirs.size) return false
    const shared = [...mine].filter((word) => theirs.has(word)).length
    if (shared === Math.min(mine.size, theirs.size) && shared >= 2) return true
    return shared / new Set([...mine, ...theirs]).size >= 0.8
  })
}

const FRAME = '(?:from now on|going forward|in (?:the )?future|please)'
const LEADING = new RegExp(`^(?:${FRAME},? )+`)
const TRAILING = new RegExp(`(?:,? (?:${FRAME}|again|any ?more))+$`)
const FORBIDS = /^(?:(never|don't|do not|not)|(stop|quit)|(no more|no)) (.+)$/
/** Words that name something only the chat around them says: such a wish has no target of its own. */
const POINTING = /\b(this|that|these|those|it|them|here|there)\b/

/** How the bot words a wish it saves: "The owner wants me to use X", or "wants X" for "use X". */
const TOLD = /^(?:the )?owner (?:wants|wanted|asks|asked) (?:me|you) to /
const WANTS = /^(?:the )?owner (?:wants|wanted|asks for|asked for) (no )?(?!(?:to|me|you) )/

/** A wish without what frames it: "From now on you can use X again." is "use x". */
function unframed(text: string): string {
  return plain(text).replace(/[.!]+$/, '').replace(TOLD, '').replace(WANTS, (_all, no?: string) => no ?? 'use ')
    .replace(LEADING, '').replace(TRAILING, '').replace(/^you (should |must |can )?/, '')
}

interface Rule {
  /** Every word of the rule, in order. */
  words: string
  forbids: boolean
  /** The verb is in its -ing form ("stop using X"). */
  ing: boolean
}

/**
 * The rule a one-clause wish states, and whether it forbids it: "don't use X", "stop using X" and "no
 * more X" forbid what "always use X" asks for. Undefined for anything less plain.
 */
function ruleOf(text: string): Rule | undefined {
  const wish = unframed(text)
  const forbid = FORBIDS.exec(wish)
  const rest = forbid ? forbid[4]! : wish.replace(/^always /, '')
  const words = forbid?.[3] ? `use ${rest}` : rest
  if (!words || /[,.!?;:]/.test(words) || NEGATION.test(words) || POINTING.test(words)) return undefined
  return { words, forbids: Boolean(forbid), ing: Boolean(forbid?.[2]) && /^\S+ing\b/.test(words) }
}

/** A verb's -ing form: "use" is "using", "scrap" is "scrapping", "scrape" is "scraping". */
function ingForm(verb: string): string {
  if (/[aeiouy].*[^aeoy]e$/.test(verb)) return `${verb.slice(0, -1)}ing`
  return /^[^aeiou]*[aeiou][^aeiouwxy]$/.test(verb) ? `${verb}${verb.at(-1)}ing` : `${verb}ing`
}

/** Whether two wishes state one rule, in either polarity: the same words in the same order, targets included. */
function sameRule(a: Rule, b: Rule): boolean {
  if (a.ing === b.ing) return a.words === b.words
  const [plainVerb, ing] = a.ing ? [b, a] : [a, b]
  return plainVerb.words.replace(/^\S+/, ingForm) === ing.words
}

/** Whether two texts share their content words in any order: reason to doubt, never proof that they state one rule. */
function sameWords(a: string, b: string): boolean {
  const mine = contentWords(unframed(a))
  const theirs = contentWords(unframed(b))
  return mine.size > 0 && mine.size === theirs.size && [...mine].every((word) => theirs.has(word))
}

/** An owner's own chat message that stands alone: one that answers or carries something else is about that. */
function ownStatement(row: BotJournalRow): boolean {
  return row.kind === 'owner_msg' && row.who === 'owner' && !row.external && !row.redactedAt
    && !row.json?.replyTo && !row.json?.questionId && !row.json?.attachments
}

/**
 * Whether the journal shows that the owner stated `entry`'s rule, and before `row`: they wrote this
 * version themselves in Settings, or a message of the turn it was saved in states that exact rule. The
 * entry's text alone proves nothing: a bot can save what another bot said.
 */
function ownerStated(store: BotMemoryStore, entry: BotMemoryEntry, rule: Rule, row: BotJournalRow): boolean {
  const version = store.versions(row.botId, entry.id).at(-1)
  if (version?.version !== entry.version || (version.validFrom && version.validFrom > row.at)) return false
  if (version.writtenIn === 'owner_ui') return version.learnedAt < row.at
  const source = version.sourceSeq === null ? undefined : store.journalRow(row.botId, version.sourceSeq)
  if (!source) return false
  // The source is the turn's latest owner message; the wish may be an earlier one of the same turn.
  const turn = source.activationId ? store.activationSince(row.botId, source.activationId, 0).owner : [source]
  return turn.some((said) => {
    if (said.seq >= row.seq || !ownStatement(said) || !isStandingWish(said.text)) return false
    const stated = ruleOf(said.text)
    return stated !== undefined && stated.forbids === rule.forbids && sameRule(stated, rule)
  })
}

/**
 * What an owner's wish does to the entries that state its rule the other way round. `replaces` names the
 * exact version it reverses, and `merges` the other versions of that rule; the owner stated each of them.
 * `disputed`: who stated the saved one, when, or about what is not certain, so it stays and the wish
 * holds for this chat only. Undefined: it reverses nothing. An entry with an end date ends by itself,
 * and is not a default.
 */
function reversalOf(store: BotMemoryStore, row: BotJournalRow): { replaces: string; merges: string[] } | 'disputed' | undefined {
  const wanted = ruleOf(row.text)
  const entries = store.active(row.botId).filter((entry) => entry.kind === 'owner' && !entry.until)
  const same = entries.flatMap((entry) => {
    const rule = ruleOf(entry.text ?? '')
    if (!wanted || !rule || !sameRule(rule, wanted)) return []
    return [{ ref: entry.ref, opposite: rule.forbids !== wanted.forbids, stated: ownerStated(store, entry, rule, row) }]
  })
  const reversed = same.find((entry) => entry.opposite)
  if (!reversed) {
    const forbids = (text: string) => NEGATION.test(plain(text))
    const doubtful = entries.some((entry) => forbids(entry.text ?? '') !== forbids(row.text) && sameWords(entry.text ?? '', row.text))
    return doubtful ? 'disputed' : undefined
  }
  if (!ownStatement(row) || same.some((entry) => entry.opposite && !entry.stated)) return 'disputed'
  return { replaces: reversed.ref, merges: same.filter((entry) => entry.stated && entry !== reversed).map((entry) => entry.ref) }
}

/**
 * After a chat dispatch that settled: the owner's standing wishes since the last check that the
 * activation never saved are saved as owner entries. Checked messages are not looked at again.
 * Returns the saved texts.
 */
export function saveMissedWishes(store: BotMemoryStore, botId: string, activationId: string): string[] {
  const cursorKey = 'wish_check_seq'
  const after = store.getState<number>(botId, cursorKey) ?? 0
  const { owner, saved } = store.activationSince(botId, activationId, typeof after === 'number' ? after : 0)
  const kept: string[] = []
  if (!saved) {
    for (const row of owner) {
      const text = row.text.trim()
      if (text.length > MAX_BOT_MEMORY_TEXT_CHARS || !isStandingWish(text)) continue
      const reversal = reversalOf(store, row)
      if (reversal === 'disputed') continue
      const current = store.active(botId).filter((entry) => entry.kind !== 'run_note').map((entry) => entry.text ?? '')
      if (!reversal && nearDuplicate(text, current)) continue
      // A stale version here is an edit made meanwhile: it is newer than the message, so it stays.
      const result = store.save(botId, { lane: 'chat', kind: 'owner', text, activationId, ...reversal })
      if (!('error' in result)) kept.push(text)
      else if (result.error === 'over_cap') store.write(() => {
        store.setState(botId, WISH_OVER_CAP_KEY, (store.getState<number>(botId, WISH_OVER_CAP_KEY) ?? 0) + 1)
      })
    }
  }
  // Past every row so far, the saves above too: the next check starts with the next message.
  store.write(() => store.setState(botId, cursorKey, store.lastSeq(botId)))
  return kept
}
