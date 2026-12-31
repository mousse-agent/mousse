import { useMemo } from 'react'
import { useStore } from 'zustand'
import { changesOf, withChanges } from '../../stores/groupChanges'
import type { ShownChannel } from '../../stores/groupHistory'
import type { ProfileChat } from '../../stores/profileGroups'
import type { GroupView } from '../../stores/groupsStore'

/** A channel as this person sees it: what they did with its messages stands there before the server has it. */
export function useShownChannel(chat: ProfileChat, view: GroupView): ShownChannel | undefined {
  const channel = useStore(chat.history.store, (s) => s.channels.get(chat.key(view)))
  const changes = useStore(chat.changes.store, (s) => changesOf(s, view))
  const me = view.group.myMemberId
  return useMemo(() => channel && changes ? { ...channel, copy: withChanges(channel.copy, changes, me) } : channel, [channel, changes, me])
}
