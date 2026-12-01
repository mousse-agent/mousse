import { unified } from 'unified'
import remarkParse from 'remark-parse'
import type { Nodes, Root } from 'mdast'
import { BOT_TAG } from '../../../../shared/botLink'
import { parseQualifiedId } from '../../../../shared/threadRef'
import type { ChatMessage } from '../../../../shared/types'
import { startedByPerson } from '../../approvalRights'
import type { RunRecord } from '../../types'

/**
 * The bots a person tagged in a thread's turn (`[@Name](mousse://bot/<id>)`, `shared/botLink.ts`): the only bots a
 * thread's agent may message (`thread_send` to `bot:<id>`) besides the bot that started its thread. A tag grants this
 * for the turn it opens alone, and only when a person started that turn: the person's own message, not one an agent,
 * a bot, a schedule or a notice wrote. Inserting or sending a tag sends the bot nothing.
 */

/** A bot a tag names: the id as the tag wrote it, and the name it was tagged by. */
export interface TaggedBot {
  botId: string
  name: string
}

/** One whole tag, as `BOT_TAG` reads it, and nothing else. */
const WHOLE_TAG = new RegExp(`^${BOT_TAG.source}$`)

/**
 * Every bot tag in `text`, once each, in order, read as the chat draws the message: the same Markdown parser
 * (`remark-parse`, as `webPictures/replyWebImage.ts` reads a reply), so only an inline link whose whole source is a tag
 * counts. A tag in code (inline, fenced or indented), an escaped `\[@Name\](…)`, one in HTML or a reference-style link
 * is text, not a tag.
 */
export function botTagsIn(text: string): TaggedBot[] {
  if (!text.toLowerCase().includes('mousse://bot/')) return []
  const seen = new Map<string, TaggedBot>()
  const walk = (node: Nodes): void => {
    if (node.type === 'link') {
      const start = node.position?.start.offset
      const end = node.position?.end.offset
      const match = start !== undefined && end !== undefined ? WHOLE_TAG.exec(text.slice(start, end)) : null
      if (match && !seen.has(match[2]!)) seen.set(match[2]!, { botId: match[2]!, name: match[1]!.trim() })
      return
    }
    if ('children' in node) for (const child of node.children) walk(child as Nodes)
  }
  walk(unified().use(remarkParse).parse(text) as Root)
  return [...seen.values()]
}

/**
 * The message a person wrote that opened run `runId`: the first visible user message of that turn, written by no
 * agent and no schedule, carrying no notice. Undefined when there is none, or the run was not a person's.
 */
function personMessageOf(run: RunRecord, origin: string, messages: readonly ChatMessage[]): ChatMessage | undefined {
  if (run.outcome?.sentByAgent || !startedByPerson({ origin, source: run.source, sentByOwner: run.outcome?.sentByOwner === true })) return undefined
  const first = messages.find((message) => message.role === 'user' && message.turnId === run.runId)
  if (!first || first.origin || first.scheduled || first.subagentNotice || first.backgroundNotice || first.settleNotice || first.questionAnswers) return undefined
  return first
}

/** The bots the person tagged in the message that opened run `run` (`origin`: its binding's), or none. */
export function ownerTaggedBots(run: RunRecord | null | undefined, origin: string | undefined, messages: readonly ChatMessage[]): TaggedBot[] {
  if (!run || !origin) return []
  const message = personMessageOf(run, origin, messages)
  return message ? botTagsIn(message.content) : []
}

/**
 * Where a tagged bot lives, from this computer: `here` with its id here (a plain id, or one qualified with this
 * computer's own node), else `elsewhere` with the computer's node and its id there.
 */
export function taggedBotPlace(botId: string, selfNode: string | undefined): { here: string } | { elsewhere: { node: string; botId: string } } {
  const ref = parseQualifiedId(botId)
  if (!ref) return { here: botId }
  return ref.node === selfNode ? { here: ref.id } : { elsewhere: { node: ref.node, botId: ref.id } }
}
