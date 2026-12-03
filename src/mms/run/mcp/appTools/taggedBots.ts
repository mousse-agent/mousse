import { unified } from 'unified'
import remarkParse from 'remark-parse'
import type { Nodes, Root } from 'mdast'
import { policyOrigin } from '../../../harness/policy'
import { BOT_TAG } from '../../../../shared/botLink'
import { parseQualifiedId } from '../../../../shared/threadRef'
import { startedByPerson } from '../../approvalRights'
import type { RunEngine } from '../../RunEngine'
import type { AppToolHost } from './host'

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
 * Derive thread-wide reach from saved messages and runs, including after a restart. Only the person's opening
 * message of a turn grants reach. Keep the latest tag per bot and its run so sends can check the tagging device.
 */
export function taggedBotsOf(host: Pick<AppToolHost, 'threadMessages'>, engine: RunEngine, threadId: string): Array<TaggedBot & { runId: string }> {
  const tagged = new Map<string, TaggedBot & { runId: string }>()
  const seenTurns = new Set<string>()
  for (const message of host.threadMessages?.(threadId) ?? []) {
    const { turnId } = message
    if (message.role !== 'user' || message.hidden || !turnId || seenTurns.has(turnId)) continue
    seenTurns.add(turnId)
    if (message.origin || message.scheduled || message.subagentNotice || message.backgroundNotice || message.settleNotice || message.questionAnswers || message.steered || message.notSent) continue
    const tags = botTagsIn(message.content)
    if (!tags.length) continue
    const run = engine.getRun(turnId)
    if (run?.threadId !== threadId || run.outcome?.sentByAgent) continue
    const binding = engine.bindingForRun(turnId)
    if (!binding || !startedByPerson({ origin: policyOrigin(binding.policy), source: run.source, sentByOwner: run.outcome?.sentByOwner })) continue
    for (const tag of tags) tagged.set(tag.botId, { ...tag, runId: turnId })
  }
  return [...tagged.values()]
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
