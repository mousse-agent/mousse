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
// has its own item). Sending the owner something is work ("I'll send you the signed invoice tomorrow"), and so is
// merging two things into one ("I'll merge the two address books"); sending "it" once it is ready is the work under way.
// Nor what it takes as given ("I'll assume you start from home"), nor a reminder, which is set, not done.
const FUTURE = /\b(?:i'll|i will|i'm going to|i am going to|i plan to|i intend to|we'll|we will|let me)\b(?!\s+(?:also\s+|still\s+|just\s+|only\s+)?(?:be here|be around|see|know|leave|let it be|skip|stop|drop it|keep|continue|use|wait|merge (?:it|them|this|that|once|as|when|after|the (?:pr|prs|fix|branch|pull request))\b|remember|say|take (?:that|it)|tell|let you know|ping you|update you|report back|assume|remind you|(?:send|share|post|attach|paste) (?:it|them|this|that)\b[^.;]*\b(?:when|once|as soon as)\b))/
// Not how it is ("I'm doing well"), nor that "it" still goes on: that work has its own item.
const DOING = /(?<!\bwhat(?:ever)?\s)\b(?:i'm|i am)\s+(?!doing (?:well|good|great|fine|okay|ok|alright)\b|still\s+(?:working on|[a-z]+ing) (?:it|them|this|that)\b)(?:already\s+|currently\s+|now\s+|still\s+|also\s+)?(?:building|fixing|adding|implementing|writing|wiring|working on|designing|redesigning|removing|replacing|doing|looking into|investigating|setting up|rolling out|refactoring|migrating|making|preparing|drafting)\b/
// "I'll add that to your log now" is under way too. Not "for now" or "an hour from now", nor a "now" of another clause.
const NOW = new RegExp(String.raw`${FUTURE.source}[^,;]*(?<!\b(?:for|from|until|till) )\bnow\b`)
// Work for later beside what is under way: "I'll log it now and draft the agenda tomorrow" is still open as a whole.
const LATER = /\b(?:tomorrow|tonight|later|next)\b/
// A named piece of work put next in line: "X is next", "it goes in right after Y". Not a date ("The meeting is next
// Tuesday") nor an order of events ("The nightly ships after CI passes").
const NEXT = /\b(?:is|are|comes|come|goes|go)\s+(?:in\s+)?next(?=\s*(?:[.!;:,)]|$|(?:after|in line|up)\b))|\b(?:next up|up next)\b|\bnext on (?:the|my) list\b|\b(?:goes|go|comes|come|lands|land|ships|ship)\s+(?:in\s+(?:right\s+)?|right\s+)after\b/
// Work left over that the bot owns: "fixing that properly needs a design first", "I still need to fix the table". Work
// left over that nobody took on ("The API migration is not done yet", "I checked it and it's not done yet") is a status.
const LEFTOVER = /\b(?:needs?|requires?)\s+(?:a\s+|an\s+|its own\s+|more\s+)?(?:design|redesign|fix|follow-?up|investigation|rework|separate (?:pr|pull request|fix|pass|task))\b.*\b(?:first|before)\b|\bstill needs?\s+(?:a\s+|to\s+(?:be\s+)?)?(?:fix|fixed|design|work|done|built)\b|\bleft to (?:do|fix|build|finish)\b|\bnot (?:fixed|done|built|shipped|wired) yet\b/
const OWNED = /\b(?:i'll|i'm|i still|i've still|i have|i've got|i need|we still|we have|we need|we'll|we're|my|our)\b|\b(?:fixing|making|adding|building|getting|solving|doing|finishing) (?:that|this|it|those|them)\b/
// Directions through a screen, not work: "The rollback button is next in the walkthrough", "click Save next".
const STEPS = /\b(?:walkthrough|click|tap|press|scroll|step \d+|on the (?:screen|page))\b/
// Asking, offering, or a promise that hangs on something that may not happen: "Want me to add it next?", "If you want,
// I'll look into it", "If one is already fixed, I'll tell you which", "Send me any message and I'll pick them back up".
const OFFER = /\b(?:want me to|should i|shall i|would you like|do you want|if you (?:want|like|'d like|prefer)|i can|i could|i might|i may)\b|^(?:if|unless|until|send me|tell me)\b/
// A line of the list ("i7 · done · …", "i12 is building") is the list, not a new promise; "Once i12 is merged, I'll…" is one.
const ITEM_LINE = /^\W*i\d+\b|\bi\d+\s*·/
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

/** The reply's own words: no code blocks, no quoted lines, no links. */
function ownWords(text: string): string {
  return normal(text)
    .replace(/```[\s\S]*?```/g, '\n')
    .replace(/`([^`\n]*)`/g, '$1')
    .split('\n').filter((line) => !/^\s*>/.test(line)).join('\n')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' ')
}

// Someone else's words, blanked where cues are read: anything in double quotes ("The spec says "First open Settings.
// I'll add it next.""), and single quotes after said or wrote ("The owner wrote, 'I'll fix login tomorrow'").
const blank = (match: string) => match[0] + ' '.repeat(Math.max(0, match.length - 2)) + match[match.length - 1]
function masked(line: string): string {
  return line
    // A quote opens after a space or a mark, never after a digit: 27" is a size.
    .replace(/(?<![\w])"[^"]*"/g, blank)
    .replace(/(\b(?:said|says|wrote|writes|asked|asks)\b[,:]?\s*)('(?:(?!'(?:[\s.,!?;:]|$)).)*')/gi, (_all, lead: string, quote: string) => lead + blank(quote))
}

interface Sentence {
  /** As written: what an item says. */
  text: string
  /** Lower case, with someone else's words blanked: what cues are read from. */
  cue: string
}

/** Sentences, paragraph by paragraph (a list item or a line is a paragraph of its own), split where quotes cannot. */
function paragraphs(text: string): Sentence[][] {
  return ownWords(text).split(/\n+/).map((line) => line.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '').trim()).filter(Boolean).map((line) => {
    const cue = masked(line)
    const sentences: Sentence[] = []
    let from = 0
    for (const boundary of cue.matchAll(/(?<=[.!?…])\s+(?=["(\[]?[A-Z0-9])/g)) {
      sentences.push({ text: line.slice(from, boundary.index).trim(), cue: cue.slice(from, boundary.index).trim().toLowerCase() })
      from = boundary.index! + boundary[0].length
    }
    sentences.push({ text: line.slice(from).trim(), cue: cue.slice(from).trim().toLowerCase() })
    return sentences.filter((sentence) => sentence.text)
  })
}

const stopped = (word: string, stem: string) => STOP.has(word) || STOP.has(stem) || STOP.has(stem + 'e')

/** The words that name the work, in order, roughly stemmed, so "adding rollbacks" and "add the rollback" meet. */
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

// Where one promise holds a second piece of work: "and" or "then" before a new action, said with the bot as its subject
// ("…, and I'll add the rollback") or with a verb of work ("I'll fix the login screen and email Sam"). Never before what
// the first one acts on ("your PC and laptop", "the image and machine-list fixes"), nor before only telling or showing
// ("…, and I'll tell you once it's merged", "and show you those"): that is no piece of work an item must name.
const PARTS = /,?\s+(?:and then|and|then|plus)\s+(?=(?:i'll|i will|we'll|we will|i'm|i am)\s+(?:also\s+|then\s+|still\s+)?(?!(?:tell|show|let|report|get back|keep|ping|update you|ask|see|merge (?:it|them)|run the tests)\b)[a-z]{3,}\b|(?:also\s+|then\s+|still\s+)?(?:add|fix|build|remove|make|write|wire|ship|design|redesign|replace|change|move|set up|look into|update|finish|start|email|send|call|book|buy|order|draft|review|deploy|release|publish|clean up|delete|rename|refactor|migrate|investigate|measure|compare|plan|schedule)\b)|;\s+/i

/** The pieces of work one promise names: each needs an item of its own words, or the promise is listed. */
export function promiseParts(promise: string): string[] {
  // "…, and I'll tell you once it's merged" only tells of the work: its words name nothing an item must hold.
  const work = promise.replace(/,?\s+(?:and|then|and then)\s+(?:i'll|i will|we'll|we will)\s+(?:also\s+|then\s+)?(?:tell|show|let you know|report back|get back|keep you|ping|update you)\b[^.;]*/gi, '')
  const parts = work.split(PARTS).filter((part) => workWords(part).size)
  return parts.length ? parts : [promise]
}

/**
 * Whether an item's words already name a promise: at least half of the words that name each piece of the promised work
 * are in it, and all of them for a short one ("The rollback button is next" is named by "Add the rollback button", not
 * by "Add an export button" or by a rollback with no button). A long promise needs more than a word or two in common, so a shared
 * "Codex" does not make two pieces of work one; and "fix the login screen and add CSV export" is not named by an item
 * about the login screen alone. `loose`: an item the reply's own turn saved, worded by the bot for the same work, names
 * it when it holds the first word of the work, or a third of the words of a longer one.
 */
export function namesPromise(itemText: string, promise: string, loose = false): boolean {
  return promiseParts(promise).every((part) => namesWork(itemText, part, loose))
}

function namesWork(itemText: string, promise: string, loose: boolean): boolean {
  const wanted = [...workWords(promise)]
  if (!wanted.length) return true
  const have = workWords(itemText)
  const shared = wanted.filter((word) => have.has(word)).length
  // A promise of one or two words is named only by an item that holds them all: "billing address" is not "billing history".
  if (wanted.length <= 2) return shared === wanted.length
  if (loose) return have.has(wanted[0]!) || (wanted.length > 3 && shared >= Math.ceil(wanted.length / 3))
  return shared >= Math.ceil(wanted.length / 2)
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
 * words, directions through a screen and lines of the list are skipped.
 */
export function replyPromises(text: string, maxChars = 200): ReplyPromise[] {
  const found: Array<{ sentences: string[]; started: boolean }> = []
  for (const sentences of paragraphs(text)) {
    let last: { sentences: string[]; started: boolean; at: number } | undefined
    sentences.forEach(({ text: sentence, cue }, at) => {
      if (sentence.endsWith('?') || OFFER.test(cue) || ITEM_LINE.test(cue)) return
      const future = FUTURE.test(cue)
      const doing = DOING.test(cue) || NOW.test(cue)
      const started = doing && !LATER.test(cue)
      if (!doing && !future && (STEPS.test(cue) || !(NEXT.test(cue) || (LEFTOVER.test(cue) && OWNED.test(cue))))) return
      if (last && ANAPHORA.test(cue)) {
        // The sentences between them say what "it" is: the promise holds them all.
        last.sentences.push(...sentences.slice(last.at + 1, at + 1).map((between) => between.text))
        last.started ||= started
        last.at = at
        return
      }
      if (!workWords(sentence).size) {
        // "I'll do it next." names its work in the sentence before it, when there is one.
        const before = at > 0 ? sentences[at - 1]!.text : undefined
        if (!before || !workWords(before).size) return
        last = { sentences: [before, sentence], started, at }
      } else last = { sentences: [sentence], started, at }
      found.push(last)
    })
  }
  return found.slice(0, MAX_PROMISES_PER_REPLY).map((promise) => ({ text: clip(promise.sentences.join(' '), maxChars), started: promise.started }))
}
