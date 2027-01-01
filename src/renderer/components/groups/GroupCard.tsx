import { useEffect, useMemo, useRef, type ReactNode } from 'react'
import type { GroupInfo } from '../../../shared/groups'
import { useGroupRead, useOffered } from '../../stores/groupPermissions'
import type { GroupView } from '../../stores/groupsStore'
import type { ProfileChat } from '../../stores/profileGroups'
import { CardPopover } from '../sideCard/CardPopover'
import { openBotSheet } from './GroupBotSheet'
import { GroupBotFace, GroupChip, PersonFace } from './GroupFace'
import { closeGroupCard, useGroupCard } from './GroupWho'
import { useOwnPicture } from './OwnPicture'
import { useMessagePerson } from './PrivateConversations'
import { CHECKING, list } from './readerWords'
import { sameNames } from './sameNames'
import '../../styles/group-card.css'

type Person = GroupInfo['members'][number]
type Bot = GroupInfo['bots'][number]
type Show = (panel: null) => void
const ROLES: Record<Person['role'], string> = { owner: 'Owner', admin: 'Admin', member: 'Member' }
const MOST_NAMES = 4

/** The card of whoever was pressed (`Who`). It says only what the Group's lists and settings show this person too. */
export function GroupCard({ view, chat, show }: { view: GroupView; chat: ProfileChat; show: Show }) {
  const id = useGroupCard((s) => s.at?.id)
  const { group, channel } = view
  const person = group.members.find((m) => m.memberId === id)
  const bot = group.bots.find((b) => b.botId === id)
  const gone = id !== undefined && !person && !bot
  useEffect(() => {
    if (gone) closeGroupCard()
  }, [gone])
  useEffect(() => closeGroupCard, [group.groupId, channel.channelId])
  if (person) return <PersonCard key={id} person={person} view={view} chat={chat} show={show} />
  return bot ? <BotCard key={id} bot={bot} view={view} /> : null
}

function PersonCard({ person, view, chat, show }: { person: Person; view: GroupView; chat: ProfileChat; show: Show }) {
  const { memberId, name, role } = person
  const { group } = view
  const mine = useOwnPicture(view, chat, memberId === group.myMemberId ? person : undefined)
  const message = useMessagePerson(chat, view, memberId)
  const mark = sameNames(group.members.map((m) => ({ id: m.memberId, name: m.name }))).get(memberId)
  const bots = group.bots.filter((b) => b.ownerMemberId === memberId)
  return (
    <Card name={name} face={<PersonFace person={{ memberId, name }} group={group} />} about={[ROLES[role], mark && 'ID ' + mark]} sizeKey={mine?.size ?? !!message}>
      {!!bots.length && (
        <div className="group-card-bots" role="group" aria-label="Bots">
          {bots.map((b) => <GroupChip key={b.botId} id={b.botId} group={group} />)}
        </div>
      )}
      {message && (
        <Leave to={() => {
          show(null)
          message()
        }}>
          Message
        </Leave>
      )}
      {mine?.actions}
    </Card>
  )
}

function BotCard({ bot, view }: { bot: Bot; view: GroupView }) {
  const { group } = view
  const { groupId, myMemberId } = group
  const mine = bot.ownerMemberId === myMemberId
  const owner = group.members.find((m) => m.memberId === bot.ownerMemberId)?.name
  const mark = sameNames(group.bots.map((b) => ({ id: b.botId, name: b.name }))).get(bot.botId)
  const use = useWhoCanUse(view, bot)
  return (
    <Card
      name={bot.name}
      face={<GroupBotFace bot={bot} size={52} />}
      about={[mine ? 'Your bot' : owner && `${owner}’s bot`, bot.inactive && 'Inactive', mark && 'ID ' + mark]}
      sizeKey={use}
    >
      {use && <p role="status" className={use === CHECKING ? 'group-card-quiet' : undefined}>{use}</p>}
      {mine && !bot.inactive && <Leave to={() => openBotSheet({ groupId, botId: bot.botId })}>Agent settings</Leave>}
    </Card>
  )
}

/** Who can use a bot: by name for those who may set it, and for everyone else whether they can. */
function useWhoCanUse({ group: { groupId, myMemberId, members } }: GroupView, { botId, inactive }: Bot): string | undefined {
  const offers = useOffered(groupId)
  const offered = !inactive && offers('groups.rights.read')
  const { value, failed } = useGroupRead('groups.rights.read', offered ? { groupId, botId } : undefined)
  const { value: listed, failed: unlisted } = useGroupRead('groups.roles.list', value?.canEdit && offers('groups.roles.list') ? { groupId } : undefined)
  if (!value) return offered && !failed ? CHECKING : undefined
  const abilities = value.set === false ? [] : value.abilities.filter((a) => !a.paused)
  if (!value.canEdit) return abilities.length ? 'You can use it' : 'You can’t use it yet'
  const to = abilities.flatMap((a) => a.to)
  if (to.some((h) => h.kind === 'everyone')) return 'Everyone can use it'
  if (!listed && to.some((h) => h.kind === 'role')) return unlisted ? undefined : CHECKING
  // A role that was deleted and a person who left have no name here, and nothing that was given to them.
  const named = new Set(to.flatMap((h) =>
    (h.kind === 'role' ? listed!.roles.find((r) => r.roleId === h.roleId)?.name
      : h.kind === 'person' && h.memberId !== myMemberId ? members.find((m) => m.memberId === h.memberId)?.name : undefined) ?? []))
  // The owner of a personal bot always can.
  const me = value.personal || to.some((h) => h.kind === 'person' && h.memberId === myMemberId)
  if (!named.size) return me ? 'Only you can use it' : 'Nobody can use it yet'
  const names = [...(me ? ['You'] : []), ...named]
  return `${list(names.length > MOST_NAMES ? [...names.slice(0, MOST_NAMES - 1), `${names.length - MOST_NAMES + 1} more`] : names)} can use it`
}

/** The button of a card. The card goes, and what opens then gives the keyboard back to where the card was opened. */
function Leave({ to, children }: { to(): void; children: ReactNode }) {
  return (
    <button
      type="button"
      className="settings-btn"
      onClick={() => {
        useGroupCard.getState().at?.pressed.focus()
        closeGroupCard()
        to()
      }}
    >
      {children}
    </button>
  )
}

function Card({ name, face, about, sizeKey, children }: { name: string; face: ReactNode; about: (string | false | undefined)[]; sizeKey?: unknown; children: ReactNode }) {
  const pressed = useGroupCard((s) => s.at?.pressed ?? null)
  const anchor = useMemo(() => ({ current: pressed }), [pressed])
  const box = useRef<HTMLDivElement>(null)
  // It goes when what it belongs to was scrolled away or is not on the page any more. It stays when that was only pushed
  // out of sight, by a list above it that was still being filled.
  useEffect(() => {
    if (!pressed) return
    let scrolled = false
    const scroll = ({ target }: Event) => {
      scrolled ||= (target as Node).contains(pressed)
    }
    const watch = new IntersectionObserver((seen) => {
      if (!seen.at(-1)!.isIntersecting && (scrolled || !pressed.checkVisibility())) closeGroupCard()
    })
    watch.observe(pressed)
    window.addEventListener('scroll', scroll, true)
    return () => {
      watch.disconnect()
      window.removeEventListener('scroll', scroll, true)
    }
  }, [pressed])
  return (
    <CardPopover open anchorRef={anchor} placement="beside" label={name} className="group-card" initialFocusRef={box} sizeKey={sizeKey} onClose={closeGroupCard}>
      <div ref={box} tabIndex={-1}>
        <header>
          {face}
          <div>
            <h2 dir="auto">{name}</h2>
            <span>{about.filter(Boolean).join(' · ')}</span>
          </div>
        </header>
        {children}
      </div>
    </CardPopover>
  )
}
