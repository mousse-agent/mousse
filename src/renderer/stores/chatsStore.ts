import { create } from 'zustand'
import type { ChatConversation, ChatCreateInput, ChatsSnapshot } from '../../shared/chats'
import type { BotId } from '../../shared/net'
import type { ChatNetworkBinding } from '../../shared/chatsNetwork'
import { confirmNavigation } from '../services/navigationGuards'
import { useAppStore } from './appStore'
import { useBotsStore } from './botsStore'
import { useGroupsStore, type Panel } from './groupsStore'
import { keepEqual } from '../lib/keepEqual'

const EMPTY: ChatsSnapshot = { agents: [], chats: [], devices: [] }
/** How long a bot being opened waits for its messages before it opens without them (see `openingBotId`). */
export const OPEN_BOT_HOLD_MS = 1000
interface ChatsState {
  profileId: string | null
  snapshot: ChatsSnapshot
  conversation: ChatConversation | null
  activeChatId: string | null
  /** The bot whose chat is open. A chat and a bot are never open together. */
  activeBotId: string | null
  /**
   * A bot being opened whose messages are not here yet (`openBot`). Its face shows as chosen at once while the pane
   * goes on showing what it showed, so the bot never opens on an empty "Loading messages…" chat.
   */
  openingBotId: string | null
  /**
   * A thread of `activeBotId`'s opened in its chat pane (lib/botThread.ts): the pane shows that thread under the bot's
   * header while the sidebar stays on Chats. Opening any bot or chat ends it.
   */
  botThread: { botId: string; threadId: string } | null
  error: string | null
  /** What set `error`: a background refresh clears only its own, never an action's. */
  errorSource: 'refresh' | 'action' | null
  loading: boolean
  newChatOpen: boolean
  newChatKind: 'direct' | 'group' | 'createGroup'
  drafts: Record<string, string>
  activate(profileId: string): void
  refresh(): Promise<void>
  openGroup(groupId: string, channelId?: string, panel?: Panel): Promise<void>
  openGroupReceipt(groupId: string, channelId: string | undefined, active: () => boolean, joinedMemberId?: string): Promise<boolean>
  openChat(chatId: string): Promise<void>
  openBot(botId: string): Promise<void>
  create(input: ChatCreateInput): Promise<void>
  send(text: string, mentions?: BotId[]): Promise<void>
  publish(): Promise<void>
  loadMore(): Promise<void>
  cancel(): Promise<void>
  setDraft(chatId: string, draft: string): void
}
const pendingSends = new Map<string, { text: string; clientMessageId: string; mentions?: BotId[] }>()
const pendingPublications = new Map<string, string>()
let epoch = 0
// Fence async navigation into or out of a Group. Legacy-only sessions keep their own ordering.
let selection = 0
/** Snapshot intent without starting another navigation until a receipt is ready. */
export function captureChatSelection() {
  const choice = selection
  return () => choice === selection
}
const beginChoice = () => useGroupsStore.getState().connected ? ++selection : selection
let stopOpenBot: (() => void) | undefined
let refreshOperation: Promise<void> | undefined
/** A refresh was asked for while one ran: it may have read the chats before the change that asked, so it runs once more. */
let refreshAgain = false
// Polling still checks current authorization and metadata. I retain only the
// already fetched original prefix when the fresh first page proves it unchanged.
function retainLoadedPages(current: ChatConversation | null, fresh: ChatConversation): ChatConversation {
  const held = current?.network, next = fresh.network
  if (!current || current.id !== fresh.id || !held || !next || !held.head || !next.head ||
      held.records.length <= next.records.length || held.records.length > 2048 || next.records.length === 0 ||
      JSON.stringify(held.binding) !== JSON.stringify(next.binding) ||
      held.head.epoch !== next.head.epoch || held.cursor.epoch !== next.head.epoch ||
      next.head.seq < held.head.seq || next.head.seq < held.cursor.seq ||
      JSON.stringify(held.records.slice(0, next.records.length)) !== JSON.stringify(next.records)) return fresh
  return { ...fresh, network: { ...next, records: held.records, cursor: held.cursor,
    nextAfter: held.cursor.seq < next.head.seq ? held.cursor : undefined } }
}
const errorText = (error: unknown) => error instanceof Error ? error.message : String((error as { message?: string })?.message ?? error)
/** The error of something the person did, which a later background refresh leaves on screen. */
export const actionError = (error: unknown, prefix = '') => ({ error: `${prefix}${errorText(error)}`, errorSource: 'action' as const })
export const useChatsStore = create<ChatsState>((set, get) => ({
  profileId: null, snapshot: EMPTY, conversation: null, activeChatId: null, activeBotId: null, openingBotId: null, botThread: null, error: null, errorSource: null,
  loading: false, newChatOpen: false, newChatKind: 'direct', drafts: {},
  activate(profileId) {
    if (get().profileId === profileId) return
    epoch += 1
    selection++
    useGroupsStore.getState().activate(profileId)
    pendingSends.clear()
    pendingPublications.clear()
    refreshOperation = undefined
    refreshAgain = false
    set({ profileId, snapshot: EMPTY, conversation: null, activeChatId: null, activeBotId: null, openingBotId: null, botThread: null, error: null, errorSource: null, loading: false,
      newChatOpen: false, newChatKind: 'direct', drafts: {} })
    useBotsStore.getState().activate(profileId)
    // A bot's notification was clicked: open its chat.
    stopOpenBot?.()
    stopOpenBot = window.mousse?.app?.onOpenBot?.((botId) => { void get().openBot(botId) })
  },
  async refresh() {
    if (refreshOperation) {
      refreshAgain = true
      return refreshOperation
    }
    const owner = epoch
    const operation = (async () => {
      try {
        const snapshot = await window.mousse.platformRequest.request<ChatsSnapshot>('chats.snapshot', {})
        if (owner !== epoch) return
        // A list that changed nothing keeps the one held, so nothing renders again.
        set({ snapshot: keepEqual(get().snapshot, snapshot), ...(get().errorSource === 'refresh' ? { error: null, errorSource: null } : {}) })
        const chatId = get().activeChatId
        if (chatId) {
          const conversation = await window.mousse.platformRequest.request<ChatConversation>('chats.get', { chatId })
          if (owner === epoch && get().activeChatId === chatId) set({ conversation: keepEqual(get().conversation, retainLoadedPages(get().conversation, conversation)) })
        }
      } catch (error) {
        if (owner === epoch) {
          const denied = ['forbidden', 'not_member', 'revoked', 'bad_delegation', 'keystore_locked', 'not_enrolled', 'profile_mismatch', 'chat_not_found', 'cancelled', 'disabled'].includes(String((error as { code?: unknown })?.code ?? ''))
          set({ error: errorText(error), errorSource: 'refresh', ...(denied && get().conversation?.network ? { conversation: null } : {}) })
        }
      }
    })()
    refreshOperation = operation
    try { await operation } finally {
      if (refreshOperation === operation) {
        refreshOperation = undefined
        if (refreshAgain && owner === epoch) {
          refreshAgain = false
          void get().refresh()
        }
      }
    }
  },
  async openGroup(groupId, channelId, panel) {
    const groups = useGroupsStore.getState()
    if (!groups.connected || groups.profile !== get().profileId) return
    const choice = beginChoice()
    if (!await confirmNavigation() || choice !== selection || groups.groups !== useGroupsStore.getState().groups) return
    useAppStore.getState().setSidebarMode('chats')
    set({ activeChatId: null, activeBotId: null, openingBotId: null, botThread: null, conversation: null, error: null, errorSource: null, loading: false })
    await groups.open(groupId, channelId, panel)
  },
  async openGroupReceipt(groupId, channelId, active, joinedMemberId) {
    const groups = useGroupsStore.getState()
    const choice = beginChoice()
    const current = () => active() && choice === selection && groups.profile === get().profileId
    if (joinedMemberId === undefined ? !groups.creation : !groups.join?.current()) return false
    if (!current() || !await confirmNavigation()) return false
    if (!await groups.openReceipt(groupId, channelId, current, joinedMemberId) || !current()) return false
    useAppStore.getState().setChatsSidebarSectionCollapsed('groups', false)
    useAppStore.getState().setSidebarMode('chats')
    set({ activeChatId: null, activeBotId: null, openingBotId: null, botThread: null, conversation: null, error: null, errorSource: null, loading: false })
    return true
  },
  async openChat(chatId) {
    const owner = epoch, choice = beginChoice()
    if (chatId !== get().activeChatId && !await confirmNavigation()) return
    if (choice !== selection) return
    useGroupsStore.getState().leave()
    useAppStore.getState().setSidebarMode('chats')
    set({ activeChatId: chatId, activeBotId: null, openingBotId: null, botThread: null, conversation: null, error: null, errorSource: null, loading: true })
    try {
      const conversation = await window.mousse.platformRequest.request<ChatConversation>('chats.get', { chatId })
      if (owner === epoch && get().activeChatId === chatId) set({ conversation, loading: false })
    } catch (error) { if (owner === epoch && get().activeChatId === chatId) set({ ...actionError(error), loading: false }) }
  },
  async openBot(botId) {
    const choice = beginChoice()
    if (botId !== get().activeBotId && !await confirmNavigation()) return
    if (choice !== selection) return
    useGroupsStore.getState().leave()
    useAppStore.getState().setSidebarMode('chats')
    // Marked unread lasts until the chat is opened here.
    if (useBotsStore.getState().marks[botId]?.unread) void useBotsStore.getState().setMark(botId, 'unread', false)
    const show = () => {
      if (botId !== get().activeBotId) useBotsStore.setState({ aboutOpen: false, error: null })
      set({ activeBotId: botId, openingBotId: null, botThread: null, activeChatId: null, conversation: null, error: null, errorSource: null, loading: false })
    }
    if (botId === get().activeBotId || useBotsStore.getState().chats[botId]) {
      show()
      await useBotsStore.getState().loadChat(botId)
      return
    }
    // Its messages are not here yet: held until they are, for at most OPEN_BOT_HOLD_MS (then it opens saying they
    // are loading). A click on another bot, or a chat, meanwhile replaces it.
    set({ openingBotId: botId })
    const load = useBotsStore.getState().loadChat(botId)
    await Promise.race([load, new Promise((resolve) => setTimeout(resolve, OPEN_BOT_HOLD_MS))])
    if (get().openingBotId !== botId) return
    show()
    await load
  },
  async create(input) {
    const choice = beginChoice()
    if (!await confirmNavigation() || choice !== selection) return
    const owner = epoch, from = get().activeChatId
    set({ loading: true, error: null, errorSource: null })
    try {
      const conversation = await window.mousse.platformRequest.request<ChatConversation>('chats.create', input)
      if (owner !== epoch || choice !== selection) return
      useGroupsStore.getState().leave()
      set({ conversation, activeChatId: conversation.id, activeBotId: null, openingBotId: null, botThread: null, newChatOpen: false, loading: false })
      useAppStore.getState().setSidebarMode('chats')
      await get().refresh()
    } catch (error) { if (owner === epoch && choice === selection && get().activeChatId === from) set({ loading: false, ...actionError(error) }) }
  },
  async send(text, mentions) {
    const chatId = get().activeChatId
    if (!chatId) return
    const owner = epoch
    set({ loading: true, error: null, errorSource: null })
    try {
      const pending = pendingSends.get(chatId)
      const selection = mentions ? [...mentions].sort() : undefined
      const admission = pending?.text === text && JSON.stringify(pending.mentions) === JSON.stringify(selection) ? pending : { text, clientMessageId: crypto.randomUUID(), ...(selection ? { mentions: selection } : {}) }
      pendingSends.set(chatId, admission)
      const conversation = await window.mousse.platformRequest.request<ChatConversation>('chats.send', { chatId, ...admission })
      if (owner !== epoch) return
      pendingSends.delete(chatId)
      get().setDraft(chatId, '')
      if (get().activeChatId === chatId) set({ conversation, loading: false })
      await get().refresh()
    } catch (error) { if (owner === epoch && get().activeChatId === chatId) set({ loading: false, ...actionError(error) }) }
  },
  async publish() {
    const conversation = get().conversation
    if (!conversation || conversation.kind !== 'group' || conversation.presentation === 'network' || conversation.network || conversation.run?.state === 'running') return
    const owner = epoch, chatId = conversation.id
    const publicationId = pendingPublications.get(chatId) ?? crypto.randomUUID()
    pendingPublications.set(chatId, publicationId)
    set({ loading: true, error: null, errorSource: null })
    try {
      await window.mousse.platformRequest.request<ChatNetworkBinding>('chats.publish', { chatId, publicationId })
      if (owner !== epoch) return
      pendingPublications.delete(chatId)
      await get().refresh()
      if (owner === epoch) set({ loading: false })
    } catch (error) { if (owner === epoch) set({ loading: false, ...actionError(error, 'Publication needs checking: ') }) }
  },
  async loadMore() {
    const conversation = get().conversation, network = conversation?.network
    if (!conversation || !network?.nextAfter || get().loading) return
    const owner = epoch, chatId = conversation.id, binding = network.binding.publicationId
    set({ loading: true, error: null, errorSource: null })
    try {
      const page = await window.mousse.platformRequest.request<ChatConversation>('chats.get', { chatId, after: network.nextAfter, limit: 128 })
      const current = get().conversation
      if (owner !== epoch || get().activeChatId !== chatId || current?.network?.binding.publicationId !== binding) return
      if (current !== conversation) { set({ loading: false }); return }
      if (!page.network || page.network.binding.publicationId !== binding || page.network.cursor.epoch !== network.cursor.epoch) throw new Error('Conversation changed; refresh it before continuing')
      const records = [...network.records, ...page.network.records]
      if (records.length > 2048) throw new Error('This view has reached 2,048 records. Refresh to start a new page.')
      set({ conversation: { ...page, network: { ...page.network, records } }, loading: false })
    } catch (error) { if (owner === epoch && get().activeChatId === chatId) set({ loading: false, ...actionError(error) }) }
  },
  async cancel() {
    const conversation = get().conversation
    if (!conversation?.run) return
    const owner = epoch
    try {
      const next = await window.mousse.platformRequest.request<ChatConversation>('chats.cancel', { chatId: conversation.id, runId: conversation.run.id })
      if (owner === epoch && get().activeChatId === conversation.id) set({ conversation: next })
    } catch (error) { if (owner === epoch && get().activeChatId === conversation.id) set(actionError(error)) }
  },
  setDraft(chatId, draft) { set((state) => ({ drafts: { ...state.drafts, [chatId]: draft } })) }
}))

// A bot of another computer that leaves the list (this device lost access to it) closes its chat here, with the thread
// of it shown in the pane.
useBotsStore.subscribe((next, previous) => {
  if (next.bots === previous.bots) return
  const { activeBotId } = useChatsStore.getState()
  if (!activeBotId || next.bots.some((bot) => bot.id === activeBotId)) return
  if (previous.bots.some((bot) => bot.id === activeBotId && bot.lives)) useChatsStore.setState({ activeBotId: null, botThread: null })
})
