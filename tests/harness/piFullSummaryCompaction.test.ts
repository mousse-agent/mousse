import { writeFileSync } from 'node:fs'
import type { ServerResponse } from 'node:http'
import { join } from 'node:path'
import type { AssistantMessage, Message } from '@earendil-works/pi-ai'
import { SessionManager, type SessionBeforeCompactEvent } from '@earendil-works/pi-coding-agent'
import { afterEach, describe, expect, it } from 'vitest'
import {
  KEEP_NOTHING,
  keptStepStart,
  mousseCompaction,
  recentUserMessages,
  recentUserMessageTokens,
  summaryMaxTokens,
  withoutHiddenDeclarations,
  type CompactionDeps
} from '../../src/mms/harness/pi/extension/compaction'
import type { RecordedRequest } from './piRpcFixture'
import { harness, setup as setupEngine } from './piRpcEngineFixture'

const at = Date.now()
const user = (text: string): Message => ({ role: 'user', content: text, timestamp: at })
const reply = (text: string): Message => ({ role: 'assistant', content: [{ type: 'text', text }], api: 'openai-completions', provider: 'mock', model: 'm', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: 'stop', timestamp: at })
const call = (id: string): Message => ({ ...(reply('') as AssistantMessage), content: [{ type: 'toolCall', id, name: 'read', arguments: { path: `${id}.txt` } }], stopReason: 'toolUse' })
const result = (id: string, text: string): Message => ({ role: 'toolResult', toolCallId: id, toolName: 'read', content: [{ type: 'text', text }], isError: false, timestamp: at })

function session(messages: Message[]): { manager: SessionManager; ids: string[] } {
  const manager = SessionManager.inMemory('/tmp')
  const ids = messages.map((message) => manager.appendMessage(message))
  return { manager, ids }
}

describe('what a compaction keeps', () => {
  it('sizes scale with the window, within bounds', () => {
    expect([summaryMaxTokens(32_000), summaryMaxTokens(98_304), summaryMaxTokens(1_000_000)]).toEqual([2_048, 5_898, 8_192])
    expect([recentUserMessageTokens(98_304), recentUserMessageTokens(1_000_000)]).toEqual([9_830, 20_000])
  })

  // The step the next request needs whole: in a run (tool results last), after a final reply, before an answer.
  const rows: Array<[string, Message[], (ids: string[]) => string | undefined]> = [
    ['in a run: the last assistant message that called tools, with its results', [user('go'), call('a'), result('a', 'A'), call('b'), result('b', 'B')], (ids) => ids[3]],
    ['after a final reply: nothing', [user('go'), call('a'), result('a', 'A'), reply('done')], () => undefined],
    ['a prompt not answered yet: that prompt', [user('go'), reply('done'), user('next')], (ids) => ids[2]]
  ]
  it.each(rows)('%s', (_name, messages, expected) => {
    const { manager, ids } = session(messages)
    expect(keptStepStart(manager.buildSessionProjection().entries)?.entryId).toBe(expected(ids))
  })

  it('recent user messages: newest first within the budget, oldest first in the result; the newest is cut when it alone is too long', () => {
    const { manager } = session([user('first'), reply('ok'), user('second'), reply('ok'), user('third')])
    expect(recentUserMessages(manager.getBranch(), 100)).toEqual(['first', 'second', 'third'])
    // Ten tokens hold "third" and "second" (11 characters), not "first".
    expect(recentUserMessages(manager.getBranch(), 3)).toEqual(['second', 'third'])
    const long = session([user('x'.repeat(1_000))])
    const [cut] = recentUserMessages(long.manager.getBranch(), 50)
    expect(cut.length).toBeLessThanOrEqual(200)
    expect(cut).toContain('left out')
  })
})

describe('the summary request', () => {
  const model = { id: 'm', provider: 'mock', api: 'openai-completions', contextWindow: 32_000, maxTokens: 4_096 } as never
  function run(messages: Message[], reason: SessionBeforeCompactEvent['reason'], customInstructions?: string) {
    const { manager } = session(messages)
    const sent: Array<{ systemPrompt?: string; messages: Message[] }> = []
    const deps: CompactionDeps = {
      complete: async (_model, context) => {
        sent.push(context)
        return { ...(reply('## Goal\nThe checkpoint') as AssistantMessage) }
      }
    }
    const event = { type: 'session_before_compact', preparation: { tokensBefore: 20_000 }, branchEntries: manager.getBranch(), reason, willRetry: false, signal: new AbortController().signal, ...(customInstructions ? { customInstructions } : {}) } as unknown as SessionBeforeCompactEvent
    const ctx = { model, sessionManager: manager, getContextUsage: () => ({ tokens: 20_000, contextWindow: 32_000, percent: 62 }) }
    return { sent, outcome: mousseCompaction(event, ctx as never, deps) }
  }

  it('reuses the conversation as it is with the instruction appended, and keeps nothing after a final reply', async () => {
    const history = [user('Fix the parser'), call('a'), result('a', 'AAAA'), reply('Fixed it.')]
    const { sent, outcome } = run(history, 'threshold', 'the parser bug')
    const compaction = (await outcome)?.compaction
    expect(sent).toHaveLength(1)
    expect(sent[0].systemPrompt).toBeUndefined()
    expect(sent[0].messages.slice(0, -1).map((message) => message.content)).toEqual(history.map((message) => message.content))
    expect(String(sent[0].messages.at(-1)!.content)).toContain('write a checkpoint')
    expect(String(sent[0].messages.at(-1)!.content)).toContain('the parser bug')
    expect(compaction?.firstKeptEntryId).toBe(KEEP_NOTHING)
    expect(compaction?.summary).toContain('The checkpoint')
    expect(compaction?.summary).toContain('<user-message>\nFix the parser\n</user-message>')
  })

  it('after an overflow the history goes as text, so the request fits', async () => {
    const { sent, outcome } = run([user('Fix the parser'), call('a'), result('a', 'AAAA'), reply('Fixed it.')], 'overflow')
    expect((await outcome)?.compaction.summary).toContain('The checkpoint')
    expect(sent[0].systemPrompt).toBeDefined()
    expect(sent[0].messages).toHaveLength(1)
    expect(String(sent[0].messages[0].content)).toContain('<conversation>')
  })

  it('a catalogue turn’s hidden tools are left out of the declarations, as Pi leaves them out of every request', () => {
    const system = { role: 'system', content: '', toolsAdded: [{ name: 'read' }, { name: 'thread_send' }, { name: 'use_tool' }], timestamp: at } as unknown as Message
    const [filtered, other] = withoutHiddenDeclarations([system, user('go')], new Set(['thread_send']))
    expect((filtered as unknown as { toolsAdded: Array<{ name: string }> }).toolsAdded.map((tool) => tool.name)).toEqual(['read', 'use_tool'])
    expect(other).toEqual(user('go'))
  })

  it('an empty or failed summary leaves the compaction to Pi', async () => {
    const { manager } = session([user('go'), reply('done')])
    const event = { preparation: { tokensBefore: 1 }, branchEntries: manager.getBranch(), reason: 'manual', signal: new AbortController().signal } as unknown as SessionBeforeCompactEvent
    const ctx = { model, sessionManager: manager, getContextUsage: () => undefined }
    expect(await mousseCompaction(event, ctx as never, { complete: async () => reply('  ') as AssistantMessage })).toBeUndefined()
    expect(await mousseCompaction(event, ctx as never, { complete: async () => { throw new Error('refused') } })).toBeUndefined()
  })
})

// Mousse's extension in the real pinned Pi child against an OpenAI-compatible mock.

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const FILES = ['a', 'b', 'c', 'd']
const SUMMARY_MARK = 'write a checkpoint of this whole conversation'

/**
 * A run that reads the four files on a 32K model: past Pi's threshold (32,000 − 16,384 tokens) after the third or
 * fourth read. Tool-output clearing keeps the four most recent results, so it clears nothing here.
 */
async function readFourFiles(compactionOff = false) {
  const { engine, recorder, project } = await setupEngine(cleanups, {
    models: (url) => [{ id: 'mock-model', name: 'Mock model', api: 'openai-completions', provider: 'mock', baseUrl: `${url}/v1`, reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32_000, maxTokens: 2048, compat: { supportsStore: false, supportsDeveloperRole: false } }]
  })
  for (const name of FILES) writeFileSync(join(project, `${name}.txt`), `${`FILE-${name.toUpperCase()} `.repeat(10)}\n`.repeat(225))
  let step = 0
  recorder.respond((request: RecordedRequest, res: ServerResponse) => {
    const usage = { prompt_tokens: Math.ceil(request.body.length / 4), completion_tokens: 5, total_tokens: Math.ceil(request.body.length / 4) + 5 }
    const summary = request.body.includes(SUMMARY_MARK)
    const current = summary ? -1 : step++
    const delta = summary
      ? { role: 'assistant', content: '## Goal\nCHECKPOINT-TEXT read the four files' }
      : current < FILES.length
        ? { tool_calls: [{ index: 0, id: `call_${current}`, type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: join(project, `${FILES[current]}.txt`) }) } }] }
        : { role: 'assistant', content: 'done' }
    const finish = 'tool_calls' in delta ? 'tool_calls' : 'stop'
    const chunks = [{ id: 'c', object: 'chat.completion.chunk', choices: [{ index: 0, delta }] }, { id: 'c', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: finish }], usage }]
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(`${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('')}data: [DONE]\n\n`)
  })
  const turn = harness(project, { prompt: 'Read the four files' })
  if (compactionOff) turn.host.context = { ...turn.host.context, compactionOff: true }
  const result = await engine.startTurn(turn.input, turn.sink, turn.ctl, turn.host)
  return { recorder, result }
}

describe('Pi compacts to a full summary', () => {
  it('past Pi’s threshold in a run: the summary request extends the last request, and the next request holds the checkpoint, the user’s message and the step in progress only', async () => {
    const { recorder, result } = await readFourFiles()
    expect(result.text).toBe('done')

    const bodies = recorder.requests.map((request) => JSON.parse(request.body) as { messages: unknown[]; tools?: unknown[] })
    const summaryAt = recorder.requests.findIndex((request) => request.body.includes(SUMMARY_MARK))
    expect(summaryAt).toBeGreaterThan(0)
    expect(recorder.requests.filter((request) => request.body.includes(SUMMARY_MARK))).toHaveLength(1)
    // The cache claim: the summary request starts with the whole request before it, with the same tools.
    const before = bodies[summaryAt - 1]
    const summaryRequest = bodies[summaryAt]
    expect(summaryRequest.messages.slice(0, before.messages.length)).toEqual(before.messages)
    expect(summaryRequest.tools).toEqual(before.tools)

    // After it: the checkpoint and the user's message word for word; the step in progress whole; no older output.
    const after = recorder.requests[summaryAt + 1].body
    expect(after).toContain('CHECKPOINT-TEXT')
    expect(after).toContain('<user-message>\\nRead the four files\\n</user-message>')
    const kept = FILES[summaryAt - 1].toUpperCase()
    expect(after).toContain(`FILE-${kept}`)
    for (const name of FILES.slice(0, summaryAt - 1)) expect(after).not.toContain(`FILE-${name.toUpperCase()}`)
    expect(after.length).toBeLessThan(recorder.requests[summaryAt - 1].body.length)
    // The files read last come back after the checkpoint: here as paths, since each is larger than a 32K window allows.
    expect(after).toContain('## Restored after compaction')
    expect(after).toContain(`${FILES[summaryAt - 2]}.txt (read): read it again`)
  }, 90_000)

  it('with compaction turned off, Pi’s threshold compacts nothing: no summary request, every read reaches the model', async () => {
    const { recorder, result } = await readFourFiles(true)
    expect(result.text).toBe('done')
    expect(recorder.requests.some((request) => request.body.includes(SUMMARY_MARK))).toBe(false)
    // Neither Pi's own summary ran.
    expect(recorder.requests).toHaveLength(FILES.length + 1)
    const last = recorder.requests.at(-1)!.body
    for (const name of FILES) expect(last).toContain(`FILE-${name.toUpperCase()}`)
  }, 90_000)
})
