/**
 * What a bot's own chat reply says it will still do (docs/bot-memory.md, "Open items"): "I'll add the rollback right
 * after", "The rollback button is next", "I'm building it", "fixing that needs a design first". Read from the posted
 * words with fixed rules, never a model, so it costs nothing on a reply that promises nothing. A reply's promises that no
 * open item names become items Mousse adds for the bot to reword or drop (`trackReplyPromises`). Browser-safe.
 */

/** One thing a reply says the bot will still do: its words, one line, as an item's text. */
export interface ReplyPromise {
  text: string
  /** The bot says it is already doing it ("I'm building it"), so its item starts at `building`. */
  started: boolean
}

/** At most this many items from one reply: a reply that promises more is better tidied by the bot than listed whole. */
export const MAX_PROMISES_PER_REPLY = 3

// A sentence that says the bot will do something later, or is doing it now.
// Not a piece of work: staying, waiting, carrying on as before, remembering, or only telling ("I'll keep merging as
// things pass", "I'll tell you once it's merged", "I'll merge it once it passes", "Let me know": the work they speak of
// has its own item). Sending the owner something is work: "I'll send you the signed invoice tomorrow".
const FUTURE = /\b(?:i'll|i will|i'm going to|i am going to|i plan to|i intend to|we'll|we will|let me)\b(?!\s+(?:also\s+|still\s+|just\s+|only\s+)?(?:be here|be around|see|know|leave|let it be|skip|stop|drop it|keep|continue|use|wait|merge|remember|say|take (?:that|it)|tell|let you know|ping you|update you|report back))/
const DOING = /(?<!\bwhat(?:ever)?\s)\b(?:i'm|i am)\s+(?:already\s+|currently\s+|now\s+|still\s+|also\s+)?(?:building|fixing|adding|implementing|writing|wiring|working on|designing|redesigning|removing|replacing|doing|looking into|investigating|setting up|rolling out|refactoring|migrating|making|preparing|drafting)\b/
// A named piece of work put next in line: "X is next", "it goes in right after Y". Not a date ("The meeting is next
// Tuesday") nor an order of events ("The nightly ships after CI passes").
const NEXT = /\b(?:is|are|comes|come|goes|go)\s+(?:in\s+)?next(?=\s*(?:[.!;:,)]|$|(?:after|in line|up)\b))|\b(?:next up|up next)\b|\bnext on (?:the|my) list\b|\b(?:goes|go|comes|come|lands|land|ships|ship)\s+(?:in\s+(?:right\s+)?|right\s+)after\b/
// Work left over that the bot owns: "fixing that properly needs a design first", "I still need to fix the table". Work
// left over that nobody took on ("The API migration is not done yet") is a status, not a promise.
const LEFTOVER = /\b(?:needs?|requires?)\s+(?:a\s+|an\s+|its own\s+|more\s+)?(?:design|redesign|fix|follow-?up|investigation|rework|separate (?:pr|pull request|fix|pass|task))\b.*\b(?:first|before)\b|\bstill needs?\s+(?:a\s+|to\s+(?:be\s+)?)?(?:fix|fixed|design|work|done|built)\b|\bleft to (?:do|fix|build|finish)\b|\bnot (?:fixed|done|built|shipped|wired) yet\b/
const OWNED = /\b(?:i|i'm|i'll|i've|i'd|we|we're|we'll|my|our)\b|\b(?:fixing|making|adding|building|getting|solving|doing|finishing) (?:that|this|it|those|them)\b/
// Directions through a screen, not work: "The rollback button is next in the walkthrough", "click Save next".
const STEPS = /\b(?:walkthrough|click|tap|press|scroll|menu|tab|step \d+|on the (?:screen|page))\b/
// Asking, offering, or a promise that hangs on something that may not happen: "Want me to add it next?", "If you want,
// I'll look into it", "If one is already fixed, I'll tell you which", "Send me any message and I'll pick them back up".
const OFFER = /\b(?:want me to|should i|shall i|would you like|do you want|if you (?:want|like|'d like|prefer)|i can|i could|i might|i may)\b|^(?:if|unless|until|send me|tell me)\b/
// Someone else's words: "The owner wrote, 'I'll fix login tomorrow'".
const ATTRIBUTED = /\b(?:said|says|wrote|writes|asked|asks)\b[,:]?\s*['"].*$/
// A sentence about a listed item ("i7 · done · …", "i12 is building") is the list, not a new promise.
const ITEM_REF = /\bi\d+\b/
// A sentence that points back to the work the one before it named: "It goes in right after the gate removal."
const ANAPHORA = /^(?:it|that|this|they|those|these)\b/

// Words that say nothing about which work it is: they never decide whether an item names a promise. Action words are
// among them: "fix login" and "fix logout" are two pieces of work.
const STOP = new Set(('a an the and or but so of to in on at by for from with into onto as is are was were be been being am it its it\'s that this these those ' +
  'there there\'s they them their i i\'ll i\'m i\'ve me my we we\'ll our you your he she his her will would shall should can could may might must ' +
  'do does did done doing go goes going gone get gets got make made have has had not no yes also still already now then than next after before first ' +
  'right just only even more most some any each every all both one two three thing things way part bit lot today tomorrow later soon again ' +
  'up down out off over about if when while because since what which who how why where here let lets let\'s plan intend need needs needed ' +
  'needing work working properly really very much many good idea agreed sure okay ok fine well though too ' +
  'fix add build remove make write wire ship change move update finish start test check look set implement').split(' '))

const normal = (text: string) => text.replace(/[’‘]/g, "'").replace(/[“”]/g, '"')

/** The reply's own words: no code blocks, no quoted lines, no links (quoted words within a sentence go when cues are read). */
function ownWords(text: string): string {
  return normal(text)
    .replace(/```[\s\S]*?```/g, '\n')
    .replace(/`([^`\n]*)`/g, '$1')
    .split('\n').filter((line) => !/^\s*>/.test(line)).join('\n')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' ')
}

/** Sentences, paragraph by paragraph (a list item or a line is a paragraph of its own). */
function paragraphs(text: string): string[][] {
  return ownWords(text).split(/\n+/).map((line) => line.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '').trim()).filter(Boolean)
    .map((line) => line.split(/(?<=[.!?…])\s+(?=["(\[]?[A-Z0-9])/).map((sentence) => sentence.trim()).filter(Boolean))
}

const stopped = (word: string, stem: string) => STOP.has(word) || STOP.has(stem) || STOP.has(stem + 'e')

/** The words that name the work, roughly stemmed, so "adding rollbacks" and "add the rollback" meet. */
export function workWords(text: string): Set<string> {
  const words = new Set<string>()
  for (const raw of normal(text).toLowerCase().match(/[a-z0-9][a-z0-9'-]*/g) ?? []) {
    const word = raw.replace(/'s$/, '')
    if (word.length < 3 || STOP.has(word) || /^\d+$/.test(word)) continue
    for (const part of word.split('-')) {
      const stem = part.replace(/(?:ing|ed|es|s)$/, '') || part
      if (part.length < 3 || stopped(part, stem)) continue
      words.add(stem)
    }
  }
  return words
}

// The parts of one promise that are separate pieces of work: "I'll fix the login screen and add CSV export".
const PARTS = /,?\s+(?:and then|and|then|plus)\s+(?=(?:(?:i'll|i will|we'll|we will|i'm|i am)\s+)?(?:also\s+|then\s+|still\s+)?(?:add|fix|build|remove|make|write|wire|ship|design|redesign|replace|change|move|set up|look into|check|update|finish|start|test)\b)|;\s+/i

/**
 * Whether an item's words already name a promise: at least half of the words that name each piece of the promised work
 * are in it, and for a short one its first ("The rollback button is next" is named by "Add a rollback to the last version
 * that worked", not by "Add an export button"). A long promise needs more than a word or two in common, so a shared
 * "Codex" does not make two pieces of work one; and "fix the login screen and add CSV export" is not named by an item
 * about the login screen alone. `loose`: an item the reply's own turn saved, worded by the bot for the same work, names
 * it with one word in common.
 */
export function namesPromise(itemText: string, promise: string, loose = false): boolean {
  const parts = promise.split(PARTS).filter((part) => workWords(part).size)
  return parts.length > 1 ? parts.every((part) => namesWork(itemText, part, loose)) : namesWork(itemText, promise, loose)
}

function namesWork(itemText: string, promise: string, loose: boolean): boolean {
  const wanted = [...workWords(promise)]
  if (!wanted.length) return true
  const have = workWords(itemText)
  const shared = wanted.filter((word) => have.has(word)).length
  if (loose) return shared > 0
  return shared >= Math.ceil(wanted.length / 2) && (wanted.length > 2 || have.has(wanted[0]!))
}

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim()

function clip(text: string, max: number): string {
  const line = oneLine(text)
  if (line.length <= max) return line
  const cut = line.slice(0, max - 1)
  const space = cut.lastIndexOf(' ')
  return `${(space > max / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:]+$/, '')}…`
}

/**
 * The promises in a bot's reply, in order: each sentence that says the bot will do something, is doing it, puts named
 * work next in line, or owns work left over. A sentence that only points back ("It goes in right after…") joins the
 * promise before it; one that names no work ("I'm on it.") is no promise of its own. Questions, offers, someone else's
 * words, directions through a screen and lines about a listed item are skipped.
 */
export function replyPromises(text: string, maxChars = 200): ReplyPromise[] {
  const found: Array<{ sentences: string[]; started: boolean }> = []
  for (const sentences of paragraphs(text)) {
    let last: { sentences: string[]; started: boolean; at: number } | undefined
    sentences.forEach((sentence, at) => {
      // Quoted words are someone else's ("The spec says "I'll add it next""): their cues are not the bot's.
      const lower = sentence.toLowerCase().replace(ATTRIBUTED, '').replace(/"[^"]*"/g, '""')
      if (sentence.endsWith('?') || OFFER.test(lower) || ITEM_REF.test(lower)) return
      const started = DOING.test(lower)
      if (!started && !FUTURE.test(lower) && (STEPS.test(lower) || !(NEXT.test(lower) || (LEFTOVER.test(lower) && OWNED.test(lower))))) return
      if (last && ANAPHORA.test(lower)) {
        // The sentences between them say what "it" is: the promise holds them all.
        last.sentences.push(...sentences.slice(last.at + 1, at + 1))
        last.started ||= started
        last.at = at
        return
      }
      if (!workWords(sentence).size) {
        // "I'll do it next." names its work in the sentence before it, when there is one.
        const before = at > 0 ? sentences[at - 1]! : undefined
        if (!before || !workWords(before).size) return
        last = { sentences: [before, sentence], started, at }
      } else last = { sentences: [sentence], started, at }
      found.push(last)
    })
  }
  return found.slice(0, MAX_PROMISES_PER_REPLY).map((promise) => ({ text: clip(promise.sentences.join(' '), maxChars), started: promise.started }))
}
