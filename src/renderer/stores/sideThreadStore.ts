import { create } from 'zustand'
import type { Thread } from '../../shared/types'
import { useAppStore } from './appStore'
import { nativeSubagentInPanel, useNativeSubagentViewStore, type NativeSubagentView } from './nativeSubagentViewStore'
import { useNativeSubagents } from '../hooks/useNativeSubagents'
import { cardTitle } from '../chat/components/agent-elements/tools/subagent-card-logic'

/**
 * Which thread each host shows in its side panel:
 * - `subagentByParent`: for an agent thread, the subagent open beside it in `MainViewPanel` (`mainView: 'subagent'`).
 * - `botThreadByBot`: for a personal bot chat, the thread open beside it in `BotSidePanel` (`view: 'thread'`).
 * Opening another thread for the same host swaps the entry rather than stacking panels.
 */
interface SideThreadState {
  subagentByParent: Readonly<Record<string, string>>
  botThreadByBot: Readonly<Record<string, string>>
  /** Bumped each time a bot side thread is opened, so the panel opens/focuses even for the same thread id. */
  botThreadSeq: Readonly<Record<string, number>>
  openSubagent: (parentThreadId: string, childThreadId: string) => void
  closeSubagent: (parentThreadId: string) => void
  openBotThread: (botId: string, threadId: string) => void
  closeBotThread: (botId: string) => void
  clear: () => void
}

export const useSideThreadStore = create<SideThreadState>((set) => ({
  subagentByParent: {},
  botThreadByBot: {},
  botThreadSeq: {},
  openSubagent: (parentThreadId, childThreadId) => set((state) => ({
    subagentByParent: { ...state.subagentByParent, [parentThreadId]: childThreadId }
  })),
  closeSubagent: (parentThreadId) => set((state) => {
    if (!(parentThreadId in state.subagentByParent)) return state
    const subagentByParent = { ...state.subagentByParent }
    delete subagentByParent[parentThreadId]
    return { subagentByParent }
  }),
  openBotThread: (botId, threadId) => set((state) => ({
    botThreadByBot: { ...state.botThreadByBot, [botId]: threadId },
    botThreadSeq: { ...state.botThreadSeq, [botId]: (state.botThreadSeq[botId] ?? 0) + 1 }
  })),
  closeBotThread: (botId) => set((state) => {
    if (!(botId in state.botThreadByBot)) return state
    const botThreadByBot = { ...state.botThreadByBot }
    delete botThreadByBot[botId]
    return { botThreadByBot }
  }),
  clear: () => set({ subagentByParent: {}, botThreadByBot: {}, botThreadSeq: {} })
}))

// Switching profiles clears any side threads open from the previous profile.
useAppStore.subscribe((state, previous) => {
  if (state.profileId !== previous.profileId) useSideThreadStore.getState().clear()
})

/**
 * The subagent open beside `parentThreadId`, if any, with its best known title: a Mousse subagent's thread, or a native
 * subagent (`native`, which has no thread).
 */
export function useOpenSubagent(parentThreadId: string | null): { id: string; title: string; thread?: Thread; native?: NativeSubagentView } | undefined {
  const native = useNativeSubagentViewStore((state) => nativeSubagentInPanel(state.open, parentThreadId))
  const nativeCards = useNativeSubagents(native && !native.workflowAgent ? parentThreadId : null)
  const childId = useSideThreadStore((state) => (parentThreadId ? state.subagentByParent[parentThreadId] : undefined))
  const thread = useAppStore((state) => (childId ? state.threads.find((entry) => entry.id === childId) : undefined))
  const summaryTitle = useAppStore((state) => {
    if (!childId || !parentThreadId) return undefined
    const list = state.subagentsByParent[parentThreadId]
    return list?.find((entry) => entry.childThreadId === childId || entry.computer?.ref === childId)?.title
  })
  if (native) {
    const card = nativeCards.find((entry) => entry.toolCallId === native.toolCallId)
    const title = native.workflowAgent?.label || (card ? cardTitle(card) : 'Subagent')
    return { id: native.workflowAgent ? `${native.toolCallId}\n${native.workflowAgent.agentId}` : native.toolCallId, title, native }
  }
  if (!childId || !parentThreadId) return undefined
  const title = thread?.name.trim() || summaryTitle?.trim() || 'Subagent'
  return { id: childId, title, ...(thread ? { thread } : {}) }
}

/** The thread open in `botId`'s side panel, if any. */
export function useOpenBotSideThread(botId: string): string | undefined {
  return useSideThreadStore((state) => state.botThreadByBot[botId])
}
