/**
 * SPEC §16.1: handoffs are stored artifacts. Strategy decisions on the engine, then a real
 * orchestrator switching pi → Claude-shaped adapter: the `<handoff>` block reaches the prompt, the
 * marker links the artifact, a switch made while that turn runs waits for the next turn, and a throw marks it failed.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CLAUDE_SUBSCRIPTION_CAPABILITIES } from '../../src/mms/harness/drivers/claudeCode/adapter'
import { PI_TEST_CAPABILITIES } from '../support/piStub'
import type { HandoffItem } from '../../src/mms/run/handoff/budget'
import type { ProviderRef } from '../../src/mms/run/types'
import { BACKGROUND_SUMMARY } from '../../src/shared/agentActivity'
import type { ChatMessage } from '../../src/shared/types'
import { delegationFixture, type DelegationFixture } from './delegationFixture'
import { CLAUDE, PI, claudeAdapter, phase6Daemon, piAdapter, waitFor, type Phase6Daemon } from './phase6Fixture'

describe('HandoffService strategies (SPEC §16.1)', () => {
  let fx: DelegationFixture | undefined
  afterEach(() => {
    fx?.dispose()
    fx = undefined
  })

  /**
   * A finished run on `threadId` whose attempt ran on `provider`: by default in a session of its own that completed;
   * `session: null` for one refused before its session opened (a runtime records no session id then).
   */
  const ranOn = async (threadId: string, provider: string, options: { session?: string | null; status?: 'completed' | 'failed' } = {}) => {
    const sent = await fx!.engine.dispatch({ kind: 'send', threadId, clientRequestId: `send:${threadId}:${Math.random()}`, source: 'gui' })
    if (sent.status !== 'accepted') throw new Error('send rejected')
    fx!.engine.markStarting(sent.runId)
    const session = options.session === undefined ? `session:${provider}:${sent.runId}` : options.session
    fx!.engine.recordProviderRef(sent.runId, { provider, model: 'm', ...(session ? { sessionId: session } : {}) })
    fx!.engine.markRunning(sent.runId)
    return fx!.engine.markTerminal(sent.runId, options.status ?? 'completed', options.status === 'failed' ? { error: 'refused' } : undefined)
  }
  const target = async (threadId: string) => {
    const sent = await fx!.engine.dispatch({ kind: 'send', threadId, clientRequestId: `target:${Math.random()}`, source: 'gui' })
    if (sent.status !== 'accepted') throw new Error('send rejected')
    fx!.engine.markStarting(sent.runId)
    return fx!.engine.markRunning(sent.runId)
  }
  const transcript = (items: HandoffItem[]) => fx!.engine.handoffs.setTranscriptSource(() => items)
  const items: HandoffItem[] = [
    { runOrdinal: 1, role: 'user', text: 'u1' }, { runOrdinal: 1, role: 'assistant', text: 'a1' },
    { runOrdinal: 2, role: 'user', text: 'u2' }, { runOrdinal: 2, role: 'assistant', text: 'a2' }
  ]
  const to: ProviderRef = { provider: 'claude-subscription', model: 'sonnet' }

  it('full_summary when the target provider never ran on the thread', async () => {
    fx = delegationFixture()
    await ranOn('t', 'openai')
    await ranOn('t', 'openai')
    const run = await target('t')
    transcript(items)
    const plan = fx.engine.handoffs.plan({ threadId: 't', targetRunId: run.runId, from: { provider: 'openai' }, to, caps: CLAUDE_SUBSCRIPTION_CAPABILITIES })
    expect(plan.strategy).toBe('full_summary')
    expect(plan.delivery).toBe('prompt_preamble')
    expect(plan.history.map((item) => item.text)).toEqual(['u1', 'a1', 'u2', 'a2'])
    expect(plan.record).toMatchObject({ status: 'pending', coveredFromOrdinal: 1, coveredToOrdinal: 2, selectedItems: 4, omittedItems: 0, budgetTokens: 16_000 })
    expect(fx.engine.listEvents('t').filter((event) => event.type === 'handoff.status')).toHaveLength(1)
  })

  it('reads the thread owner\'s transcript before its write transaction opens (M2)', async () => {
    fx = delegationFixture()
    await ranOn('t', 'openai')
    const run = await target('t')
    const inTransaction: boolean[] = []
    fx.engine.handoffs.setTranscriptSource(() => {
      inTransaction.push(fx!.db.inTransaction)
      return items
    })
    const plan = fx.engine.handoffs.plan({ threadId: 't', targetRunId: run.runId, from: { provider: 'openai' }, to, caps: CLAUDE_SUBSCRIPTION_CAPABILITIES })
    expect(inTransaction).toEqual([false])
    expect(plan.record.status).toBe('pending')
  })

  it('delta (the runs since its last turn) when the target provider ran earlier on the thread', async () => {
    fx = delegationFixture()
    await ranOn('t', 'claude-subscription')
    await ranOn('t', 'openai')
    const run = await target('t')
    transcript(items)
    const plan = fx.engine.handoffs.plan({ threadId: 't', targetRunId: run.runId, from: { provider: 'openai' }, to, caps: PI_TEST_CAPABILITIES })
    expect(plan.strategy).toBe('delta')
    expect(plan.delivery).toBe('prompt_preamble')
    expect(plan.history.map((item) => item.text)).toEqual(['u2', 'a2'])
    expect(plan.record).toMatchObject({ coveredFromOrdinal: 2, coveredToOrdinal: 2 })
  })

  it('passes over a failed attempt on the target provider that never opened a session: full_summary when none did', async () => {
    fx = delegationFixture()
    await ranOn('t', 'openai')
    // The target was tried and refused before any session opened (a bot's Codex whose settings couldn't be read).
    await ranOn('t', 'claude-subscription', { session: null, status: 'failed' })
    const run = await target('t')
    transcript([...items, { runOrdinal: 2, role: 'user', text: 'u2b' }])
    const plan = fx.engine.handoffs.plan({ threadId: 't', targetRunId: run.runId, from: { provider: 'openai' }, to, caps: CLAUDE_SUBSCRIPTION_CAPABILITIES })
    expect(plan.strategy).toBe('full_summary')
    expect(plan.history.map((item) => item.text)).toEqual(['u1', 'a1', 'u2', 'a2', 'u2b'])
  })

  it("a delta resumes from the target's last session even after a later attempt that never opened one", async () => {
    fx = delegationFixture()
    await ranOn('t', 'claude-subscription')
    await ranOn('t', 'openai')
    await ranOn('t', 'claude-subscription', { session: null, status: 'failed' })
    const run = await target('t')
    transcript([...items, { runOrdinal: 3, role: 'user', text: 'u3' }])
    const plan = fx.engine.handoffs.plan({ threadId: 't', targetRunId: run.runId, from: { provider: 'openai' }, to, caps: CLAUDE_SUBSCRIPTION_CAPABILITIES })
    expect(plan.strategy).toBe('delta')
    expect(plan.history.map((item) => item.text)).toEqual(['u2', 'a2', 'u3'])
  })

  it("full_summary when the target's newest session ended failed: nothing is left to resume", async () => {
    fx = delegationFixture()
    await ranOn('t', 'claude-subscription')
    await ranOn('t', 'openai')
    await ranOn('t', 'claude-subscription', { status: 'failed' })
    const run = await target('t')
    transcript(items)
    const plan = fx.engine.handoffs.plan({ threadId: 't', targetRunId: run.runId, from: { provider: 'openai' }, to, caps: CLAUDE_SUBSCRIPTION_CAPABILITIES })
    expect(plan.strategy).toBe('full_summary')
    expect(plan.history.map((item) => item.text)).toEqual(['u1', 'a1', 'u2', 'a2'])
  })

  it('native_resume (nothing sent) for the same provider with a live native session', async () => {
    fx = delegationFixture()
    await ranOn('t', 'x')
    const run = await target('t')
    transcript(items)
    const plan = fx.engine.handoffs.plan({ threadId: 't', targetRunId: run.runId, from: { provider: 'x', sessionId: 's1' }, to: { provider: 'x' }, caps: PI_TEST_CAPABILITIES })
    expect(plan.strategy).toBe('native_resume')
    expect(plan.history).toEqual([])
    expect(plan.pointer).toBe('')
  })

  it('a budget hit compacts and omits with a pointer; delivered and failed are recorded once', async () => {
    fx = delegationFixture()
    await ranOn('t', 'openai')
    const run = await target('t')
    transcript([{ runOrdinal: 1, role: 'user', text: 'q'.repeat(3_000) }, { runOrdinal: 1, role: 'assistant', text: 'r'.repeat(3_000) }])
    // 2k window: reserve 16k leaves nothing; give the cap room through a bigger window instead.
    const plan = fx.engine.handoffs.plan({ threadId: 't', targetRunId: run.runId, from: null, to, caps: CLAUDE_SUBSCRIPTION_CAPABILITIES, cap: 1_000 })
    expect(plan.history.every((item) => item.compacted)).toBe(true)
    expect(plan.history).toHaveLength(2)
    const tight = fx.engine.handoffs.plan({ threadId: 't', targetRunId: run.runId, from: null, to, caps: CLAUDE_SUBSCRIPTION_CAPABILITIES, modelWindow: 16_100 })
    expect(tight.record.budgetTokens).toBe(100)
    expect(tight.omittedItems).toBe(2)
    expect(tight.pointer).toContain('thread_read')
    expect(fx.engine.handoffs.markDelivered(plan.handoffId)).toMatchObject({ status: 'delivered' })
    expect(fx.engine.handoffs.markFailed(plan.handoffId, 'late')).toMatchObject({ status: 'delivered' })
    expect(fx.engine.handoffs.markFailed(tight.handoffId, 'boom')).toMatchObject({ status: 'failed', deliveredAt: null })
  })

  it('a pending handoff whose turn already ended is failed instead of blocking', async () => {
    fx = delegationFixture()
    const run = await target('t')
    transcript(items)
    const plan = fx.engine.handoffs.plan({ threadId: 't', targetRunId: run.runId, from: null, to, caps: CLAUDE_SUBSCRIPTION_CAPABILITIES })
    expect(fx.engine.handoffs.pendingForThread('t')?.handoffId).toBe(plan.handoffId)
    fx.engine.markTerminal(run.runId, 'interrupted', { interruptedBy: 'daemon_restart' })
    expect(fx.engine.handoffs.pendingForThread('t')).toBeNull()
    expect(fx.engine.handoffs.get(plan.handoffId)!.status).toBe('failed')
  })
})

describe('provider switch through the orchestrator (SPEC §16.1)', () => {
  let home: string | undefined
  let previousHome: string | undefined
  let daemon: Phase6Daemon | undefined

  afterEach(async () => {
    vi.unstubAllEnvs()
    await daemon?.stop().catch(() => undefined)
    daemon = undefined
    if (previousHome === undefined) delete process.env.MOUSSE_HOME
    else process.env.MOUSSE_HOME = previousHome
    if (home) rmSync(home, { recursive: true, force: true })
    home = undefined
  })

  const setup = (claudeScript: Parameters<typeof claudeAdapter>[0] = () => 'Claude here.') => {
    home = mkdtempSync(join(tmpdir(), 'mousse-handoff-'))
    previousHome = process.env.MOUSSE_HOME
    process.env.MOUSSE_HOME = home
    // Pi names its session, as the real runtime does: a later switch back to it resumes there with a delta.
    const pi = piAdapter((input) => `pi answered: ${input.prompt}`, {}, 'pi-session')
    const claude = claudeAdapter(claudeScript)
    daemon = phase6Daemon(home, [pi, claude])
    return { pi, claude, d: daemon }
  }

  it('hands over the text of a message with an earlier image even with a tight budget', async () => {
    vi.stubEnv('MOUSSE_HANDOFF_TOKEN_CAP', '1000')
    const { claude, d } = setup()
    const thread = d.store.createThread('Switch with an image')
    const text = 'Use this screenshot as the reference for the settings layout.'
    const image = {
      name: 'settings.png',
      mimeType: 'image/png',
      data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
    }
    d.orch.setThreadModelOverride(thread.id, PI)
    await d.orch.send({ content: text, images: [image] }, false, { threadId: thread.id, clientRequestId: 'send-image' })
    expect(d.orch.getMessages(thread.id).find((message) => message.role === 'user')?.images).toHaveLength(1)

    d.orch.setThreadModelOverride(thread.id, CLAUDE)
    await d.orch.send('resume', false, { threadId: thread.id, clientRequestId: 'resume-with-handoff' })

    expect(claude.turns[0].prompt).toContain(`[user] ${text}`)
  })

  it('delivers a full_summary <handoff> block in the prompt, links it from the marker, and takes a switch made while it is pending from the next turn on', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let blockedSwitch: unknown
    const { pi, claude, d } = setup(async () => {
      blockedSwitch = (() => {
        try {
          d.orch.setThreadModelOverride(thread.id, PI)
          return null
        } catch (error) {
          return error
        }
      })()
      await gate
      return 'Claude here.'
    })
    const thread = d.store.createThread('Switch')
    d.orch.setThreadModelOverride(thread.id, PI)
    await d.orch.send('First question', false, { threadId: thread.id, clientRequestId: 'send-1' })
    expect(pi.turns).toHaveLength(1)

    d.orch.setThreadModelOverride(thread.id, CLAUDE)
    const pending = d.orch.send('Second question', false, { threadId: thread.id, clientRequestId: 'send-2' })
    await new Promise<void>((resolve) => {
      const tick = () => (claude.turns.length ? resolve() : setTimeout(tick, 5))
      tick()
    })
    release()
    const response = await pending
    expect(response.message).toBe('Claude here.')

    const turn = claude.turns[0]
    expect(turn.nativeHistory).toBe('')
    expect(turn.prompt).toBe(
      '<handoff strategy="full_summary" covered="1" items="2/2">\n[user] First question\n[assistant] pi answered: First question\n</handoff>\n\n' +
      // The new model is told it is a different one, after the history and before the person's message.
      '[Mousse] Model change: you are now Claude Sonnet (Test claude). The earlier assistant replies in this thread were written by GPT-Replay (openai).\n\nSecond question'
    )
    // A switch made while the handoff's turn runs is not refused: that turn finishes as it was, the next one runs on the newest pick.
    expect(blockedSwitch).toBeNull()

    const [handoff] = d.engine.handoffs.listForThread(thread.id)
    expect(handoff).toMatchObject({ strategy: 'full_summary', status: 'delivered', selectedItems: 2, omittedItems: 0, toRef: { provider: 'claude-subscription' }, fromRef: { provider: 'openai' } })
    const marker = d.orch.getMessages(thread.id).find((message) => message.kind === 'context_handoff')
    expect(marker?.contextHandoff).toMatchObject({ handoffId: handoff.handoffId, strategy: 'full_summary', selectedItems: 2, omittedItems: 0 })
    expect(d.orch.getThreadModelOverride(thread.id)).toMatchObject({ llmProvider: 'openai' })

    // Back on pi (picked while Claude's turn ran): Claude ran on run 2, so pi (last on run 1) gets the delta since then.
    await d.orch.send('Third question', false, { threadId: thread.id, clientRequestId: 'send-3' })
    const third = d.engine.handoffs.listForThread(thread.id)[1]
    expect(third).toMatchObject({ strategy: 'delta', coveredFromOrdinal: 2, coveredToOrdinal: 2, status: 'delivered' })
    const sent = pi.turns[1].prompt
    expect(sent.startsWith('<handoff strategy="delta" covered="2"')).toBe(true)
    expect(sent).toContain('[user] Second question')
    expect(sent.endsWith('</handoff>\n\n[Mousse] Model change: you are now GPT-Replay (openai). The earlier assistant replies in this thread were written by GPT-Replay (openai) and Claude Sonnet (Test claude). The latest one was written by Claude Sonnet (Test claude).\n\nThird question')).toBe(true)
    // The canonical transcript keeps every turn: the delta prefix was not persisted over it.
    const canonical = d.orch.getNativeContext(thread.id).messages
    expect(canonical.filter((message) => message.role === 'user').map((message) => message.content)).toEqual(['First question', 'Second question', 'Third question'])
  }, 30_000)

  describe('a provider switch made while a turn runs', () => {
    /** Which adapters were asked to end a thread's process, and the Mousse credentials revoked, in order. */
    const watch = (pi: ReturnType<typeof piAdapter>, claude: ReturnType<typeof claudeAdapter>, d: Phase6Daemon) => {
      const calls: string[] = []
      pi.stopThread = async () => { calls.push('stop:pi'); return 'stopped' }
      claude.stopThread = async () => { calls.push('stop:claude'); return 'stopped' }
      d.orch.setMcpAttachment({ bearerForTurn: () => ({ url: 'http://127.0.0.1:9/mcp', token: 't', tokenHash: 'h' }), turnEnded: () => undefined, revokeThread: () => { calls.push('revoke') } })
      return calls
    }

    it('lets the turn finish on its provider, ends that provider after it, and runs the next turn on the new one', async () => {
      let during: string[] = []
      let calls: string[] = []
      const { pi, claude, d } = setup(async () => {
        d.orch.setThreadModelOverride(thread.id, PI)
        during = [...calls]
        return 'Claude here.'
      })
      calls = watch(pi, claude, d)
      const thread = d.store.createThread('Mid-turn switch')
      d.orch.setThreadModelOverride(thread.id, CLAUDE)
      calls.length = 0

      const first = await d.orch.send('Question', false, { threadId: thread.id, clientRequestId: 'mid-1' })
      expect(first.message).toBe('Claude here.')
      expect(first.error).toBeUndefined()
      // Nothing was ended while the turn ran; once it settled, Claude's process and credentials were.
      expect(during).toEqual([])
      await waitFor(() => calls.includes('stop:claude'), 'the old provider to be ended')
      expect(calls).toContain('revoke')
      expect(calls).not.toContain('stop:pi')

      // The pick applied to the next turn, which hands Claude's reply over to pi.
      await d.orch.send('Next', false, { threadId: thread.id, clientRequestId: 'mid-2' })
      expect(pi.turns).toHaveLength(1)
      expect(pi.turns[0].prompt).toContain('[assistant] Claude here.')
    }, 30_000)

    it('ends nothing when the thread is switched back before the turn settles', async () => {
      let calls: string[] = []
      const { pi, claude, d } = setup(async () => {
        d.orch.setThreadModelOverride(thread.id, PI)
        d.orch.setThreadModelOverride(thread.id, CLAUDE)
        return 'Claude here.'
      })
      calls = watch(pi, claude, d)
      const thread = d.store.createThread('Switch and back')
      d.orch.setThreadModelOverride(thread.id, CLAUDE)
      calls.length = 0
      await d.orch.send('Question', false, { threadId: thread.id, clientRequestId: 'back-1' })
      expect(calls).toEqual([])
    }, 30_000)

    it('control: with no turn running, the switch ends the old provider at once', async () => {
      const { pi, claude, d } = setup()
      const calls = watch(pi, claude, d)
      const thread = d.store.createThread('Idle switch')
      d.orch.setThreadModelOverride(thread.id, CLAUDE)
      calls.length = 0
      d.orch.setThreadModelOverride(thread.id, PI)
      expect(calls).toContain('revoke')
      await waitFor(() => calls.includes('stop:claude'), 'the old provider to be ended')
    })

    it('stops the idle runtime that owns a bound thread’s helpers even after the inherited default changed', async () => {
      const { pi, claude, d } = setup()
      const calls = watch(pi, claude, d)
      let finishShutdown!: (result: 'stopped') => void
      const shutdown = new Promise<'stopped'>((resolve) => { finishShutdown = resolve })
      const stopThreadAndWait = vi.fn(() => shutdown)
      Object.assign(claude, { stopThreadAndWait })
      Object.assign(d.settings.provider, CLAUDE)
      const thread = d.store.createThread('Background helpers')
      const sent = await d.orch.send('Question', false, { threadId: thread.id, clientRequestId: 'background-helper' })
      const startedAt = new Date().toISOString()
      const helper: ChatMessage = {
        id: 'helper', role: 'assistant', content: '', timestamp: startedAt,
        activity: { id: 'helper', callId: 'helper-call', nativeId: 'helper-task', kind: 'subagent', toolName: 'Agent', status: 'done', summary: BACKGROUND_SUMMARY, startedAt }
      }
      d.orch.getOrCreateSession(thread.id).messages.push(helper)
      d.orch.bindThread(thread.id, [])
      d.orch.setProviderBackgroundWork(thread.id, true)
      Object.assign(d.settings.provider, PI)
      expect(sent.message).toBe('Claude here.')
      expect(d.orch.getThreadModelOverride(thread.id)).toBeUndefined()

      d.orch.setThreadModelOverride(thread.id, PI)

      expect(stopThreadAndWait).toHaveBeenCalledExactlyOnceWith(thread.id)
      expect(d.orch.getMessages(thread.id).find((message) => message.id === helper.id)?.activity?.summary).toBe(BACKGROUND_SUMMARY)
      finishShutdown('stopped')
      await waitFor(() => d.orch.getMessages(thread.id).some((message) => message.id === helper.id && message.activity?.status === 'interrupted'), 'the bound helper to show as stopped')
      expect(calls).toEqual(['revoke'])
    })

    it.each([
      { next: { ...CLAUDE, model: 'opus' }, stopsDuringTurn: true, revokes: false },
      { next: PI, stopsDuringTurn: true, revokes: true },
      { next: { ...CLAUDE, effort: 'high' }, stopsDuringTurn: false, revokes: false }
    ])('stops native helpers at the pick, but leaves the host turn alone ($next.model, $next.effort)', async ({ next, stopsDuringTurn, revokes }) => {
      let calls: string[] = []
      let helperRunning = true
      let atPick: boolean | undefined
      const { d, pi, claude } = setup(async () => {
        d.orch.setThreadModelOverride(thread.id, next)
        atPick = helperRunning
        expect(calls).toEqual([])
        return 'The host finished.'
      })
      Object.assign(claude, { stopNativeHelpers: async () => { helperRunning = false } })
      calls = watch(pi, claude, d)
      const thread = d.store.createThread('Running helpers')
      d.orch.setThreadModelOverride(thread.id, CLAUDE)
      calls.length = 0
      helperRunning = true
      const result = await d.orch.send('Question', false, { threadId: thread.id, clientRequestId: 'native-helper-switch' })
      expect(result.message).toBe('The host finished.')
      expect(atPick).toBe(!stopsDuringTurn)
      expect(calls.includes('revoke')).toBe(revokes)
    }, 30_000)
  })

  it('marks the handoff failed when the adapter throws', async () => {
    const { claude, d } = setup()
    const thread = d.store.createThread('Switch failure')
    d.orch.setThreadModelOverride(thread.id, PI)
    await d.orch.send('First', false, { threadId: thread.id, clientRequestId: 'f-1' })
    d.orch.setThreadModelOverride(thread.id, CLAUDE)
    claude.failNext = new Error('provider down')
    await d.orch.send('Second', false, { threadId: thread.id, clientRequestId: 'f-2' }).catch(() => undefined)
    const [handoff] = d.engine.handoffs.listForThread(thread.id)
    expect(handoff.status).toBe('failed')
    const failedEvent = d.engine.listEvents(thread.id).filter((event) => event.type === 'handoff.status').at(-1)!
    expect(failedEvent.payload).toMatchObject({ status: 'failed', error: expect.stringContaining('provider down') })
  }, 30_000)
})
