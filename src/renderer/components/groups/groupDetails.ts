import { create } from 'zustand'
import { onPermissionsForgotten } from '../../stores/groupPermissions'
import { useGroupsStore, type GroupView } from '../../stores/groupsStore'
import type { BotPage } from './GroupBotSheet'

/** The details of a person or a bot, beside the messages. */
type Details = { groupId: string; memberId: string } | { groupId: string; botId: string; page?: BotPage }
/** The sheet that adds a bot of this person's own. `bot`: the one it opens with. `added` hears its ID in the Group. */
type Adding = { groupId: string; add: true; bot?: string; added?(botId: string): void } | { groupId: string; reviewId: string }
type Sheet = { at?: Details | Adding; /** The channel that was on screen. */ channelId?: string; adding?: boolean; addingOn?: string }

/** What is open about somebody in a Group. */
export const useBotSheet = create<Sheet>(() => ({}))
export const openBotSheet = (at: Sheet['at']) =>
  useBotSheet.setState({ at, channelId: useGroupsStore.getState().view?.channel.channelId, adding: false, addingOn: undefined })

const isDetails = (at: Details | Adding): at is Details => 'memberId' in at || 'botId' in at
/** Whose details are open in this channel. They are of the one they were opened in. */
export const useDetails = ({ group, channel }: GroupView) =>
  useBotSheet(({ at, channelId = channel.channelId }) => (at && isDetails(at) && at.groupId === group.groupId && channelId === channel.channelId ? at : undefined))
export function closeDetails() {
  const { at } = useBotSheet.getState()
  if (at && isDetails(at)) openBotSheet(undefined)
}

onPermissionsForgotten(({ account }) => {
  if (account && useBotSheet.getState().at) openBotSheet(undefined)
})
