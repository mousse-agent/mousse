import { useEffect, useMemo, useState } from 'react'
import { qualifyId } from '../../shared/threadRef'
import type { ThreadSearchResult } from '../../shared/types'
import { MESSAGE_SEARCH_MIN_LENGTH } from '../commands/paletteItems'
import { THREAD_SEARCH_DEBOUNCE_MS } from '../lib/threadSearchSkipped'

/** Threads one sidebar search may name: every thread of a large profile. */
const MATCH_LIMIT = 5000

/** A personal bot matched by sidebar search (with the matched message when it matched in chat history). */
export interface BotSidebarMatch {
  botId: string
  messageId?: string
  snippet?: string
}

export interface SidebarSearchMatches {
  threadIds: ReadonlySet<string>
  botMatches: ReadonlyMap<string, BotSidebarMatch>
}

const EMPTY_THREADS: ReadonlySet<string> = new Set()
const EMPTY_BOTS: ReadonlyMap<string, BotSidebarMatch> = new Map()
const EMPTY: SidebarSearchMatches = { threadIds: EMPTY_THREADS, botMatches: EMPTY_BOTS }

function extractMatches(results: readonly ThreadSearchResult[]): SidebarSearchMatches {
  const threadIds = new Set<string>()
  const botMatches = new Map<string, BotSidebarMatch>()
  for (const hit of results) {
    if (hit.botId) {
      const localBotId = hit.node ? qualifyId(hit.node, hit.botId) : hit.botId
      const existing = botMatches.get(localBotId)
      if (!existing || (!existing.messageId && hit.messageId)) {
        botMatches.set(localBotId, {
          botId: localBotId,
          ...(hit.messageId ? { messageId: hit.messageId } : {}),
          ...(hit.snippet ? { snippet: hit.snippet } : {})
        })
      }
      continue
    }
    threadIds.add(hit.threadId)
  }
  return { threadIds, botMatches }
}

/**
 * The threads and personal bots whose messages (or metadata+messages) match `query`, for the sidebar search fields:
 * this computer's, and those of the user's other computers. Asked after typing pauses, as two searches: this computer's
 * answers at once, the other computers' when they do, so a slow computer never holds this one's matches. Each answer
 * stays until its next one arrives, so rows do not blink while a search runs.
 */
export function useSidebarSearchMatches(query: string): SidebarSearchMatches {
  const text = query.trim()
  const [local, setLocal] = useState<SidebarSearchMatches>(EMPTY)
  const [others, setOthers] = useState<SidebarSearchMatches>(EMPTY)
  useEffect(() => {
    if (text.length < MESSAGE_SEARCH_MIN_LENGTH) {
      setLocal(EMPTY)
      setOthers(EMPTY)
      return
    }
    let current = true
    const ask = (set: (matches: SidebarSearchMatches) => void, options: { perThread: true; others?: true }) =>
      window.mousse.threads.search(text, MATCH_LIMIT, options).then(
        (answer) => {
          if (current) set(extractMatches(answer.results))
        },
        () => {
          if (current) set(EMPTY)
        }
      )
    const timer = setTimeout(() => {
      void ask(setLocal, { perThread: true })
      void ask(setOthers, { perThread: true, others: true })
    }, THREAD_SEARCH_DEBOUNCE_MS)
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [text])
  return useMemo(() => {
    if (!others.threadIds.size && !others.botMatches.size) return local
    if (!local.threadIds.size && !local.botMatches.size) return others
    const threadIds = new Set([...local.threadIds, ...others.threadIds])
    const botMatches = new Map(local.botMatches)
    for (const [id, match] of others.botMatches) if (!botMatches.has(id)) botMatches.set(id, match)
    return { threadIds, botMatches }
  }, [local, others])
}

/** Convenience wrapper returning only matching thread IDs. */
export function useThreadMessageMatches(query: string): ReadonlySet<string> {
  return useSidebarSearchMatches(query).threadIds
}
