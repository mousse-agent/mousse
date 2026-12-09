import { Children, isValidElement, type CSSProperties, type ReactNode } from 'react'
import { BOT_COLOUR_HEX, DEFAULT_BOT_LOOK, normalizeBotLook } from '../../../shared/bots/personal/look'
import { useBotsStore } from '../../stores/botsStore'
import { useChatsStore } from '../../stores/chatsStore'
import { parseQualifiedId } from '../../../shared/threadRef'
import { botIdHere, useSelfNode } from '../../lib/computers'
import { BotFace } from './face/BotFace'
import '../../styles/botTag.css'

/** The bot of another computer a chat here may tag by `botId` (`bots.reach.list`), from any of this computer's bots. */
function acrossBot(reach: Record<string, { bots: ReadonlyArray<{ id: string; name: string; computer?: string }> }>, botId: string): { name: string; computer?: string } | undefined {
  for (const view of Object.values(reach)) {
    const found = view.bots.find((entry) => entry.id === botId)
    if (found) return found
  }
  return undefined
}

/** A link's words as plain text, without the tag's `@`. */
function tagText(children: ReactNode): string {
  const flat = (node: ReactNode): string => Children.toArray(node).map((child) => (typeof child === 'string' || typeof child === 'number'
    ? String(child)
    : isValidElement<{ children?: ReactNode }>(child) ? flat(child.props.children) : '')).join('')
  return flat(children).trim().replace(/^@/, '')
}

/**
 * One of the owner's bots tagged in a message (`[@Coxy](mousse://bot/<id>)`, `shared/botLink.ts`): its face and its
 * name as the owner's bots are called now, tinted its colour; a press opens its chat. A bot of another computer not
 * shared with this one, that a message here reaches (`bots.reach.list`), shows the same chip with the default face and
 * a small mark, and opens nothing (its chat is not here). A bot that is gone keeps the name the tag was written with,
 * as quiet text.
 */
export function BotTag({ botId, children }: { botId: string; children?: ReactNode }) {
  const ref = parseQualifiedId(botId)
  const self = useSelfNode(Boolean(ref))
  const id = ref ? botIdHere(ref.node, ref.id, self) : botId
  const bot = useBotsStore((s) => s.bots.find((entry) => entry.id === id))
  const across = useBotsStore((s) => (bot ? undefined : acrossBot(s.reach, botId)))
  const name = bot?.name ?? across?.name ?? (tagText(children) || 'bot')
  if (!bot && across) {
    const where = across.computer ? ` on ${across.computer}` : ' on another computer'
    return <span className="bot-tag is-across" title={`${name}${where}`} aria-label={`${name}${where}`} style={{ '--tag-colour': BOT_COLOUR_HEX[DEFAULT_BOT_LOOK.colour] } as CSSProperties}>
      <span className="bot-tag-face" aria-hidden><BotFace look={DEFAULT_BOT_LOOK} state="idle" size={16} view="head" still /></span>
      <span className="bot-tag-name">{name}</span>
    </span>
  }
  if (!bot) return <span className="bot-tag is-gone">@{name}</span>
  return <button type="button" className="bot-tag" title={`Open ${name}'s chat`} onClick={() => void useChatsStore.getState().openBot(id)}
    style={{ '--tag-colour': BOT_COLOUR_HEX[normalizeBotLook(bot.look).colour] } as CSSProperties}>
    <span className="bot-tag-face" aria-hidden><BotFace look={bot.look} state="idle" size={16} view="head" still /></span>
    <span className="bot-tag-name">{name}</span>
  </button>
}
