import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ProviderAuthService } from '../../src/mms/providers/ProviderAuthService'
import { runPiOneShot } from '../../src/mms/harness/drivers/pi/oneShot'
import { piRpcProfileOptions } from '../../src/mms/harness/drivers/pi/profile'
import { piRuntimePaths } from '../../src/mms/harness/pi/launch'
import { resolveReasoning } from '../../src/shared/modelVariants'
import { openAICompletionsApi } from '@earendil-works/pi-ai/compat'
import { LOCAL_PLACEHOLDER_KEY } from '../../src/mms/providers/local/LocalConnections'
import { pinnedStreams } from '../../src/mms/providers/local/http'
import { systemClock } from '../../src/mms/net/clock'
import { NetDatabase } from '../../src/mms/net/store/database'
import { DurableRpcDispatcher } from '../../src/mms/net/sync/rpcDispatcher'
import { newId } from '../../src/shared/net'

// Local model servers against fake servers on 127.0.0.1 only. Every request each server receives is recorded, so a
// test can say exactly what was sent where (headers and body bytes), and that nothing was sent at all.

interface Seen {
  method: string
  path: string
  headers: IncomingMessage['headers']
  body: string
}

type Route = (request: Seen, res: ServerResponse) => void

interface Fake {
  root: string
  seen: Seen[]
  /** Raw TCP connections: zero means nothing reached this server. */
  connections(): number
  route(path: string, handler: Route): void
  close(): Promise<void>
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) })
  res.end(text)
}

/** An OpenAI chat-completions stream answering `text`. */
function chatStream(res: ServerResponse, text: string): void {
  const chunks = [
    { id: 'c', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: text } }] },
    { id: 'c', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }
  ]
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  res.end(`${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('')}data: [DONE]\n\n`)
}

async function fake(routes: Record<string, Route> = {}): Promise<Fake> {
  const table = new Map(Object.entries(routes))
  const seen: Seen[] = []
  let connections = 0
  const sockets = new Set<Socket>()
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://x')
      const request: Seen = { method: req.method ?? 'GET', path: url.pathname, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') }
      seen.push(request)
      const handler = table.get(url.pathname)
      if (handler) handler(request, res)
      else json(res, 404, { error: 'not found' })
    })
  })
  server.on('connection', (socket: Socket) => {
    connections += 1
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return {
    root: `http://127.0.0.1:${port}`,
    seen,
    connections: () => connections,
    route: (path, handler) => void table.set(path, handler),
    close: () => new Promise<void>((resolve) => {
      for (const socket of sockets) socket.destroy()
      server.close(() => resolve())
    })
  }
}

/** An Ollama: `/api/version`, two models on disk (one served from its cloud), one in memory at 8K. */
function ollamaRoutes(): Record<string, Route> {
  return {
    '/api/version': (_r, res) => json(res, 200, { version: '0.13.0' }),
    '/api/tags': (_r, res) => json(res, 200, { models: [{ name: 'phi3:medium', model: 'phi3:medium' }, { name: 'gpt-oss:120b-cloud', model: 'gpt-oss:120b-cloud', remote_host: 'https://ollama.com:443', remote_model: 'gpt-oss:120b' }] }),
    '/api/ps': (_r, res) => json(res, 200, { models: [{ name: 'phi3:medium', model: 'phi3:medium', context_length: 8192 }] }),
    '/api/show': (r, res) => {
      const model = (JSON.parse(r.body) as { model: string }).model
      json(res, 200, model === 'phi3:medium' ? { capabilities: ['completion', 'tools'] } : { capabilities: ['completion', 'tools'], remote_host: 'https://ollama.com:443' })
    },
    '/v1/chat/completions': (_r, res) => chatStream(res, 'hello from ollama')
  }
}

/** A model that passes the tool check: it calls the check's function with the word asked, then says the word. */
function toolCheckRoute(): Route {
  let step = 0
  return (r, res) => {
    step += 1
    const body = JSON.parse(r.body) as { tools?: Array<{ function: { name: string } }> }
    const word = /ok\d{4}/.exec(r.body)![0]
    if (step === 1) {
      const name = body.tools![0]!.function.name
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(`data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name, arguments: JSON.stringify({ word }) } }] } }] })}\n\ndata: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\ndata: [DONE]\n\n`)
      return
    }
    chatStream(res, word)
  }
}

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})

async function server(routes: Record<string, Route>): Promise<Fake> {
  const created = await fake(routes)
  cleanups.push(() => created.close())
  return created
}

/** A profile's provider credentials in a scratch home, with the background catalog refresh off (no network). */
async function auth(home = mkdtempSync(join(tmpdir(), 'mousse-local-'))): Promise<{ service: ProviderAuthService; home: string }> {
  const service = new ProviderAuthService(join(home, 'auth.json'))
  service.stop()
  await service.init()
  cleanups.push(() => rmSync(home, { recursive: true, force: true }))
  return { service, home }
}

const signal = () => AbortSignal.timeout(10_000)
const oneShot = (model: string) => ({ model, system: 'Name the chat.', prompt: 'hello', onActivity: () => {} }) as never

function chats(server: Fake): Seen[] {
  return server.seen.filter((request) => request.path === '/v1/chat/completions')
}

describe('local model servers', () => {
  it('detects servers by their endpoints on the ports asked, and an always-keyed Unsloth Studio as needing its key', async () => {
    const ollama = await server(ollamaRoutes())
    const unsloth = await server({
      '/api/health': (_r, res) => json(res, 200, { status: 'healthy', service: 'Unsloth UI Backend' }),
      '/v1/models': (r, res) => (r.headers.authorization ? json(res, 200, { data: [] }) : json(res, 401, { detail: 'unauthorized' }))
    })
    const llama = await server({ '/v1/models': (_r, res) => json(res, 200, { object: 'list', data: [{ id: 'qwen3-8b', object: 'model', owned_by: 'llamacpp' }] }) })
    const { service } = await auth()
    const port = (fake: Fake) => Number(new URL(fake.root).port)
    const rows = await service.local.detect({ hosts: ['127.0.0.1'], ports: [port(ollama), port(unsloth), port(llama)], installed: () => ['lmstudio'] })
    expect(rows.map((row) => [row.kind, row.state, row.count])).toEqual([
      ['ollama', 'running', 2],
      ['unsloth', 'needs_key', undefined],
      ['llamacpp', 'running', 1],
      ['lmstudio', 'not_running', undefined]
    ])
  })

  it('restores saved connections at start without a request, and lists their models with what the server said', async () => {
    const ollama = await server(ollamaRoutes())
    const first = await auth()
    expect((await first.service.local.connect({ address: ollama.root })).ok).toBe(true)
    const before = ollama.connections()
    // A new start of the same installation: the record is read from disk, the server is not asked.
    const second = await auth(first.home)
    const listed = second.service.getConfiguredLlmProviders().find((provider) => provider.id === 'local-ollama')
    expect(ollama.connections()).toBe(before)
    expect(listed?.models.map((model) => [model.id, model.contextWindow, model.local?.tools, model.local?.cloud])).toEqual([
      ['phi3:medium', 8192, 'reported', undefined],
      ['gpt-oss:120b-cloud', undefined, 'reported', true]
    ])
    // Not offered as an API key in Add provider.
    expect(second.service.getLoginOptions().some((option) => option.id === 'local-ollama')).toBe(false)
  })

  it('keeps two servers with the same model ids apart: each request goes to its own server', async () => {
    const a = await server(ollamaRoutes())
    const b = await server(ollamaRoutes())
    const { service } = await auth()
    const first = await service.local.connect({ address: a.root })
    const second = await service.local.connect({ address: b.root })
    expect([first.ok && first.providerId, second.ok && second.providerId]).toEqual(['local-ollama', 'local-ollama-2'])
    await runPiOneShot(service.models, 'local-ollama-2', oneShot('phi3:medium'), signal())
    expect([chats(a).length, chats(b).length]).toEqual([0, 1])
    await runPiOneShot(service.models, 'local-ollama', oneShot('phi3:medium'), signal())
    expect([chats(a).length, chats(b).length]).toEqual([1, 1])
  })

  it("gives two connects at once their own ids, and never gives a removed connection's id to another server", async () => {
    const a = await server(ollamaRoutes())
    const b = await server(ollamaRoutes())
    const c = await server(ollamaRoutes())
    const { service, home } = await auth()
    const [first, second] = await Promise.all([service.local.connect({ address: a.root }), service.local.connect({ address: b.root })])
    const ids = [first.ok && first.providerId, second.ok && second.providerId]
    expect(new Set(ids).size).toBe(2)
    await service.local.remove('local-ollama')
    const third = await service.local.connect({ address: c.root })
    expect(third.ok && third.providerId).not.toBe('local-ollama')
    // Still true after a restart: the removed id is recorded.
    const again = await auth(home)
    const fourth = await again.service.local.connect({ address: a.root })
    expect([third.ok && third.providerId, second.ok && second.providerId, first.ok && first.providerId]).not.toContain(fourth.ok && fourth.providerId)
    expect(fourth.ok && fourth.providerId).not.toBe('local-ollama')
  })

  it('keeps the saved facts when a refresh is stopped part-way', async () => {
    const ollama = await server(ollamaRoutes())
    const { service } = await auth()
    await service.local.connect({ address: ollama.root })
    ollama.route('/api/show', () => undefined)
    expect(await service.local.refresh('local-ollama', { signal: AbortSignal.timeout(200) })).toBe(false)
    expect(service.local.facts('local-ollama', 'phi3:medium')?.tools).toBe('reported')
  })

  it('has a new model list for a turn at once from a server that never says which voices it offers', async () => {
    const list = (...ids: string[]): Route => (_r, res) => json(res, 200, { object: 'list', data: ids.map((id) => ({ id, object: 'model' })) })
    const speech = await server({ '/v1/models': list('kokoro'), '/v1/audio/voices': (_r, res) => json(res, 200, { voices: ['af_heart'] }) })
    const { service } = await auth()
    const connected = await service.local.connect({ address: speech.root })
    if (!connected.ok) throw new Error(connected.message)
    speech.route('/v1/models', list('kokoro', 'new-model'))
    speech.route('/v1/audio/voices', () => undefined)
    // As a turn does, which waits no longer than this.
    expect(await service.local.refresh(connected.providerId, { signal: AbortSignal.timeout(400) })).toBe(true)
    expect(service.local.views(connected.providerId).map((model) => model.id)).toEqual(['kokoro', 'new-model'])
    expect(speech.seen.filter((request) => request.path === '/v1/audio/voices')).toHaveLength(1)
    expect(service.local.voiceAbility(connected.providerId, 'kokoro').speak?.voices).toHaveLength(1)
  })

  it('offers no voice from a server that lists only chat models, nor from a model that is known to chat', async () => {
    const ollama = await server({ ...ollamaRoutes(), '/api/show': (_r, res) => json(res, 200, { capabilities: ['completion'] }) })
    const lmStudio = await server({ '/api/v1/models': (_r, res) => json(res, 200, { models: [{ key: 'qwen', type: 'llm' }] }) })
    const { service } = await auth()
    const voiceOf = async (root: string) => {
      const connected = await service.local.connect({ address: root })
      if (!connected.ok) throw new Error(connected.message)
      return service.local.voiceAbility(connected.providerId, service.local.views(connected.providerId)[0]!.id)
    }
    expect(await voiceOf(ollama.root)).toEqual({})
    expect(await voiceOf(lmStudio.root)).toEqual({})
    // The same server says nothing of its model, then that it uses tools, then that it thinks.
    const llama = await server({ '/v1/models': (_r, res) => json(res, 200, { object: 'list', data: [{ id: 'mine', owned_by: 'llamacpp' }] }) })
    expect(Object.keys(await voiceOf(llama.root))).toEqual(['listen', 'speak'])
    for (const caps of [{ supports_tools: true }, { supports_reasoning_effort: true }]) {
      llama.route('/props', (_r, res) => json(res, 200, { chat_template_caps: caps }))
      expect(await voiceOf(llama.root), JSON.stringify(caps)).toEqual({})
    }
  })

  it('connects a server that never says which voices it offers, after a short wait', async () => {
    const speech = await server({ '/v1/models': (_r, res) => json(res, 200, { object: 'list', data: [{ id: 'kokoro', object: 'model' }] }), '/v1/audio/voices': () => undefined })
    const { service } = await auth()
    const start = Date.now()
    expect(await service.local.connect({ address: speech.root })).toMatchObject({ ok: true, count: 1 })
    expect(speech.seen.some((request) => request.path === '/v1/audio/voices')).toBe(true)
    expect(Date.now() - start).toBeLessThan(4_000)
  })

  it('sends a model id with a colon as it is, never as a model at an effort', async () => {
    const ollama = await server(ollamaRoutes())
    const { service } = await auth()
    await service.local.connect({ address: ollama.root })
    const { text } = await runPiOneShot(service.models, 'local-ollama', oneShot('phi3:medium'), signal())
    expect(text).toBe('hello from ollama')
    expect(JSON.parse(chats(ollama)[0]!.body).model).toBe('phi3:medium')
  })

  it('sends no Authorization to a keyless server, and exactly its own key to a keyed one; the key is in the credential store only', async () => {
    const keyless = await server(ollamaRoutes())
    const keyed = await server({
      '/v1/models': (r, res) => (r.headers.authorization === 'Bearer sk-local-123' ? json(res, 200, { object: 'list', data: [{ id: 'served', object: 'model', owned_by: 'vllm', max_model_len: 32768 }] }) : json(res, 401, {})),
      '/v1/chat/completions': (_r, res) => chatStream(res, 'ok')
    })
    const { service, home } = await auth()
    await service.local.connect({ address: keyless.root })
    expect(await service.local.connect({ address: keyed.root })).toMatchObject({ ok: false, problem: 'needs_key' })
    expect(await service.local.connect({ address: keyed.root, apiKey: 'sk-local-123' })).toMatchObject({ ok: true, providerId: 'local-vllm' })
    await runPiOneShot(service.models, 'local-ollama', oneShot('phi3:medium'), signal())
    await runPiOneShot(service.models, 'local-vllm', oneShot('served'), signal())
    expect(chats(keyless)[0]!.headers.authorization).toBeUndefined()
    expect(chats(keyed)[0]!.headers.authorization).toBe('Bearer sk-local-123')
    // Neither the placeholder nor the real key is written beside the connections.
    const records = readFileSync(join(home, 'local-connections.json'), 'utf8')
    expect(records).not.toContain('sk-local-123')
    expect(records).not.toContain(LOCAL_PLACEHOLDER_KEY)
    expect(readFileSync(join(home, 'auth.json'), 'utf8')).not.toContain(LOCAL_PLACEHOLDER_KEY)
  })

  it('never follows a redirect: the request it points to is never made', async () => {
    const elsewhere = await server({ '/v1/chat/completions': (_r, res) => chatStream(res, 'stolen') })
    const ollama = await server(ollamaRoutes())
    const { service } = await auth()
    await service.local.connect({ address: ollama.root })
    ollama.route('/v1/chat/completions', (_r, res) => {
      res.writeHead(307, { location: `${elsewhere.root}/v1/chat/completions` })
      res.end()
    })
    await expect(runPiOneShot(service.models, 'local-ollama', oneShot('phi3:medium'), signal())).rejects.toThrow()
    expect(elsewhere.connections()).toBe(0)
  })

  it('answers 404 and an unreachable address with the problem the dialog shows, and asks before plain http to another machine', async () => {
    const notModels = await server({})
    const { service } = await auth()
    expect(await service.local.connect({ address: notModels.root })).toMatchObject({ ok: false, problem: 'not_a_model_server' })
    const gone = await fake({})
    await gone.close()
    expect(await service.local.connect({ address: gone.root })).toMatchObject({ ok: false, problem: 'unreachable' })
    // 192.0.2.0/24 is reserved for documentation: nothing is asked before consent.
    expect(await service.local.connect({ address: '192.0.2.10:11434' })).toMatchObject({ ok: false, problem: 'cleartext_consent' })
    expect(await service.local.connect({ address: 'http://user:pw@127.0.0.1:1' })).toMatchObject({ ok: false, problem: 'invalid_address' })
  })

  it('stops a request when its signal aborts', async () => {
    const ollama = await server(ollamaRoutes())
    const { service } = await auth()
    await service.local.connect({ address: ollama.root })
    let closed = false
    const controller = new AbortController()
    // The server starts answering and never finishes; Stop comes once the request is on the wire.
    ollama.route('/v1/chat/completions', (_r, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: 'par' } }] })}\n\n`)
      res.on('close', () => void (closed = true))
      setTimeout(() => controller.abort(), 50)
    })
    const call = runPiOneShot(service.models, 'local-ollama', oneShot('phi3:medium'), controller.signal)
    await expect(call).rejects.toThrow()
    await expect.poll(() => closed).toBe(true)
  })

  it("turns Unsloth Studio's own server-side tools off in every chat request", async () => {
    const unsloth = await server({
      '/api/health': (_r, res) => json(res, 200, { status: 'healthy', service: 'Unsloth UI Backend' }),
      '/v1/models': (r, res) => (r.headers.authorization ? json(res, 200, { object: 'list', data: [{ id: 'gemma-4', object: 'model', loaded: true, context_length: 16384 }] }) : json(res, 401, {})),
      '/v1/chat/completions': (_r, res) => chatStream(res, 'ok')
    })
    const { service } = await auth()
    expect(await service.local.connect({ address: unsloth.root, apiKey: 'sk-unsloth-abc' })).toMatchObject({ ok: true, kind: 'unsloth' })
    await runPiOneShot(service.models, 'local-unsloth', oneShot('gemma-4'), signal())
    expect(JSON.parse(chats(unsloth)[0]!.body).enable_tools).toBe(false)
  })

  it('checks tools only on a model already in memory, and records a passed round trip', async () => {
    const ollama = await server(ollamaRoutes())
    const { service } = await auth()
    await service.local.connect({ address: ollama.root })
    // gpt-oss:120b-cloud is not in /api/ps: the check never loads it, and says where to load it.
    expect(await service.local.checkTools('local-ollama', 'gpt-oss:120b-cloud')).toEqual({ ok: false, problem: 'cold', message: 'Load it in Ollama first' })
    expect(chats(ollama)).toHaveLength(0)
    // A server that cannot say what is in memory may load the model to answer: no check either.
    ollama.route('/api/ps', (_r, res) => json(res, 500, {}))
    expect(await service.local.checkTools('local-ollama', 'phi3:medium')).toEqual({ ok: false, problem: 'cold', message: 'Ollama does not say if it is loaded' })
    expect(chats(ollama)).toHaveLength(0)
    ollama.route('/api/ps', ollamaRoutes()['/api/ps']!)
    ollama.route('/v1/chat/completions', toolCheckRoute())
    expect(await service.local.checkTools('local-ollama', 'phi3:medium')).toEqual({ ok: true, tools: 'passed' })
    expect(service.local.facts('local-ollama', 'phi3:medium')?.tools).toBe('passed')
  })

  it("lists any other OpenAI-compatible server's models with the window and name its list states, and runs no tool check on them", async () => {
    // What hosted OpenAI-compatible APIs put in their list (OpenRouter's fields, vLLM's, Groq's), beside rows that state
    // no window or something that is not a token count.
    const generic = await server({
      '/v1/models': (_r, res) =>
        json(res, 200, {
          object: 'list',
          data: [
            { id: 'auto/coding', object: 'model', owned_by: 'example', name: 'Auto: best for coding', context_length: 128000 },
            { id: 'served', object: 'model', max_model_len: 32768 },
            { id: 'groq-style', object: 'model', context_window: 131072 },
            { id: 'bare', object: 'model' },
            { id: 'not-a-count', object: 'model', context_length: 'large', name: '' }
          ]
        }),
      '/v1/chat/completions': (_r, res) => chatStream(res, 'ok')
    })
    const { service } = await auth()
    expect(await service.local.connect({ address: generic.root })).toMatchObject({ ok: true, kind: 'openai', label: 'Local server', count: 5 })
    expect(service.local.views('local-server').map((model) => [model.id, model.label, model.loadedWindow])).toEqual([
      ['auto/coding', 'Auto: best for coding', 128000],
      ['served', 'served', 32768],
      ['groq-style', 'groq-style', 131072],
      ['bare', 'bare', undefined],
      ['not-a-count', 'not-a-count', undefined]
    ])
    // Turns plan with the stated window, not the small one a model with no window gets.
    const listed = service.getConfiguredLlmProviders().find((provider) => provider.id === 'local-server')
    expect(listed?.models.find((model) => model.id === 'auto/coding')?.contextWindow).toBe(128000)
    // It cannot say what is in memory, so Check tools sends nothing and names the server that cannot say.
    expect(await service.local.checkTools('local-server', 'auto/coding')).toEqual({ ok: false, problem: 'cold', message: 'Local server does not say if it is loaded' })
    expect(chats(generic)).toHaveLength(0)
  })

  describe('a hosted OpenAI-compatible API', () => {
    /** A hosted API: its model list and chat behind its key, and every endpoint a local server would answer too. */
    const hostedRoutes = (): Record<string, Route> => {
      const keyed = (handler: Route): Route => (r, res) => (r.headers.authorization === 'Bearer sk-hosted' ? handler(r, res) : json(res, 401, {}))
      return {
        '/v1/models': keyed((_r, res) => json(res, 200, { object: 'list', data: [{ id: 'auto/coding', object: 'model' }] })),
        // An Ollama-like answer it would be mistaken for, were it probed as a local server.
        '/api/version': (_r, res) => json(res, 200, { version: '1.0' }),
        '/v1/chat/completions': keyed(toolCheckRoute())
      }
    }

    it('connects by its model list alone, named after its host, and asks the key when it has none', async () => {
      const api = await server(hostedRoutes())
      const { service } = await auth()
      expect(await service.local.connect({ address: `${api.root}/v1`, hosted: true })).toMatchObject({ ok: false, problem: 'needs_key', message: 'This API needs its key.' })
      expect(await service.local.connect({ address: `${api.root}/v1`, apiKey: 'sk-hosted', hosted: true })).toEqual({
        ok: true,
        providerId: 'local-endpoint',
        label: '127.0.0.1',
        kind: 'openai',
        count: 1
      })
      // None of a local server's own endpoints was asked.
      expect([...new Set(api.seen.map((request) => request.path))]).toEqual(['/v1/models'])
      expect(service.local.facts('local-endpoint', 'auto/coding')?.hosted).toBe(true)
    })

    it('has every model ready: titles and Check tools ask nothing about memory, and the check runs', async () => {
      const api = await server(hostedRoutes())
      const { service } = await auth()
      await service.local.connect({ address: `${api.root}/v1`, apiKey: 'sk-hosted', hosted: true })
      const asked = api.seen.length
      // What a local thread's title waits on: ready, with no request.
      expect(await service.local.resident('local-endpoint', 'auto/coding')).toBe(true)
      expect(api.seen.length).toBe(asked)
      expect(await service.local.checkTools('local-endpoint', 'auto/coding')).toEqual({ ok: true, tools: 'passed' })
      expect(chats(api)).toHaveLength(2)
      expect(api.seen.slice(asked).map((request) => request.path)).toEqual(['/v1/chat/completions', '/v1/chat/completions'])
      // It lists no window, and the check still gives each reply its full room rather than pi-ai's one token.
      expect(service.local.facts('local-endpoint', 'auto/coding')?.loadedWindow).toBeUndefined()
      expect(chats(api).map((request) => (JSON.parse(request.body) as { max_tokens: number }).max_tokens)).toEqual([1024, 1024])
    })

    it('records nothing when a reply runs out of room before the call', async () => {
      const api = await server(hostedRoutes())
      const { service } = await auth()
      await service.local.connect({ address: `${api.root}/v1`, apiKey: 'sk-hosted', hosted: true })
      // A model that thinks first and is stopped for length before it calls anything.
      api.route('/v1/chat/completions', (_r, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end(`data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: 'Let me think' }, finish_reason: 'length' }] })}\n\ndata: [DONE]\n\n`)
      })
      expect(await service.local.checkTools('local-endpoint', 'auto/coding')).toEqual({ ok: false, problem: 'cut_off', message: 'Its reply was cut short, so nothing was recorded' })
      expect(service.local.facts('local-endpoint', 'auto/coding')?.tools).toBe('unknown')
    })

    it('keeps a base URL that does not end in /v1: its list, Check tools, turns and the Pi child all use it', async () => {
      const api = await server({
        '/api/paas/v4/models': (_r, res) => json(res, 200, { object: 'list', data: [{ id: 'glm-5', object: 'model' }] }),
        '/api/paas/v4/chat/completions': toolCheckRoute()
      })
      const home = mkdtempSync(join(tmpdir(), 'mousse-local-'))
      cleanups.push(() => rmSync(home, { recursive: true, force: true }))
      const { service } = await auth(home)
      expect(await service.local.connect({ address: `${api.root}/api/paas/v4/`, hosted: true })).toMatchObject({ ok: true, providerId: 'local-endpoint', count: 1 })
      expect(await service.local.refresh('local-endpoint')).toBe(true)
      expect(await service.local.checkTools('local-endpoint', 'glm-5')).toEqual({ ok: true, tools: 'passed' })
      api.route('/api/paas/v4/chat/completions', (_r, res) => chatStream(res, 'hello from the API'))
      expect((await runPiOneShot(service.models, 'local-endpoint', oneShot('glm-5'), signal())).text).toBe('hello from the API')
      expect([...new Set(api.seen.map((request) => request.path))]).toEqual(['/api/paas/v4/models', '/api/paas/v4/chat/completions'])
      // The Pi child's turns go to the same base.
      const pi = piRpcProfileOptions({ auth: () => service, runtime: piRuntimePaths(home), env: {} })!
      expect(pi.catalog!('local-endpoint').provider.baseUrl).toBe(`${api.root}/api/paas/v4`)
    })
  })

  describe('thinking levels', () => {
    const chat: Route = (_r, res) => chatStream(res, 'ok')
    const props = (body: Record<string, unknown>, window = 65536): Route => (_r, res) => json(res, 200, { default_generation_settings: { n_ctx: window }, ...body })
    /** A single-model llama.cpp whose `/props` says what its chat template does. */
    const llamaCpp = (body: Record<string, unknown>, window?: number): Record<string, Route> => ({
      '/v1/models': (_r, res) => json(res, 200, { object: 'list', data: [{ id: 'm', object: 'model', owned_by: 'llamacpp' }] }),
      '/props': props(body, window),
      '/v1/chat/completions': chat
    })
    const ollama = (show: Record<string, unknown>): Record<string, Route> => ({
      '/api/version': (_r, res) => json(res, 200, { version: '0.30.0' }),
      '/api/tags': (_r, res) => json(res, 200, { models: [{ name: 'm' }] }),
      '/api/ps': (_r, res) => json(res, 200, { models: [{ name: 'm', context_length: 65536 }] }),
      '/api/show': (_r, res) => json(res, 200, show),
      '/v1/chat/completions': chat
    })
    const lmStudio = (reasoning?: Record<string, unknown>): Record<string, Route> => ({
      '/api/v1/models': (_r, res) => json(res, 200, { models: [{ key: 'm', type: 'llm', loaded_instances: [{ config: { context_length: 65536 } }], capabilities: { vision: false, trained_for_tool_use: true, ...(reasoning ? { reasoning } : {}) } }] }),
      '/v1/chat/completions': chat
    })
    const unsloth = (capabilities: Record<string, unknown>): Record<string, Route> => ({
      '/api/health': (_r, res) => json(res, 200, { service: 'Unsloth UI Backend' }),
      '/v1/models': (_r, res) => json(res, 200, { object: 'list', data: [{ id: 'm', object: 'model', context_length: 65536, loaded: true, capabilities: { vision: false, tools: true, ...capabilities } }] }),
      '/v1/chat/completions': chat
    })
    const thinking = { capabilities: ['completion', 'thinking'] }
    const caps = (levels: string[]) => ({ chat_template_caps: { supports_reasoning_effort: true, reasoning_effort_levels: levels, reasoning_effort_rejected: [] } })
    const switchOnly = { chat_template_caps: {}, chat_template: '{%- if enable_thinking %}<think>{%- endif %}' }
    const on = { chat_template_kwargs: { enable_thinking: true } }
    const off = { chat_template_kwargs: { enable_thinking: false }, thinking_budget_tokens: 0 }

    const connect = async (fake: Fake, hosted = false) => {
      const { service, home } = await auth()
      const connected = await service.local.connect({ address: hosted ? `${fake.root}/v1` : fake.root, hosted })
      if (!connected.ok) throw new Error(connected.message)
      const id = connected.providerId
      const listed = () => service.getConfiguredLlmProviders().find((provider) => provider.id === id)!.models[0]!
      /** What a turn at `level` puts on the wire about thinking, and its reply cap. */
      const sent = async (level: string) => {
        await runPiOneShot(service.models, id, oneShot(`m:${level}`), signal())
        const { reasoning_effort, enable_thinking, chat_template_kwargs, thinking_budget_tokens, max_tokens } = JSON.parse(chats(fake).at(-1)!.body) as Record<string, any>
        return { cap: max_tokens as number, said: JSON.parse(JSON.stringify({ reasoning_effort, enable_thinking, chat_template_kwargs, ...(thinking_budget_tokens === 0 ? { thinking_budget_tokens } : {}) })) as object }
      }
      /** The cap and the thinking budget of a turn's request at `reasoning`, as the Pi child sends it. */
      const turn = async (reasoning: 'low' | 'high') => {
        const streams = pinnedStreams(openAICompletionsApi(), () => service.local.pin(id)!)
        await streams.streamSimple(service.models.getModel(id, 'm')! as never, { messages: [{ role: 'user', content: 'hello', timestamp: 1 }] } as never, { reasoning, apiKey: LOCAL_PLACEHOLDER_KEY, signal: signal() }).result()
        const { max_tokens, thinking_budget_tokens } = JSON.parse(chats(fake).at(-1)!.body) as Record<string, number>
        return { cap: max_tokens!, budget: thinking_budget_tokens }
      }
      const picker = () => { const { efforts, defaultEffort, thinkingOff } = listed(); return [efforts, defaultEffort, thinkingOff !== false] }
      return { service, home, id, listed, picker, sent, turn }
    }

    // Each server's documented answer, what the picker shows (levels, default, whether Off is offered), and the request
    // of each level. A saved level that is not offered runs at the nearest one.
    it.each<[string, Record<string, Route>, [string[] | undefined, string | undefined, boolean], Record<string, object>]>([
      ['llama.cpp naming its levels', llamaCpp(caps(['low', 'high', 'xhigh'])), [['low', 'high', 'xhigh'], 'high', true],
        { off, low: { ...on, reasoning_effort: 'low' }, xhigh: { ...on, reasoning_effort: 'xhigh' }, medium: { ...on, reasoning_effort: 'high' }, max: { ...on, reasoning_effort: 'xhigh' } }],
      ['llama.cpp whose template has a level for none', llamaCpp(caps(['none', 'medium', 'max'])), [['medium', 'max'], 'medium', true],
        { off: { ...off, reasoning_effort: 'none' }, max: { ...on, reasoning_effort: 'max' }, on: { ...on, reasoning_effort: 'medium' } }],
      ['llama.cpp that names no levels', llamaCpp(switchOnly), [['on'], 'on', true], { off, on, high: on }],
      ['llama.cpp that does not think', llamaCpp({ chat_template_caps: {}, chat_template: '{{ messages }}' }), [undefined, undefined, true], { off: {}, high: {} }],
      ['Ollama naming its levels, with no off', ollama({ ...thinking, thinking: { values: ['low', 'medium', 'high'], default: 'low' } }), [['low', 'medium', 'high'], 'low', false],
        { low: { reasoning_effort: 'low' }, high: { reasoning_effort: 'high' }, off: { reasoning_effort: 'low' } }],
      ['Ollama with a switch', ollama({ ...thinking, thinking: { values: [true, false], default: true } }), [['on'], 'on', true], { on: {}, off: { reasoning_effort: 'none' } }],
      ['Ollama with a switch that is off by default', ollama({ ...thinking, thinking: { values: [false, true], default: false } }), [['on'], 'off', true], { on: { reasoning_effort: 'medium' }, off: { reasoning_effort: 'none' } }],
      ['Ollama that only says it thinks', ollama(thinking), [['on'], 'on', true], { on: {}, off: { reasoning_effort: 'none' } }],
      ['Ollama that does not think', ollama({ ...thinking, thinking: { values: [false], default: false } }), [undefined, undefined, true], { on: {} }],
      ['LM Studio naming its levels', lmStudio({ allowed_options: ['off', 'low', 'medium', 'high'], default: 'medium' }), [['low', 'medium', 'high'], 'medium', true],
        { off: { reasoning_effort: 'none' }, high: { reasoning_effort: 'high' } }],
      ['LM Studio with thinking always on', lmStudio({ allowed_options: ['on'], default: 'on' }), [['on'], 'on', false], { on: {}, off: {} }],
      ['LM Studio that says nothing', lmStudio(), [undefined, undefined, true], { high: {} }],
      ['Unsloth Studio with a switch', unsloth({ reasoning: true, reasoning_style: 'enable_thinking', reasoning_always_on: false }), [['on'], 'on', true], { on: { enable_thinking: true }, off: { enable_thinking: false } }],
      ['Unsloth Studio with a switch and levels', unsloth({ reasoning: true, reasoning_style: 'enable_thinking_effort', reasoning_effort_levels: ['high', 'max'], reasoning_effort_default: 'max' }), [['high', 'max'], 'max', true],
        { high: { enable_thinking: true, reasoning_effort: 'high' }, off: { enable_thinking: false } }],
      ['Unsloth Studio with levels and no off', unsloth({ reasoning: true, reasoning_style: 'reasoning_effort', reasoning_effort_levels: ['low', 'medium', 'high'] }), [['low', 'medium', 'high'], 'medium', false],
        { low: { reasoning_effort: 'low' }, off: { reasoning_effort: 'low' } }],
      ['Unsloth Studio with levels and none', unsloth({ reasoning: true, reasoning_style: 'reasoning_effort', reasoning_effort_levels: ['none', 'low', 'high'], reasoning_effort_default: 'high' }), [['low', 'high'], 'high', true],
        { low: { reasoning_effort: 'low' }, off: { reasoning_effort: 'none' } }],
      ['Unsloth Studio with thinking always on', unsloth({ reasoning: true, reasoning_style: 'enable_thinking', reasoning_always_on: true }), [undefined, undefined, true], { high: {} }]
    ])('%s', async (_name, routes, shown, requests) => {
      const { id, listed, picker, sent } = await connect(await server(routes))
      expect(picker()).toEqual(shown)
      const model = listed()
      for (const [level, said] of Object.entries(requests)) {
        expect((await sent(level)).said, level).toEqual(said)
        // The picker shows the level that ran, a saved one that is not offered included.
        const { reasoning } = model.local!
        if (reasoning) expect(reasoning.levels[resolveReasoning(id, `m:${level}`, [model]).current!], level).toEqual(said)
      }
    })

    it('caps a reply at the room the window leaves, and keeps a quarter of it for the answer at every llama.cpp level', async () => {
      const caps3 = caps(['low', 'medium', 'high'])
      for (const window of [8192, 65536, 262144]) {
        const { sent, turn, service, id } = await connect(await server(llamaCpp(caps3, window)))
        expect(service.models.getModel(id, 'm')!.contextWindow).toBe(window)
        // A title or another single request does not get a turn's room.
        expect((await sent('high')).cap).toBe(Math.min(window / 4, 8192))
        for (const level of ['low', 'high'] as const) {
          const { cap, budget } = await turn(level)
          // pi-ai leaves the prompt and 4,096 tokens free.
          expect(cap, `${window}`).toBeGreaterThan(window - 4096 - 200)
          expect(cap, `${window}`).toBeLessThan(window - 4096)
          expect(budget).toBe(Math.floor(cap * 0.75))
        }
      }
    })

    it('LM Studio that stops offering thinking settings takes the levels away and leaves the model room to think', async () => {
      const studio = await server(lmStudio({ allowed_options: ['off', 'on'], default: 'on' }))
      const { service, id, listed, turn } = await connect(studio)
      expect(listed().efforts).toEqual(['on'])
      studio.route('/api/v1/models', lmStudio()['/api/v1/models']!)
      expect(await service.local.refresh(id)).toBe(true)
      expect(listed().efforts).toBeUndefined()
      expect((await turn('high')).cap).toBe(32768)
    })

    // The desktop's own windows get these facts as plain JSON, which drops an undefined field; a phone's reply is refused.
    it.each<[string, Record<string, Route>]>([
      ['a server that lists only names', { '/v1/models': (_r, res) => json(res, 200, { object: 'list', data: [{ id: 'm', object: 'model' }] }) }],
      ['LM Studio with no thinking settings', lmStudio()],
      ['Unsloth Studio with thinking always on', unsloth({ reasoning: true, reasoning_always_on: true })]
    ])('a phone is sent the models of %s, read again after an answer', async (_name, routes) => {
      const { service, home, id } = await connect(await server(routes))
      expect(await service.local.refresh(id)).toBe(true)
      const db = new NetDatabase({ profileDir: home })
      cleanups.push(() => db.close())
      const rpc = new DurableRpcDispatcher({ db, clock: systemClock, authorizeEngine() {} } as never)
      rpc.register({ method: 'test.models', capability: 'read', mutating: false, handle: async () => service.getConfiguredLlmProviders() })
      const phone = { id: newId('rpc'), caller: { source: 'engine', node: newId('node') }, signal: signal(), deadlineAt: Date.now() + 10_000, progress() {} }
      expect(await rpc.dispatch('test.models', {}, undefined, phone as never)).toMatchObject([{ id, models: [{ id: 'm', local: { tools: expect.any(String) } }] }])
    })

    // A chat with no tools may run on a model whose window nobody knows. An unnamed server on this network may be one that
    // cuts the chat to fit the reply; a hosted API refuses instead, and is asked for less.
    it.each([['an unnamed server', false, 8192], ['a hosted API', true, 32768]])('a window that %s does not state', async (_name, hosted, cap) => {
      const api = await server({ '/v1/models': (_r, res) => json(res, 200, { object: 'list', data: [{ id: 'm', object: 'model' }] }), '/v1/chat/completions': chat })
      const { turn } = await connect(api, hosted)
      expect((await turn('high')).cap).toBe(cap)
    })

    it('a hosted API that says a model thinks after all gives it room to, whatever it said before or lists beside that', async () => {
      const list = (fields: Record<string, unknown>): Route => (_r, res) => json(res, 200, { object: 'list', data: [{ id: 'm', object: 'model', context_length: 131072, ...fields }] })
      const api = await server({ '/v1/models': list({ capabilities: { reasoning: false } }), '/v1/chat/completions': chat })
      const { service, id, turn } = await connect(api, true)
      expect((await turn('high')).cap).toBe(8192)
      for (const fields of [{ capabilities: { reasoning: true } }, { supports_reasoning: true, supported_parameters: ['max_tokens'] }, { supported_parameters: ['max_tokens', 'reasoning_effort'] }]) {
        api.route('/v1/models', list(fields))
        expect(await service.local.refresh(id)).toBe(true)
        expect((await turn('high')).cap, JSON.stringify(fields)).toBe(32768)
      }
    })

    it('keeps the levels when a later read or a connect to the same address cannot see /props', async () => {
      const llama = await server(llamaCpp(caps(['low', 'high'])))
      const { service, id, listed } = await connect(llama)
      llama.route('/props', (_r, res) => json(res, 500, {}))
      expect(await service.local.refresh(id)).toBe(true)
      expect(listed().efforts).toEqual(['low', 'high'])
      expect(await service.local.connect({ address: llama.root })).toMatchObject({ ok: true, providerId: id })
      expect(listed().efforts).toEqual(['low', 'high'])
      // Other levels on the server reach a Pi process that is already running: the catalogue moves on.
      const pi = piRpcProfileOptions({ auth: () => service, runtime: piRuntimePaths(tmpdir()), env: {} })!
      const { revision } = pi.catalog!(id)
      llama.route('/props', props(caps(['medium', 'high'])))
      expect(await service.local.refresh(id)).toBe(true)
      expect(listed().efforts).toEqual(['medium', 'high'])
      expect(pi.catalog!(id).revision).toBeGreaterThan(revision)
      // A read that sees a template that does not think takes the levels away.
      llama.route('/props', props({ chat_template_caps: {}, chat_template: '{{ messages }}' }))
      expect(await service.local.refresh(id)).toBe(true)
      expect(listed().efforts).toBeUndefined()
    })
  })

  it('reads a model list saved by an older build without failing (no models key)', async () => {
    const home = mkdtempSync(join(tmpdir(), 'mousse-local-'))
    writeFileSync(join(home, 'local-connections.json'), JSON.stringify({ version: 1, connections: [{ id: 'local-ollama', kind: 'ollama', label: 'Ollama', root: 'http://127.0.0.1:1', keyed: false }] }))
    const { service } = await auth(home)
    expect(service.has('local-ollama')).toBe(true)
    expect(service.local.views('local-ollama')).toEqual([])
  })
})
