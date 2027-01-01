import { useEffect, useMemo, useState } from 'react'
import { DEFAULT_BOT_LOOK } from '../../../shared/bots/personal/look'
import { useGroupRead, useOffered } from '../../stores/groupPermissions'
import type { GroupView } from '../../stores/groupsStore'
import { Users } from '../../lib/icons'
import type { ComposerNames, NameRow } from '../../lib/composerNames'
import { BotFace } from '../bots/face/BotFace'
import { namedLook } from './GroupFace'
import type { GroupPeople } from './GroupWho'
import { openBotSheet } from './groupDetails'
import { parseWireBotLook } from './groupBotLooks'
import { channelNames, draftMentions, draftNames, draftText, namedId, standingPicks, type GroupDraft, type GroupEdit, type GroupName } from './groupMentions'
import { sameNames } from './sameNames'
import { canAddBot } from './useGroupResponders'

/** The rows a list shows: a Group has no limit on people, and typing on is quicker than scrolling. */
const MOST_ROWS = 50
/** Longer than anybody types to find a name. */
const LONGEST_QUERY = 80
const plain = (words: string) => words.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
/** How well a name fits `wanted`, the best 0: it begins with it, a later word of it does, or it only holds it. -1: not. */
function fitOf(name: string, wanted: string): number {
  const at = plain(name).indexOf(wanted)
  return at < 0 ? -1 : at === 0 ? 0 : plain(name).split(/[\s_-]+/).some((word) => word.startsWith(wanted)) ? 1 : 2
}

/** Where a name may begin: as `@` does everywhere (`findMentionQueryAtCaret`). */
const begins = (text: string, at: number) => !at || /[\s([{"']/u.test(text[at - 1]!)

/** The messages a box is under, the nearest last: who wrote there last is likely meant. Asked for as the list opens. */
type Said = () => readonly { memberId: string; botId?: string }[]

/** `names` for `query`, the likeliest first. Among those who fit alike, who wrote last comes first, and then the alphabet. */
function likeliest(names: readonly GroupName[], query: string, said: Said): GroupName[] {
  const wanted = plain(query)
  const last = new Map<string, number>()
  said().forEach(({ memberId, botId }, index) => last.set(botId ?? memberId, index))
  return names
    .map((one) => ({ one, fit: fitOf(one.name, wanted), last: last.get(namedId(one)) ?? -1 }))
    .filter((row) => row.fit >= 0)
    .sort((a, b) => a.fit - b.fit || b.last - a.last || Number('everyone' in a.one) - Number('everyone' in b.one) || a.one.name.localeCompare(b.one.name))
    .slice(0, MOST_ROWS)
    .map((row) => row.one)
}

/** This person's own bots that are not in the Group, for whoever can add one. Asked for once somebody is being named. */
function useBotsToAdd(view: GroupView, wanted: boolean) {
  const { groupId } = view.group
  const can = useOffered(groupId)('groups.personal.add') && canAddBot(view)
  const { value } = useGroupRead('groups.personal.list', can && wanted ? { groupId } : undefined)
  return useMemo(() => value?.bots.filter((b) => !b.joined).sort((a, b) => a.name.localeCompare(b.name)) ?? [], [value])
}

/**
 * The names of one message box: whom `@` offers there, how a picked name is drawn, and whom the message names. `onlyBots`:
 * a private one, whose readers are named above it. `everyone`: where all of the channel can be called at once. `adds`: where
 * `@` also offers this person's bots that are not in the Group yet. A pick opens the sheet that adds one, and then it is named.
 */
export function useGroupMentions(view: GroupView, draft: GroupDraft, edit: (text: string, edit: GroupEdit) => void, { onlyBots, everyone, adds, said }: { onlyBots: boolean; everyone: boolean; adds: boolean; said: Said }) {
  const { group } = view
  const text = draftText(draft)
  const naming = [...text.matchAll(/(?<![^\s([{"'])@/gu)].some(({ index }) => !draftMentions(draft).some((m) => m.start === index))
  const toAdd = useBotsToAdd(view, adds && naming)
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
  /** Added from this box: named in it once it is in the channel, in place of what was typed for it (`words`, at `start`). */
  const [added, setAdded] = useState<{ id: string; start: number; words: string }>()
  const there = added && known.get(added.id)
  const arrived = useMemo(() => {
    // The box may be for somebody alone by now, or for a change to a message: nobody joins those unasked.
    if (!added || !adds || !there) return undefined
    const { id, start } = added
    // Its name may have been typed out meanwhile. Words that are gone name nobody.
    const end = ['@' + there.name, added.words]
      .filter((words) => text.slice(start, start + words.length).toLowerCase() === words.toLowerCase())
      .map((words) => start + words.length)
      .find((end) => !/^[\p{L}\p{N}\p{M}_-]/u.test(text.slice(end)))
    return end === undefined ? undefined : { start, end, id, name: there.name }
  }, [added, adds, there, text])
  useEffect(() => {
    if (there && !arrived) setAdded(undefined)
  }, [there, arrived])
  const composer: ComposerNames = {
    arrived,
    further(text, caret) {
      const index = text.lastIndexOf('@', caret - 1)
      if (index < 0 || caret - index > LONGEST_QUERY || !begins(text, index)) return null
      const query = text.slice(index + 1, caret)
      const wanted = plain(query)
      return query.includes(' ') && [...offered, ...toAdd].some((one) => plain(one.name).startsWith(wanted)) ? { index, query } : null
    },
    offer: (query) =>
      likeliest(offered, query, said).map((one): NameRow => {
        const id = namedId(one)
        return { id, name: one.name, description: [about(one, view), marks.get(id)].filter(Boolean).join(' · '), face: 'everyone' in one ? <Users size={14} /> : namedLook(id, group)?.face?.(18) }
      }),
    toAdd: (query) =>
      toAdd.filter((b) => fitOf(b.name, plain(query)) >= 0).map((b): NameRow => ({
        id: b.mousseBotId,
        name: b.name,
        description: 'Your bot · not in this Group yet',
        face: <BotFace look={parseWireBotLook(b.look) ?? DEFAULT_BOT_LOOK} state="idle" size={18} view="head" still />,
        adds: ({ start, end }) =>
          openBotSheet({ groupId: group.groupId, add: true, bot: b.mousseBotId, added: (id) => setAdded({ id, start, words: text.slice(start, end) }) })
      })),
    typed(text, end) {
      // Whoever writes a whole name thinks that they are told, and that a bot is asked.
      const fits = offered.filter((one) => text.slice(0, end).toLowerCase().endsWith('@' + one.name.toLowerCase()))
      const one = fits.sort((a, b) => b.name.length - a.name.length)[0]
      if (!one || marks.has(namedId(one))) return undefined
      const start = end - one.name.length - 1
      return begins(text, start) ? { start, end, id: namedId(one), name: one.name } : undefined
    },
    picked,
    pick(text, { start, end }, id) {
      setAdded(undefined)
      edit(text, { ...known.get(id), start, end })
    }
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
function BoxName({ id, group, words }: { id: string; group: GroupPeople; words: string }) {
  const look = namedLook(id, group)
  return (
    <span className={`composer-name ${look?.className ?? ''}`} style={look?.style}>
      {look?.face ? <span className="composer-name-face">{words[0]}<span>{look.face(12)}</span></span> : words[0]}
      {words.slice(1)}
    </span>
  )
}
