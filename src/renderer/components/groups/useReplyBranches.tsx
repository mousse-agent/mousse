import { useCallback, useMemo } from 'react'
import { useStore } from 'zustand'
import { isInList, MAIN_LIST, type GroupCopy } from '../../../shared/groupCopy'
import type { GroupSend } from '../../../shared/groups'
import { groupLine } from '../../../shared/groupWords'
import type { Outgoing } from '../../stores/groupOutbox'
import { openReplies, useReplies } from '../../stores/groupReplies'
import type { ProfileChat } from '../../stores/profileGroups'
import type { GroupView } from '../../stores/groupsStore'
import { ownWords, type GroupDisplayMessage, type UnderMessage } from './GroupConversation'
import { useDetails } from './groupDetails'
import type { GroupReply } from './groupMentions'
import { RepliesLine, ReplyTo } from './RepliesLine'

const NONE: readonly Outgoing[] = []
const NOWHERE: readonly string[] = []

/** What the messages of a channel show of the replies to them, and how those open. `privately`: the private ones, under them. */
export function useReplyBranches(chat: ProfileChat, view: GroupView, copy: GroupCopy | undefined, privately: UnderMessage) {
  const { group, channel } = view
  const { groupId } = group
  const { channelId } = channel
  const at = useReplies((s) => s.at)
  const open = at?.groupId === groupId && at.channelId === channelId ? at.messageId : undefined
  // Under the details of somebody the panel is not what is open.
  const covered = !!useDetails(view)
  const sending = useStore(chat.outbox.store, (s) => s.channels.get(chat.key(view)) ?? NONE)
  const messages = copy?.messages
  const show = useCallback((messageId: string, reply?: string) => openReplies({ groupId, channelId, messageId, reply }), [groupId, channelId])
  const onReply = useCallback(
    (_: GroupReply, { messageId, parentId }: GroupDisplayMessage) => (parentId ? show(parentId, messageId) : show(messageId)),
    [show]
  )
  const about: UnderMessage = useCallback(
    ({ messageId, parentId }) => {
      if (!parentId) return null
      const parent = messages?.get(parentId)
      return <ReplyTo parent={parent} words={parent ? groupLine(ownWords(parent)) : ''} group={group} onOpen={() => show(parentId, messageId)} />
    },
    [messages, group, show]
  )
  const under: UnderMessage = useCallback(
    (message) => {
      const mine = message.parentId ? NONE : sending.filter((m) => m.input.parentId === message.messageId)
      const hidden = privately(message)
      if (!message.replies && !mine.length && !hidden) return null
      const isOpen = !covered && open === message.messageId
      return (
        <>
          <RepliesLine replies={message.replies} outgoing={mine} group={group} open={isOpen} onOpen={() => (isOpen ? openReplies(undefined) : show(message.messageId))} />
          {hidden}
        </>
      )
    },
    [sending, privately, open, covered, group, show]
  )
  // Those the open panel shows wait for its own list to have them.
  const own = useMemo(() => ({ shows: (input: GroupSend) => isInList(input, MAIN_LIST), settles: (input: GroupSend) => !input.parentId || input.parentId !== open }), [open])
  const waiting = useMemo(() => copy?.repliesTo.filter((id) => id !== open) ?? NOWHERE, [copy?.repliesTo, open])
  return { onReply, about, under, own, waiting, show }
}
