// Loopback Ollama/OpenAI-compatible model stand-in for Group bot live checks.
// Listens on 127.0.0.1 only, needs no credentials, and makes no outside calls.
// Serves both `oneShot` (no tools) and streaming BotEngine turns (with an optional single tool call).
import { createServer } from 'node:http'

function sendJson(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) })
  res.end(text)
}

function sendSse(res, chunks) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
  for (const chunk of chunks) res.write(`data: ${JSON.stringify(chunk)}\n\n`)
  res.end('data: [DONE]\n\n')
}

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : '')).join('\n')
}

/** The pictures of the last user message, as the bytes in base64 that came. */
function picturesOf(messages) {
  const content = messages.findLast((message) => message?.role === 'user')?.content
  if (!Array.isArray(content)) return []
  return content.flatMap((part) => /^data:(image\/[a-z+.-]+);base64,(.*)$/s.exec(part?.image_url?.url ?? '')?.slice(1).join(' ') ?? [])
}

function replyWithText(res, model, text, stream) {
  const usage = { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 }
  if (!stream) {
    return sendJson(res, 200, {
      id: 'chatcmpl-bench',
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
      usage
    })
  }
  sendSse(res, [
    { id: 'chatcmpl-bench', object: 'chat.completion.chunk', model, choices: [{ index: 0, delta: { role: 'assistant', content: text } }] },
    { id: 'chatcmpl-bench', object: 'chat.completion.chunk', model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage }
  ])
}

function replyWithToolCall(res, model, callId, name, args, stream) {
  const serialized = JSON.stringify(args)
  if (!stream) {
    return sendJson(res, 200, {
      id: 'chatcmpl-bench',
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{
        index: 0,
        message: { role: 'assistant', content: null, tool_calls: [{ id: callId, type: 'function', function: { name, arguments: serialized } }] },
        finish_reason: 'tool_calls'
      }]
    })
  }
  sendSse(res, [
    {
      id: 'chatcmpl-bench',
      object: 'chat.completion.chunk',
      model,
      choices: [{
        index: 0,
        delta: { role: 'assistant', tool_calls: [{ index: 0, id: callId, type: 'function', function: { name, arguments: serialized } }] }
      }]
    },
    { id: 'chatcmpl-bench', object: 'chat.completion.chunk', model, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }
  ])
}

function lastUserTurn(messages) {
  let index = -1
  for (let i = 0; i < messages.length; i += 1) if (messages[i]?.role === 'user') index = i
  const text = index >= 0 ? textOf(messages[index].content) : ''
  const afterUser = index >= 0 ? messages.slice(index + 1) : []
  const hasToolResult = afterUser.some((message) => message?.role === 'tool')
  return { text, hasToolResult }
}

/** The question alone, without the earlier messages of the channel before it (`withEarlier` in earlierMessages.ts). */
const questionOf = (given) => given.split('\n\nThe message to answer:\n').at(-1)

function findTool(tools, wanted) {
  if (!Array.isArray(tools) || !wanted) return undefined
  for (const tool of tools) {
    const name = tool?.function?.name ?? tool?.name
    if (typeof name === 'string' && (name === wanted || name.endsWith(`__${wanted}`) || name.includes(`__${wanted}__`))) return name
  }
  return undefined
}

export class ModelStandin {
  constructor({
    model = 'bench-model',
    toolName = 'bench_note',
    toolArgs = { note: 'saved-by-bench' },
    toolTrigger,
    oneShotReply = (text) => `Bench reply: ${text.replace(/\s+/g, ' ').trim().slice(0, 80)}`,
    engineReply = 'Bench engine reply.',
    // More calls like the first: `{ toolName, toolArgs, toolTrigger, engineReply }`.
    more = []
  } = {}) {
    this.model = model
    this.calls = [{ toolName, toolArgs, toolTrigger, engineReply }, ...more]
    this.oneShotReply = oneShotReply
    this.failBudget = 0
    this.failStatus = 503
    this.resetStats()
    this.sockets = new Set()
  }

  resetStats() {
    this.stats = { oneShot: 0, engine: 0, toolCallsRequested: 0, failures: 0, total: 0 }
  }

  failNext(count = 1, status = 503) {
    this.failBudget += count
    this.failStatus = status
  }

  /** From now on a question with these words waits for its answer, until `letGo`. */
  holdAnswersTo(words) {
    this.holding = { words, waiting: [], ended: 0 }
    return this.holding
  }
  letGo() {
    const { waiting } = this.holding
    this.holding = undefined
    for (const answer of waiting) answer()
  }

  async start() {
    this.server = createServer((req, res) => {
      const chunks = []
      req.on('data', (chunk) => chunks.push(chunk))
      req.on('end', () => this.handle(req, res, Buffer.concat(chunks).toString('utf8')))
    })
    this.server.on('connection', (socket) => {
      this.sockets.add(socket)
      socket.on('close', () => this.sockets.delete(socket))
    })
    await new Promise((resolve) => this.server.listen(0, '127.0.0.1', resolve))
    const { port } = this.server.address()
    this.url = `http://127.0.0.1:${port}`
    return this.url
  }

  handle(req, res, rawBody) {
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    if (path === '/api/version') return sendJson(res, 200, { version: '0.13.0' })
    if (path === '/api/tags') return sendJson(res, 200, { models: [{ name: this.model, model: this.model }] })
    if (path === '/api/ps') return sendJson(res, 200, { models: [{ name: this.model, model: this.model, context_length: 8192 }] })
    if (path === '/api/show') return sendJson(res, 200, { capabilities: ['completion', 'tools'] })
    if (path === '/v1/models' || path === '/models') {
      return sendJson(res, 200, { object: 'list', data: [{ id: this.model, object: 'model', owned_by: 'ollama', context_length: 8192 }] })
    }
    if (path !== '/v1/chat/completions' && path !== '/chat/completions') {
      return sendJson(res, 404, { error: { message: `unexpected path ${path}` } })
    }
    this.stats.total += 1
    if (this.failBudget > 0) {
      this.failBudget -= 1
      this.stats.failures += 1
      return sendJson(res, this.failStatus, { error: { message: 'Injected bench failure' } })
    }
    let body
    try {
      body = JSON.parse(rawBody || '{}')
    } catch {
      return sendJson(res, 400, { error: { message: 'invalid JSON body' } })
    }
    const stream = body.stream !== false
    const messages = Array.isArray(body.messages) ? body.messages : []
    const { text: given, hasToolResult } = lastUserTurn(messages)
    const text = questionOf(given)
    const tools = Array.isArray(body.tools) ? body.tools : []
    const isEngine = tools.length > 0
    this.last = { text, given, pictures: picturesOf(messages) }
    if (isEngine) this.offered = tools.map((tool) => tool?.function?.name ?? tool?.name)
    // What the last turn with tools was asked, files included.
    if (isEngine) this.asked = text
    if (isEngine) this.stats.engine += 1
    else this.stats.oneShot += 1

    const call = isEngine ? this.calls.find(({ toolTrigger }) => toolTrigger && text.includes(toolTrigger)) : undefined
    const matchedTool = call && findTool(tools, call.toolName)
    const wantsTool = Boolean(matchedTool && !hasToolResult)
    if (wantsTool) {
      this.stats.toolCallsRequested += 1
      return replyWithToolCall(res, this.model, `call_bench_${this.stats.toolCallsRequested}`, matchedTool, call.toolArgs, stream)
    }
    if (call && hasToolResult) {
      const answer = typeof call.engineReply === 'function' ? call.engineReply(text, messages) : call.engineReply
      return replyWithText(res, this.model, answer, stream)
    }
    const answer = typeof this.oneShotReply === 'function' ? this.oneShotReply(text, given) : this.oneShotReply
    const { holding } = this
    if (holding && text.includes(holding.words)) {
      res.on('close', () => holding.ended++)
      return void holding.waiting.push(() => { if (!res.destroyed) replyWithText(res, this.model, answer, stream) })
    }
    return replyWithText(res, this.model, answer, stream)
  }

  async close() {
    if (!this.server) return
    for (const socket of this.sockets) socket.destroy()
    await new Promise((resolve) => this.server.close(() => resolve()))
    this.server = undefined
  }
}
