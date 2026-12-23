/**
 * A bot makes pictures without its owner picking a model (#1088, #3714): every chat turn and piece of work holds
 * `make_image`, and Mousse asks the owner's accounts in order: the pick in Runs on's Images row, the account the turn
 * runs on, an API entry, then any other agent's account. One picture is one request: only an account that turned it away
 * or was never reached hands it to the next. The result says which account and model made it. The picture is saved in
 * the bot's files folder only, and shown in the chat through the markdown line the bot is given.
 *
 * Inputs listed, as the cases below:
 * - Images row: picked; none; picked on a model the entry no longer offers, an entry that signs in another way, one turned off.
 * - The turn's own account: makes pictures; can't.
 * - Accounts: an agent's, an API key's, none at all.
 * - Provider: a picture; turned away; the connection lost; stopped while it is being made.
 * - Count: many pictures in one turn.
 * - Storage: a picked bot, an older build's rewrite of `main.model`.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BotImageMaker, NO_IMAGE_ACCOUNT_TEXT } from '../../src/mms/bots/images/BotImageMaker'
import { botFilesFolder } from '../../src/mms/bots/grants/compile'
import { ImageRequestError, type GeneratedImage, type ImageFailureKind, type ImageModelFacts, type ImageRequestSpec } from '../../src/mms/harness/driver'
import { piImageModels, runPiImage, type PiImageModels } from '../../src/mms/harness/drivers/pi/images'
import { failureKind } from '../../src/mms/harness/imageFailure'
import { createAppToolRegistry } from '../../src/mms/run/mcp/appTools'
import { botTools, type BotAppToolDeps } from '../../src/mms/run/mcp/appTools/bots'
import type { MousseTool, ToolCallContext } from '../../src/mms/run/mcp/appTools/types'
import type { BotAuthority } from '../../src/shared/bots/personal/authority'
import type { BotModelSlots, BotThreadSpec } from '../../src/shared/bots/personal/definition'
import { rollUpChips } from '../../src/shared/bots/personal/chips'
import { imagePickOf, modelSlotsProblem, withImagePick, withSlots } from '../../src/shared/bots/personal/modelSlots'
import type { InstanceSnapshot } from '../../src/shared/harness/status'
import { botImageSource } from '../../src/renderer/components/bots/imageSources'
import { markdownImages } from '../../src/renderer/chat/components/agent-elements/image-sources'
import { fakeAppToolHost } from '../run/appToolsFixture'
import { botFixture, createBot, start, type BotFixture } from './botFixture'

/** A 1×1 PNG, as an image model sends one (base64). */
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
const TALK = { instanceId: 'claude', model: 'sonnet', credential: 'subscription' as const }
const ROWS: BotModelSlots = { talk: TALK, work: TALK }
const FLASH = { instanceId: 'pi:openrouter', model: 'google/gemini-3.1-flash-image' }

/** One of the owner's entries, signed in and ready. */
function snapshot(instanceId: string, displayName: string, credential: 'subscription' | 'api_key', options: { enabled?: boolean } = {}): InstanceSnapshot {
  return {
    instanceId, displayName, driver: instanceId.startsWith('pi:') ? 'pi' : instanceId,
    enabled: { effective: options.enabled ?? true },
    auth: { state: 'signed_in', credential },
    runs: { state: 'yes' }
  } as unknown as InstanceSnapshot
}

interface Provider {
  snapshots: InstanceSnapshot[]
  models: Record<string, Array<Omit<ImageModelFacts, 'price'>>>
  calls: Array<ImageRequestSpec & { instanceId: string }>
  /** What each entry answers; a picture for one not named. */
  answers: Record<string, () => Promise<GeneratedImage>>
  logs: Array<Record<string, unknown>>
}

/** Claude Code (no image models), Codex (its account's own) and an OpenRouter key with two image models. */
function provider(): Provider {
  return {
    snapshots: [snapshot('claude', 'Claude Code', 'subscription'), snapshot('codex', 'Codex', 'subscription'), snapshot('pi:openrouter', 'OpenRouter', 'api_key')],
    models: {
      codex: [{ id: 'gpt-image-2', label: 'GPT Image 2', default: true, agentAccount: true }],
      'pi:openrouter': [{ id: FLASH.model, label: 'Gemini 3.1 Flash Image' }, { id: 'google/gemini-nano-banana-3', label: 'Nano Banana 3', default: true }]
    },
    calls: [],
    answers: {},
    logs: []
  }
}

/** An entry that makes no picture, as its provider says it. */
const fails = (kind: ImageFailureKind, detail = '') => async (): Promise<GeneratedImage> => { throw new ImageRequestError(kind, detail) }

function maker(f: BotFixture, p: Provider): BotImageMaker {
  return new BotImageMaker({
    filesFolder: (botId) => botFilesFolder(f.profile, botId),
    pick: (botId) => f.bots.imagePick(botId),
    snapshots: async () => p.snapshots,
    imageModels: (instanceId) => (p.models[instanceId] ?? []).map((model) => ({ ...model, price: { input: 0, output: 0 } })),
    generate: async ({ signal: _signal, ...request }) => {
      p.calls.push(request)
      return (p.answers[request.instanceId] ?? (async () => ({ mimeType: 'image/png', data: PNG, usage: { input: 10, output: 1290, usd: 0.004 } })))()
    },
    now: () => new Date(f.clock.now),
    log: (_message, details) => { p.logs.push(details) }
  })
}

const imagesOf = (folder: string): string[] => {
  const root = join(folder, 'images')
  if (!existsSync(root)) return []
  return readdirSync(root, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name))
}

describe('a bot\'s pictures', () => {
  let f: BotFixture
  let p: Provider
  let images: BotImageMaker
  let tools: Map<string, MousseTool>
  let deps: BotAppToolDeps
  let botId: string

  beforeEach(async () => {
    f = botFixture()
    await f.bots.reconcileOnStartup()
    botId = (await createBot(f, { name: 'Pip', description: 'Draw things for me.', reply: 'Hello.' })).botId
    f.bots.setOwnerSlots(botId, ROWS)
    p = provider()
    images = maker(f, p)
    deps = { host: f.bots.tools, images }
    tools = new Map(botTools(() => deps).map((tool) => [tool.name, tool]))
  })

  afterEach(() => f.close())

  /** The owner's message, and its chat turn started. */
  async function chat(text: string, id: string) {
    await f.bots.service.chatSend({ botId, text, clientRequestId: id })
    const activation = f.store.laneActivations(botId, 'chat', ['running'])[0]!
    return { activation, ...(await start(f, activation.id)) }
  }

  /** A `make_image` call from the turn, as the bot makes it, with the turn's own authority and on the entry it runs on. */
  async function make(authority: BotAuthority, args: Record<string, unknown>, options: { runsOn?: string; signal?: AbortSignal } = {}) {
    const threadId = f.store.dispatch(authority.activationId, 1)!.threadId!
    const ctx = {
      caller: { threadId, runId: 'r1', provider: options.runsOn ?? 'claude', accessLevel: 'lineage' },
      turn: { threadId, bot: authority } as ToolCallContext['turn'],
      toolCallId: `call-${Math.random().toString(16).slice(2)}`,
      signal: options.signal ?? new AbortController().signal
    } as ToolCallContext
    const result = await tools.get('make_image')!.handler(args, ctx)
    return { ...result, value: result.isError ? undefined : JSON.parse(result.text) as { saved: string; path: string; show: string; madeWith: string; triedFirst?: string[] } }
  }

  /** What a runtime is shown of `make_image` for this turn: its tool list (Claude Code, Codex) and per-turn offer (Pi). */
  function shown(authority: BotAuthority) {
    const { registry } = createAppToolRegistry({ host: fakeAppToolHost().host, bots: () => deps })
    const listed = registry.listFor({ readOnly: false, botRole: 'activation', botTurnTools: authority.appTools }).some((tool) => tool.name === 'make_image')
    const offered = tools.get('make_image')!.offered!({ threadId: 't', bot: authority } as ToolCallContext['turn'])
    return { listed, offered, allowed: authority.check({ kind: 'app', tool: 'make_image', args: {} }).ok }
  }

  it("with a pick, makes the picture on that model even when the turn's own account could, saves it in the files folder and gives the line the chat shows", async () => {
    f.bots.setImagePick(botId, FLASH)
    const turn = await chat('Draw me a red fox in the snow', 'm1')
    const made = await make(turn.prepared.authority, { description: 'A red fox in the snow, watercolour', shape: 'landscape' }, { runsOn: 'codex' })
    expect(made.isError).toBeFalsy()
    // Mousse called the picked entry and model, with the description and shape.
    expect(p.calls).toEqual([{ instanceId: 'pi:openrouter', model: FLASH.model, prompt: 'A red fox in the snow, watercolour', shape: 'landscape' }])
    expect(made.value!.madeWith).toBe('Gemini 3.1 Flash Image on OpenRouter')
    // In the bot's files folder, under images/<date>/, as the picture's bytes.
    const files = botFilesFolder(f.profile, botId)
    expect(imagesOf(files)).toEqual([made.value!.path])
    expect(made.value!.path.startsWith(join(files, 'images', '2026-11-'))).toBe(true)
    expect(made.value!.saved).toMatch(/^a-red-fox-in-the-snow-watercolour-\d{6}\.png$/)
    expect(readFileSync(made.value!.path).equals(Buffer.from(PNG, 'base64'))).toBe(true)
    // The line the bot puts in its reply is one the chat shows as that file.
    const [image] = markdownImages(`Here it is:\n\n${made.value!.show}`)
    const source = botImageSource(image!.src)
    expect(source.kind === 'file' && resolve(source.path)).toBe(made.value!.path)
    expect(fileURLToPath(image!.src)).toBe(made.value!.path)
  })

  it('without a pick every turn holds the tool, and a turn makes as many pictures as it asks for', async () => {
    const turn = await chat('Draw me 25 foxes', 'm1')
    expect(shown(turn.prepared.authority)).toEqual({ listed: true, offered: true, allowed: true })
    for (let n = 0; n < 25; n += 1) expect((await make(turn.prepared.authority, { description: `Fox ${n}` })).isError).toBeFalsy()
    expect(imagesOf(botFilesFolder(f.profile, botId))).toHaveLength(25)
  })

  it.each([
    ["the turn's own account", 'codex', ['codex', 'pi:openrouter'], 'GPT Image 2 on Codex'],
    ["an API entry's default model, before another agent's account", 'claude', ['codex', 'pi:openrouter'], 'Nano Banana 3 on OpenRouter'],
    ["another agent's account when nothing else can", 'claude', ['codex'], 'GPT Image 2 on Codex']
  ])('without a pick it uses %s', async (_name, runsOn, can, madeWith) => {
    p.models = Object.fromEntries(Object.entries(p.models).filter(([id]) => can.includes(id)))
    const turn = await chat('Draw me a fox', 'm1')
    const made = await make(turn.prepared.authority, { description: 'A fox' }, { runsOn })
    expect(made.value).toMatchObject({ madeWith })
    expect(p.calls).toHaveLength(1)
  })

  it("the owner's chat says which model and account made the pictures, and shows none for one that failed", () => {
    const call = (result: Record<string, unknown>) => ({ tool: 'make_image', input: { description: 'A fox' }, result })
    expect(rollUpChips([call({ ok: true, madeWith: 'GPT Image 2 on Codex' }), call({ ok: false })])).toEqual([expect.objectContaining({ text: 'made a picture', highlight: 'GPT Image 2 on Codex' })])
  })

  it('says plainly that no connected account can make pictures when none can', async () => {
    p.models = {}
    const turn = await chat('Draw me a fox', 'm1')
    expect(await make(turn.prepared.authority, { description: 'A fox' })).toMatchObject({ isError: true, text: NO_IMAGE_ACCOUNT_TEXT })
  })

  it("a pick that can't be used now gives way to another account, and the result says why", async () => {
    f.bots.setImagePick(botId, { ...FLASH, credential: 'api_key' })
    const turn = await chat('Draw me a fox', 'm1')
    const ask = async () => (await make(turn.prepared.authority, { description: 'A fox' }, { runsOn: 'codex' })).value
    p.models['pi:openrouter'] = [{ id: 'openai/gpt-image-2', label: 'GPT Image 2' }]
    expect(await ask()).toMatchObject({ madeWith: 'GPT Image 2 on Codex', triedFirst: ["The image model your owner picked can't be used now: it no longer offers that model."] })
    p.models['pi:openrouter'] = [{ id: FLASH.model, label: 'Gemini 3.1 Flash Image' }]
    p.snapshots[2] = snapshot('pi:openrouter', 'OpenRouter', 'subscription')
    expect(await ask()).toMatchObject({ madeWith: 'GPT Image 2 on Codex', triedFirst: [expect.stringMatching(/it signs in another way now/)] })
    p.snapshots[2] = snapshot('pi:openrouter', 'OpenRouter', 'api_key', { enabled: false })
    expect(await ask()).toMatchObject({ madeWith: 'GPT Image 2 on Codex', triedFirst: [expect.stringMatching(/it's turned off/)] })
  })

  it.each(['signed_out', 'no_credit', 'busy', 'unsupported', 'unreachable'] as const)('an account that turned the picture away (%s) hands it to the next one', async (kind) => {
    p.answers.codex = fails(kind, '429 the provider says so')
    const turn = await chat('Draw me a fox', 'm1')
    const made = await make(turn.prepared.authority, { description: 'A fox' }, { runsOn: 'codex' })
    expect(made.value).toMatchObject({ madeWith: 'Nano Banana 3 on OpenRouter', triedFirst: [expect.stringMatching(/^GPT Image 2 on Codex /)] })
    // The provider's own words stay in the log.
    expect(made.text).not.toMatch(/the provider says so/)
    expect(p.logs).toEqual([expect.objectContaining({ kind, detail: '429 the provider says so' })])
    // With no account left, each one's reason is in the answer.
    p.answers['pi:openrouter'] = fails('no_credit')
    expect(await make(turn.prepared.authority, { description: 'A fox' }, { runsOn: 'codex' })).toMatchObject({ isError: true, text: expect.stringMatching(/^GPT Image 2 on Codex .* Nano Banana 3 on OpenRouter has no credit left\. Nothing was made\.$/) })
  })

  it.each(['no_answer', 'failed', 'no_image', 'refused'] as const)('a request that may have been counted, or was refused for what it shows (%s), is never sent again', async (kind) => {
    p.answers.codex = fails(kind)
    const turn = await chat('Draw me a fox', 'm1')
    const made = await make(turn.prepared.authority, { description: 'A fox' }, { runsOn: 'codex' })
    expect(made).toMatchObject({ isError: true, text: expect.stringMatching(/^GPT Image 2 on Codex /) })
    if (kind === 'no_answer') expect(made.text).toMatch(/may still have been made and counted/)
    expect(p.calls).toHaveLength(1)
  })

  it('Stop ends a picture that is being made: no other account is asked and nothing is saved', async () => {
    const stop = new AbortController()
    p.answers.codex = async () => { stop.abort(); throw new DOMException('Aborted', 'AbortError') }
    const turn = await chat('Draw me a fox', 'm1')
    expect(await make(turn.prepared.authority, { description: 'A fox' }, { runsOn: 'codex', signal: stop.signal })).toMatchObject({ isError: true, text: expect.stringMatching(/^Stopped/) })
    expect(p.calls).toHaveLength(1)
    expect(imagesOf(botFilesFolder(f.profile, botId))).toEqual([])
  })
})

describe('the Images row as stored', () => {
  const thread = (model: BotThreadSpec['model']): Pick<BotThreadSpec, 'model' | 'slots'> => ({ model })

  it('an older build ignores the key, and once it rewrites the model the row is dropped with the others', () => {
    const withImage = withImagePick(withSlots(thread({ mode: 'auto' }), ROWS), FLASH)
    expect(modelSlotsProblem(withImage.slots)).toBeUndefined()
    expect(imagePickOf({ ...withImage, model: { mode: 'named', model: 'sonnet' } })).toBeNull()
  })
})

describe('the image call on Pi', () => {
  const model = (id: string, output: Array<'text' | 'image'> = ['image']) => ({ id, name: id, api: 'openrouter-images', provider: 'openrouter', baseUrl: 'https://x', input: ['text'], cost: { input: 2, output: 12, cacheRead: 0, cacheWrite: 0 }, type: 'image', output })

  it('offers the catalogue\'s image models, never a router that picks another model, and names its default', () => {
    const price = { input: 2e-6, output: 12e-6 }
    const models = { getModelsOfType: () => [model('google/gemini-3.1-flash-image', ['image', 'text']), model('openrouter/auto', ['text', 'image']), model('google/gemini-nano-banana-3')] } as unknown as PiImageModels
    expect(piImageModels(models, 'openrouter')).toEqual([
      { id: 'google/gemini-3.1-flash-image', label: 'google/gemini-3.1-flash-image', price },
      { id: 'google/gemini-nano-banana-3', label: 'google/gemini-nano-banana-3', price, default: true }
    ])
  })

  it('sends the description and the shape, and returns the first picture', async () => {
    let sent: unknown
    const models = {
      getModelOfType: (_type: string, _provider: string, id: string) => model(id),
      getAuth: async () => ({ auth: { apiKey: 'sk-test' } }),
      generateImages: async (_model: unknown, context: { input: unknown[] }, options: { aspectRatio?: string; maxRetries?: number }) => {
        sent = { input: context.input, aspectRatio: options.aspectRatio, maxRetries: options.maxRetries }
        return { stopReason: 'stop', output: [{ type: 'text', text: 'Here.' }, { type: 'image', mimeType: 'image/png', data: PNG }], usage: { input: 5, output: 1290, cacheRead: 0, cacheWrite: 0, cost: { total: 0.01 } } }
      }
    } as unknown as PiImageModels
    const image = await runPiImage(models, 'openrouter', { model: 'google/gemini-3.1-flash-image', prompt: 'A fox', shape: 'portrait' }, new AbortController().signal)
    expect(image).toEqual({ mimeType: 'image/png', data: PNG, text: 'Here.', usage: { input: 5, output: 1290, usd: 0.01 } })
    expect(sent).toEqual({ input: [{ type: 'text', text: 'A fox' }], aspectRatio: '9:16', maxRetries: 0 })
  })

  it.each([
    [400, 'Request blocked by safety filter', 'refused'],
    [401, 'Incorrect API key provided', 'signed_out'],
    [402, 'Insufficient credits', 'no_credit'],
    [403, 'This API key is not allowed to use this endpoint', 'signed_out'],
    [429, 'Rate limit exceeded', 'busy'],
    [429, 'You exceeded your current quota', 'no_credit'],
    [404, 'No endpoints found that support image output', 'unsupported'],
    [400, 'The model gpt-image-2 is not supported with this account', 'unsupported'],
    [undefined, 'fetch failed: connect ECONNREFUSED 127.0.0.1:8317', 'unreachable'],
    [undefined, 'fetch failed: read ECONNRESET', 'no_answer'],
    [undefined, 'Request timed out after 180000ms', 'no_answer'],
    // Answers that may follow a picture that was made, whatever they quote.
    [200, 'terminated', 'no_answer'],
    [200, 'insufficient quota', 'failed'],
    [500, 'quota: connect ECONNREFUSED 10.0.0.1:443', 'failed'],
    [503, 'upstream connect error or disconnect', 'failed']
  ] as const)('names a failure by the answer it got: %s %s', (status, text, kind) => {
    expect(failureKind(status, text)).toBe(kind)
  })

  it("reads a failure from the answer's status, and keeps the key out of what the provider said", async () => {
    const asked = (answer: { status?: number; sends?: string; result: Record<string, unknown> }) => runPiImage({
      getModelOfType: (_type: string, _provider: string, id: string) => model(id),
      getAuth: async () => ({ auth: { apiKey: 'k3y' } }),
      generateImages: async (_model: unknown, _context: unknown, options: { fetch?: typeof fetch; onResponse?: (response: { status: number }) => void }) => {
        if (answer.sends) await options.fetch!('https://x/images', { method: 'POST', headers: { authorization: `Bearer ${answer.sends}` } })
        if (answer.status) options.onResponse?.({ status: answer.status })
        return answer.result
      }
    } as unknown as PiImageModels, 'openrouter', { model: 'google/gemini-nano-banana-3', prompt: 'A fox' }, new AbortController().signal)
    await expect(asked({ status: 500, result: { stopReason: 'error', output: [], errorMessage: '402 quota of k3y' } })).rejects.toMatchObject({ kind: 'failed', detail: '402 quota of [redacted]' })
    await expect(asked({ result: { stopReason: 'error', output: [], errorMessage: 'fetch failed: connect ECONNREFUSED 1.2.3.4:443' } })).rejects.toMatchObject({ kind: 'unreachable' })
    // The key replaced since: the one its request carried is what is kept out. And a redirect, a second request, isn't followed.
    const fetched = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 401 }))
    try {
      const answer = asked({ status: 401, sends: 'n3w', result: { stopReason: 'error', output: [], errorMessage: 'bad key n3w' } })
      await expect(answer).rejects.toMatchObject({ kind: 'signed_out', detail: 'bad key [redacted]' })
      expect(fetched).toHaveBeenCalledExactlyOnceWith('https://x/images', expect.objectContaining({ redirect: 'error' }))
    } finally {
      fetched.mockRestore()
    }
    expect(await asked({ status: 200, result: { stopReason: 'stop', output: [{ type: 'text', text: 'Made with k3y' }, { type: 'image', mimeType: 'image/png', data: PNG }] } })).toMatchObject({ text: 'Made with [redacted]' })
  })
})
