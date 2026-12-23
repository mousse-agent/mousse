import type { Model } from '@earendil-works/pi-ai'
import type { stream as codexResponsesStream } from '@earendil-works/pi-ai/api/openai-codex-responses'
import type { stream as openAiResponsesStream } from '@earendil-works/pi-ai/api/openai-responses'
import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript'
import { providerTakesImage } from '../../../../shared/imageLimits'
import type { ChatImageAttachment } from '../../../../shared/types'
import type { OneShotEvents } from '../../oneShot/route'
import { assertAssistantResponseSucceeded, consumeAssistantStream } from '../../drivers/pi/stream'

/** The ChatGPT backend Codex itself answers a ChatGPT sign-in from, on OpenAI's own model provider. */
export const CHATGPT_CODEX_BASE_URL = 'https://chatgpt.com/backend-api'

/** pi-ai's Codex Responses transport; tests substitute it. */
export type CodexDirectStream = typeof codexResponsesStream

/** pi-ai's OpenAI Responses transport, used for managed ChatGPT plan and custom-route Codex entries; tests substitute it. */
export type CodexResponsesStream = typeof openAiResponsesStream

type DirectOneShotEvents = Pick<OneShotEvents, 'activity' | 'text' | 'sending'>

function oneShotContext(system: string, prompt: string, images: readonly ChatImageAttachment[]) {
  const content = images.length
    ? [{ type: 'text' as const, text: prompt }, ...images.map((image) => ({ type: 'image' as const, data: image.data, mimeType: image.mimeType }))]
    : prompt
  // The system text and one user message; no tools are declared.
  return normalizeContext({
    systemPrompt: system,
    messages: [{ role: 'user', content, timestamp: Date.now() }]
  })
}

async function consumeCodexOneShotStream(
  stream: ReturnType<CodexDirectStream> | ReturnType<CodexResponsesStream>,
  events: Pick<OneShotEvents, 'activity' | 'text'>,
  signal: AbortSignal
): Promise<{ text: string }> {
  // Each new part of the text as it streams, for the runner's cap: the events carry each block's text so far.
  const seen = new Map<number, number>()
  const onText = (event: { phase: string; content: string; contentIndex: number }) => {
    if (event.phase !== 'delta') return
    const before = seen.get(event.contentIndex) ?? 0
    seen.set(event.contentIndex, event.content.length)
    if (event.content.length > before) events.text(event.content.slice(before))
  }
  const message = await consumeAssistantStream(stream, { onText }, { signal, onProgress: () => events.activity() })
  signal.throwIfAborted()
  assertAssistantResponseSucceeded(message)
  return { text: message.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('') }
}

/**
 * A one-shot as one direct request with no tools to the ChatGPT backend, for a Codex instance on
 * OpenAI's own provider signed in with ChatGPT. An app-server turn cannot be used for a model with
 * subagent tools (`codexOneShotRunsOn`); a plain request offers no tool at all, whatever the model.
 *
 * `token` is the access token Codex itself holds (`getAuthStatus`, never refreshed by Mousse); it is
 * only sent as the request's credential, never kept, logged or written. One attempt over HTTP (no
 * WebSocket fallback, no retry; counted at a stub), stopped by `signal`. Nothing of Codex's setup (its instructions,
 * `AGENTS.md`, MCP servers) is in it: Mousse builds the request.
 */
export async function runCodexDirectOneShot(
  request: { model: string; effort?: string; token: string; system: string; prompt: string; images?: readonly ChatImageAttachment[]; events: DirectOneShotEvents; baseUrl?: string },
  signal: AbortSignal,
  send?: CodexDirectStream
): Promise<{ text: string }> {
  signal.throwIfAborted()
  const transport = send ?? (await import('@earendil-works/pi-ai/api/openai-codex-responses')).stream
  signal.throwIfAborted()
  const { events } = request
  const images = (request.images ?? []).filter(providerTakesImage)
  const model: Model<'openai-codex-responses'> = {
    id: request.model,
    name: request.model,
    api: 'openai-codex-responses',
    provider: 'openai-codex',
    baseUrl: request.baseUrl ?? CHATGPT_CODEX_BASE_URL,
    input: images.length ? ['text', 'image'] : ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    // Only set `reasoning` when `none` is requested so `openai-codex-responses` sends `{ effort: "none" }` without `summary`.
    reasoning: request.effort === 'none',
    contextWindow: 0,
    maxTokens: 0
  }
  const context = oneShotContext(request.system, request.prompt, images)
  events.activity()
  events.sending()
  const stream = transport(model, context, {
    apiKey: request.token,
    signal,
    transport: 'sse',
    maxRetries: 0,
    cacheRetention: 'none',
    ...(request.effort && request.effort !== 'none' ? { reasoningEffort: request.effort as never } : {})
  })
  return consumeCodexOneShotStream(stream, events, signal)
}

/**
 * A one-shot as one direct OpenAI Responses request with no tools, for a managed Codex entry on its
 * ChatGPT plan (`https://api.openai.com/v1`) or a Codex entry on an agreed custom model route
 * (`wire_api = "responses"`). One attempt over HTTP (`maxRetries: 0`), stopped by `signal`, with
 * nothing of Codex's own config or tools.
 */
export async function runCodexResponsesOneShot(
  request: { model: string; effort?: string; token: string; baseUrl: string; system: string; prompt: string; images?: readonly ChatImageAttachment[]; events: DirectOneShotEvents },
  signal: AbortSignal,
  send?: CodexResponsesStream
): Promise<{ text: string }> {
  signal.throwIfAborted()
  const transport = send ?? (await import('@earendil-works/pi-ai/api/openai-responses')).stream
  signal.throwIfAborted()
  const { events, effort } = request
  const images = (request.images ?? []).filter(providerTakesImage)
  const model: Model<'openai-responses'> = {
    id: request.model,
    name: request.model,
    api: 'openai-responses',
    provider: 'openai',
    baseUrl: request.baseUrl,
    input: images.length ? ['text', 'image'] : ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    // Only send `reasoning` when an effort was chosen (`none` sends `{ effort: "none" }` without summary).
    reasoning: Boolean(effort),
    contextWindow: 0,
    maxTokens: 0
  }
  const context = oneShotContext(request.system, request.prompt, images)
  events.activity()
  events.sending()
  const stream = transport(model, context, {
    apiKey: request.token,
    signal,
    maxRetries: 0,
    cacheRetention: 'none',
    ...(effort && effort !== 'none' ? { reasoningEffort: effort as never } : {})
  })
  return consumeCodexOneShotStream(stream, events, signal)
}
