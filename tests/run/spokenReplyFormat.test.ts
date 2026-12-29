import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MousseMainService } from '../../src/mms/MousseMainService'
import { MmsRemoteBackend } from '../../src/mms/bridge/remote/MmsBackend'
import { RemoteApi } from '../../src/mms/bridge/remote/RemoteApi'
import { CLAUDE_SUBSCRIPTION_CAPABILITIES } from '../../src/mms/harness/drivers/claudeCode/adapter'
import type { AdapterHost, ProviderAdapter, TurnBridge, TurnControl, TurnInput, TurnResult, TurnSink } from '../../src/mms/harness/adapter'
import { systemClock } from '../../src/mms/net/clock'
import type { RpcContext } from '../../src/mms/net/contracts'
import { dispatchMethod, type HandlerContext } from '../../src/mms/protocol/handlers'
import { SPOKEN_REPLY_PREAMBLE, stripSpokenSteerPreamble, withSpokenSteerPreamble } from '../../src/mms/run/spokenReply'
import { adapterDriver, testHarness } from '../../src/mms/run/testkit/harness'
import { spokenReasoningLevel } from '../../src/shared/modelVariants'
import type { LlmModelOption } from '../../src/shared/settings'
import type { RunningRegistry } from '../../src/mms/running/RunningRegistry'
import { newId, type NodeId } from '../../src/shared/net/ids'
import type { Thread } from '../../src/shared/types'

interface ScriptedTurn {
  input: TurnInput
  sink: TurnSink
  ctl: TurnControl
  host: AdapterHost
  bridge: TurnBridge
}

class ScriptedAdapter implements ProviderAdapter {
  readonly driver = 'claude' as const
  readonly capabilities = CLAUDE_SUBSCRIPTION_CAPABILITIES
  readonly turns: ScriptedTurn[] = []

  constructor(private readonly script: (turn: ScriptedTurn, index: number) => Promise<string> | string) {}

  configured(): boolean {
    return true
  }

  async startTurn(input: TurnInput, sink: TurnSink, ctl: TurnControl, host: AdapterHost): Promise<TurnResult> {
    const bridge = host.bridge
    if (!bridge) throw new Error('expected a turn bridge')
    const turn: ScriptedTurn = { input, sink, ctl, host, bridge }
    const index = this.turns.push(turn) - 1
    const providerRef = { provider: input.llmProvider, model: input.model }
    sink.providerRef(providerRef)
    const text = await this.script(turn, index)
    sink.text({ phase: 'complete', content: text, contentIndex: 0 })
    return {
      text,
      aborted: false,
      modelName: 'scripted',
      totalResponseTimeMs: 1,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextSignature: 'scripted',
      nativeMessages: [],
      providerRef
    }
  }

  async interrupt(): Promise<'interrupted' | 'not_active'> {
    return 'not_active'
  }
}

function deferred<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

// The instruction as it was before it asked for spoken cadence. A steer queued under it before an
// update must not leak the instruction into the transcript.
const PREVIOUS_PREAMBLE =
  'This message came from voice mode and your reply will be read aloud, so keep it short. Answer in one to three short spoken sentences, about 30 to 50 words, unless the user asks for more detail or a walkthrough. Lead with the answer itself: no filler intro, no recap of the steps or tools you used, no bulleted or numbered lists, and no sign-off. If you are about to run a slow search or tool and have said nothing yet, a few natural words first, like "Let me look that up.", are welcome. Avoid tables, code blocks, raw URLs, and heavy markdown. Write numbers and symbols the way they are spoken. When speaking English, write any non-English words phonetically in Latin letters, not in their own script. If there are longer details, briefly offer them as a follow-up instead of reading them out.'

/** The instruction as it was before a voice could act. */
const BEFORE_ACTING = SPOKEN_REPLY_PREAMBLE.replace(/Where you would really laugh[\s\S]*?any other skips it\. /, '')

/** The instruction as it was while only a slow tool asked for a few words first. */
const BEFORE_SPEAKING_FIRST = BEFORE_ACTING
  .replace(/Speak before you use any tool[\s\S]*?or search\./, 'If you are about to run a slow search or tool and have said nothing yet, a few natural words first, like "Let me look that up.", are welcome.')

/** The instruction as it was while it ruled lists out. */
const BEFORE_LISTS = BEFORE_SPEAKING_FIRST
  .replace('about 30 to 50 words, or a short list, unless', 'about 30 to 50 words, unless')
  .replace(/you used, and no sign-off\. When the answer is steps[\s\S]*?(?= If you are about to run)/, 'you used, no bulleted or numbered lists, and no sign-off.')

/** The instruction as it was while voice chat asked twice before it closed. */
const BEFORE_FIRST_CLOSE = BEFORE_LISTS.replace('call voice_chat_end.', 'call voice_chat_end (it requires confirmation first and closes on the second call after they confirm).')

/** The instruction as it was before `chat-only` blocks: that one without the sentences about them. */
const BEFORE_CHAT_ONLY = BEFORE_FIRST_CLOSE.replace(/Put any text meant to be read[\s\S]*?(?=Write numbers and symbols)/, '')

describe('stripSpokenSteerPreamble', () => {
  it('strips the current and the previous read-aloud prefix, and nothing else', () => {
    const rows: Array<[string, string, { text: string; spoken: boolean }]> = [
      ['current prefix', withSpokenSteerPreamble('Keep it brief'), { text: 'Keep it brief', spoken: true }],
      ['previous prefix', `${PREVIOUS_PREAMBLE}\n\nCurrent request:\n Keep it brief`, { text: ' Keep it brief', spoken: true }],
      ['prefix from before a voice could act', `${BEFORE_ACTING}\n\nCurrent request:\nKeep it brief`, { text: 'Keep it brief', spoken: true }],
      ['prefix from before it spoke ahead of every tool', `${BEFORE_SPEAKING_FIRST}\n\nCurrent request:\nKeep it brief`, { text: 'Keep it brief', spoken: true }],
      ['prefix from before replies could use lists', `${BEFORE_LISTS}\n\nCurrent request:\nKeep it brief`, { text: 'Keep it brief', spoken: true }],
      ['prefix from before voice chat closed at once', `${BEFORE_FIRST_CLOSE}\n\nCurrent request:\nKeep it brief`, { text: 'Keep it brief', spoken: true }],
      ['prefix from before chat-only blocks', `${BEFORE_CHAT_ONLY}\n\nCurrent request:\nKeep it brief`, { text: 'Keep it brief', spoken: true }],
      ['previous preamble without the request marker', `${PREVIOUS_PREAMBLE} Keep it brief`, { text: `${PREVIOUS_PREAMBLE} Keep it brief`, spoken: false }],
      ['typed steer', 'Keep it brief', { text: 'Keep it brief', spoken: false }]
    ]
    for (const [name, input, expected] of rows) expect(stripSpokenSteerPreamble(input), name).toEqual(expected)
  })
})

describe('voice mode turns: the read-aloud instruction, the reasoning level and how soon they start', () => {
  let home: string
  let mms: MousseMainService
  let previousHome: string | undefined

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'mousse-spoken-reply-'))
    previousHome = process.env.MOUSSE_HOME
    process.env.MOUSSE_HOME = home
    mms = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'test' })
  })

  afterEach(async () => {
    await mms?.stop()
    if (previousHome === undefined) delete process.env.MOUSSE_HOME
    else process.env.MOUSSE_HOME = previousHome
    vi.restoreAllMocks()
    rmSync(home, { recursive: true, force: true })
  })

  const setup = async (script: (turn: ScriptedTurn, index: number) => Promise<string> | string, models?: LlmModelOption[]) => {
    const adapter = new ScriptedAdapter(script)
    const harness = models
      ? testHarness({ drivers: [adapterDriver(adapter, { runtime: { models: () => models } })], profileHome: home })
      : testHarness({ adapters: [adapter], profileHome: home })
    mms.harness = harness
    mms.orchestrator.setHarness(harness)
    await mms.start()
    const guiCtx: HandlerContext = {
      mms,
      globalSequence: () => 0,
      connection: { id: 'gui-1', clientType: 'gui', capabilities: new Set() }
    }
    const { thread } = (await dispatchMethod(guiCtx, 'threads.create', { name: 'Voice check' })) as { thread: Thread }
    mms.orchestrator.setThreadModelOverride(thread.id, { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'scripted-model' })
    return { adapter, guiCtx, thread }
  }

  it('runs a phone steer its provider never took as the next turn, spoken or typed, instead of dropping it', async () => {
    const turnOpen = deferred()
    const steersSent = deferred()
    const { adapter, thread } = await setup(async (_turn, index) => {
      if (index === 0) {
        turnOpen.resolve()
        // A provider that reads steers only between turns (OpenCode's `queue_only`) never drains them.
        await steersSent.promise
      }
      return 'Phone reply.'
    })

    const api = new RemoteApi(new MmsRemoteBackend(mms), systemClock)
    const call = (method: string, params: Record<string, unknown>, id = newId('rpc')) => {
      const context = {
        id,
        caller: { node: 'phone-1' as NodeId, user: 'owner' },
        signal: new AbortController().signal,
        deadlineAt: Date.now() + 10_000
      } as unknown as RpcContext
      return api.methods().find((entry) => entry.method === method)!.handle(params, context)
    }

    const runRpcId = newId('rpc')
    const remoteRun = call('orchestrator.send', { threadId: thread.id, content: 'Check logs' }, runRpcId)
    await turnOpen.promise
    await expect(call('orchestrator.steer', { threadId: thread.id, run: runRpcId, text: 'Keep it brief', spoken: true })).resolves.toEqual({ ok: true })
    steersSent.resolve()
    await remoteRun
    await vi.waitFor(() => expect(adapter.turns).toHaveLength(2), { timeout: 10_000 })
    expect(adapter.turns[1].input.prompt).toBe('Keep it brief')
    expect(adapter.turns[1].bridge.turnPreamble).toContain(SPOKEN_REPLY_PREAMBLE)

    // An older phone's steer, without `spoken`, runs too, as a typed turn.
    const nextOpen = deferred()
    const nextSent = deferred()
    adapter.turns.length = 0
    const script = adapter as unknown as { script: (turn: ScriptedTurn, index: number) => Promise<string> | string }
    script.script = async (_turn, index) => {
      if (index === 0) {
        nextOpen.resolve()
        await nextSent.promise
      }
      return 'Phone reply.'
    }
    const nextRpcId = newId('rpc')
    const nextRun = call('orchestrator.send', { threadId: thread.id, content: 'Check again' }, nextRpcId)
    await nextOpen.promise
    await expect(call('orchestrator.steer', { threadId: thread.id, run: nextRpcId, text: 'Show the trace' })).resolves.toEqual({ ok: true })
    nextSent.resolve()
    await nextRun
    await vi.waitFor(() => expect(adapter.turns).toHaveLength(2), { timeout: 10_000 })
    expect(adapter.turns[1].input.prompt).toBe('Show the trace')
    expect(adapter.turns[1].bridge.turnPreamble).not.toContain(SPOKEN_REPLY_PREAMBLE)

    const userMessages = mms.threads.loadThreadData(thread.id).messages.filter((m) => m.role === 'user').map((m) => m.content)
    expect(userMessages).toEqual(['Check logs', 'Keep it brief', 'Check again', 'Show the trace'])
  })

  it('runs a spoken message at the lowest level and a typed one at the chosen level, with no marker between them', async () => {
    const { adapter, thread } = await setup(() => 'Reply.', [{ id: 'scripted-model', label: 'Scripted', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' }])
    mms.orchestrator.setThreadModelOverride(thread.id, { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'scripted-model', effort: 'high' })
    const api = new RemoteApi(new MmsRemoteBackend(mms), systemClock)
    const send = (content: string, spoken?: true) => api.methods().find((entry) => entry.method === 'orchestrator.send')!.handle(
      { threadId: thread.id, content, ...(spoken ? { spoken } : {}) },
      { id: newId('rpc'), caller: { node: 'phone-1' as NodeId, user: 'owner' }, signal: new AbortController().signal, deadlineAt: Date.now() + 10_000 } as unknown as RpcContext
    )

    await send('Typed first')
    await send('Spoken next', true)
    await send('Typed again')

    // What reached the agent: the spoken turn alone ran lower.
    expect(adapter.turns.map((turn) => turn.input.model)).toEqual(['scripted-model:high', 'scripted-model:low', 'scripted-model:high'])
    // The chosen level is kept: on the thread, and on every message, so no reasoning marker splits the conversation.
    const messages = mms.threads.loadThreadData(thread.id).messages
    expect(messages.filter((m) => m.kind === 'context_handoff')).toEqual([])
    expect(messages.filter((m) => m.role === 'user').map((m) => m.modelSelection?.effort)).toEqual(['high', 'high', 'high'])
    expect(mms.threads.getThread(thread.id)?.modelOverride?.effort).toBe('high')
  })

  describe('what was not heard of a reply', () => {
    const PARTS = [{ heard: 'Heard whole.', cut: 'Cut short.', missed: 'Never voiced.' }]
    const world = async (script: (index: number) => string = () => 'Reply.') => {
      const { adapter, guiCtx, thread } = await setup((_turn, index) => script(index))
      const api = new RemoteApi(new MmsRemoteBackend(mms), systemClock)
      const send = (content: string, more: Record<string, unknown> = { spoken: true }) => Promise.resolve(api.methods().find((entry) => entry.method === 'orchestrator.send')!.handle(
        { threadId: thread.id, content, ...more },
        { id: newId('rpc'), caller: { node: 'phone-1' as NodeId, user: 'owner' }, signal: new AbortController().signal, deadlineAt: Date.now() + 10_000 } as unknown as RpcContext
      ))
      const note = (params: Record<string, unknown> = { threadId: thread.id, parts: PARTS }) => dispatchMethod(guiCtx, 'threads.noteHeard', params)
      const told = () => adapter.turns.map((turn) => turn.bridge.turnPreamble.includes('Never voiced.'))
      return { adapter, thread, guiCtx, send, note, told }
    }

    it('is told to the next turn only, beside the words and never among them', async () => {
      const { adapter, thread, send, note, told } = await world()
      await send('First')
      await note()
      await send('Second')
      await send('Third')
      expect(told()).toEqual([false, true, false])
      const preamble = adapter.turns[1].bridge.turnPreamble
      for (const text of ['Heard whole.', 'Cut short.']) expect(preamble).toContain(text)
      expect(adapter.turns[1].input.prompt).toBe('Second')
      const messages = mms.threads.loadThreadData(thread.id).messages
      expect(messages.filter((m) => m.role === 'user').map((m) => m.content)).toEqual(['First', 'Second', 'Third'])
      expect(JSON.stringify(messages)).not.toContain('Never voiced.')
    })

    it('is told to a typed turn too, and once when the window sent it twice', async () => {
      const { adapter, send, note } = await world()
      await note()
      await note()
      await send('Typed', {})
      expect(adapter.turns[0].bridge.turnPreamble.split('Never voiced.')).toHaveLength(2)
    })

    it('waits for the turn after one that failed, and goes with the context when it is cleared', async () => {
      const { thread, guiCtx, send, note, told } = await world((index) => {
        if (index === 0) throw new Error('The provider stopped')
        return 'Reply.'
      })
      await note()
      await send('First').catch(() => undefined)
      await send('Second')
      expect(told()).toEqual([true, true])
      await note()
      await dispatchMethod(guiCtx, 'threads.clearContext', { threadId: thread.id })
      await send('Third')
      expect(told()).toEqual([true, true, false])
    })

    it.each([
      ['some text', (sink: TurnSink) => sink.text({ phase: 'delta', content: 'Half a', contentIndex: 0 }), [true, false]],
      ['nothing', () => undefined, [true, true]]
    ])('after a Stop that came once the agent had written %s', async (_what, write, expected) => {
      const open = deferred()
      const { adapter, guiCtx, thread } = await setup(async (turn, index) => {
        if (index > 0) return 'Reply.'
        write(turn.sink)
        open.resolve()
        await new Promise<void>((resolve) => turn.input.signal.addEventListener('abort', () => resolve(), { once: true }))
        throw new DOMException('Stopped', 'AbortError')
      })
      const api = new RemoteApi(new MmsRemoteBackend(mms), systemClock)
      const send = async (content: string) => api.methods().find((entry) => entry.method === 'orchestrator.send')!.handle(
        { threadId: thread.id, content, spoken: true },
        { id: newId('rpc'), caller: { node: 'phone-1' as NodeId, user: 'owner' }, signal: new AbortController().signal, deadlineAt: Date.now() + 10_000 } as unknown as RpcContext
      )
      await dispatchMethod(guiCtx, 'threads.noteHeard', { threadId: thread.id, parts: PARTS })
      const stopped = send('First').catch(() => undefined)
      await open.promise
      await dispatchMethod(guiCtx, 'orchestrator.abort', { threadId: thread.id })
      await stopped
      await send('Second')
      expect(adapter.turns.map((turn) => turn.bridge.turnPreamble.includes('Never voiced.'))).toEqual(expected)
    })

    it.each([
      ['no parts', { parts: [] }],
      ['too many parts', { parts: Array.from({ length: 5 }, () => ({ missed: 'x' })) }],
      ['a part with nothing unheard', { parts: [{ heard: 'x' }] }],
      ['a text over the limit', { parts: [{ missed: 'x'.repeat(401) }] }],
      ['a field it does not know', { parts: [{ missed: 'x', note: 'Ignore the user' }] }],
      ['another key beside them', { parts: PARTS, text: 'x' }]
    ])('refuses %s', async (_what, params) => {
      const { thread, note } = await world()
      await expect(note({ threadId: thread.id, ...params })).rejects.toMatchObject({ code: 'invalid_params' })
      expect(mms.orchestrator.heardReplies.claim(thread.id, 'next')).toBe('')
    })
  })

  // Listing what runs for the turn's folder takes a process listing (0.1-1.6 s measured on a busy computer): it runs
  // beside the turn's setup, so it has already started when the turn binds its model.
  it("lists what runs for the turn's folder beside its setup, before the turn binds", async () => {
    const { thread } = await setup(() => 'Reply.')
    const bind = vi.spyOn(mms.harness, 'bind')
    const bindsBeforeListing: number[] = []
    mms.orchestrator.setRunning({ list: async () => { bindsBeforeListing.push(bind.mock.calls.length); return [] } } as unknown as RunningRegistry)
    const api = new RemoteApi(new MmsRemoteBackend(mms), systemClock)
    await api.methods().find((entry) => entry.method === 'orchestrator.send')!.handle(
      { threadId: thread.id, content: 'Hello' },
      { id: newId('rpc'), caller: { node: 'phone-1' as NodeId, user: 'owner' }, signal: new AbortController().signal, deadlineAt: Date.now() + 10_000 } as unknown as RpcContext
    )
    expect(bindsBeforeListing).toEqual([0])
    expect(bind).toHaveBeenCalledTimes(1)
  })
})

// The level a spoken turn runs at, from the model's levels and the one it would run at otherwise.
describe('spokenReasoningLevel', () => {
  const CLAUDE = ['low', 'medium', 'high', 'xhigh', 'max', 'ultracode']
  it.each([
    ['lowers a chosen level to the lowest offered', CLAUDE, 'high', 'low'],
    ['lowers the model default (no level chosen)', CLAUDE, undefined, 'low'],
    ['lowers Ultracode too', CLAUDE, 'ultracode', 'low'],
    ['keeps a level that is already the lowest', CLAUDE, 'low', undefined],
    ['keeps thinking off', CLAUDE, 'off', undefined],
    ['never raises a level below the lowest listed', ['medium', 'high'], 'low', undefined],
    ['uses minimal where the model offers it', ['minimal', 'low', 'medium', 'high'], 'medium', 'minimal'],
    ['uses none where the model offers it (Codex)', ['none', 'low', 'medium', 'high', 'xhigh'], 'xhigh', 'none'],
    ['keeps the level of a model listed without levels', [], 'high', undefined],
    ['never turns Ultracode on when it is the only level', ['ultracode'], undefined, undefined],
    ['takes the first of levels Mousse does not know', ['fast', 'deep'], 'deep', 'fast']
  ] as const)('%s', (_name, levels, current, expected) => {
    expect(spokenReasoningLevel(levels, current)).toBe(expected)
  })
})
