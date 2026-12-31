import { create } from 'zustand'

/** The message whose replies are open beside its channel. Every opening is another one, so its box gets the keyboard again. */
export type RepliesAt = {
  groupId: string
  channelId: string
  messageId: string
  /** The one of them that it was opened from. */
  reply?: string
}
export const useReplies = create<{ at?: RepliesAt }>(() => ({}))
export const openReplies = (at: RepliesAt | undefined) => useReplies.setState({ at: at && { ...at } })
/** Whether the replies to this message are open. */
export const repliesOpen = (channelId: string, messageId: string) => {
  const { at } = useReplies.getState()
  return at?.channelId === channelId && at.messageId === messageId
}

const REPLIES = 'replies:'
/** The place of the box under a message's replies, which has a draft and files of its own (`ProfileChat.privateKey`). */
export const repliesBox = (messageId: string) => REPLIES + messageId
/** The others with a place are of private conversations. */
export const isRepliesBox = (place: string | undefined) => !!place?.startsWith(REPLIES)
