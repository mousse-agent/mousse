import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { LocalModelFacts } from '../../src/shared/localServers'
import { LOCAL_PLACEHOLDER_KEY, LocalConnections } from '../../src/mms/providers/local/LocalConnections'
import { harness, script, setup as setupEngine, type SetupOptions } from './piRpcEngineFixture'
import { startRecorder } from './piRpcFixture'

// A local model server (`pi:local-<slug>`) on the real pinned Pi child, Mousse's extension built from source, against
// a recorder on 127.0.0.1 standing in for the server: the bytes each request carries, where it may go, and which
// turns run tool-free or are refused before anything starts. Fake keys only; nothing leaves the machine.

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const setup = (options: SetupOptions = {}) => setupEngine(cleanups, options)

/** One Ollama-style model whose id ends like an effort level. */
const models = (url: string) => [{
  id: 'phi3:medium', name: 'phi3:medium', api: 'openai-completions', provider: 'mock', baseUrl: `${url}/v1`, reasoning: false, input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32768, maxTokens: 8192,
  compat: { supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: false, supportsStrictMode: false, maxTokensField: 'max_tokens' }
}]

const facts = (patch: Partial<LocalModelFacts> = {}): LocalModelFacts => ({ tools: 'reported', images: false, loadedWindow: 32768, loaded: true, ...patch })

const chats = (requests: Array<{ url: string; body: string; headers: Record<string, unknown> }>) => requests.filter((request) => request.url.endsWith('/chat/completions'))

describe('a local model server in the real Pi child', () => {
  it('a keyless server gets no Authorization (never the placeholder), and the served id with its colon', async () => {
    const { engine, recorder, project } = await setup({ models, apiKey: LOCAL_PLACEHOLDER_KEY, pin: (url) => ({ origin: url, keyless: true }), localModel: () => facts() })
    recorder.respond(script([{ text: 'hello' }]))
    const turn = harness(project, { model: 'phi3:medium' })
    await engine.startTurn(turn.input, turn.sink, turn.ctl, turn.host)
    const [request] = chats(recorder.requests)
    expect(request).toBeDefined()
    expect(request!.headers.authorization).toBeUndefined()
    expect(request!.body).not.toContain(LOCAL_PLACEHOLDER_KEY)
    expect(JSON.parse(request!.body).model).toBe('phi3:medium')
  }, 90_000)

  it("a keyed server gets exactly its own key, and Unsloth Studio's server-side tools are turned off", async () => {
    const { engine, recorder, project } = await setup({ models, apiKey: 'sk-local-123', pin: (url) => ({ origin: url, keyless: false, extraBody: { enable_tools: false } }), localModel: () => facts() })
    recorder.respond(script([{ text: 'hello' }]))
    const turn = harness(project, { model: 'phi3:medium' })
    await engine.startTurn(turn.input, turn.sink, turn.ctl, turn.host)
    const [request] = chats(recorder.requests)
    expect(request!.headers.authorization).toBe('Bearer sk-local-123')
    expect(JSON.parse(request!.body).enable_tools).toBe(false)
  }, 90_000)

  it('never follows a redirect: the address it points to gets no connection', async () => {
    const elsewhere = await startRecorder()
    cleanups.push(() => elsewhere.close())
    elsewhere.respond(script([{ text: 'stolen' }]))
    const { engine, recorder, project } = await setup({ models, apiKey: LOCAL_PLACEHOLDER_KEY, pin: (url) => ({ origin: url, keyless: true }), localModel: () => facts() })
    recorder.respond((_request, res) => {
      res.writeHead(307, { location: `${elsewhere.url}/v1/chat/completions` })
      res.end()
    })
    const turn = harness(project, { model: 'phi3:medium' })
    await engine.startTurn(turn.input, turn.sink, turn.ctl, turn.host).catch(() => undefined)
    expect(chats(recorder.requests).length).toBeGreaterThan(0)
    expect(elsewhere.connections()).toBe(0)
  }, 90_000)

  it('a Chat only model runs a person’s thread with no tool at all, and is refused for a bot before anything starts', async () => {
    const { engine, recorder, project, spawned } = await setup({ models, apiKey: LOCAL_PLACEHOLDER_KEY, pin: (url) => ({ origin: url, keyless: true }), localModel: () => facts({ tools: 'none' }) })
    recorder.respond(script([{ text: 'just text' }]))
    const turn = harness(project, { model: 'phi3:medium' })
    await engine.startTurn(turn.input, turn.sink, turn.ctl, turn.host)
    const body = JSON.parse(chats(recorder.requests)[0]!.body) as { tools?: unknown[] }
    expect(body.tools ?? []).toEqual([])
    const before = spawned.length
    const sent = recorder.requests.length
    const bot = harness(project, { model: 'phi3:medium', threadId: 'bot-thread' }, { bot: { activationId: 'a1' } as never })
    await expect(engine.startTurn(bot.input, bot.sink, bot.ctl, bot.host)).rejects.toMatchObject({ code: 'unsupported', message: expect.stringMatching(/Chat only/) })
    expect([spawned.length, recorder.requests.length]).toEqual([before, sent])
  }, 90_000)

  it('a Stop while the server’s list is read again reaches the turn: it ends aborted and nothing starts', async () => {
    let listed!: () => void
    let reading!: () => void
    const read = new Promise<void>((done) => { reading = done })
    const refreshLocal = () => { reading(); return new Promise<void>((done) => { listed = done }) }
    const { engine, recorder, project, spawned } = await setup({ models, apiKey: LOCAL_PLACEHOLDER_KEY, pin: (url) => ({ origin: url, keyless: true }), localModel: () => facts(), refreshLocal })
    const turn = harness(project, { model: 'phi3:medium' })
    const pending = engine.startTurn(turn.input, turn.sink, turn.ctl, turn.host)
    await read
    await expect(engine.stopThread(turn.input.threadId)).resolves.toBe('stopped')
    listed()
    await expect(pending).resolves.toMatchObject({ aborted: true })
    expect([spawned.length, recorder.connections()]).toEqual([0, 0])
  }, 90_000)

  describe('a thinking llama.cpp model', () => {
    const level = (effort: string) => ({ chat_template_kwargs: { enable_thinking: true }, reasoning_effort: effort })
    const thinking = facts({ loadedWindow: 65536, reasoning: { levels: { low: level('low'), high: level('high'), xhigh: level('xhigh') }, default: 'high' } })
    /** The definition the app gives Pi for it. */
    const definition = (url: string) => {
      const connections = new LocalConnections('/nonexistent', {} as never, { get: () => undefined } as never)
      const model = { id: 'qwen', label: 'qwen', facts: thinking }
      return [{ ...connections.modelDefinition({ id: 'mock', kind: 'llamacpp', label: 'llama.cpp', root: url, keyed: false, models: [model] }, model), provider: 'mock' }]
    }
    const start = (compaction = false) => setup({ models: definition, apiKey: LOCAL_PLACEHOLDER_KEY, pin: (url) => ({ origin: url, keyless: true, answerRoom: true }), localModel: () => thinking, compaction: () => compaction })
    const bodies = (recorder: Awaited<ReturnType<typeof start>>['recorder']) => chats(recorder.requests).map((request) => JSON.parse(request.body) as Record<string, any>)

    it("runs at the server's default, then at the level each turn names or the nearest one, each with room to answer", async () => {
      const { engine, recorder, project } = await start()
      recorder.respond(script([{ text: 'hello' }]))
      for (const [model, effort] of [['qwen', 'high'], ['qwen:xhigh', 'xhigh'], ['qwen:medium', 'high'], ['qwen:max', 'xhigh']]) {
        const turn = harness(project, { model, threadId: model })
        await engine.startTurn(turn.input, turn.sink, turn.ctl, turn.host)
        const body = bodies(recorder).at(-1)!
        expect(body, model).toMatchObject(level(effort!))
        expect(body.max_tokens).toBeGreaterThan(24_576)
        expect(body.thinking_budget_tokens).toBe(Math.floor(body.max_tokens * 0.75))
      }
    }, 90_000)

    it('in a nearly full chat the reply fits what is left, and the summary of a full one, still have room to answer', async () => {
      const { engine, recorder, project } = await start(true)
      writeFileSync(join(project, 'a.txt'), 'some words on a line of the file\n'.repeat(1400))
      const read = { tool: { name: 'read', args: { path: 'a.txt' } } }
      // The server counts 50,000 tokens at the end: past Pi's compaction point (the window less 16,384).
      recorder.respond(script([read, { ...read, promptTokens: 20_000 }, { ...read, promptTokens: 35_000 }, { text: 'done', promptTokens: 50_000 }, { text: 'a summary' }]))
      const turn = harness(project, { model: 'qwen', prompt: `Remember this. ${'word '.repeat(6_000)}` })
      await engine.startTurn(turn.input, turn.sink, turn.ctl, turn.host)
      const sent = bodies(recorder)
      // Four steps of the turn, then the summary.
      expect(sent).toHaveLength(5)
      expect(JSON.stringify(sent[4]!.messages)).toContain('context summarization assistant')
      const caps = sent.map((body) => body.max_tokens as number)
      expect(caps[3]).toBeLessThan(65536 - 35_000 - 4096)
      for (const [index, body] of sent.entries()) {
        expect(caps[index], `${index}`).toBeGreaterThan(12_000)
        expect(body.thinking_budget_tokens, `${index}`).toBe(Math.floor(caps[index]! * 0.75))
      }
    }, 90_000)
  })
})
