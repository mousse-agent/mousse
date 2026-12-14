// Throwaway fake model for the #3160 real-build proof (CI only). Answers as Ollama does on 127.0.0.1:11434, like
// scripts/xdev-e2e/fake-model.mjs, with one scripted chain:
//
//   Open <url> and ask me: <reason>
//     1. calls browser_open {"url"}
//     2. with the session id from its result, calls browser_request_human {"sessionId","reason"}
//     3. answers "I need you on the page: <reason>" and the tool's answer
//
// A tool the turn does not offer by name goes through `use_tool {"tool","arguments"}` when that is offered.
// Any other message gets "xdev: <message>". It never reaches the network.
import { createServer } from 'node:http'

let replies = 0
/** The chain runs once: the chat hands it to the bot's work once, and the work opens and asks once. */
let handedOff = false
let askedOwner = false
const send = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
const readBody = (req) => new Promise((resolve) => {
  const parts = []
  req.on('data', (part) => parts.push(part))
  req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(parts).toString('utf8') || '{}')) } catch { resolve({}) } })
})
const textOf = (content) => typeof content === 'string'
  ? content
  : Array.isArray(content) ? content.map((part) => (part?.type === 'text' ? part.text : '')).join(' ') : ''

function answer(body) {
  const messages = Array.isArray(body.messages) ? body.messages : []
  const lastUserAt = messages.map((message) => message.role).lastIndexOf('user')
  const asked = textOf(messages[lastUserAt]?.content)
  const since = messages.slice(lastUserAt + 1)
  const toolResults = since.filter((message) => message.role === 'tool').map((message) => textOf(message.content))
  const tools = Array.isArray(body.tools) ? body.tools.map((tool) => tool?.function?.name ?? tool?.name).filter(Boolean) : []
  const named = (name) => tools.find((tool) => tool === name) ?? tools.find((tool) => tool.endsWith(`__${name}`) || tool.endsWith(`_${name}`))
  const call = (name, args) => {
    const direct = named(name)
    if (direct) return { tool: { id: `call_${++replies}`, name: direct, arguments: JSON.stringify(args) } }
    const catalogue = named('use_tool')
    if (!catalogue) return { text: `xdev: no tool ${name} among ${tools.length}` }
    return { tool: { id: `call_${++replies}`, name: catalogue, arguments: JSON.stringify({ tool: name, arguments: args }) } }
  }
  // Mousse's tool check: "Call <tool> with word "<word>"", then the word its result asks for.
  const check = /Call (\S+) with word "([^"]+)"/.exec(asked)
  if (check && !since.length && tools.length) return { tool: { id: `call_${++replies}`, name: named(check[1]) ?? check[1], arguments: JSON.stringify({ word: check[2] }) } }
  if (check && toolResults.length) return { text: /single word: (\S+)/.exec(toolResults[toolResults.length - 1])?.[1] ?? check[2] }
  const chain = /Open (\S+) and ask me: ([^\n]+)/.exec(asked)
  if (chain && tools.length && (!askedOwner || toolResults.length)) {
    const [, url, reason] = chain
    if (toolResults.length === 0) return call('browser_open', { url })
    // The chat has no browser: it hands the job to its work (thread_create, kind "subagent"), once.
    if (/thread_create/.test(toolResults[0]) && /not_granted|already has this/.test(toolResults[0])) {
      if (toolResults.length === 1 && !handedOff) {
        handedOff = true
        return call('thread_create', { kind: 'subagent', title: 'Ask on the page', brief: `Open ${url} and ask me: ${reason}` })
      }
      console.log(`  thread_create result: ${(toolResults[1] ?? '').slice(0, 1500)}`)
      return { text: 'On it: my work opens the page and asks you there.' }
    }
    if (toolResults.length === 1) {
      askedOwner = true
      const result = toolResults[0]
      console.log(`  browser_open result: ${result.slice(0, 2000)}`)
      const sessionId = /"sessionId"\s*:\s*"([^"]+)"/.exec(result)?.[1]
        ?? /"session"\s*:\s*\{[^{}]*?"id"\s*:\s*"([^"]+)"/.exec(result)?.[1]
        ?? /sessionId[=: ]+([A-Za-z0-9_-]+)/.exec(result)?.[1]
      if (!sessionId) return { text: `xdev: browser_open gave no session id: ${result.replace(/\s+/g, ' ').slice(0, 600)}` }
      return call('browser_request_human', { sessionId, reason })
    }
    const result = toolResults[toolResults.length - 1]
    console.log(`  browser_request_human result: ${result.slice(0, 2000)}`)
    return { text: `I need you on the page: ${reason}\n\n(tool said: ${result.replace(/\s+/g, ' ').slice(0, 600)})` }
  }
  if (since.length && since[since.length - 1].role === 'tool') return { text: `xdev result: ${toolResults.pop().replace(/\s+/g, ' ').slice(0, 1500)}` }
  return { text: `xdev: ${asked.replace(/\s+/g, ' ').trim().slice(0, 120) || 'hello'}` }
}

async function chat(req, res) {
  const body = await readBody(req)
  console.log(`  tools: ${(Array.isArray(body.tools) ? body.tools : []).map((tool) => tool?.function?.name ?? tool?.name).join(' ')}`)
  const reply = answer(body)
  console.log(`  reply: ${JSON.stringify(reply).slice(0, 600)}`)
  const id = `chatcmpl-${++replies}`
  const created = Math.floor(Date.now() / 1000)
  const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
  const finish = reply.tool ? 'tool_calls' : 'stop'
  const toolCalls = reply.tool ? [{ id: reply.tool.id, type: 'function', function: { name: reply.tool.name, arguments: reply.tool.arguments } }] : undefined
  if (!body.stream) {
    const message = reply.tool ? { role: 'assistant', content: null, tool_calls: toolCalls } : { role: 'assistant', content: reply.text }
    return send(res, 200, { id, object: 'chat.completion', created, model: body.model, choices: [{ index: 0, message, finish_reason: finish }], usage })
  }
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
  const chunk = (choice, extra = {}) => res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: body.model, choices: [choice], ...extra })}\n\n`)
  const delta = reply.tool ? { role: 'assistant', tool_calls: toolCalls.map((entry, index) => ({ index, ...entry })) } : { role: 'assistant', content: reply.text }
  chunk({ index: 0, delta, finish_reason: null })
  chunk({ index: 0, delta: {}, finish_reason: finish }, { usage })
  res.end('data: [DONE]\n\n')
}

const models = ['xdev-echo:latest']
createServer(async (req, res) => {
  const path = (req.url || '/').split('?')[0]
  console.log(`${new Date().toISOString()} ${req.method} ${path}`)
  try {
    if (req.method === 'GET' && path === '/api/version') return send(res, 200, { version: '0.9.0' })
    if (req.method === 'GET' && path === '/api/tags') return send(res, 200, { models: models.map((name) => ({ name, model: name, size: 1, details: { family: 'xdev' } })) })
    if (req.method === 'POST' && path === '/api/show') return send(res, 200, { capabilities: ['completion', 'tools', 'vision'] })
    if (req.method === 'GET' && path === '/api/ps') return send(res, 200, { models: models.map((name) => ({ name, model: name, context_length: 32768 })) })
    if (req.method === 'GET' && path === '/v1/models') return send(res, 200, { object: 'list', data: models.map((id) => ({ id, object: 'model', owned_by: 'library' })) })
    if (req.method === 'POST' && path === '/v1/chat/completions') return await chat(req, res)
    send(res, 404, { error: 'not found' })
  } catch (error) {
    send(res, 500, { error: String(error) })
  }
}).listen(11434, '127.0.0.1', () => console.log('fake model server on 127.0.0.1:11434'))
