import type { CSSProperties, ReactNode } from 'react'
import { BOT_COLOUR_HEX } from '../../../shared/bots/personal/look'
import type { GroupInfo } from '../../../shared/groups'
import { BotFace } from '../bots/face/BotFace'
import { ChatAvatar, chatColour } from '../chats/ChatAvatar'
import { groupBotLook } from './groupBotLooks'
import { Who } from './GroupWho'
import '../../styles/botTag.css'
import '../../styles/group-names.css'

/** A person, wherever a Group draws one. Their picture goes here once the Group has it; until then it is their letter. */
export function PersonFace({ person }: { person: { memberId?: string; name: string } }) {
  return <ChatAvatar name={person.name} />
}

/** A bot, wherever a Group draws one: always a face, never a letter. */
export function GroupBotFace({ bot, size = 28 }: { bot: { botId: string; look?: string }; size?: number }) {
  return <BotFace look={groupBotLook(bot)} state="idle" size={size} view="head" still />
}

type Group = Pick<GroupInfo, 'members' | 'bots'> & { myMemberId?: string }

/** How somebody is drawn where words name them: a bot in its own colour, a person in that of their name, and this person like nobody else. */
export function namedLook(id: string, { members, bots, myMemberId }: Group) {
  if (id === 'channel' || id === 'here') return { name: id, className: 'is-everyone' }
  const bot = bots.find((b) => b.botId === id)
  const person = members.find((m) => m.memberId === id)
  const name = (bot ?? person)?.name
  if (name === undefined) return undefined
  if (id === myMemberId) return { name, className: 'is-me' }
  return {
    name,
    className: person ? chatColour(name) : '',
    style: { '--tag-colour': bot ? BOT_COLOUR_HEX[groupBotLook(bot).colour] : 'var(--chat-hue)' } as CSSProperties,
    face: (size: number) => (bot ? <GroupBotFace bot={bot} size={size} /> : <PersonFace person={person!} />)
  }
}

/** A person, a bot or everyone that a message names, in its sentence. Nothing for one who is not in the Group any more. */
export function GroupChip({ id, group }: { id: string; group: Group }) {
  const look = namedLook(id, group)
  if (!look) return null
  const { name, className, style, face } = look
  if (className === 'is-everyone') return <span className={'bot-tag ' + className}>@{name}</span>
  return (
    <Who id={id} group={group} className={`bot-tag ${className}`.trim()} style={style}>
      {face ? (
        <>
          <span className="bot-tag-face" aria-hidden>
            {face(16)}
          </span>
          <span className="bot-tag-at">@</span>
          <span className="bot-tag-name">{name}</span>
        </>
      ) : (
        <>
          <span className="bot-tag-at">@{name}</span>
          <span className="bot-tag-you" aria-hidden>@You</span>
        </>
      )}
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
