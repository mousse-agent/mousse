import { MIN_ANSWER_TOKENS, wirePlan } from '../harness/pi/reservation'
import { createGateway } from '@ai-sdk/gateway'
import type { LanguageModelV2CallOptions, LanguageModelV2Prompt, LanguageModelV2StreamPart, SharedV2ProviderMetadata } from '@ai-sdk/provider'
import {
  calculateCost, createAssistantMessageEventStream, getCurrentSystemPrompt, getCurrentTools,
  type Api, type AssistantMessage, type Model, type Provider, type SimpleStreamOptions, type StreamOptions, type TranscriptContext
} from '@earendil-works/pi-ai'

/** Gateway config quotes USD per token. Pi stores USD per million tokens. */
function price(value: string | undefined, fallback: number): number {
  const rate = Number(value) * 1e6
  return value?.trim() && Number.isFinite(rate) && rate >= 0 ? rate : fallback
}

/** Retain Pi's provider id, credentials and bundled model capabilities in both processes. */
export function installVercelGateway(provider: Provider | undefined): void {
  if (!provider) return
  provider.stream = provider.streamSimple = streamGateway
  const bundled = new Map(provider.getModels().map(model => [model.id, model]))
  let catalog = [...bundled.values()]
  provider.getModels = () => catalog
  provider.refreshModels = async ({ allowNetwork, credential, stored, signal, publish }) => {
    const cached = stored?.models.filter((model): model is Model<Api> => model.provider === provider.id && (model.type === undefined || model.type === 'chat'))
    if (cached?.length) await publish({ update: () => { catalog = cached } })
    if (!allowNetwork || signal.aborted || credential?.type !== 'api_key' || !credential.key) return
    const gateway = createGateway({
      apiKey: credential.key,
      fetch: (url, init) => fetch(url, { ...init, signal, redirect: 'error' })
    })
    const { models } = await gateway.getAvailableModels().catch(() => { throw new Error('Could not load Vercel AI Gateway models.') })
    const found = new Map<string, Model<Api>>()
    for (const { id, name, pricing, modelType } of models) {
      if (!id.trim() || (modelType && modelType !== 'language')) continue
      const known = bundled.get(id)
      // SDK config has no context, vision or output limits. Do not copy another model's capabilities.
      const model: Model<Api> = known ?? {
        type: 'chat', id, name, provider: provider.id, api: 'anthropic-messages', baseUrl: provider.baseUrl ?? 'https://ai-gateway.vercel.sh',
        input: ['text'], reasoning: false, contextWindow: 32768, maxTokens: 4096,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
      }
      found.set(id, { ...model, name: name || model.name, cost: {
        ...model.cost,
        input: price(pricing?.input, model.cost.input),
        output: price(pricing?.output, model.cost.output),
        cacheRead: price(pricing?.cachedInputTokens, model.cost.cacheRead),
        cacheWrite: price(pricing?.cacheCreationInputTokens, model.cost.cacheWrite)
      } })
    }
    if (!found.size || signal.aborted) return
    // A saved selection can still use an older bundled id omitted by the live list.
    for (const [id, model] of bundled) if (!found.has(id)) found.set(id, model)
    const refreshed = [...found.values()]
    await publish({ persist: { models: refreshed, checkedAt: Date.now() }, update: () => { catalog = refreshed } })
  }
}

/** Pi persists signatures as strings. Only decode envelopes written by this adapter. */
function gatewayMetadata(signature?: string): SharedV2ProviderMetadata | undefined {
  if (!signature?.startsWith('gateway:')) return
  try { return JSON.parse(signature.slice('gateway:'.length)) } catch { return }
}

function saveMetadata(block: AssistantMessage['content'][number], metadata: SharedV2ProviderMetadata): void {
  const signature = 'gateway:' + JSON.stringify(metadata)
  if (block.type === 'thinking') block.thinkingSignature = signature
  else if (block.type === 'text') block.textSignature = signature
  else block.thoughtSignature = signature
}

function gatewayPrompt({ messages }: TranscriptContext, model: Model<Api>): LanguageModelV2Prompt {
  const prompt: LanguageModelV2Prompt = []
  const system = getCurrentSystemPrompt(messages)
  if (system) prompt.push({ role: 'system', content: system })
  for (const message of messages) {
    if (message.role === 'user') {
      const parts = typeof message.content === 'string' ? [{ type: 'text' as const, text: message.content }] : message.content
      prompt.push({ role: 'user', content: parts.map(part => part.type === 'text'
        ? { type: 'text', text: part.text }
        : { type: 'file', mediaType: part.mimeType, data: Buffer.from(part.data, 'base64') }) })
    } else if (message.role === 'assistant') {
      const content: Extract<LanguageModelV2Prompt[number], { role: 'assistant' }>['content'] = []
      const sameModel = message.provider === model.provider && message.model === model.id
      for (const part of message.content) {
        if (part.type === 'text') content.push({ type: 'text', text: part.text, providerOptions: sameModel ? gatewayMetadata(part.textSignature) : undefined })
        if (part.type === 'thinking' && sameModel) content.push({ type: 'reasoning', text: part.thinking, providerOptions: gatewayMetadata(part.thinkingSignature) })
        if (part.type === 'toolCall') content.push({ type: 'tool-call', toolCallId: part.id, toolName: part.name, input: part.arguments, providerOptions: sameModel ? gatewayMetadata(part.thoughtSignature) : undefined })
      }
      if (content.length) prompt.push({ role: 'assistant', content })
    } else if (message.role === 'toolResult') {
      const text = message.content.map(part => part.type === 'text' ? part.text : '').join('\n')
      prompt.push({ role: 'tool', content: [{
        type: 'tool-result', toolCallId: message.toolCallId, toolName: message.toolName,
        output: message.isError ? { type: 'error-text', value: text }
          : message.content.some(part => part.type === 'image')
            ? { type: 'content', value: message.content.map(part => part.type === 'text'
              ? { type: 'text', text: part.text }
              : { type: 'media', mediaType: part.mimeType, data: part.data }) }
            : { type: 'text', value: text }
      }] })
    }
  }
  return prompt
}

/** SDK input includes cached tokens and output includes reasoning. Pi bills cache separately.
 * The normal Pi usage event also feeds Limits, so no separate spend entry is recorded here. */
function recordUsage(model: Model<Api>, message: AssistantMessage, { usage, providerMetadata }: Extract<LanguageModelV2StreamPart, { type: 'finish' }>) {
  const counts = message.usage
  counts.cacheRead = usage.cachedInputTokens ?? 0
  const written = providerMetadata?.anthropic?.cacheCreationInputTokens
  counts.cacheWrite = typeof written === 'number' && written > 0 ? written : 0
  counts.input = Math.max(0, (usage.inputTokens ?? 0) - counts.cacheRead - counts.cacheWrite)
  counts.output = usage.outputTokens ?? 0
  counts.reasoning = usage.reasoningTokens
  counts.totalTokens = usage.totalTokens ?? counts.input + counts.cacheRead + counts.cacheWrite + counts.output
  calculateCost(model, counts)
  const billed = providerMetadata?.gateway?.gatewayCost ?? providerMetadata?.gateway?.cost
  const amount = typeof billed === 'string' && billed.trim() ? Number(billed) : billed
  if (typeof amount === 'number' && Number.isFinite(amount) && amount >= 0) {
    counts.cost.total = amount
    counts.cost.totalFromProvider = true
  }
}

/** The gateway forwards SDK options under the upstream provider's name. */
function reasoningOptions(model: Model<Api>, effort: NonNullable<SimpleStreamOptions['reasoning']>, budget: number): LanguageModelV2CallOptions['providerOptions'] {
  const vendor = model.id.split('/')[0]
  if (vendor === 'anthropic') {
    if (model.compat && 'forceAdaptiveThinking' in model.compat && model.compat.forceAdaptiveThinking) {
      return { anthropic: { thinking: { type: 'adaptive' }, effort: effort === 'minimal' ? 'low' : effort } }
    }
    return budget >= 1024 ? { anthropic: { thinking: { type: 'enabled', budgetTokens: budget } } } : undefined
  }
  if (vendor === 'google') {
    const thinkingConfig: Record<string, string | number> = model.id.startsWith('google/gemini-2.')
      ? { thinkingBudget: budget }
      : { thinkingLevel: effort === 'max' || effort === 'xhigh' ? 'high' : effort }
    return { google: { thinkingConfig } }
  }
  const provider = vendor === 'spacexai' ? 'xai' : vendor
  return { [provider]: { reasoningEffort: effort } }
}

function streamGateway(model: Model<Api>, context: TranscriptContext, options: StreamOptions & Pick<SimpleStreamOptions, 'reasoning' | 'thinkingBudgets'> = {}) {
  const events = createAssistantMessageEventStream()
  const partial: AssistantMessage = {
    role: 'assistant', api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
    content: [], stopReason: 'pending',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
  }
  let status: number | undefined
  async function run() {
    options.signal?.throwIfAborted()
    if (!options.apiKey) throw new Error('Missing key')
    const gateway = createGateway({
      apiKey: options.apiKey,
      fetch: async (url, init) => {
        const response = await (options.fetch ?? fetch)(url, { ...init, redirect: 'error' })
        status = response.status
        await options.onResponse?.({ status, headers: Object.fromEntries(response.headers) }, model)
        return response
      }
    })
    const tools = getCurrentTools(context.messages)
    const request: LanguageModelV2CallOptions = {
      prompt: gatewayPrompt(context, model), abortSignal: options.signal, temperature: options.temperature,
      tools: tools.length ? tools.map(tool => ({
        type: 'function', name: tool.name, description: tool.description, inputSchema: tool.parameters
      })) : undefined
    }
    // Pi's reservation guard checks max_tokens for the existing anthropic-messages catalogue.
    const effort = model.reasoning ? options.reasoning : undefined
    const plan = wirePlan(model, context, options.maxTokens, effort, options.thinkingBudgets)
    const maximum = plan.wireCap ?? options.maxTokens ?? model.maxTokens
    const limits = { max_tokens: maximum }
    const checked = await options.onPayload?.(limits, model) ?? limits
    const cap = (checked as typeof limits).max_tokens
    if (!Number.isSafeInteger(cap) || cap <= 0 || cap > maximum) throw new Error('Invalid output limit')
    if (effort) {
      const budget = Math.min(plan.sentThinking, Math.max(0, cap - MIN_ANSWER_TOKENS))
      request.providerOptions = reasoningOptions(model, effort, budget)
    }
    const { stream } = await gateway(model.id).doStream({ ...request, maxOutputTokens: cap })
    events.push({ type: 'start', partial })
    const indices = new Map<string, number>()
    for await (const part of stream) {
      if (part.type === 'error') throw new Error('Gateway stream failed')
      if (part.type === 'response-metadata') partial.responseId = part.id
      if (part.type === 'text-start' || part.type === 'reasoning-start') {
        const thinking = part.type === 'reasoning-start'
        const contentIndex = partial.content.push(thinking ? { type: 'thinking', thinking: '' } : { type: 'text', text: '' }) - 1
        if (part.providerMetadata) saveMetadata(partial.content[contentIndex]!, part.providerMetadata)
        indices.set((thinking ? 'r:' : 't:') + part.id, contentIndex)
        events.push({ type: thinking ? 'thinking_start' : 'text_start', contentIndex, partial })
      } else if (part.type === 'text-delta' || part.type === 'reasoning-delta' || part.type === 'text-end' || part.type === 'reasoning-end') {
        const id = (part.type.startsWith('reasoning') ? 'r:' : 't:') + part.id
        const contentIndex = indices.get(id)
        if (contentIndex === undefined) throw new Error('Missing stream block')
        const block = partial.content[contentIndex]!
        if (block.type === 'toolCall') throw new Error('Invalid stream')
        if (part.providerMetadata) saveMetadata(block, part.providerMetadata)
        if ('delta' in part) {
          if (block.type === 'text') block.text += part.delta
          else block.thinking += part.delta
          events.push({ type: block.type === 'text' ? 'text_delta' : 'thinking_delta', contentIndex, delta: part.delta, partial })
        } else {
          indices.delete(id)
          if (block.type === 'text') events.push({ type: 'text_end', contentIndex, content: block.text, partial })
          else events.push({ type: 'thinking_end', contentIndex, content: block.thinking, partial })
        }
      } else if (part.type === 'tool-call' && !part.providerExecuted) {
        const args = JSON.parse(part.input || '{}')
        if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Invalid tool arguments')
        const toolCall = { type: 'toolCall' as const, id: part.toolCallId, name: part.toolName, arguments: args }
        if (part.providerMetadata) saveMetadata(toolCall, part.providerMetadata)
        const contentIndex = partial.content.push(toolCall) - 1
        events.push({ type: 'toolcall_start', contentIndex, partial })
        events.push({ type: 'toolcall_delta', contentIndex, delta: part.input || '{}', partial })
        events.push({ type: 'toolcall_end', contentIndex, toolCall, partial })
      } else if (part.type === 'finish') {
        recordUsage(model, partial, part)
        const { finishReason } = part
        if (finishReason !== 'stop' && finishReason !== 'length' && finishReason !== 'tool-calls') throw new Error('Gateway stopped')
        const hasCalls = partial.content.some(block => block.type === 'toolCall')
        if (finishReason === 'tool-calls' && !hasCalls) throw new Error('Missing tool call')
        const reason = finishReason === 'length' ? 'length' : hasCalls ? 'toolUse' : 'stop'
        partial.stopReason = reason
        events.push({ type: 'done', reason, message: partial })
        return
      }
    }
    throw new Error('Incomplete response')
  }
  void run().catch(() => {
    const reason = options.signal?.aborted ? 'aborted' : 'error'
    partial.stopReason = reason
    partial.errorMessage = reason === 'aborted' ? 'Request cancelled' : !options.apiKey || status === 401 || status === 403
      ? 'Check your Vercel AI Gateway API key.'
      : status === 429 ? 'Vercel AI Gateway rate limit reached.' : `Vercel AI Gateway request failed${status && status >= 400 ? ' (HTTP ' + status + ')' : ''}.`
    events.push({ type: 'error', reason, error: partial })
  }).finally(() => events.end(partial))
  return events
}
