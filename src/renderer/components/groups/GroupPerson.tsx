import { useEffect } from 'react'
import type { GroupInfo } from '../../../shared/groups'
import { ChevronRight, MessageLock, User } from '../../lib/icons'
import { useGroupRead, useOffered } from '../../stores/groupPermissions'
import type { GroupView } from '../../stores/groupsStore'
import type { ProfileChat } from '../../stores/profileGroups'
import { DetailsPanel } from './DetailsPanel'
import { GroupBotFace, PersonFace } from './GroupFace'
import { openBotSheet, useDetails } from './groupDetails'
import { useOwnPicture } from './OwnPicture'
import { useMessagePerson } from './PrivateConversations'
import { sameNames } from './sameNames'

type Person = GroupInfo['members'][number]
const OFFICES: Record<Person['role'], string> = { owner: 'Owner', admin: 'Admin', member: 'Member' }

/** The details of the person whose picture, name or chip was pressed (`Who`). They close when that person leaves. */
export function GroupPerson({ view, chat, show }: { view: GroupView; chat: ProfileChat; show(panel: null): void }) {
  const at = useDetails(view)
  const here = at && 'memberId' in at ? at : undefined
  const person = here && view.group.members.find((m) => m.memberId === here.memberId)
  const gone = !!here && !person
  useEffect(() => {
    if (gone) openBotSheet(undefined)
  }, [gone])
  return person ? <Details key={person.memberId} person={person} view={view} chat={chat} show={show} /> : null
}

/** It says only what the Group's lists and settings show this person too. */
function Details({ person, view, chat, show }: { person: Person; view: GroupView; chat: ProfileChat; show(panel: null): void }) {
  const { memberId, name, role } = person
  const { group } = view
  const { groupId } = group
  const picture = useOwnPicture(view, chat, memberId === group.myMemberId ? person : undefined)
  const message = useMessagePerson(chat, view, memberId)
  const { value: listed } = useGroupRead('groups.roles.list', useOffered(groupId)('groups.roles.list') ? { groupId } : undefined)
  const mark = sameNames(group.members.map((m) => ({ id: m.memberId, name: m.name }))).get(memberId)
  const roles = listed?.roles.filter((r) => r.memberIds.includes(memberId)).map((r) => r.name) ?? []
  const bots = group.bots.filter((b) => b.ownerMemberId === memberId && !b.inactive)
  return (
    <DetailsPanel label={`${name}’s profile`} tab="Profile" icon={User}>
      <div className="bot-about-scroll">
        <header className="bot-about-head">
          <PersonFace person={person} group={group} />
          <div className="bot-about-id">
            <h2 dir="auto" title={name}>{name}</h2>
            <p className="bot-about-doing">{[memberId === group.myMemberId && 'You', OFFICES[role], ...roles, mark && 'ID ' + mark].filter(Boolean).join(' · ')}</p>
          </div>
        </header>
        {message && (
          <button
            type="button"
            className="settings-btn group-person-message"
            onClick={() => {
              show(null)
              message()
            }}
          >
            <MessageLock size={15} aria-hidden />
            Message
          </button>
        )}
        {picture}
        {!!bots.length && (
          <section className="bot-about-group" aria-labelledby="group-person-bots">
            <h3 id="group-person-bots">{memberId === group.myMemberId ? 'Your bots here' : 'Bots'}</h3>
            <div className="group-person-bots">
              {bots.map((b) => (
                <button key={b.botId} type="button" className="bot-about-nav-row" onClick={() => openBotSheet({ groupId, botId: b.botId })}>
                  <GroupBotFace bot={b} size={24} />
                  <span className="bot-about-nav-title">{b.name}</span>
                  <ChevronRight size={14} aria-hidden className="bot-about-nav-chevron" />
                </button>
              ))}
            </div>
          </section>
        )}
      </div>
    </DetailsPanel>
  )
}
