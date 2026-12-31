import { useMemo } from 'react'
import type { GroupInfo } from '../../../shared/groups'
import type { GroupView } from '../../stores/groupsStore'
import { Users } from '../../lib/icons'
import type { ComposerNames, NameRow } from '../../lib/composerNames'
import { namedLook } from './GroupFace'
import { channelNames, draftNames, namedId, standingPicks, type GroupDraft, type GroupEdit, type GroupName } from './groupMentions'
import { sameNames } from './sameNames'

/** The rows a list shows: a Group has no limit on people, and typing on is quicker than scrolling. */
const MOST_ROWS = 50
/** Longer than anybody types to find a name. */
const LONGEST_QUERY = 80
const plain = (words: string) => words.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()

/** Where a name may begin: as `@` does everywhere (`findMentionQueryAtCaret`). */
const begins = (text: string, at: number) => !at || /[\s([{"']/u.test(text[at - 1]!)

/** The messages a box is under, the nearest last: who wrote there last is likely meant. Asked for as the list opens. */
type Said = () => readonly { memberId: string; botId?: string }[]

/**
 * `names` for `query`, the likeliest first: whose name begins with it, then who has a later word that does, then who only
 * holds it. Among those who fit alike, who wrote last comes first, and then the alphabet.
 */
function likeliest(names: readonly GroupName[], query: string, said: Said): GroupName[] {
  const wanted = plain(query)
  const fit = ({ name }: GroupName) => {
    const at = plain(name).indexOf(wanted)
    return at < 0 ? -1 : at === 0 ? 0 : plain(name).split(/[\s_-]+/).some((word) => word.startsWith(wanted)) ? 1 : 2
  }
  const last = new Map<string, number>()
  said().forEach(({ memberId, botId }, index) => last.set(botId ?? memberId, index))
  return names
    .map((one) => ({ one, fit: fit(one), last: last.get(namedId(one)) ?? -1 }))
    .filter((row) => row.fit >= 0)
    .sort((a, b) => a.fit - b.fit || b.last - a.last || Number('everyone' in a.one) - Number('everyone' in b.one) || a.one.name.localeCompare(b.one.name))
    .slice(0, MOST_ROWS)
    .map((row) => row.one)
}

/**
 * The names of one message box: whom `@` offers there, how a picked name is drawn, and whom the message names. `onlyBots`:
 * a private one, whose readers are named above it. `everyone`: where all of the channel can be called at once.
 */
export function useGroupMentions(view: GroupView, draft: GroupDraft, edit: (text: string, edit: GroupEdit) => void, { onlyBots, everyone, said }: { onlyBots: boolean; everyone: boolean; said: Said }) {
  const { group } = view
  const known = useMemo(() => (onlyBots ? new Map([...channelNames(view)].filter(([, one]) => 'botId' in one)) : channelNames(view)), [view, onlyBots])
  const offered = useMemo(
    () => [...known.values()].filter((one) => ('everyone' in one ? everyone && one.everyone === 'channel' : namedId(one) !== group.myMemberId)),
    [known, everyone, group.myMemberId]
  )
  const marks = useMemo(() => sameNames(offered.map((one) => ({ id: namedId(one), name: one.name }))), [offered])
  const picked = useMemo(
    () => standingPicks(draft, known).map((pick) => ({ start: pick.start, end: pick.end, draw: (words: string) => <BoxName id={namedId(pick)} group={group} words={words} /> })),
    [draft, known, group]
  )
  const composer: ComposerNames = {
    further(text, caret) {
      const index = text.lastIndexOf('@', caret - 1)
      if (index < 0 || caret - index > LONGEST_QUERY || !begins(text, index)) return null
      const query = text.slice(index + 1, caret)
      const wanted = plain(query)
      return query.includes(' ') && offered.some((one) => plain(one.name).startsWith(wanted)) ? { index, query } : null
    },
    offer: (query) => likeliest(offered, query, said).map((one): NameRow => {
      const id = namedId(one)
      return { id, name: one.name, description: [about(one, view), marks.get(id)].filter(Boolean).join(' · '), face: 'everyone' in one ? <Users size={14} /> : namedLook(id, group)?.face?.(18) }
    }),
    typed(text, end) {
      // A bot is asked only by a pick. A person who was named in full thinks they are told.
      const fits = offered.filter((one) => !('botId' in one) && text.slice(0, end).toLowerCase().endsWith('@' + one.name.toLowerCase()))
      const one = fits.sort((a, b) => b.name.length - a.name.length)[0]
      if (!one || marks.has(namedId(one))) return undefined
      const start = end - one.name.length - 1
      return begins(text, start) ? { start, end, id: namedId(one), name: one.name } : undefined
    },
    picked,
    pick: (text, { start, end }, id) => edit(text, { ...known.get(id)!, start, end })
  }
  return { composer, names: draftNames(draft, known) }
}

function about(one: GroupName, { group, channel }: GroupView): string | undefined {
  if ('everyone' in one) return `${channel.isGeneral ? 'Everyone in the Group' : `Everyone in #${channel.name}`}, ${channel.memberIds.length} ${channel.memberIds.length === 1 ? 'person' : 'people'}`
  if (!('botId' in one)) return undefined
  const owner = group.bots.find((b) => b.botId === one.botId)?.ownerMemberId
  const name = group.members.find((m) => m.memberId === owner)?.name
  return owner === group.myMemberId ? 'Your bot' : name && `${name}’s bot`
}

/** A picked name in the box, on the very letters typed there: the face lies over the `@`. */
function BoxName({ id, group, words }: { id: string; group: Pick<GroupInfo, 'members' | 'bots'> & { myMemberId?: string }; words: string }) {
  const look = namedLook(id, group)
  return (
    <span className={`composer-name ${look?.className ?? ''}`} style={look?.style}>
      {look?.face ? <span className="composer-name-face">{words[0]}<span>{look.face(12)}</span></span> : words[0]}
      {words.slice(1)}
    </span>
  )
}
