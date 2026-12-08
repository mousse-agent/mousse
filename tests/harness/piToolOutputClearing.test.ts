import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import type { ServerResponse } from 'node:http'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  planToolOutputClearing,
  TOOL_OUTPUT_CLEARED_TEXT,
  type ToolResultSize
} from '../../src/mms/harness/pi/extension/toolOutputClearing'
import type { RecordedRequest } from './piRpcFixture'
import { harness, setup as setupEngine, type SetupOptions } from './piRpcEngineFixture'

const result = (id: string, tokens: number, extra: Partial<ToolResultSize> = {}): ToolResultSize => ({ id, tokens, current: false, cleared: false, ...extra })

describe('which tool results are cleared', () => {
  // Window 100k: the trigger is 50k, a clearing frees at least 10k, the four most recent results stay.
  const big = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => result(id, 8_000))
  const rows: Array<[string, Parameters<typeof planToolOutputClearing>[0], string[]]> = [
    ['below half the window: nothing', { results: big, contextTokens: 49_999, contextWindow: 100_000 }, []],
    ['past half: every result older than the four most recent', { results: big, contextTokens: 60_000, contextWindow: 100_000 }, ['a', 'b']],
    ['too little to free (one 8k result of a 100k window): nothing, so the cache holds', { results: big.slice(1), contextTokens: 60_000, contextWindow: 100_000 }, []],
    ['the results of the step that just ended stay, even past the four most recent',
      { results: [...big.slice(0, 2), ...['c', 'd', 'e', 'f', 'g'].map((id) => result(id, 8_000, { current: true }))], contextTokens: 90_000, contextWindow: 100_000 }, ['a', 'b']],
    ['results already cleared are not cleared again, nor counted among the recent ones',
      { results: [result('a', 8_000, { cleared: true }), ...big.slice(1)], contextTokens: 60_000, contextWindow: 100_000 }, []],
    ['small results stay: clearing them saves nothing',
      { results: [result('tiny', 50), ...big], contextTokens: 60_000, contextWindow: 100_000 }, ['a', 'b']],
    ['an unknown window: nothing', { results: big, contextTokens: 60_000, contextWindow: 0 }, []],
    ['sizes scale with the window: a 1M window needs 500k and frees 100k',
      { results: big.map((entry) => ({ ...entry, tokens: 60_000 })), contextTokens: 400_000, contextWindow: 1_000_000 }, []],
    ['a 1M window past half',
      { results: big.map((entry) => ({ ...entry, tokens: 60_000 })), contextTokens: 520_000, contextWindow: 1_000_000 }, ['a', 'b']]
  ]
  it.each(rows)('%s', (_name, input, expected) => {
    expect(planToolOutputClearing(input)).toEqual(expected)
  })
})

// Mousse's extension in the real pinned Pi child against an OpenAI-compatible mock: the requests Pi sends show what
// the model sees.

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** A 32k-token model; Pi's own compaction is off, so only the clearing changes the context. */
const setup = (options: SetupOptions = {}) => setupEngine(cleanups, {
  compaction: () => false,
  models: (url) => [{ id: 'mock-model', name: 'Mock model', api: 'openai-completions', provider: 'mock', baseUrl: `${url}/v1`, reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32_000, maxTokens: 2048, compat: { supportsStore: false, supportsDeveloperRole: false } }],
  ...options
})

const FILES = ['a', 'b', 'c', 'd', 'e', 'f']

/** Reads each file in turn, then answers; reports the request's size as its prompt tokens (four characters a token). */
function readEachFile(project: string) {
  let index = 0
  return (request: RecordedRequest, res: ServerResponse) => {
    const step = index
    index += 1
    const usage = { prompt_tokens: Math.ceil(request.body.length / 4), completion_tokens: 5, total_tokens: Math.ceil(request.body.length / 4) + 5 }
    const chunks: unknown[] = step < FILES.length
      ? [
          { id: 'c', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: `call_${step}`, type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: join(project, `${FILES[step]}.txt`) }) } }] } }] },
          { id: 'c', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage }
        ]
      : [
          { id: 'c', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: 'done' } }] },
          { id: 'c', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage }
        ]
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(`${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('')}data: [DONE]\n\n`)
  }
}

/** Each file is about 4k tokens and says which file it is. */
function writeFiles(project: string): void {
  for (const name of FILES) writeFileSync(join(project, `${name}.txt`), `${`FILE-${name.toUpperCase()} `.repeat(10)}\n`.repeat(225))
}

describe('Pi clears older tool results past half the window', () => {
  it('the requests after the trigger carry the note for the oldest reads and every recent read in full; the edits are in the session', async () => {
    const { engine, recorder, project, stateDir } = await setup()
    writeFiles(project)
    recorder.respond(readEachFile(project))
    const turn = harness(project, { prompt: 'Read the files' })
    const outcome = await engine.startTurn(turn.input, turn.sink, turn.ctl, turn.host)
    expect(outcome.text).toBe('done')
    expect(recorder.requests).toHaveLength(FILES.length + 1)

    const last = recorder.requests.at(-1)!.body
    // a and b were cleared (each when it fell out of the four most recent past the trigger); c to f are whole.
    expect(last).not.toContain('FILE-A')
    expect(last).not.toContain('FILE-B')
    for (const name of ['C', 'D', 'E', 'F']) expect(last).toContain(`FILE-${name}`)
    expect(last.split(TOOL_OUTPUT_CLEARED_TEXT).length - 1).toBe(2)
    // The calls stay: the model still sees what it read.
    expect(last).toContain('a.txt')
    // Before the trigger nothing was cleared.
    expect(recorder.requests[4].body).toContain('FILE-A')

    // The edits are entries of Pi's session, so a resumed session sees the same context.
    const sessions = join(stateDir, 'sessions')
    const lines = readdirSync(sessions, { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.jsonl'))
      .flatMap((file) => readFileSync(join(sessions, file), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { type: string }))
    expect(lines.filter((entry) => entry.type === 'context_edit')).toHaveLength(2)
  }, 90_000)

  it('with compaction turned off nothing is cleared', async () => {
    const { engine, recorder, project } = await setup()
    writeFiles(project)
    recorder.respond(readEachFile(project))
    const turn = harness(project, { prompt: 'Read the files' }, {})
    turn.host.context = { ...turn.host.context, compactionOff: true }
    expect((await engine.startTurn(turn.input, turn.sink, turn.ctl, turn.host)).text).toBe('done')
    const last = recorder.requests.at(-1)!.body
    for (const name of ['A', 'B', 'C', 'D', 'E', 'F']) expect(last).toContain(`FILE-${name}`)
    expect(last).not.toContain(TOOL_OUTPUT_CLEARED_TEXT)
  }, 90_000)
})
