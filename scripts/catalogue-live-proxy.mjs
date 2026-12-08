#!/usr/bin/env node
/**
 * A recording pass-through between Mousse and a local llama.cpp server, for the live check of a thread's tool catalogue
 * (docs/plans/local-tool-catalogue-live-check.md). Point the local connection at it instead of the server; each chat
 * request goes on unchanged, and one JSON line per request is appended to the log:
 *
 *   node scripts/catalogue-live-proxy.mjs --target http://127.0.0.1:8080 [--port 8089] [--log catalogue-live.jsonl]
 *
 * A line holds what the request declared (tool count and names, tools and system prompt in characters, a hash of the
 * fixed prefix up to the final `<cwd>` line), how the server read it (the prompt's tokens in all, those it processed and
 * those it reused from its cache, from llama.cpp's `timings` or the answer's `usage`; the prompt time) and the time to the
 * first streamed byte, and the tools the model called in its answer. No message text is written: only sizes, hashes and
 * tool names. A request whose client goes away, or whose answer the server cuts off, is cancelled on the other side too.
 */
import { createHash } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { pathToFileURL } from 'node:url'

const hash = (text) => createHash('sha256').update(text).digest('hex').slice(0, 16)

/** What a chat request declared, without its text. */
function describeRequest(raw) {
  let body
  try {
    body = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (!Array.isArray(body?.messages)) return undefined
  const tools = Array.isArray(body.tools) ? body.tools : []
  const toolsText = JSON.stringify(tools)
  const system = body.messages.filter((message) => message.role === 'system').map((message) => (typeof message.content === 'string' ? message.content : JSON.stringify(message.content))).join('\n')
  const cwd = system.lastIndexOf('<cwd>')
  const fixed = system.slice(0, cwd >= 0 ? cwd : system.length)
  return {
    model: body.model,
    messages: body.messages.length,
    tools: tools.length,
    toolNames: tools.map((tool) => tool?.function?.name).filter(Boolean),
    toolsChars: toolsText.length,
    systemChars: system.length,
    // Two threads of one kind share this up to their `<cwd>` line; a change between turns means a full re-read.
    prefixHash: hash(`${toolsText}\n${fixed}`),
    toolsHash: hash(toolsText)
  }
}

/** The streamed answer's last `timings` (llama.cpp) and the tools it called, from its SSE lines. */
function readAnswer(text) {
  let timings
  let usage
  const called = new Map()
  for (const line of text.split('\n')) {
    if (!line.startsWith('data: ') || line === 'data: [DONE]') continue
    let chunk
    try {
      chunk = JSON.parse(line.slice(6))
    } catch {
      continue
    }
    if (chunk.timings) timings = chunk.timings
    if (chunk.usage) usage = chunk.usage
    for (const choice of chunk.choices ?? [])
      for (const call of choice.delta?.tool_calls ?? []) {
        const entry = called.get(call.index) ?? { name: '', args: '' }
        if (call.function?.name) entry.name += call.function.name
        if (call.function?.arguments) entry.args += call.function.arguments
        called.set(call.index, entry)
      }
  }
  const calls = [...called.values()].map(({ name, args: raw }) => {
    // A `use_tool` call is logged as the tool it names: that is the tool the model chose.
    if (name !== 'use_tool') return { name }
    try {
      return { name, inner: JSON.parse(raw).tool }
    } catch {
      return { name, inner: null }
    }
  })
  return { timings, usage, calls }
}

/**
 * A request's prompt tokens: in all (`promptTokens`), processed now (`processedTokens`) and reused from the server's cache
 * (`cachedTokens`). llama.cpp's `timings.prompt_n` counts only the processed ones, so on a warm cache it is far below
 * the prompt: the total is `usage.prompt_tokens` when the answer has it, else processed plus cached. Unknown is null.
 */
export function promptTokenCounts(timings, usage) {
  const processed = typeof timings?.prompt_n === 'number' ? timings.prompt_n : null
  const cached = typeof timings?.cache_n === 'number' ? timings.cache_n : null
  const total = typeof usage?.prompt_tokens === 'number' ? usage.prompt_tokens : processed !== null && cached !== null ? processed + cached : null
  return { promptTokens: total, processedTokens: processed, cachedTokens: cached }
}

/** Starts the proxy in front of `target` on 127.0.0.1:`port`, appending one line per chat request to `log`. */
export function startProxy({ target, port, log, quiet = false }) {
  const upstream = new URL(target)
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const body = Buffer.concat(chunks)
      const started = performance.now()
      const described = req.url?.includes('/chat/completions') ? describeRequest(body.toString('utf8')) : undefined
      const send = upstream.protocol === 'https:' ? httpsRequest : httpRequest
      const headers = { ...req.headers, host: upstream.host, 'content-length': body.length }
      const out = send({ protocol: upstream.protocol, hostname: upstream.hostname, port: upstream.port, method: req.method, path: req.url, headers }, (answer) => {
        res.writeHead(answer.statusCode ?? 502, answer.headers)
        let firstByteMs
        const seen = []
        answer.on('data', (chunk) => {
          firstByteMs ??= Math.round(performance.now() - started)
          if (described) seen.push(chunk)
          res.write(chunk)
        })
        // An answer the server cut off ends the client's response too, instead of leaving it waiting; it is not logged.
        answer.on('close', () => {
          if (!answer.complete) res.destroy()
        })
        answer.on('error', () => res.destroy())
        answer.on('end', () => {
          res.end()
          if (!described) return
          const { timings, usage, calls } = readAnswer(Buffer.concat(seen).toString('utf8'))
          const line = {
            at: new Date().toISOString(),
            status: answer.statusCode,
            ...described,
            firstByteMs,
            totalMs: Math.round(performance.now() - started),
            ...promptTokenCounts(timings, usage),
            promptMs: timings?.prompt_ms ?? null,
            calls
          }
          appendFileSync(log, `${JSON.stringify(line)}\n`)
          if (quiet) return
          const inner = calls.map((call) => (call.inner ? `use_tool(${call.inner})` : call.name)).join(', ')
          console.log(`${line.at} tools=${line.tools} prefix=${line.prefixHash} prompt=${line.promptTokens} processed=${line.processedTokens} cached=${line.cachedTokens} firstByte=${firstByteMs}ms${inner ? ` called: ${inner}` : ''}`)
        })
      })
      // A client that goes away before its response ended cancels the request upstream, so the server stops generating
      // and the next request's timing is not held up by an answer nobody reads.
      res.on('close', () => {
        if (!res.writableFinished) out.destroy()
      })
      out.on('error', (error) => {
        if (res.destroyed || res.headersSent) return void res.destroy()
        res.writeHead(502, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: `proxy: ${error.message}` } }))
      })
      out.end(body)
    })
  })
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2)
  const flag = (name, fallback) => {
    const at = args.indexOf(name)
    return at >= 0 && args[at + 1] ? args[at + 1] : fallback
  }
  const target = flag('--target')
  if (!target) {
    console.error('usage: node scripts/catalogue-live-proxy.mjs --target http://127.0.0.1:8080 [--port 8089] [--log catalogue-live.jsonl]')
    process.exit(2)
  }
  const log = flag('--log', 'catalogue-live.jsonl')
  const server = await startProxy({ target, port: Number(flag('--port', '8089')), log })
  console.log(`recording ${new URL(target).origin} on http://127.0.0.1:${server.address().port}, log ${log}`)
}
