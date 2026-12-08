import { mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AdapterHost, TurnInput } from '../../src/mms/harness/adapter'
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

  it('a llama.cpp model whose template thinks runs at Medium until the thread chooses, and Off turns its thinking off', async () => {
    const thinking = facts({ thinking: true, loadedWindow: 65536 })
    // The definition Mousse registers for the server, as the Providers page connected it.
    const definitions = (url: string) => {
      const connections = new LocalConnections(join(tmpdir(), 'mousse-no-such-local-connections.json'), {} as never, { get: () => undefined } as never)
      const record = { id: 'mock', kind: 'llamacpp' as const, label: 'llama.cpp', root: url, keyed: false, models: [{ id: 'qwen4-35b-a3b', label: 'qwen4-35b-a3b', facts: thinking }] }
      return [connections.modelDefinition(record, record.models[0]!)]
    }
    const { engine, recorder, project } = await setup({ models: definitions, apiKey: LOCAL_PLACEHOLDER_KEY, pin: (url) => ({ origin: url, keyless: true }), localModel: () => thinking })
    recorder.respond(script([{ text: 'one' }, { text: 'two' }]))
    const unchosen = harness(project, { model: 'qwen4-35b-a3b' })
    await engine.startTurn(unchosen.input, unchosen.sink, unchosen.ctl, unchosen.host)
    const off = harness(project, { model: 'qwen4-35b-a3b:off', threadId: 't-off' })
    await engine.startTurn(off.input, off.sink, off.ctl, off.host)
    const sent = chats(recorder.requests).map((request) => JSON.parse(request.body) as Record<string, unknown>)
    expect(sent.map((body) => [body.chat_template_kwargs, body.thinking_budget_tokens])).toEqual([
      [{ enable_thinking: true }, 8192],
      [{ enable_thinking: false }, 0]
    ])
  }, 120_000)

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

  it('refuses an agent turn on an unknown or too small window, and allows delegated work on tools the server reported or left unknown', async () => {
    let current = facts({ loadedWindow: undefined })
    const { engine, recorder, project, spawned } = await setup({ models, apiKey: LOCAL_PLACEHOLDER_KEY, pin: (url) => ({ origin: url, keyless: true }), localModel: () => current })
    const turn = harness(project, { model: 'phi3:medium' })
    await expect(engine.startTurn(turn.input, turn.sink, turn.ctl, turn.host)).rejects.toMatchObject({ message: expect.stringMatching(/window is unknown/) })
    current = facts({ loadedWindow: 4096 })
    await expect(engine.startTurn(turn.input, turn.sink, turn.ctl, turn.host)).rejects.toMatchObject({ message: expect.stringMatching(/4K window/) })
    expect([spawned.length, recorder.connections()]).toEqual([0, 0])
    recorder.respond(script([{ text: 'ok' }]))
    current = facts({ tools: 'unknown' })
    const child = harness(project, { model: 'phi3:medium', child: {} as never })
    await expect(engine.startTurn(child.input, child.sink, child.ctl, child.host)).resolves.toBeDefined()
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

  it('refuses a model the server does not list (a custom id) before anything starts', async () => {
    const { engine, recorder, project, spawned } = await setup({ models, apiKey: LOCAL_PLACEHOLDER_KEY, pin: (url) => ({ origin: url, keyless: true }), localModel: (id) => (id === 'phi3:medium' ? facts() : undefined) })
    const turn = harness(project, { model: 'my-custom-model' })
    const refs: unknown[] = []
    turn.sink.providerRef = (ref) => void refs.push(ref)
    await expect(engine.startTurn(turn.input, turn.sink, turn.ctl, turn.host)).rejects.toMatchObject({ code: 'unsupported', message: expect.stringMatching(/does not list my-custom-model/) })
    expect([spawned.length, recorder.connections()]).toEqual([0, 0])
    // The refused attempt names no native turn: a later switch never plans a handoff from it.
    expect(refs).toEqual([])
  }, 90_000)

  it('a thread’s fixed prompt is the same on its first and second turn, and a thread in another folder differs only in the last line', async () => {
    const mousseTools = () => [{ name: 'question_ask', description: 'Ask the person.', inputSchema: { type: 'object', properties: { question: { type: 'string' } } }, class: 'read' as const }]
    const { engine, recorder, project, scratch } = await setup({ models, apiKey: LOCAL_PLACEHOLDER_KEY, pin: (url) => ({ origin: url, keyless: true }), localModel: () => facts(), mousseTools })
    recorder.respond(script([{ text: 'one' }, { text: 'two' }, { text: 'three' }]))
    const bridge: AdapterHost['bridge'] = { mcp: { url: 'http://127.0.0.1:9/mcp', token: 'unused' }, turnToken: 'tt', sessionInstructions: 'Mousse session text.', turnPreamble: '', userMcp: 'proxy' }
    const first = harness(project, { model: 'phi3:medium' }, { bridge })
    await engine.startTurn(first.input, first.sink, first.ctl, first.host)
    const second = harness(project, { model: 'phi3:medium', runId: 'r2', attemptId: 'a2', nativeHistory: 'user: Say hello\nassistant: one' }, { bridge })
    await engine.startTurn(second.input, second.sink, second.ctl, second.host)
    const folder = join(scratch, 'other-folder')
    mkdirSync(folder)
    const elsewhere = harness(folder, { model: 'phi3:medium', threadId: 't2', runId: 'r3', attemptId: 'a3' }, { bridge })
    await engine.startTurn(elsewhere.input, elsewhere.sink, elsewhere.ctl, elsewhere.host)
    const sent = chats(recorder.requests).map((request) => JSON.parse(request.body) as { messages: Array<{ role: string; content: string }>; tools: unknown[] })
    expect(sent).toHaveLength(3)
    const [one, two, other] = sent.map((body) => ({ system: body.messages[0]!, tools: JSON.stringify(body.tools) }))
    expect(one.system.role).toBe('system')
    // Turn 1 of a new process already lists the turn's built-ins, as turn 2 does: the cached start is reused whole.
    expect(two).toEqual(one)
    const cwd = (dir: string) => `<cwd>\n${dir.replace(/\\/g, '/')}\n</cwd>`
    expect(one.system.content.endsWith(`Mousse session text.\n</addendum>\n\n${cwd(project)}`)).toBe(true)
    expect(other.tools).toBe(one.tools)
    expect(other.system.content).toBe(one.system.content.replace(cwd(project), cwd(folder)))
  }, 120_000)

  it('a thread handed over with its history gets the prompt first, on a model that takes system messages mid-conversation too', async () => {
    const later = (url: string) => models(url).map((model) => ({ ...model, compat: { ...model.compat, supportsMidConvoSystemMessages: true } }))
    const { engine, recorder, project } = await setup({ models: later, apiKey: LOCAL_PLACEHOLDER_KEY, pin: (url) => ({ origin: url, keyless: true }), localModel: () => facts() })
    recorder.respond(script([{ text: 'seeded' }]))
    const bridge: AdapterHost['bridge'] = { mcp: { url: 'http://127.0.0.1:9/mcp', token: 'unused' }, turnToken: 'tt', sessionInstructions: 'Mousse session text.', turnPreamble: '', userMcp: 'proxy' }
    const history = [
      { role: 'user', content: 'Earlier question', timestamp: 1 },
      { role: 'assistant', content: [{ type: 'text', text: 'Earlier answer' }], api: 'openai-completions', provider: 'mock', model: 'phi3:medium', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: 'stop', timestamp: 2 },
      { role: 'user', content: 'Say hello', timestamp: 3 }
    ] as TurnInput['messages']
    const turn = harness(project, { model: 'phi3:medium', threadId: 'handed-over', messages: history, nativeHistory: 'user: Earlier question\nassistant: Earlier answer' }, { bridge })
    await engine.startTurn(turn.input, turn.sink, turn.ctl, turn.host)
    const [request] = chats(recorder.requests)
    const messages = (JSON.parse(request!.body) as { messages: Array<{ role: string; content: unknown }> }).messages
    // The seeded session holds no system message: the prompt still leads, never after the history.
    expect(messages.map((message) => message.role)).toEqual(['system', 'user', 'assistant', 'user'])
    expect(messages[0]!.content).toContain('Mousse session text.')
  }, 120_000)
})
