import type { ChatMessage } from '../../shared/types'
import { modelFacingReplyText } from '../../shared/applets'

/** Presentation-only kinds that never belong in model conversation history. */
const NON_MODEL_KINDS: ReadonlySet<string> = new Set([
  'thinking',
  'context_handoff',
  'context_cleared',
  'context_compaction',
  'provider_retry'
])

/**
 * Whether `message` is a model-delivered conversation entry (user prompt, accepted steer, or assistant reply).
 * Excludes hidden/undone rows, in-flight streaming rows, restart-unsent rows, Forget-scoped `ownerRelay` rows,
 * thread-launch / secret-share notes, and presentation-only cards.
 */
export function isModelDeliveredMessage(message: ChatMessage): boolean {
  if (message.role !== 'user' && message.role !== 'assistant') return false
  if (message.hidden || message.streaming || message.notSent) return false
  if (message.ownerRelay || message.launchedThread || message.secretShare) return false
  if (message.kind && NON_MODEL_KINDS.has(message.kind)) return false
  return Boolean(modelFacingReplyText(message).trim() || message.images?.length)
}

/**
 * Returns the immutable `ChatMessage.id` of the latest model-delivered entry (optionally strictly before
 * `beforeEntryId`), stopping hard at any `/clear` (`context_cleared`) row. Returns `null` when none exists.
 * Skips the record of a person's answers to the agent's questions and approvals (`questionAnswers`): the agent got
 * them as a tool result, so its session never holds that row, and an approval answered between turns (a background
 * task's) does not read as an edit of the conversation.
 */
export function latestModelHeadEntryId(
  messages: readonly ChatMessage[],
  beforeEntryId?: string
): string | null {
  let end = messages.length
  if (beforeEntryId !== undefined) {
    const index = messages.findIndex((message) => message.id === beforeEntryId)
    if (index >= 0) end = index
  }
  for (let index = end - 1; index >= 0; index -= 1) {
    const message = messages[index]!
    if (message.kind === 'context_cleared') return null
    if (isModelDeliveredMessage(message) && !message.questionAnswers?.length) return message.id
  }
  return null
}

export interface SliceTransferBlock {
  label: string
  body: string
}

export interface SliceRecentExchangesInput {
  messages: readonly ChatMessage[]
  /** Exclude this entry and anything after it (typically the current turn's user message). */
  beforeEntryId?: string
  /** Combined character budget for the rendered prompt block (after reserving the current request). */
  budgetChars: number
  /** Hidden approval decision notes that must always be included first. */
  approvalNotes?: readonly string[]
  /** Pending fork / merge-back transfer blocks that must always be included first. */
  transfers?: readonly SliceTransferBlock[]
}

export interface SliceRecentExchangesResult {
  promptBlock: string
  includedEntryIds: string[]
  omittedCount: number
  usedChars: number
}

interface Exchange {
  entries: ChatMessage[]
  rendered: string
}

function renderEntry(message: ChatMessage): string {
  const role = message.role === 'user' ? 'User' : 'Assistant'
  const text = modelFacingReplyText(message).trim()
  const imageNote = message.images?.length ? ` [${message.images.length} image attachment${message.images.length === 1 ? '' : 's'}]` : ''
  return `${role}: ${text}${imageNote}`.trim()
}

function truncateToChars(text: string, limit: number): string {
  if (limit <= 0) return ''
  if (text.length <= limit) return text
  const marker = '\n… [truncated] …\n'
  if (limit <= marker.length + 16) return text.slice(0, limit)
  const head = Math.floor((limit - marker.length) * 0.65)
  const tail = limit - marker.length - head
  return `${text.slice(0, head)}${marker}${text.slice(text.length - tail)}`
}

/**
 * Pure, deterministic cold-restore / fallback history slicer on `ChatMessage[]`.
 * - Stops hard at the latest `/clear` (`context_cleared`) row.
 * - Filters strictly through `isModelDeliveredMessage` (never leaks `ownerRelay`, `notSent`, `hidden`, etc.).
 * - Always includes `approvalNotes` and `transfers` first inside the combined budget.
 * - Walks backward by whole user+assistant exchanges to fit the remaining budget.
 */
export function sliceRecentExchanges(input: SliceRecentExchangesInput): SliceRecentExchangesResult {
  const budget = Math.max(0, Math.floor(input.budgetChars))
  let end = input.messages.length
  if (input.beforeEntryId !== undefined) {
    const idx = input.messages.findIndex((message) => message.id === input.beforeEntryId)
    if (idx >= 0) end = idx
  }

  let start = 0
  for (let index = end - 1; index >= 0; index -= 1) {
    if (input.messages[index]!.kind === 'context_cleared') {
      start = index + 1
      break
    }
  }

  const eligible: ChatMessage[] = []
  for (let index = start; index < end; index += 1) {
    const message = input.messages[index]!
    if (isModelDeliveredMessage(message)) eligible.push(message)
  }

  // Group into whole exchanges: each non-steered user message starts a new exchange.
  const exchanges: Exchange[] = []
  for (const message of eligible) {
    const startsNew = message.role === 'user' && !message.steered
    if (exchanges.length === 0 || startsNew) {
      exchanges.push({ entries: [message], rendered: renderEntry(message) })
    } else {
      const current = exchanges[exchanges.length - 1]!
      current.entries.push(message)
      current.rendered = `${current.rendered}\n\n${renderEntry(message)}`
    }
  }

  const preambleSections: string[] = []
  const notes = (input.approvalNotes ?? []).map((note) => note.trim()).filter(Boolean)
  if (notes.length) {
    preambleSections.push(`<approval_decisions>\n${notes.join('\n\n')}\n</approval_decisions>`)
  }
  for (const transfer of input.transfers ?? []) {
    const body = transfer.body.trim()
    if (!body) continue
    preambleSections.push(`<transfer label="${transfer.label.replace(/"/g, '&quot;')}">\n${body}\n</transfer>`)
  }

  const preamble = preambleSections.join('\n\n')
  let remaining = Math.max(0, budget - preamble.length - (preamble.length > 0 ? 2 : 0))

  const selectedExchanges: Exchange[] = []
  const historyHeader = '<recent_conversation>\n'
  const historyFooter = '\n</recent_conversation>'
  const wrapperOverhead = historyHeader.length + historyFooter.length

  if (exchanges.length > 0 && remaining > wrapperOverhead) {
    let historyBudget = remaining - wrapperOverhead
    for (let index = exchanges.length - 1; index >= 0; index -= 1) {
      const exchange = exchanges[index]!
      const sep = selectedExchanges.length > 0 ? 2 : 0
      const cost = exchange.rendered.length + sep
      if (cost <= historyBudget) {
        selectedExchanges.unshift(exchange)
        historyBudget -= cost
      } else if (selectedExchanges.length === 0 && historyBudget > 32) {
        // Fit a truncated copy of the most recent exchange rather than dropping all history.
        selectedExchanges.unshift({
          entries: exchange.entries,
          rendered: truncateToChars(exchange.rendered, historyBudget)
        })
        historyBudget = 0
        break
      } else {
        break
      }
    }
    remaining = historyBudget
  }

  const includedEntryIds = selectedExchanges.flatMap((exchange) => exchange.entries.map((entry) => entry.id))
  const omittedCount = eligible.length - includedEntryIds.length

  const parts: string[] = []
  if (preamble) parts.push(preamble)
  if (selectedExchanges.length > 0) {
    const omittedNotice = omittedCount > 0 ? `[${omittedCount} earlier message${omittedCount === 1 ? '' : 's'} omitted]\n\n` : ''
    parts.push(`${historyHeader}${omittedNotice}${selectedExchanges.map((exchange) => exchange.rendered).join('\n\n')}${historyFooter}`)
  }

  const promptBlock = parts.join('\n\n')
  return {
    promptBlock,
    includedEntryIds,
    omittedCount,
    usedChars: promptBlock.length
  }
}
