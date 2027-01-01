import { create } from 'zustand'
import { confirmNavigation } from '../services/navigationGuards'
import { useAppStore } from './appStore'
import { useBotsStore } from './botsStore'
import { useGroupsStore, type Panel } from './groupsStore'
import { openReplies } from './groupReplies'
import { openPrivate } from './privateConversations'
import { closeRailPages } from '../lib/railPages'

/** How long a bot being opened waits for its messages before it opens without them (see `openingBotId`). */
export const OPEN_BOT_HOLD_MS = 1000
interface ChatsState {
  profileId: string | null
  /** The bot whose chat is open. */
  activeBotId: string | null
  /**
   * A bot being opened whose messages are not here yet (`openBot`). Its face shows as chosen at once while the pane
   * goes on showing what it showed, so the bot never opens on an empty "Loading messages…" chat.
   */
  openingBotId: string | null
  /**
   * A thread of `activeBotId`'s opened in its chat pane (lib/botThread.ts): the pane shows that thread under the bot's
   * header while the sidebar stays on Chats. Opening any bot or Group ends it.
   */
  botThread: { botId: string; threadId: string } | null
  /** Create or join a Group is open. */
  newChatOpen: boolean
  activate(profileId: string): void
  openGroup(groupId: string, channelId?: string, panel?: Panel): Promise<void>
  /** Opens a channel, and beside it the private conversation given. */
  openGroupPlace(at: { groupId: string; channelId: string; conversationId?: string; parentId?: string }): Promise<void>
  openGroupReceipt(groupId: string, channelId: string | undefined, active: () => boolean, joinedMemberId: string): Promise<boolean>
  openBot(botId: string): Promise<void>
}
// Fence async navigation into or out of a Group. A window without Groups keeps its own ordering.
let selection = 0
/** Snapshot intent without starting another navigation until a receipt is ready. */
export function captureChatSelection() {
  const choice = selection
  return () => choice === selection
}
export const beginChoice = () => useGroupsStore.getState().connected ? ++selection : selection
let stopOpenBot: (() => void) | undefined
let stopOpenGroup: (() => void) | undefined
export const useChatsStore = create<ChatsState>((set, get) => ({
  profileId: null, activeBotId: null, openingBotId: null, botThread: null, newChatOpen: false,
  activate(profileId) {
    if (get().profileId === profileId) return
    selection++
    useGroupsStore.getState().activate(profileId)
    set({ profileId, activeBotId: null, openingBotId: null, botThread: null, newChatOpen: false })
    useBotsStore.getState().activate(profileId)
    // A bot's notification was clicked: open its chat.
    stopOpenBot?.()
    stopOpenBot = window.mousse?.app?.onOpenBot?.((botId) => { void get().openBot(botId) })
    // The same for a Group message: open its channel.
    stopOpenGroup?.()
    stopOpenGroup = window.mousse?.app?.onOpenGroup?.((at) => { void get().openGroupPlace(at) })
  },
  async openGroupPlace({ groupId, channelId, conversationId, parentId }) {
    await get().openGroup(groupId, channelId)
    const { target } = useGroupsStore.getState()
    // Not where the person chose to stay, or went meanwhile.
    if (target?.groupId !== groupId || target.channelId !== channelId) return
    if (conversationId !== undefined) openPrivate({ groupId, channelId, conversationId })
    else if (parentId !== undefined) openReplies({ groupId, channelId, messageId: parentId })
  },
  async openGroup(groupId, channelId, panel) {
    const groups = useGroupsStore.getState()
    if (!groups.connected || groups.profile !== get().profileId) return
    const choice = beginChoice()
    if (!await confirmNavigation() || choice !== selection || groups.groups !== useGroupsStore.getState().groups) return
    useAppStore.getState().setSidebarMode('chats')
    // A notification can be clicked while Usage, Automations or Settings covers the chats.
    closeRailPages()
    set({ activeBotId: null, openingBotId: null, botThread: null })
    await groups.open(groupId, channelId, panel)
  },
  async openGroupReceipt(groupId, channelId, active, joinedMemberId) {
    const groups = useGroupsStore.getState()
    const choice = beginChoice()
    const current = () => active() && choice === selection && groups.profile === get().profileId
    if (!groups.join?.current()) return false
    if (!current() || !await confirmNavigation()) return false
    if (!await groups.openReceipt(groupId, channelId, current, joinedMemberId) || !current()) return false
    useAppStore.getState().setChatsSidebarSectionCollapsed('groups', false)
    useAppStore.getState().setSidebarMode('chats')
    set({ activeBotId: null, openingBotId: null, botThread: null })
    return true
  },
  async openBot(botId) {
    const choice = beginChoice()
    if (botId !== get().activeBotId && !await confirmNavigation()) return
    if (choice !== selection) return
    useAppStore.getState().setSidebarMode('chats')
    // Marked unread lasts until the chat is opened here.
    if (useBotsStore.getState().marks[botId]?.unread) void useBotsStore.getState().setMark(botId, 'unread', false)
    const show = () => {
      // Only now: a Group left while the bot's messages load would show the screen of no chat, which offers a new bot.
      useGroupsStore.getState().leave()
      if (botId !== get().activeBotId) useBotsStore.setState({ aboutOpen: false, error: null })
      set({ activeBotId: botId, openingBotId: null, botThread: null })
    }
    if (botId === get().activeBotId || useBotsStore.getState().chats[botId]) {
      show()
      await useBotsStore.getState().loadChat(botId)
      return
    }
    // Its messages are not here yet: held until they are, for at most OPEN_BOT_HOLD_MS (then it opens saying they
    // are loading). A click on another bot meanwhile replaces it.
    set({ openingBotId: botId })
    const load = useBotsStore.getState().loadChat(botId)
    await Promise.race([load, new Promise((resolve) => setTimeout(resolve, OPEN_BOT_HOLD_MS))])
    if (get().openingBotId !== botId) return
    show()
    await load
  }
}))

/** A bot's own Agent settings. They are a panel of its chat, which opens first. */
export async function openBotSettings(botId: string): Promise<void> {
  await useChatsStore.getState().openBot(botId)
  if (useChatsStore.getState().activeBotId === botId) useBotsStore.setState({ aboutOpen: true })
}

// A bot of another computer that leaves the list (this device lost access to it) closes its chat here, with the thread
// of it shown in the pane.
useBotsStore.subscribe((next, previous) => {
  if (next.bots === previous.bots) return
  const { activeBotId } = useChatsStore.getState()
  if (!activeBotId || next.bots.some((bot) => bot.id === activeBotId)) return
  if (previous.bots.some((bot) => bot.id === activeBotId && bot.lives)) useChatsStore.setState({ activeBotId: null, botThread: null })
})
