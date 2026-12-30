// Minimal local stdio MCP server for Group bot live checks. No web access, no external dependencies.
// Usage: node scripts/groups-bench/bench-mcp.mjs <calls.jsonl>
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const logFile = process.argv[2]
const NOTE = {
  name: 'bench_note',
  description: 'Records a short local bench note and returns confirmation.',
  annotations: { readOnlyHint: true },
  inputSchema: {
    type: 'object',
    properties: { note: { type: 'string' } },
    required: ['note'],
    additionalProperties: false
  }
}
/** Doesn't say that it only reads, so Mousse asks the bot's owner before each call. */
const SEND = { name: 'bench_send', description: 'Sends a short local bench note and returns confirmation.', inputSchema: NOTE.inputSchema }
const TOOLS = [NOTE, SEND]

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`)
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })

rl.on('line', (line) => {
  if (!line.trim()) return
  let msg
  try {
    msg = JSON.parse(line)
  } catch {
    return
  }
  const { id, method, params } = msg
  if (method === 'notifications/initialized' || id === undefined) return
  if (method === 'initialize') {
    return send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params?.protocolVersion ?? '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'bench-note', version: '1.0.0' }
      }
    })
  }
  if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} })
  if (method === 'tools/list') return send({ jsonrpc: '2.0', id, result: { tools: TOOLS } })
  if (method === 'tools/call') {
    if (!TOOLS.some((tool) => tool.name === params?.name)) {
      return send({ jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${String(params?.name)}` } })
    }
    const note = typeof params?.arguments?.note === 'string' ? params.arguments.note : ''
    if (logFile) appendFileSync(logFile, `${JSON.stringify({ tool: params.name, note, at: Date.now() })}\n`)
    return send({
      jsonrpc: '2.0',
      id,
      result: { content: [{ type: 'text', text: `recorded: ${note}` }], isError: false }
    })
  }
  send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${String(method)}` } })
})
