import { create } from 'zustand'
import { useChatsStore } from '../../stores/chatsStore'
import { useGroupsStore, type Panel } from '../../stores/groupsStore'

export type GroupSection = 'general' | 'people' | 'roles' | 'bots' | 'permissions' | 'advanced'

/** The part of Group settings that is open. */
export const useGroupSection = create<{ section: GroupSection }>(() => ({ section: 'general' }))

/** Opens something of a Group and stays in the channel that is open, when it is one of that Group. */
export function openInGroup(groupId: string, panel: Panel, section: GroupSection = 'general') {
  const { target } = useGroupsStore.getState()
  useGroupSection.setState({ section })
  const channelId = target?.groupId === groupId ? target.channelId || undefined : undefined
  return useChatsStore.getState().openGroup(groupId, channelId, panel)
}
