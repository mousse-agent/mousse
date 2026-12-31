import type { CSSProperties, ReactNode } from 'react'
import { BOT_COLOUR_HEX } from '../../../shared/bots/personal/look'
import type { GroupInfo } from '../../../shared/groups'
import { BotFace } from '../bots/face/BotFace'
import { ChatAvatar, chatColour } from '../chats/ChatAvatar'
import { groupBotLook } from './groupBotLooks'
import { Who } from './GroupWho'
import '../../styles/botTag.css'

/** A person, wherever a Group draws one. Their picture goes here once the Group has it; until then it is their letter. */
export function PersonFace({ person }: { person: { memberId?: string; name: string } }) {
  return <ChatAvatar name={person.name} />
}

/** A bot, wherever a Group draws one: always a face, never a letter. */
export function GroupBotFace({ bot, size = 28 }: { bot: { botId: string; look?: string }; size?: number }) {
  return <BotFace look={groupBotLook(bot)} state="idle" size={size} view="head" still />
}

/** A person or bot that a message names, in its sentence. Nothing for one who is not in the Group any more. */
export function GroupChip({ id, group }: { id: string; group: Pick<GroupInfo, 'members' | 'bots'> }) {
  const bot = group.bots.find((b) => b.botId === id)
  const person = group.members.find((m) => m.memberId === id)
  const name = (bot ?? person)?.name
  if (name === undefined) return null
  return (
    <Who
      id={id}
      group={group}
      className={`bot-tag${bot ? '' : ` ${chatColour(name)}`}`}
      style={{ '--tag-colour': bot ? BOT_COLOUR_HEX[groupBotLook(bot).colour] : 'var(--chat-hue)' } as CSSProperties}
    >
      <span className="bot-tag-face" aria-hidden>
        {bot ? <GroupBotFace bot={bot} size={16} /> : <PersonFace person={person!} />}
      </span>
      <span className="bot-tag-at">@</span>
      <span className="bot-tag-name">{name}</span>
    </Who>
  )
}

/** The picture and the name of a row in a list of people or bots. Both open the card. */
export function whoRow(group: Pick<GroupInfo, 'members' | 'bots'>, who: { memberId: string; name: string } | GroupInfo['bots'][number], title: ReactNode = who.name) {
  // A reader names the bot that brings them in, and is a person all the same.
  const id = 'memberId' in who ? who.memberId : who.botId
  return {
    leading: <Who id={id} group={group} face>{'memberId' in who ? <PersonFace person={who} /> : <GroupBotFace bot={who} />}</Who>,
    title: <Who id={id} group={group}>{title}</Who>
  }
}
