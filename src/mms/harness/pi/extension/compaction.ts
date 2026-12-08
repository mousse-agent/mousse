import type { AssistantMessage, Message, Model, Api } from '@earendil-works/pi-ai'
import {
  convertToLlm,
  serializeConversation,
  type ExtensionContext,
  type ProjectedSessionEntry,
  type SessionBeforeCompactEvent,
  type SessionBeforeCompactResult,
  type SessionEntry
} from '@earendil-works/pi-coding-agent'

/**
 * Full-summary compaction for Pi threads (`session_before_compact`): the whole history becomes one structured
 * checkpoint, and only the recent user messages stay word for word, inside it. Nothing else of the history stays,
 * except the step in progress when Pi compacts in the middle of a run (an assistant's tool calls and their results,
 * which the next request needs whole).
 *
 * The summary request is the conversation's own request with the instruction appended: the same messages, whose
 * system message also declares the tools, so the provider's prompt cache (or a local server's) serves the whole
 * prefix and only the instruction and the summary are new. When that request would not fit the window (overflow, or
 * too little room left for the summary), the history is sent as text instead, Pi's own way, cut from the oldest
 * end to fit. A failed or empty summary leaves the compaction to Pi's own.
 */

/** What the summary may spend: about 6% of the window, between 2K and 8K tokens. */
export function summaryMaxTokens(window: number): number {
  return Math.max(2_048, Math.min(8_192, Math.floor(window * 0.06)))
}

/** The recent user messages kept word for word: a tenth of the window, at most 20K tokens. */
export function recentUserMessageTokens(window: number): number {
  return Math.min(20_000, Math.floor(window * 0.1))
}

const SUMMARY_INSTRUCTION = `Stop here and write a checkpoint of this whole conversation, for a fresh copy of yourself to continue the work from. The checkpoint will replace the entire history above; only it, the most recent user messages and the system prompt remain.

Do not call any tool. Do not continue the task. Answer with the checkpoint only, in this markdown structure:

## Goal
What the user wants overall, and any constraints or preferences they set.

## Key decisions
Each decision taken and why.

## Files
Each file read, created or changed: its path and why it matters or what changed.

## Errors and fixes
Problems met and how they were solved, or that they are still open.

## Pending tasks
What the user asked for that is not done yet.

## Current work
What was being done right before this checkpoint, precisely.

## Next step
The very next action, in line with the user's latest request.

Keep exact file paths, commands, identifiers, numbers and error messages. Be complete but concise.`

/** Characters of a message's text, as Pi estimates sizes (four characters a token). */
function textChars(content: unknown): number {
  if (typeof content === 'string') return content.length
  if (!Array.isArray(content)) return 0
  let chars = 0
  for (const block of content as Array<{ type?: string; text?: string; thinking?: string; name?: string; arguments?: unknown }>) {
    if (block.type === 'text' && typeof block.text === 'string') chars += block.text.length
    else if (block.type === 'thinking' && typeof block.thinking === 'string') chars += block.thinking.length
    else if (block.type === 'toolCall') chars += (block.name?.length ?? 0) + JSON.stringify(block.arguments ?? {}).length
    else if (block.type === 'image') chars += 4_800
  }
  return chars
}

function userText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return (content as Array<{ type?: string; text?: string }>)
    .map((block) => (block.type === 'text' ? block.text ?? '' : block.type === 'image' ? '[image]' : ''))
    .join('')
}

/** A long text cut to `maxChars`: its start and its end, with a marker between. */
function excerpt(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const marker = '\n[… middle of this message left out …]\n'
  const side = Math.max(1, Math.floor((maxChars - marker.length) / 2))
  return `${text.slice(0, side)}${marker}${text.slice(-side)}`
}

/**
 * The user messages of the whole branch (earlier compactions included), newest first until `budgetTokens`, returned
 * oldest first. The newest is cut to the budget when it alone is larger. `skip`: an entry kept as it is.
 */
export function recentUserMessages(branch: readonly SessionEntry[], budgetTokens: number, skip?: string): string[] {
  const kept: string[] = []
  let chars = 0
  const maxChars = budgetTokens * 4
  for (let index = branch.length - 1; index >= 0; index -= 1) {
    const entry = branch[index]
    if (entry.type !== 'message' || entry.message.role !== 'user' || entry.id === skip) continue
    const text = userText(entry.message.content).trim()
    if (!text) continue
    if (chars + text.length > maxChars) {
      if (kept.length === 0) kept.push(excerpt(text, maxChars))
      break
    }
    kept.push(text)
    chars += text.length
  }
  return kept.reverse()
}

/**
 * Where the kept part of the context starts: the step in progress (the last assistant message, when it called tools,
 * with its results after it), or a user message the model has not answered yet. Undefined: nothing is kept.
 */
export function keptStepStart(entries: readonly ProjectedSessionEntry[]): { entryId: string; role: 'assistant' | 'user' } | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]
    if (entry.sourceEntry.type !== 'message') continue
    const message = entry.messages.at(-1)
    if (!message || message.role === 'toolResult') continue
    if (message.role === 'user') return { entryId: entry.sourceEntry.id, role: 'user' }
    if (message.role !== 'assistant') return undefined
    const calls = Array.isArray(message.content) && message.content.some((block) => block.type === 'toolCall')
    return calls ? { entryId: entry.sourceEntry.id, role: 'assistant' } : undefined
  }
  return undefined
}

/** A `firstKeptEntryId` no entry has: Pi keeps nothing from before the compaction. */
export const KEEP_NOTHING = 'mousse-keeps-nothing'

export interface CompactionDetails {
  mousse: 1
  /** `prefix`: the conversation's own request with the instruction appended; `text`: the history sent as text. */
  request: 'prefix' | 'text'
  recentUserMessages: number
  keptStep: boolean
  /** The task list, running work or recent files were put back after the checkpoint (`rehydrate.ts`). */
  restored?: boolean
}

function summaryText(message: AssistantMessage): string {
  return message.content.filter((block) => block.type === 'text').map((block) => (block as { text: string }).text).join('\n').trim()
}

/** The checkpoint with the recent user messages after it. */
export function checkpointSummary(checkpoint: string, userMessages: readonly string[], focus?: string): string {
  const parts = [checkpoint]
  if (focus?.trim()) parts.push(`## Focus the user asked this checkpoint to keep\n${focus.trim()}`)
  if (userMessages.length) {
    parts.push([
      '## Recent user messages (word for word, oldest first)',
      ...userMessages.map((text) => `<user-message>\n${text}\n</user-message>`)
    ].join('\n'))
  }
  return parts.join('\n\n')
}

export interface CompactionDeps {
  complete(model: Model<Api>, context: { systemPrompt?: string; messages: Message[] }, options: { maxTokens: number; signal: AbortSignal; sessionId?: string }): Promise<AssistantMessage>
}

/**
 * The messages as Pi's agent sends them: without the declarations of the tools a catalogue turn hides (Pi leaves
 * them out of every request; `prepareLoadout` in `index.ts`), as Pi's own projection does.
 */
export function withoutHiddenDeclarations(messages: Message[], hidden: ReadonlySet<string>): Message[] {
  if (hidden.size === 0) return messages
  return messages.map((message) => {
    const system = message as Message & { toolsAdded?: Array<{ name: string }>; toolsRemoved?: Array<{ name: string }> }
    if ((message.role as string) !== 'system' || (!system.toolsAdded && !system.toolsRemoved)) return message
    const { toolsAdded, toolsRemoved, ...rest } = system
    const added = toolsAdded?.filter((tool) => !hidden.has(tool.name)) ?? []
    const removed = toolsRemoved?.filter((tool) => !hidden.has(tool.name)) ?? []
    return { ...rest, ...(added.length > 0 ? { toolsAdded: added } : {}), ...(removed.length > 0 ? { toolsRemoved: removed } : {}) } as Message
  })
}

/**
 * Pi's `session_before_compact`: Mousse's compaction, or undefined to leave it to Pi's own. `hidden`: the tools whose
 * declarations the turn hides. `restore`: what follows the checkpoint (`rehydrate.ts`), from the whole branch.
 */
export async function mousseCompaction(
  event: SessionBeforeCompactEvent,
  ctx: Pick<ExtensionContext, 'model' | 'sessionManager' | 'getContextUsage'>,
  deps: CompactionDeps = { complete: (model, context, options) => (ctx as ExtensionContext).modelRegistry.complete(model, context, options) },
  hidden: ReadonlySet<string> = new Set(),
  restore?: (branch: SessionEntry[], window: number) => Promise<string>
): Promise<SessionBeforeCompactResult | undefined> {
  const model = ctx.model
  const window = model?.contextWindow ?? 0
  if (!model || !(window > 0) || event.signal.aborted) return undefined
  const projection = ctx.sessionManager.buildSessionProjection()
  const llm = withoutHiddenDeclarations(convertToLlm(projection.messages), hidden)
  const kept = keptStepStart(projection.entries)
  const userMessages = recentUserMessages(event.branchEntries, recentUserMessageTokens(window), kept?.role === 'user' ? kept.entryId : undefined)
  const maxTokens = Math.min(summaryMaxTokens(window), model.maxTokens > 0 ? model.maxTokens : Number.MAX_SAFE_INTEGER)
  const focus = event.customInstructions?.trim()
  const instruction = focus ? `${SUMMARY_INSTRUCTION}\n\nThe user asked this checkpoint to keep in particular: ${focus}` : SUMMARY_INSTRUCTION

  // The context as the provider counts it when it was measured, else Pi's estimate; Pi's estimate scaled by the
  // measure sizes the text fallback.
  const estimated = llm.reduce((sum, message) => sum + Math.ceil(textChars(message.content) / 4), 0)
  const measured = ctx.getContextUsage()?.tokens ?? undefined
  const scale = measured && estimated > 0 ? Math.min(4, Math.max(1, measured / estimated)) : 1
  const contextTokens = measured ?? estimated
  const room = window - maxTokens - Math.ceil(instruction.length / 4) - 512
  const prefix = event.reason !== 'overflow' && contextTokens <= room

  let messages: Message[]
  let systemPrompt: string | undefined
  if (prefix) {
    messages = [...llm, { role: 'user', content: instruction, timestamp: Date.now() }]
  } else {
    // Pi's own way: the history as text (tool results cut to 2,000 characters), oldest messages left out to fit.
    const history = llm.filter((message) => (message.role as string) !== 'system')
    const budgetChars = Math.max(4_000, Math.floor((room / scale) * 4))
    let start = 0
    let text = serializeConversation(history)
    while (text.length > budgetChars && start < history.length - 1) {
      start += 1
      text = serializeConversation(history.slice(start))
    }
    if (text.length > budgetChars) text = text.slice(-budgetChars)
    systemPrompt = 'You write checkpoints of conversations between a user and an AI coding assistant. Do not continue the conversation; answer with the checkpoint only.'
    messages = [{ role: 'user', content: `<conversation>\n${text}\n</conversation>\n\n${instruction}`, timestamp: Date.now() }]
  }

  let response: AssistantMessage
  try {
    response = await deps.complete(model, { ...(systemPrompt ? { systemPrompt } : {}), messages }, { maxTokens, signal: event.signal, sessionId: ctx.sessionManager.getSessionId() })
  } catch {
    return undefined
  }
  const checkpoint = response.stopReason === 'error' || response.stopReason === 'aborted' ? '' : summaryText(response)
  if (!checkpoint) return undefined
  const restored = restore ? await restore(event.branchEntries, window).catch(() => '') : ''
  const details: CompactionDetails = { mousse: 1, request: prefix ? 'prefix' : 'text', recentUserMessages: userMessages.length, keptStep: Boolean(kept), restored: Boolean(restored) }
  return {
    compaction: {
      summary: [checkpointSummary(checkpoint, userMessages, focus), restored].filter(Boolean).join('\n\n'),
      firstKeptEntryId: kept?.entryId ?? KEEP_NOTHING,
      tokensBefore: event.preparation.tokensBefore,
      usage: response.usage,
      details
    }
  }
}
