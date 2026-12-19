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
import { testHarness } from '../../src/mms/run/testkit/harness'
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
    host.context.headEntryIdAfterTurn(text)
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

describe('stripSpokenSteerPreamble', () => {
  it('strips the current and the previous read-aloud prefix, and nothing else', () => {
    const rows: Array<[string, string, { text: string; spoken: boolean }]> = [
      ['current prefix', withSpokenSteerPreamble('Keep it brief'), { text: 'Keep it brief', spoken: true }],
      ['previous prefix', `${PREVIOUS_PREAMBLE}\n\nCurrent request:\n Keep it brief`, { text: ' Keep it brief', spoken: true }],
      ['previous preamble without the request marker', `${PREVIOUS_PREAMBLE} Keep it brief`, { text: `${PREVIOUS_PREAMBLE} Keep it brief`, spoken: false }],
      ['typed steer', 'Keep it brief', { text: 'Keep it brief', spoken: false }]
    ]
    for (const [name, input, expected] of rows) expect(stripSpokenSteerPreamble(input), name).toEqual(expected)
    expect(SPOKEN_REPLY_PREAMBLE).not.toBe(PREVIOUS_PREAMBLE)
  })
})

describe('read-aloud instruction for voice mode turns and steers', () => {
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

  const setup = async (script: (turn: ScriptedTurn, index: number) => Promise<string> | string) => {
    const adapter = new ScriptedAdapter(script)
    const harness = testHarness({ adapters: [adapter], profileHome: home })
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
})
