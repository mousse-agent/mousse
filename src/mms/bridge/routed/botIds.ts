import { isQualifiedId, parseQualifiedId, qualifyId } from '../../../shared/threadRef'
import { qualifyThreadLinks, translateThreadLinks } from '../../../shared/bridge/routedIds'
import { botMessageFrom } from '../../../shared/bots/personal/botMessages'
import type { NodeNames } from '../../../shared/bridge/nodeNames'

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

/** Keys that hold a thread of the bot's computer (a thread its bot started, its chat's thread). */
const THREAD_KEYS = new Set(['threadId', 'homeThreadId'])
/** Objects whose `id` is a bot's: a summary (`bot`, `summary`) in a result or a stream record. */
const BOT_OBJECTS = new Set(['bot', 'summary'])
/** Free text is never read for ids. */
const TEXT_KEYS = new Set(['text', 'name', 'description', 'stateText', 'title', 'prompt', 'label'])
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
  /**
   * How the bot's computer's node ids map to this computer's (`nodeNames.ts`, the new networking): a thread id or link
   * that names a computer is translated. Absent: node ids are the same on both.
   */
  names?: NodeNames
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
    if (!value || !(key === 'botId' || THREAD_KEYS.has(key))) return value
    const qualified = parseQualifiedId(value)
    if (!qualified) return qualifyId(at.node, value)
    if (!THREAD_KEYS.has(key)) return value
    if (at.names) {
      const here = at.names.incoming(qualified.node)
      return here === null ? qualified.id : here === undefined ? value : qualifyId(here, qualified.id)
    }
    return at.self && qualified.node === at.self ? qualified.id : value
  }
  if (Array.isArray(value)) return value.map((item) => qualify(at, item, key, depth + 1))
  if (!isRecord(value)) return value
  const out: Record<string, unknown> = {}
  const written = botWords(at, value)
  for (const [name, inner] of Object.entries(value)) {
    if (written && (name === 'text' || name === 'plainFrom')) out[name] = written[name]
    else if (TEXT_KEYS.has(name)) out[name] = inner
    else if (name === 'computerKey' && typeof inner === 'string') continue
    else if (name === 'threadId' && typeof value.computerKey === 'string') {
      const named = furtherThread(at, inner, value.computerKey)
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
 * `plainFrom` (where its cards' or answers' plain text starts) moves with them. The owner's own messages keep their plain
 * links (a link the person here wrote names a thread of this computer), and with `names` their links that name a computer
 * are named back from the bot's computer's ids. Undefined for any other value: a message a thread of another computer
 * sent the bot keeps its links (they name threads there), and so does another bot's message it received.
 */
function botWords(at: Context, value: Record<string, unknown>): { text: string; plainFrom?: number } | undefined {
  if (typeof value.seq !== 'number' || typeof value.text !== 'string') return undefined
  // The owner's own words: their plain links stay this computer's, and a link the bot's computer named is named back.
  const names = at.names
  if (value.author === 'owner' && names) return words(value.text, value.plainFrom, (text) => translateThreadLinks(text, names))
  if (value.author !== 'bot') return undefined
  const from = value.fromThread
  if (isRecord(from) && typeof from.threadId === 'string' && isQualifiedId(from.threadId)) return undefined
  // Another bot's message, quoted in this bot's chat: that bot may run on another computer, whose threads its links name.
  if (typeof value.id === 'string' && botMessageFrom({ id: value.id, text: value.text })) return undefined
  return words(value.text, value.plainFrom, (text) => qualifyThreadLinks(text, at.node, at.names))
}

/** `text` mapped, with `plainFrom` (where its cards' or answers' plain text starts) moved to match. */
function words(text: string, plainFrom: unknown, map: (text: string) => string): { text: string; plainFrom?: number } {
  if (typeof plainFrom !== 'number') return { text: map(text) }
  const said = map(text.slice(0, plainFrom))
  return { text: said + map(text.slice(plainFrom)), plainFrom: said.length }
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
