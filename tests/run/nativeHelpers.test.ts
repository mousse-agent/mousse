import { describe, expect, it } from 'vitest'
import type { StreamingLlmToolEvent } from '../../src/mms/harness/turnEvents'
import type { AppToolTurn } from '../../src/mms/run/mcp/appTools/types'
import { attributeCall, callMetaIds, delegableTurn, hostingTurn, NativeHelperRouter, nativeMirrorThreadId } from '../../src/mms/run/nativeHelpers'

/** A tool event as the turn sink gets it (`runtimeToolEvent` puts the tool name in `activity`). */
const ev = (phase: StreamingLlmToolEvent['phase'], callId: string, extra: Partial<StreamingLlmToolEvent> = {}): StreamingLlmToolEvent => ({
  kind: 'mcp_tool_call',
  phase,
  callId,
  title: 'x',
  summary: 'x',
  details: [],
  ...extra
})

// Codex: a helper's row (`helperStart`/`helperEnd` in codexActivity) and the helper's own calls under it.
const codexStart = (threadId: string, episode = '', summary?: string) =>
  ev('start', `helper:${threadId}${episode}`, { activity: { toolName: 'Agent', kind: 'subagent', nativeId: threadId, description: 'Check the tests', ...(summary ? { summary } : {}) } as never })
const codexEnd = (threadId: string, activity: Record<string, unknown>, episode = '') => ev('complete', `helper:${threadId}${episode}`, { activity: { toolName: 'Agent', ...activity } as never })

// Claude Code: the Agent call starts once from the stream and again once its arguments are in.
const agentStart = (id: string, activity: Record<string, unknown> = {}, parentCallId?: string) =>
  ev('start', id, { activity: { toolName: 'Agent', kind: 'subagent', ...activity } as never, ...(parentCallId ? { parentCallId } : {}) })

describe('mirror thread ids', () => {
  const base = { hostThreadId: 'host-1', instanceId: 'codex-main', sessionEpoch: 'codex:home:1', agentId: 'thr_abc-1' }

  it('end in the runtime agent id and are fixed by host, instance and session', () => {
    const id = nativeMirrorThreadId(base)!
    expect(id).toMatch(/^native-[0-9a-f]{12}-thr_abc-1$/)
    expect(nativeMirrorThreadId(base)).toBe(id)
    expect(nativeMirrorThreadId({ ...base, sessionEpoch: 'codex:home:2' })).not.toBe(id)
    expect(nativeMirrorThreadId({ ...base, instanceId: 'codex-other' })).not.toBe(id)
    expect(nativeMirrorThreadId({ ...base, hostThreadId: 'host-2' })).not.toBe(id)
  })

  it('are not made for an agent id that cannot end a thread id', () => {
    for (const agentId of ['', '../up', 'a b', 'x'.repeat(129)]) expect(nativeMirrorThreadId({ ...base, agentId })).toBeUndefined()
  })
})

describe('who made a Mousse tool call', () => {
  it('reads Claude Code\'s tool-use id and Codex\'s turn metadata, as an object or a JSON string', () => {
    expect(callMetaIds({ 'claudecode/toolUseId': 'toolu_1' })).toEqual({ toolUseId: 'toolu_1' })
    expect(callMetaIds({ 'x-codex-turn-metadata': { threadId: 't1' } })).toEqual({ codexThreadId: 't1' })
    expect(callMetaIds({ 'x-codex-turn-metadata': JSON.stringify({ thread_id: 't1' }) })).toEqual({ codexThreadId: 't1' })
    expect(callMetaIds({ 'x-codex-turn-metadata': '{not json' })).toEqual({})
    expect(callMetaIds(undefined)).toEqual({})
  })

  it('Claude Code: the run\'s own call is the run\'s, a helper\'s is the helper\'s, and one the stream never reports is unattributed', async () => {
    const router = new NativeHelperRouter('claude')
    router.route(agentStart('toolu_A'))
    router.route(ev('start', 'toolu_own'))
    router.route(ev('start', 'toolu_h', { parentCallId: 'toolu_A' }))
    expect(await attributeCall(router, { toolUseId: 'toolu_own' }, 5)).toEqual({ kind: 'host' })
    expect(await attributeCall(router, { toolUseId: 'toolu_h' }, 5)).toEqual({ kind: 'helper', agentId: 'toolu_A' })
    expect(await attributeCall(router, { toolUseId: 'toolu_never' }, 5)).toEqual({ kind: 'unattributed' })
    expect(await attributeCall(router, {}, 5)).toEqual({ kind: 'unattributed' })
  })

  it('Claude Code: a call that reaches Mousse before the stream reports it waits for the stream', async () => {
    const router = new NativeHelperRouter('claude')
    router.route(agentStart('toolu_A'))
    const pending = attributeCall(router, { toolUseId: 'toolu_late' }, 1000)
    router.route(ev('start', 'toolu_late', { parentCallId: 'toolu_A' }))
    expect(await pending).toEqual({ kind: 'helper', agentId: 'toolu_A' })
  })

  it('Codex: a thread id naming a helper ties the call to it; any other id only counts while no helper is open', async () => {
    const router = new NativeHelperRouter('codex')
    router.route(codexStart('t1'))
    expect(await attributeCall(router, { codexThreadId: 't1' })).toEqual({ kind: 'helper', agentId: 't1' })
    // The run's own Codex thread is not known here, so an id that names no helper proves nothing.
    expect(await attributeCall(router, { codexThreadId: 'parent' })).toEqual({ kind: 'unattributed' })
    // A Claude Code id on a Codex run is not read.
    expect(await attributeCall(router, { toolUseId: 'helper:t1' })).toEqual({ kind: 'unattributed' })
    router.route(codexEnd('t1', { status: 'done' }))
    expect(await attributeCall(router, {})).toEqual({ kind: 'host' })
  })
})

describe('the authority a helper\'s call holds', () => {
  it('is what a subagent of the run holds: the run\'s turn, applets included, the same view each time', () => {
    const live = { threadId: 'host-1', runId: 'r1', onPublishApplet: () => undefined } as unknown as AppToolTurn
    const view = delegableTurn(live)
    expect(view.subagent).toBe(true)
    expect(view.threadId).toBe('host-1')
    expect(view.onPublishApplet).toBe(live.onPublishApplet)
    expect(delegableTurn(live)).toBe(view)
    expect(hostingTurn(view)).toBe(live)
    expect(hostingTurn(live)).toBe(live)
  })
})
