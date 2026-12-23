/**
 * `approval_respond` through the registry's central check (docs/run-engine/SPEC.md §15.1): who may call it, what
 * the tool refuses before anything is settled, and how each outcome of the settlement is told to the agent.
 * The settlement itself is the host's (`tests/run/approvalRespondDaemon.test.ts`).
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Thread } from '../../src/shared/types'
import type { AgentApprovalResult, ApprovalRequestInfo, McpCallRequest } from '../../src/mms/run/mcp/appTools'
import { describeApprovalRefusal, type ApprovalRefusal } from '../../src/mms/run/approvalRights'
import { appToolRegistry, appTurn, denied as refusalIn, fakeAppToolHost, refusalOf } from './appToolsFixture'
import { delegationFixture, type DelegationFixture } from './delegationFixture'

const NOW = '2026-10-12T00:00:00.000Z'
const thread = (id: string, patch: Partial<Thread> = {}): Thread => ({ id, name: `Thread ${id}`, createdAt: NOW, updatedAt: NOW, startedAt: NOW, projectId: 'p1', ...patch }) as Thread

/** A pending command approval of `target` with the options the card offers, "always" included. */
const approval = (patch: Partial<ApprovalRequestInfo> = {}): ApprovalRequestInfo => ({
  requestId: 'req-1',
  threadId: 'target',
  status: 'pending',
  approval: true,
  questions: [{
    id: 'permission',
    prompt: 'Allow Claude Code to run a command (Bash)?\nnpm test',
    options: [
      { id: 'allow', label: 'Allow once', decision: 'allow', scope: 'once' },
      { id: 'allow_always', label: 'Always for this thread', decision: 'allow', scope: 'always' },
      { id: 'reject', label: 'Reject', decision: 'reject' }
    ]
  }],
  ...patch
})
const ANSWER = { threadId: 'target', requestId: 'req-1', answers: { permission: 'allow' } }

describe('approval_respond (SPEC §15.1)', () => {
  let fx: DelegationFixture | undefined
  afterEach(() => {
    fx?.dispose()
    fx = undefined
  })

  /** `caller` holds a live run; `target` and `elsewhere` are other threads. */
  const world = async (extraHost: Parameters<typeof fakeAppToolHost>[0] = {}) => {
    fx = delegationFixture()
    const callerRun = await fx.runningRun('caller')
    const state = { outcome: { ok: true, decision: 'allow', replayed: false } as AgentApprovalResult }
    const threads = new Map<string, Thread>([
      ['caller', thread('caller')],
      ['target', thread('target')],
      ['elsewhere', thread('elsewhere', { projectId: 'p2' })]
    ])
    const requests = new Map<string, ApprovalRequestInfo>([
      ['req-1', approval()],
      ['req-2', approval({ requestId: 'req-2' })],
      ['req-own', approval({ requestId: 'req-own', threadId: 'caller' })],
      ['req-elsewhere', approval({ requestId: 'req-elsewhere', threadId: 'elsewhere' })],
      ['req-question', approval({ requestId: 'req-question', approval: false })]
    ])
    const ledger = { start: vi.fn(() => 'inv'), commit: vi.fn(), failed: vi.fn() }
    const fake = fakeAppToolHost({
      threadMeta: (id) => threads.get(id),
      toolLedger: () => ledger,
      approvalRequest: vi.fn((requestId) => requests.get(requestId)),
      answerApproval: vi.fn(() => state.outcome),
      ...extraHost
    })
    const { registry, turns, request } = appToolRegistry(fx.engine, fake.host)
    turns.register(appTurn({ threadId: 'caller', runId: callerRun.runId }))
    const as = (extra: Partial<Parameters<typeof request>[0]> = {}): McpCallRequest =>
      request({ threadId: 'caller', runId: callerRun.runId, ...extra })
    const call = (args: Record<string, unknown> = ANSWER, extra: Partial<Parameters<typeof request>[0]> = {}) =>
      registry.call('request_answer', { ...args, kind: 'approval' }, as(extra))
    const denied = refusalIn
    const result = async (promise: Promise<{ text: string }>) => JSON.parse((await promise).text)
    return { state, threads, requests, ledger, call, denied, result, callerRun, ...fake }
  }

  describe('who may call it', () => {
    it('a read-only subagent cannot call it', async () => {
      const { call, denied, host } = await world({ readOnlyThread: () => true })
      expect((await denied(call()))!.code).toBe('mousse_read_only')
      expect(host.answerApproval).not.toHaveBeenCalled()
    })
  })

  describe('what it refuses before anything is settled', () => {
    it('"always for this thread", by its option or by its well-known id, before the settlement is asked', async () => {
      const { call, denied, requests, host } = await world()
      const error = await denied(call({ ...ANSWER, answers: { permission: 'allow_always' } }))
      expect(error).toMatchObject({ code: 'mousse_scope_denied' })
      expect(error!.message).toMatch(/cannot approve "always for this thread"/)
      // A provider's own id for an option that means "always" is refused by what the option means.
      requests.set('req-1', approval({ questions: [{ id: 'permission', prompt: 'Allow?', options: [{ id: 'allow', label: 'Allow', decision: 'allow', scope: 'once' }, { id: 'forever', label: 'Forever', decision: 'allow', scope: 'always' }] }] }))
      expect((await denied(call({ ...ANSWER, answers: { permission: 'forever' } })))!.code).toBe('mousse_scope_denied')
      expect((await denied(call({ ...ANSWER, answers: { permission: ['allow', 'forever'] } })))!.code).toBe('mousse_scope_denied')
      expect(host.answerApproval).not.toHaveBeenCalled()
      // Approving once and rejecting are not refused.
      expect((await call({ ...ANSWER, answers: { permission: 'allow' } })).isError).toBeUndefined()
      expect((await call({ ...ANSWER, answers: { permission: 'reject' } })).isError).toBeUndefined()
    })
  })

  describe('what the host is asked, and what the agent is told', () => {
    it('asks as the caller: its thread, run and call, and a key scoped to its thread', async () => {
      const { call, host, callerRun } = await world()
      // Over HTTP the server turns the caller's clientRequestId into the call id (`mcp:<id>`) and keeps it out of the arguments.
      await call(ANSWER, { toolCallId: 'mcp:answer-1' })
      expect(host.answerApproval).toHaveBeenLastCalledWith('target', 'req-1', { permission: 'allow' }, {
        clientRequestId: 'approval_respond:caller:mcp:answer-1',
        actor: { kind: 'agent', threadId: 'caller', runId: callerRun.runId, toolCallId: 'mcp:answer-1' }
      })
    })

    it('a lost race is a value that says who won and what they decided, never a replay', async () => {
      const { call, result, state, ledger } = await world()
      state.outcome = { ok: false, reason: 'already_answered', decision: 'reject', answeredBy: { kind: 'user', via: 'gui' } }
      const byUser = await result(call())
      expect(byUser).toMatchObject({ ok: false, reason: 'already_answered', decision: 'reject', answeredBy: { kind: 'user', via: 'gui' } })
      expect(byUser.replayed).toBeUndefined()
      // Another agent's call id is no business of this agent.
      state.outcome = { ok: false, reason: 'already_answered', decision: 'allow', answeredBy: { kind: 'agent', threadId: 'other', runId: 'run-9', toolCallId: 'mcp:x' } }
      expect((await result(call())).answeredBy).toEqual({ kind: 'agent', threadId: 'other', runId: 'run-9' })
      // A lost race is no failure of the tool.
      expect(ledger.failed).not.toHaveBeenCalled()
    })

    it.each<ApprovalRefusal>(['own_request', 'person_only', 'mode_forbids', 'agent_no_standing_grant', 'bridge_no_standing_grant', 'device_mode_forbids'])(
      'a refusal by the rule (%s) is an error result that says why and leaves the request for the user',
      async (code) => {
        const { call, state, ledger } = await world()
        state.outcome = { ok: false, reason: code }
        const outcome = await call()
        expect(outcome.isError).toBe(true)
        expect(refusalOf(outcome)).toMatchObject({
          message: describeApprovalRefusal(code),
          details: { ok: false, reason: code, threadId: 'target', requestId: 'req-1' },
          refused: { code: 'not_granted', retry: 'never' }
        })
        expect(ledger.failed).toHaveBeenCalledTimes(1)
      }
    )
  })
})
