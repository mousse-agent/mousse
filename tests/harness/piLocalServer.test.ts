import { writeFileSync } from 'node:fs'
import type { ServerResponse } from 'node:http'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { LocalModelFacts } from '../../src/shared/localServers'
import type { AdapterHost } from '../../src/mms/harness/adapter'
import { RunCounters, TurnBudget } from '../../src/mms/harness/budget'
import { LOCAL_PLACEHOLDER_KEY, LocalConnections } from '../../src/mms/providers/local/LocalConnections'
import { ProviderAuthService } from '../../src/mms/providers/ProviderAuthService'
import { harness, script, setup as setupEngine, type SetupOptions } from './piRpcEngineFixture'
import { startRecorder, type RecordedRequest } from './piRpcFixture'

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

  describe('a model whose server does not say whether it thinks', () => {
    const answer = (res: ServerResponse, status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    const row = (fields: Record<string, unknown>) => ({ '/v1/models': { object: 'list', data: [{ id: 'm', object: 'model', ...fields }] } })
    type Chat = (body: Record<string, any>, request: RecordedRequest, res: ServerResponse) => void
    const says = (text: string): Chat => (_body, request, res) => script([{ text }])(request, res)

    /** The server connected as a person connects it, its models and pin given to the real Pi, and one turn on it. */
    const connected = async (lists: Record<string, unknown>, chat: Chat, hosted = false) => {
      let service!: ProviderAuthService
      let id = ''
      const created = await setup({
        models: () => service.models.getModels(id).map((model) => ({ ...model, provider: 'mock' })),
        apiKey: LOCAL_PLACEHOLDER_KEY,
        pin: () => service.local.pin(id)!,
        localModel: (model) => service.local.facts(id, model)
      })
      const { recorder, engine, project, scratch } = created
      recorder.respond((request, res) => {
        const path = new URL(request.url, 'http://x').pathname
        if (path.endsWith('/chat/completions')) return chat(JSON.parse(request.body), request, res)
        answer(res, lists[path] ? 200 : 404, lists[path] ?? {})
      })
      service = new ProviderAuthService(join(scratch, 'auth.json'))
      service.stop()
      await service.init()
      const result = await service.local.connect({ address: hosted ? `${recorder.url}/v1` : recorder.url, hosted })
      if (!result.ok) throw new Error(result.message)
      id = result.providerId
      /** The reply rows a turn closed, as a person sees them. */
      const rows: unknown[] = []
      const run = async (prompt = 'Say hello', host: Partial<AdapterHost> = {}) => {
        const turn = harness(project, { model: 'm', prompt }, host)
        const result = await engine.startTurn(turn.input, turn.sink, turn.ctl, turn.host)
        rows.push(...turn.events.filter((event) => event.kind === 'text' && event.phase === 'complete' && event.content).map((event) => event.content))
        return result
      }
      return { run, project, rows, caps: () => chats(recorder.requests).map((request) => (JSON.parse(request.body) as { max_tokens?: number }).max_tokens) }
    }

    // What reaches each server for a reply's thinking and answer together: half the window, at most 32,768, unless the
    // server's own list says less or that the model does not think.
    it.each<[string, Record<string, unknown>, boolean, number]>([
      ['vLLM', row({ owned_by: 'vllm', max_model_len: 131072 }), false, 32768],
      ['KoboldCpp', { ...row({}), '/api/extra/version': { result: 'KoboldCpp' }, '/api/extra/true_max_context_length': { value: 32768 } }, false, 16384],
      ['LM Studio with no thinking settings for the model', { '/api/v1/models': { models: [{ key: 'm', type: 'llm', loaded_instances: [{ config: { context_length: 131072 } }], capabilities: { trained_for_tool_use: true } }] } }, false, 32768],
      ['a hosted API that states its reply limit', row({ context_window: 131072, max_completion_tokens: 16384 }), true, 16384],
      ['a hosted API that says the model does not think', row({ context_length: 131072, capabilities: { reasoning: false } }), true, 8192],
      ['a Chat only Ollama model that is not loaded, so its window is unknown', { '/api/version': { version: '0.30.0' }, '/api/tags': { models: [{ name: 'm' }] }, '/api/ps': { models: [] }, '/api/show': { capabilities: ['completion'] } }, false, 8192]
    ])('%s', async (_name, lists, hosted, room) => {
      const { run, caps } = await connected(lists, says('hello'), hosted)
      expect(await run()).toMatchObject({ text: 'hello' })
      expect(caps()).toEqual([room])
    }, 90_000)

    // Chinese text counts about a token a character, over three times pi-ai's estimate, as these servers count it.
    const chinese = '\u4e2d'.repeat(40_000)
    const counted = (body: Record<string, any>) => (JSON.stringify(body.messages).match(/[\u4e00-\u9fff]/g) ?? []).length

    describe('a server that refuses a reply past its window (vLLM up to 0.31)', () => {
      const vllm = () => connected(row({ owned_by: 'vllm', max_model_len: 65536 }), (body, request, res) => {
        if (counted(body) + body.max_tokens <= 65536) return script([{ text: 'hello' }])(request, res)
        answer(res, 400, { object: 'error', message: `This model's maximum context length is 65536 tokens. However, you requested ${counted(body) + body.max_tokens} tokens. Please reduce the length of the messages or completion.`, code: 400 })
      })

      it('still answers: the request goes again with the room it had before, and both count toward the run', async () => {
        const { run, caps } = await vllm()
        const counters = new RunCounters()
        expect(await run(chinese, { budget: new TurnBudget({ maxTurns: 2 }, counters) })).toMatchObject({ text: 'hello' })
        expect(caps()).toEqual([32768, 8192])
        expect(counters.requests).toBe(2)
      }, 90_000)

      it('gives back what the refused request reserved, so a run with a token limit still has room for the second', async () => {
        const { run, caps } = await vllm()
        expect(await run(chinese, { budget: new TurnBudget({ maxOutputTokens: 36_000 }, new RunCounters()) })).toMatchObject({ text: 'hello' })
        expect(caps()).toEqual([32768, 8192])
      }, 90_000)

      it('gets no second request from a run that may make one', async () => {
        const { run, caps } = await vllm()
        await expect(run(chinese, { budget: new TurnBudget({ maxTurns: 1 }, new RunCounters()) })).rejects.toMatchObject({ code: 'budget_exhausted' })
        expect(caps()).toEqual([32768])
      }, 90_000)
    })

    describe('a server that would drop the start of a chat to fit the reply (KoboldCpp)', () => {
      const kobold = (window: number, chat: Chat) => connected({ ...row({}), '/api/extra/version': { result: 'KoboldCpp' }, '/api/extra/true_max_context_length': { value: window } }, chat)
      const mixed = 'a1'.repeat(23_500)

      // Each character of these is a token of its own to some models.
      it.each([['Chinese', chinese, 40_000], ['letters and digits', mixed, 47_000]])('gets the whole of a long message in %s', async (_name, prompt, tokens) => {
        const { run, caps } = await kobold(65536, (body, request, res) => script([{ text: tokens + body.max_tokens > 65536 ? 'forgotten' : 'hello', promptTokens: tokens }])(request, res))
        expect(await run(prompt)).toMatchObject({ text: 'hello' })
        expect(caps()[0]).toBeGreaterThanOrEqual(8192)
      }, 90_000)

      it('is asked for what the whole request leaves, its instructions and tools included', async () => {
        let whole = 0
        const { run, caps } = await kobold(65536, (body, request, res) => {
          whole = JSON.stringify(body.messages).length + JSON.stringify(body.tools).length
          script([{ text: 'hello' }])(request, res)
        })
        await run('a1'.repeat(18_000))
        expect(caps()[0]).toBeGreaterThan(8192)
        expect(caps()[0]! + whole).toBeLessThanOrEqual(65536)
      }, 90_000)

      it('is asked for the full room again once it has counted a long chat', async () => {
        const steps = script([{ tool: { name: 'read', args: { path: 'a.txt' } }, promptTokens: 34_000 }, { text: 'hello', promptTokens: 45_000 }])
        const { run, project, caps } = await kobold(131072, (_body, request, res) => steps(request, res))
        writeFileSync(join(project, 'a.txt'), 'some words on a line of the file\n'.repeat(1400))
        await run('word '.repeat(30_000))
        expect(caps()).toEqual([8192, 32768])
      }, 90_000)

      // Tokens the second request holds at least, a token a character.
      it.each<[string, string, string, object, number]>([
        ['its replies', mixed, '', { completion_tokens: 18 }, 47_000],
        ['its prompts', 'a1'.repeat(15_000), 'a1'.repeat(3_750), { prompt_tokens: 32_100 }, 39_600]
      ])('is not asked for more on a count of %s alone', async (_name, prompt, note, usage, tokens) => {
        let step = 0
        const { run, project, caps } = await kobold(65536, (_body, request, res) => {
          step += 1
          if (step > 1) return script([{ text: 'hello' }])(request, res)
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.end(`data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: note, tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'read', arguments: '{"path":"a.txt"}' } }] }, finish_reason: 'tool_calls' }], usage })}\n\ndata: [DONE]\n\n`)
        })
        writeFileSync(join(project, 'a.txt'), 'a line')
        await run(prompt)
        expect(caps()).toHaveLength(2)
        expect(caps()[1]! + tokens).toBeLessThanOrEqual(65536)
      }, 90_000)

      it('is not asked for more on a count from before a compaction, whose summary that count does not hold', async () => {
        let step = 0
        const { run, project, caps } = await kobold(65536, (_body, request, res) => {
          if (request.body.includes('context summarization assistant')) return script([{ text: '\u4e2d'.repeat(22_000) }])(request, res)
          step += 1
          if (step <= 2) return script([{ tool: { name: 'read', args: { path: step === 1 ? 'a.txt' : 'b.txt' } }, promptTokens: 7_500 * step }])(request, res)
          if (step === 4) return script([{ text: 'The whole answer.', promptTokens: 45_000 }])(request, res)
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.end(`data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: 'The wh' }, finish_reason: 'length' }], usage: { prompt_tokens: 50_000, completion_tokens: 7_000, total_tokens: 57_000 } })}\n\ndata: [DONE]\n\n`)
        })
        writeFileSync(join(project, 'a.txt'), 'some words on a line of the file\n'.repeat(1500))
        writeFileSync(join(project, 'b.txt'), `${'a1'.repeat(400)}\n`.repeat(44))
        expect(await run(`Remember this. ${'word '.repeat(6_000)}`)).toMatchObject({ text: 'The whole answer.' })
        expect(step).toBe(4)
        expect(caps().at(-1)).toBe(8192)
      }, 90_000)
    })

    it.each<[string, number, string, number[]?]>([
      ['a refusal over a missing model', 400, 'The model does not exist.'],
      ['a refusal over a rate limit', 400, 'Maximum max_tokens_per_minute reached.'],
      ['a refusal over too many requests', 400, 'Too many requests. Requested 1 per second.'],
      ['a refusal over tokens a minute, which counts the reply ahead', 413, 'Request too large on tokens per minute (TPM): Limit 30000, Requested 45000.', [32768, 8192]],
      ['a gateway that gave up, whose reply may be billed', 504, 'Upstream timed out waiting for max_tokens 32768.']
    ])('%s goes out once, or again only for a smaller reply', async (_name, status, message, sent = [32768]) => {
      const { run, caps } = await connected(row({ owned_by: 'vllm', max_model_len: 131072 }), (_body, _request, res) => answer(res, status, { error: { message } }))
      await expect(run()).rejects.toThrow()
      expect(caps()).toEqual(sent)
    }, 90_000)

    it.each([4096, 4097, 6000])('a chat with no tools in a %i window has room for a reply', async (window) => {
      const { run, caps } = await connected({ '/api/v1/models': { models: [{ key: 'm', type: 'llm', loaded_instances: [{ config: { context_length: window } }], capabilities: { trained_for_tool_use: false } }] } }, says('hello'))
      await run()
      expect(caps()[0]).toBeGreaterThan(window / 4)
      expect(caps()[0]).toBeLessThanOrEqual(window / 2)
    }, 90_000)

    // The model thinks until its room is gone. Without this the chat shows "Done." for an empty reply.
    it.each([['nothing but thinking', ''], ['half an answer', 'The answer is']])('a turn that runs out of room after %s fails and says so', async (_name, text) => {
      const { run } = await connected(row({ owned_by: 'vllm', max_model_len: 131072 }), (body, _request, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        const chunk = (delta: object, rest: object = {}) => `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', choices: [{ index: 0, delta, ...rest }], ...(Object.keys(rest).length ? { usage: { prompt_tokens: 10, completion_tokens: body.max_tokens, total_tokens: 10 + body.max_tokens } } : {}) })}\n\n`
        res.end(`${chunk({ role: 'assistant', reasoning_content: 'Let me think' })}${text ? chunk({ content: text }) : ''}${chunk({}, { finish_reason: 'length' })}data: [DONE]\n\n`)
      })
      await expect(run()).rejects.toMatchObject({ code: 'context_overflow', message: expect.stringMatching(/ran out of room/) })
    }, 90_000)

    it.each([['at once', 4], ['after another tool', 5]])('a reply cut in a nearly full chat, which Pi compacts and answers again %s, is not kept beside the whole one', async (_name, last) => {
      let step = 0
      const { run, project, rows } = await connected(row({ owned_by: 'vllm', max_model_len: 65536 }), (_body, request, res) => {
        if (request.body.includes('context summarization assistant')) return script([{ text: 'a summary' }])(request, res)
        step += 1
        if (step <= 2 || (step === 4 && last === 5)) return script([{ ...(step === 2 ? { text: 'A note.' } : {}), tool: { name: 'read', args: { path: 'a.txt' } }, promptTokens: step < 3 ? 14_000 * step : 5_000 }])(request, res)
        if (step === last) return script([{ text: 'The whole answer.' }])(request, res)
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end(`data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: 'The wh' }, finish_reason: 'length' }], usage: { prompt_tokens: 42_000, completion_tokens: 15_000, total_tokens: 57_000 } })}\n\ndata: [DONE]\n\n`)
      })
      writeFileSync(join(project, 'a.txt'), 'some words on a line of the file\n'.repeat(1400))
      expect(await run(`Remember this. ${'word '.repeat(6_000)}`)).toMatchObject({ text: 'A note.\n\nThe whole answer.' })
      expect(step).toBe(last)
      expect(rows).toEqual(['A note.', 'The whole answer.'])
    }, 90_000)
  })
})
