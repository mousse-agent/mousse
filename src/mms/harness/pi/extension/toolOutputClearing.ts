import type { ContextEditEntryDraft, ContextUsage, TurnEndEvent } from '@earendil-works/pi-coding-agent'

/**
 * Tool-output clearing: once a thread's context passes half its window, the results of older tool calls are replaced
 * by a short note, without a model call. The call itself (name and arguments) stays, so the model knows what it ran
 * and can run it again; the most recent results and those of the step that just ended always stay.
 *
 * Clearing changes the context the provider has cached from the first cleared result on, so it happens in large
 * batches: only when it frees at least a tenth of the window, and then every result it may clear at once. Between
 * batches the context only grows at its end, and the cache holds. Every size scales with the model's window.
 */

export const TOOL_OUTPUT_CLEARED_TEXT = '[output cleared to save context — call the tool again if you need it]'

/** Clearing starts once the context passes this share of the window. */
export const TOOL_OUTPUT_CLEARING_TRIGGER = 0.5
/** A clearing frees at least this share of the window, or does not happen. */
export const TOOL_OUTPUT_CLEARING_MIN_FREED = 0.1
/** This many of the most recent results always stay. */
export const TOOL_OUTPUT_CLEARING_KEEP_RECENT = 4
/** A result this small (in tokens) stays: clearing it would save next to nothing. */
const MIN_CLEARED_RESULT_TOKENS = 100
/** What the note costs in place of a result. */
const NOTE_TOKENS = Math.ceil(TOOL_OUTPUT_CLEARED_TEXT.length / 4)

/** One tool result of the context, oldest first. */
export interface ToolResultSize {
  id: string
  tokens: number
  /** A result of the step that just ended: the model has not seen it yet. */
  current: boolean
  /** Already replaced by the note. */
  cleared: boolean
}

/**
 * The results to clear now, oldest first: none until the context reaches the trigger, then every result older than
 * the most recent ones that is worth clearing, provided they free at least the minimum together.
 */
export function planToolOutputClearing(input: {
  results: readonly ToolResultSize[]
  contextTokens: number
  contextWindow: number
  keepRecent?: number
}): string[] {
  const { results, contextTokens, contextWindow } = input
  if (!(contextWindow > 0) || !Number.isFinite(contextTokens)) return []
  if (contextTokens < contextWindow * TOOL_OUTPUT_CLEARING_TRIGGER) return []
  const live = results.filter((result) => !result.cleared)
  const keep = Math.max(0, input.keepRecent ?? TOOL_OUTPUT_CLEARING_KEEP_RECENT)
  const kept = new Set(keep > 0 ? live.slice(-keep).map((result) => result.id) : [])
  const chosen = live.filter((result) => !result.current && !kept.has(result.id) && result.tokens >= MIN_CLEARED_RESULT_TOKENS)
  const freed = chosen.reduce((sum, result) => sum + result.tokens - NOTE_TOKENS, 0)
  return freed >= contextWindow * TOOL_OUTPUT_CLEARING_MIN_FREED ? chosen.map((result) => result.id) : []
}

/** Characters of text, and a fixed share for an image, as Pi estimates them. */
function contentChars(content: unknown): number {
  if (typeof content === 'string') return content.length
  if (!Array.isArray(content)) return 0
  let chars = 0
  for (const block of content as Array<{ type?: string; text?: string; thinking?: string; name?: string; arguments?: unknown }>) {
    if (block.type === 'text' && typeof block.text === 'string') chars += block.text.length
    else if (block.type === 'thinking' && typeof block.thinking === 'string') chars += block.thinking.length
    else if (block.type === 'toolCall') chars += (block.name?.length ?? 0) + JSON.stringify(block.arguments ?? {}).length
    else if (block.type === 'image') chars += 4800
  }
  return chars
}

function isCleared(content: unknown): boolean {
  if (typeof content === 'string') return content === TOOL_OUTPUT_CLEARED_TEXT
  return Array.isArray(content) && content.length === 1 &&
    (content[0] as { type?: string; text?: string }).type === 'text' && (content[0] as { text?: string }).text === TOOL_OUTPUT_CLEARED_TEXT
}

/**
 * Pi's `turn_end`: the context edits that clear older tool results, or none. `usage` is Pi's measure of the context
 * (the provider's count of the last request plus an estimate of what came after it). Pi estimates sizes as four
 * characters a token, which undercounts many local models on code; the measure, when there is one, scales the
 * estimates. `sizeTokens`: the thread's Compact context size, when it is smaller than the model's window.
 */
export function toolOutputClearingEdits(
  event: Pick<TurnEndEvent, 'context' | 'toolResultEntryIds'>,
  usage: ContextUsage | undefined,
  sizeTokens?: number
): ContextEditEntryDraft[] {
  const modelWindow = usage?.contextWindow ?? 0
  const window = sizeTokens && sizeTokens > 0 && modelWindow > 0 ? Math.min(modelWindow, sizeTokens) : modelWindow
  if (!(window > 0)) return []
  const estimated = event.context.llmMessages.reduce((sum, message) => sum + Math.ceil(contentChars(message.content) / 4), 0)
  const measured = usage?.tokens ?? undefined
  const scale = measured && estimated > 0 ? Math.min(4, Math.max(1, measured / estimated)) : 1
  const current = new Set(event.toolResultEntryIds)
  const results: ToolResultSize[] = []
  for (const entry of event.context.contextEntries) {
    const message = entry.messages[0]
    if (entry.sourceEntry.type !== 'message' || entry.messages.length !== 1 || message?.role !== 'toolResult') continue
    results.push({
      id: entry.sourceEntry.id,
      tokens: Math.ceil((contentChars(message.content) / 4) * scale),
      current: current.has(entry.sourceEntry.id),
      cleared: isCleared(message.content)
    })
  }
  return planToolOutputClearing({ results, contextTokens: measured ?? estimated, contextWindow: window })
    .map((targetId) => ({ type: 'context_edit' as const, targetId, replacement: { content: TOOL_OUTPUT_CLEARED_TEXT } }))
}
