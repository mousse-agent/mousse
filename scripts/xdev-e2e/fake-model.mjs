// A fake model server for `node scripts/xdev-e2e.mjs`: answers as Ollama does on 127.0.0.1:11434 (version, tags,
// show, ps, and the OpenAI chat endpoint Mousse's Local models provider calls), so turns run with no sign-in and no
// real model. It never reaches the network.
//
// A reply is "xdev: " and the start of the last user message, except:
//   Call <tool> with word "<word>"   (Mousse's tool check) calls that tool with that word, then gives the word its result asks for
//   Use <tool> with <json>           calls that tool with those arguments (through `use_tool` when a bot's chat offers it
//                                    there), then answers "xdev result: " and its result
// `POST /xdev/models` with `{"models":["a","b"]}` changes the models it lists (the model-list check).
import { createServer } from 'node:http'

const PORT = Number(process.env.XDEV_MODEL_PORT || 11434)
let models = ['xdev-echo:latest']
let replies = 0

const send = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

const readBody = (req) =>
  new Promise((resolve) => {
    const parts = []
    req.on('data', (part) => parts.push(part))
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(parts).toString('utf8') || '{}'))
      } catch {
        resolve({})
      }
    })
  })

/** The text of a chat message's content (a string, or OpenAI content parts). */
const textOf = (content) =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((part) => (part?.type === 'text' ? part.text : part?.type === 'image_url' ? '[image]' : '')).join(' ')
      : ''

/** `[, tool, json]` of a "Use <tool> with <json>" match, its JSON cut at the first `}` that ends a whole object. */
function parsedUse(match) {
  for (let end = match[2].indexOf('}'); end >= 0; end = match[2].indexOf('}', end + 1)) {
    try {
      const json = match[2].slice(0, end + 1)
      JSON.parse(json)
      return [match[0], match[1], json]
    } catch {
      // not a whole object yet
    }
  }
  return undefined
}

function answer(body) {
  const messages = Array.isArray(body.messages) ? body.messages : []
  const last = messages[messages.length - 1]
  const lastUser = [...messages].reverse().find((message) => message.role === 'user')
  const asked = textOf(lastUser?.content)
  const tools = Array.isArray(body.tools) ? body.tools.map((tool) => tool?.function?.name ?? tool?.name).filter(Boolean) : []
  // The tool by its name, or by the name an app gives it under a prefix (`mcp__mousse__bot_list`).
  const toolNamed = (name) => tools.find((tool) => tool === name) ?? tools.find((tool) => tool.endsWith(`__${name}`) || tool.endsWith(`_${name}`))
  const ask = /Call (\S+) with word "([^"]+)"/.exec(asked)
  if (ask && last?.role === 'user' && tools.length)
    return { tool: { id: `call_${++replies}`, name: toolNamed(ask[1]) ?? ask[1], arguments: JSON.stringify({ word: ask[2] }) } }
  // "Use <tool> with <json>": calls that tool with those arguments, then answers with the start of its result.
  // The last one: a bot's prompt carries its earlier chat before the new message.
  const use = [...asked.matchAll(/Use (\S+) with (\{[^\n]*\})/g)].map(parsedUse).filter(Boolean).pop()
  if (use && last?.role !== 'tool' && tools.length) {
    const name = toolNamed(use[1])
    if (name) return { tool: { id: `call_${++replies}`, name, arguments: use[2] } }
    // A bot's chat offers most tools through its catalogue: `use_tool {"tool", "arguments"}`.
    const catalogue = toolNamed('use_tool')
    if (!catalogue) return { text: `xdev: no tool ${use[1]} among ${tools.length}` }
    return { tool: { id: `call_${++replies}`, name: catalogue, arguments: JSON.stringify({ tool: use[1], arguments: JSON.parse(use[2]) }) } }
  }
  // After the tool's result: the word it asks for (the tool check's second step), else the result itself.
  if (last?.role === 'tool') {
    const result = textOf(last.content)
    const word = /single word: (\S+)/.exec(result)?.[1]
    return { text: word ?? `xdev result: ${result.replace(/\s+/g, ' ').slice(0, 1500)}` }
  }
  const said = textOf(lastUser?.content).replace(/\s+/g, ' ').trim().slice(0, 120)
  return { text: `xdev: ${said || 'hello'}` }
}

async function chat(req, res) {
  const body = await readBody(req)
  // The tools a turn was offered, for a check that finds one missing.
  console.log(`  tools: ${(Array.isArray(body.tools) ? body.tools : []).map((tool) => tool?.function?.name ?? tool?.name).join(' ')}`)
  const reply = answer(body)
  const id = `chatcmpl-${++replies}`
  const created = Math.floor(Date.now() / 1000)
  const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
  const finish = reply.tool ? 'tool_calls' : 'stop'
  const delta = reply.tool
    ? { role: 'assistant', tool_calls: [{ index: 0, id: reply.tool.id, type: 'function', function: { name: reply.tool.name, arguments: reply.tool.arguments } }] }
    : { role: 'assistant', content: reply.text }
  if (!body.stream) {
    const message = reply.tool
      ? { role: 'assistant', content: null, tool_calls: [{ id: reply.tool.id, type: 'function', function: { name: reply.tool.name, arguments: reply.tool.arguments } }] }
      : { role: 'assistant', content: reply.text }
    return send(res, 200, { id, object: 'chat.completion', created, model: body.model, choices: [{ index: 0, message, finish_reason: finish }], usage })
  }
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
  const chunk = (choice, extra = {}) =>
    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: body.model, choices: [choice], ...extra })}\n\n`)
  chunk({ index: 0, delta, finish_reason: null })
  chunk({ index: 0, delta: {}, finish_reason: finish }, { usage })
  res.end('data: [DONE]\n\n')
}

const server = createServer(async (req, res) => {
  const path = (req.url || '/').split('?')[0]
  console.log(`${new Date().toISOString()} ${req.method} ${path}`)
  try {
    if (req.method === 'GET' && path === '/api/version') return send(res, 200, { version: '0.9.0' })
    if (req.method === 'GET' && path === '/api/tags')
      return send(res, 200, { models: models.map((name) => ({ name, model: name, size: 1, details: { family: 'xdev' } })) })
    if (req.method === 'POST' && path === '/api/show') return send(res, 200, { capabilities: ['completion', 'tools', 'vision'] })
    if (req.method === 'GET' && path === '/api/ps')
      return send(res, 200, { models: models.map((name) => ({ name, model: name, context_length: 32768 })) })
    if (req.method === 'GET' && path === '/v1/models')
      return send(res, 200, { object: 'list', data: models.map((id) => ({ id, object: 'model', owned_by: 'library' })) })
    if (req.method === 'POST' && path === '/v1/chat/completions') return await chat(req, res)
    if (req.method === 'POST' && path === '/xdev/models') {
      const body = await readBody(req)
      if (Array.isArray(body.models) && body.models.every((name) => typeof name === 'string')) models = body.models
      return send(res, 200, { models })
    }
    send(res, 404, { error: 'not found' })
  } catch (error) {
    send(res, 500, { error: String(error) })
  }
})
server.listen(PORT, '127.0.0.1', () => console.log(`fake model server on 127.0.0.1:${PORT}`))
