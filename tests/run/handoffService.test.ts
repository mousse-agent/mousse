/**
 * Provider switches through the orchestrator: `<recent_conversation>` reaches the prompt, the
 * marker records the switch, a switch made while that turn runs waits for the next turn, and old
 * provider processes/credentials are cleaned up once settled.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BACKGROUND_SUMMARY } from '../../src/shared/agentActivity'
import type { ChatMessage } from '../../src/shared/types'
import { contextHandoff, turnMarker } from '../../src/mms/orchestrator/contextHandoff'
import { CLAUDE, PI, claudeAdapter, phase6Daemon, piAdapter, waitFor, type Phase6Daemon } from './phase6Fixture'

it('distinguishes a literal model tag from an explicit reasoning change', () => {
  const from = { instanceId: 'pi:local-ollama', provider: 'local-ollama', model: 'phi3' }
  const tagged = { ...from, model: 'phi3:medium' }
  expect(contextHandoff(from, tagged)).toEqual({ from, to: tagged })
  const low = { ...from, effort: 'low' }
  const high = { ...from, effort: 'high' }
  expect(contextHandoff(low, high)).toBeUndefined()
  expect(turnMarker(low, high, (pick) => pick.effort)).toEqual({ from: low, to: high })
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

  it('treats ChatMessage[] as the conversation directly and clears context cleanly on /clear', async () => {
    const { pi, d } = setup()
    const thread = d.store.createThread('Transcript only')
    const original = { id: 'old', role: 'user' as const, content: 'Earlier request', timestamp: new Date().toISOString() }
    d.store.mutateThreadData(thread.id, () => ({ messages: [original] }))
    d.orch.setThreadModelOverride(thread.id, PI)

    expect(d.orch.getMessages(thread.id)).toEqual([original])
    await d.orch.send('Next request', false, { threadId: thread.id, clientRequestId: 'next-send' })
    expect(pi.turns).toHaveLength(1)
    expect(pi.turns[0].priorHistory).toContain('Earlier request')
    expect(pi.turns[0].prompt).toContain('Next request')

    d.orch.clearConversationContext(thread.id)
    await d.orch.send('Fresh request', false, { threadId: thread.id, clientRequestId: 'fresh-send' })
    expect(pi.turns).toHaveLength(2)
    expect(pi.turns[1].prompt).toContain('Fresh request')
    expect(pi.turns[1].priorHistory ?? '').not.toContain('Earlier request')
    expect(d.orch.getMessages(thread.id)).toContainEqual(original)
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
    expect(turn.priorHistory).toBe('')
    expect(turn.prompt).toBe(
      '<recent_conversation>\nUser: First question\n\nAssistant: pi answered: First question\n</recent_conversation>\n\n' +
      // The new model is told it is a different one, after the history and before the person's message.
      '[Mousse] Model change: you are now Claude Sonnet (Test claude). The earlier assistant replies in this thread were written by GPT-Replay (openai).\n\nSecond question'
    )
    // A switch made while the handoff's turn runs is not refused: that turn finishes as it was, the next one runs on the newest pick.
    expect(blockedSwitch).toBeNull()

    const marker = d.orch.getMessages(thread.id).find((message) => message.kind === 'context_handoff')
    expect(marker?.contextHandoff).toMatchObject({ strategy: 'full_summary', selectedItems: 2, omittedItems: 0 })
    // Its prompt's own time, so sorting by time never puts it in the turn before.
    expect(marker?.timestamp).toBe(d.orch.getMessages(thread.id).find((message) => message.content === 'Second question')?.timestamp)
    expect(d.orch.getThreadModelOverride(thread.id)).toMatchObject({ llmProvider: 'openai' })

    // Back on pi (picked while Claude's turn ran): sends a bounded recent-conversation slice to pi.
    await d.orch.send('Third question', false, { threadId: thread.id, clientRequestId: 'send-3' })
    const sent = pi.turns[1].prompt
    expect(sent.startsWith('<recent_conversation>\n')).toBe(true)
    expect(sent).toContain('User: Second question')
    expect(sent).toContain('Assistant: Claude here.')
    expect(sent.endsWith('</recent_conversation>\n\n[Mousse] Model change: you are now GPT-Replay (openai). The earlier assistant replies in this thread were written by GPT-Replay (openai) and Claude Sonnet (Test claude). The latest one was written by Claude Sonnet (Test claude).\n\nThird question')).toBe(true)
    // The canonical transcript keeps every turn: the switch prefix was not persisted over it.
    const canonical = d.orch.getMessages(thread.id)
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
      expect(pi.turns[0].prompt).toContain('Assistant: Claude here.')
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
})
