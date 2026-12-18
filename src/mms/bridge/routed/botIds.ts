import { isQualifiedId, parseQualifiedId, qualifyId } from '../../../shared/threadRef'
import { qualifyThreadLinks } from '../../../shared/bridge/routedIds'
import { botMessageFrom } from '../../../shared/bots/personal/botMessages'
import { BOT_EVENT_REFS, BOT_KEY_RULE, type BotEventType, type EventRefs } from '../../../shared/bridge/refDeclarations'

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

/** Keys that hold a thread of the bot's computer (a thread its bot started, its chat's thread). */
const THREAD_KEYS: ReadonlySet<string> = new Set(BOT_KEY_RULE.threads)
/** Keys that hold the bot's id. */
const BOT_KEYS: ReadonlySet<string> = new Set(BOT_KEY_RULE.bots)
/** Objects whose `id` is a bot's: a summary (`bot`, `summary`) in a result or a stream record. */
const BOT_OBJECTS: ReadonlySet<string> = new Set(BOT_KEY_RULE.objects)
/** Free text is never read for ids. */
const TEXT_KEYS: ReadonlySet<string> = new Set(BOT_KEY_RULE.plain)
/** A thread beside this key runs on a further computer, named by it (`BotLaunchedThread.computerKey`). */
const POINTER = BOT_KEY_RULE.pointer
/** The field of a message the bot wrote whose thread links are named with its computer. */
const WORDS = BOT_KEY_RULE.text
const MAX_DEPTH = 8

/** How this computer names the computers a bot's computer names. */
export interface BotIdsHere {
  /** This computer's node (`identity.self()`). */
  self?: string
  /**
   * The computer a helper identity (`BotLaunchedThread.computerKey`) is, as this one names it: `self` for this one, the
   * node of one of its pairings, else undefined.
   */
  computerOf?(key: string): string | 'self' | undefined
}

/**
 * A bot call's result, or a record of its chat, as this computer names what it holds: the bot and the threads of its
 * computer under qualified ids (`<node>:<id>`), so a window keys the bot by the same ref it called it by and opens its
 * threads on that computer. A thread the bot started on a further computer comes named by the bot's computer's own id
 * for that computer: with that computer's helper identity (`computerKey`, the new networking, whose node ids are each
 * computer's own) it is named by this computer's id for it, by its plain id when it is this computer, and otherwise
 * keeps the id it came with, marked `unreached` (nothing guessed: the window shows it and never calls it); without one (the first networking, whose node ids are the same
 * everywhere) it keeps its node, and one of this computer (`self`) is named by its plain id. The key itself stays
 * here. Every other id (a message, an ask, a reply) is the bot's own and stays as it is: it is only ever sent back to
 * the same bot.
 */
export function qualifyBotResult(node: string, value: unknown, here: BotIdsHere = {}): unknown {
  return qualify({ node, ...here }, value, '', 0)
}

type Context = BotIdsHere & { node: string }

function qualify(at: Context, value: unknown, key: string, depth: number): unknown {
  if (depth > MAX_DEPTH) return value
  if (typeof value === 'string') {
    if (!value || !(BOT_KEYS.has(key) || THREAD_KEYS.has(key))) return value
    const qualified = parseQualifiedId(value)
    if (!qualified) return qualifyId(at.node, value)
    return THREAD_KEYS.has(key) && at.self && qualified.node === at.self ? qualified.id : value
  }
  if (Array.isArray(value)) return value.map((item) => qualify(at, item, key, depth + 1))
  if (!isRecord(value)) return value
  const out: Record<string, unknown> = {}
  const written = botWords(at, value)
  for (const [name, inner] of Object.entries(value)) {
    if (written && (name === WORDS || name === 'plainFrom' || name === 'rowsFrom')) out[name] = written[name as 'text' | 'plainFrom' | 'rowsFrom']
    else if (TEXT_KEYS.has(name)) out[name] = inner
    else if (name === POINTER && typeof inner === 'string') continue
    else if (name === 'threadId' && typeof value[POINTER] === 'string') {
      const named = furtherThread(at, inner, value[POINTER])
      out[name] = named ?? inner
      if (named === undefined) out.unreached = true
    }
    else if (name === 'id' && BOT_OBJECTS.has(key) && typeof inner === 'string' && inner && !isQualifiedId(inner)) out[name] = qualifyId(at.node, inner)
    else out[name] = qualify(at, inner, name, depth + 1)
  }
  return out
}

/**
 * The words of a chat message the bot wrote, its plain thread links named with the bot's computer, so they open there;
 * `plainFrom` (where its cards' or answers' plain text starts) moves with them. Undefined for any other value: the
 * owner's own messages keep their links (a link the person here wrote names a thread of this computer), and so does a
 * message a thread of another computer sent the bot (its links name threads there), or another bot's message it received.
 */
function botWords(at: Context, value: Record<string, unknown>): { text: string; plainFrom?: number; rowsFrom?: number } | undefined {
  if (typeof value.seq !== 'number' || value.author !== 'bot' || typeof value.text !== 'string') return undefined
  const from = value.fromThread
  if (isRecord(from) && typeof from.threadId === 'string' && isQualifiedId(from.threadId)) return undefined
  // Another bot's message, quoted in this bot's chat: that bot may run on another computer, whose threads its links name.
  if (typeof value.id === 'string' && botMessageFrom({ id: value.id, text: value.text })) return undefined
  const { text, plainFrom, rowsFrom } = value
  if (typeof plainFrom !== 'number') return { text: qualifyThreadLinks(text, at.node) }
  // Reminder rows' plain lines (`rowsFrom` to `plainFrom`) move with the words before them, as `plainFrom` does.
  const own = typeof rowsFrom === 'number' && rowsFrom <= plainFrom ? qualifyThreadLinks(text.slice(0, rowsFrom), at.node) : undefined
  const said = own !== undefined ? own + qualifyThreadLinks(text.slice(rowsFrom as number, plainFrom), at.node) : qualifyThreadLinks(text.slice(0, plainFrom), at.node)
  return { text: said + qualifyThreadLinks(text.slice(plainFrom), at.node), plainFrom: said.length, ...(own !== undefined ? { rowsFrom: own.length } : {}) }
}

/**
 * A thread on a further computer, named by the bot's computer's id for it, as this computer names it; undefined when
 * this computer can't tell which of its computers that is.
 */
function furtherThread(at: Context, threadId: unknown, computerKey: string): unknown {
  const qualified = parseQualifiedId(threadId)
  if (!qualified) return qualify(at, threadId, 'threadId', 0)
  const here = at.computerOf?.(computerKey)
  if (here === 'self') return qualified.id
  return here ? qualifyId(here, qualified.id) : undefined
}

/**
 * `value` with what is at `path` (dot-separated keys) replaced by `make(found)`: unchanged when the path's parent is not
 * there, or (unless `always`) when the last key is not.
 */
function setAt(value: Record<string, unknown>, path: readonly string[], make: (found: unknown) => unknown, always = false): Record<string, unknown> {
  const [head, ...rest] = path
  if (!rest.length) return always || head in value ? { ...value, [head]: make(value[head]) } : value
  const inner = value[head]
  return isRecord(inner) ? { ...value, [head]: setAt(inner, rest, make, always) } : value
}

/** The bot of a chat this computer's windows show: its computer (`node`) and its id there (`botId`), and how it is named here. */
export interface BotEventSubject {
  node: string
  qualified: string
  here?: BotIdsHere
}

/**
 * An event of a bot's chat as this computer's windows hear it, read by its declaration (`BOT_EVENT_REFS`): every path
 * that names the bot holds its id as this computer names it (its own `botId` and `bot.id` even where `data` has none), the bot's words name its computer's threads, and what is at `at` is read by the bot rule (`qualifyBotResult`).
 */
export function qualifyBotEvent(type: BotEventType, data: Record<string, unknown>, bot: BotEventSubject): Record<string, unknown> {
  const refs = BOT_EVENT_REFS[type] as EventRefs
  if (refs === 'none') return data
  let out = data
  // The event's own bot (`botId`, and `bot.id` once there is a row) is always named; any other bot path only where it is.
  for (const path of refs.bots ?? []) out = setAt(out, path.split('.'), () => bot.qualified, path === 'botId' || path === 'bot.id')
  for (const path of refs.text ?? [])
    out = setAt(out, path.split('.'), (text) => (typeof text === 'string' ? qualifyThreadLinks(text, bot.node) : text))
  if (refs.keys === 'bot') {
    if (!refs.at) return qualifyBotResult(bot.node, out, bot.here) as Record<string, unknown>
    const at = refs.at.split('.')
    out = setAt(out, at, (found) => qualifyBotResult(bot.node, found, bot.here))
  }
  return out
}
