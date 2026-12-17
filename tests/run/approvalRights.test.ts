import { describe, expect, it } from 'vitest'
import type { PermissionAction, PermissionMode } from '../../src/shared/permissionMode'
import { canAnswerApproval, describeApprovalRefusal, startedByPerson, type Answerer } from '../../src/mms/run/approvalRights'
import { UserQuestionService, type ApprovalTag } from '../../src/mms/orchestrator/UserQuestionService'

const agent = (threadId: string, permissionMode: PermissionMode): Answerer => ({ kind: 'agent', threadId, runId: `run-${threadId}`, permissionMode })
const request = (threadId: string, action: PermissionAction, reason?: string) => ({ threadId, action, permissionKey: `test:${action}`, ...(reason ? { reason } : {}) })
const once = { decision: 'allow' as const, scope: 'once' as const }

describe('canAnswerApproval', () => {
  it('lets the user answer anything, through the app or the CLI, and a linked device anything but "always"', () => {
    for (const via of ['gui', 'cli'] as const)
      expect(canAnswerApproval(request('child', 'command'), { kind: 'user', via }, { decision: 'allow', scope: 'always' })).toEqual({ ok: true })
    for (const answer of [{ decision: 'allow', scope: 'once' }, { decision: 'reject' }] as const)
      expect(canAnswerApproval(request('child', 'command'), { kind: 'user', via: 'bridge' }, answer)).toEqual({ ok: true })
    // A linked device cannot list or revoke rules, so it does not make them.
    expect(canAnswerApproval(request('child', 'command'), { kind: 'user', via: 'bridge' }, { decision: 'allow', scope: 'always' })).toEqual({ ok: false, code: 'bridge_no_standing_grant' })
  })

  it('lets the user at another of their computers make a rule only for what that computer lets the device run without asking', () => {
    const always = { decision: 'allow' as const, scope: 'always' as const }
    const device = (maxPermissionMode: PermissionMode): Answerer => ({ kind: 'user', via: 'bridge', node: 'nod_laptop', maxPermissionMode })
    // A device limited to Auto-accept edits: a rule for a file edit, not for a command or a tool.
    expect(canAnswerApproval(request('child', 'edit'), device('accept_edits'), always)).toEqual({ ok: true })
    for (const action of ['command', 'tool'] as const)
      expect(canAnswerApproval(request('child', action), device('accept_edits'), always)).toEqual({ ok: false, code: 'device_mode_forbids' })
    // A device the owner raised to Full access makes any rule; one limited to Ask makes none.
    for (const action of ['edit', 'command', 'tool'] as const) {
      expect(canAnswerApproval(request('child', action), device('full'), always)).toEqual({ ok: true })
      expect(canAnswerApproval(request('child', action), device('ask'), always)).toEqual({ ok: false, code: 'device_mode_forbids' })
    }
    // A device with no recorded limit asks about everything, and a request the provider keeps for a person has no rule at all.
    expect(canAnswerApproval(request('child', 'edit'), { kind: 'user', via: 'bridge', node: 'nod_laptop' }, always)).toEqual({ ok: false, code: 'device_mode_forbids' })
    expect(canAnswerApproval(request('child', 'edit', 'safety check'), device('full'), always)).toEqual({ ok: false, code: 'device_mode_forbids' })
    // Allowing or rejecting once is the person's decision on what they see, at any limit.
    for (const answer of [once, { decision: 'reject' as const }])
      expect(canAnswerApproval(request('child', 'command'), device('ask'), answer)).toEqual({ ok: true })
    // A linked phone (no computer) still makes no rule.
    expect(canAnswerApproval(request('child', 'edit'), { kind: 'user', via: 'bridge' }, always)).toEqual({ ok: false, code: 'bridge_no_standing_grant' })
    expect(describeApprovalRefusal('device_mode_forbids')).toMatch(/limit/)
  })

  it('counts only a person at the app, the CLI or their verified phone, in a turn of their own, as starting a turn', () => {
    const origins = ['interactive', 'delegated', 'workflow', 'definition', 'bot', 'schedule']
    // `resume_now` is a person's Resume now press; `resume` is the timer's continue turn, which nobody asked for.
    const sources = ['gui', 'cli', 'resume_now', 'resume', 'schedule', 'webhook', 'remote', 'wake', 'delegation', 'internal', 'agent', 'mcp', 'protocol', 'bridge', 'steer-followup', '', undefined, null]
    for (const origin of origins)
      for (const source of sources)
        for (const sentByOwner of [undefined, false, true]) {
          // A remote send counts as the person's only when the remote bridge verified its sender as the owner; the flag
          // gives no other source anything.
          const person = origin === 'interactive' && (source === 'gui' || source === 'cli' || source === 'resume_now' || (source === 'remote' && sentByOwner === true))
          expect(startedByPerson({ origin, source, sentByOwner }), `${origin} / ${source} / ${sentByOwner}`).toBe(person)
        }
  })

  it.each([
    ['full', 'command', true], ['full', 'edit', true], ['full', 'tool', true],
    ['accept_edits', 'edit', true], ['accept_edits', 'command', false], ['accept_edits', 'tool', false],
    ['ask', 'edit', false], ['ask', 'command', false], ['ask', 'tool', false]
  ] as const)('an agent in %s mode answering a %s: %s', (mode, action, allowed) => {
    expect(canAnswerApproval(request('other', action), agent('me', mode), once)).toEqual(allowed ? { ok: true } : { ok: false, code: 'mode_forbids' })
    // A rejection widens nothing either, so it is held to the same mode as the approval is.
    expect(canAnswerApproval(request('other', action), agent('me', mode), { decision: 'reject' })).toEqual(allowed ? { ok: true } : { ok: false, code: 'mode_forbids' })
  })

  it('refuses an agent that answers its own request, and any agent\'s "always"', () => {
    expect(canAnswerApproval(request('me', 'edit'), agent('me', 'full'), once)).toEqual({ ok: false, code: 'own_request' })
    expect(canAnswerApproval(request('other', 'edit'), agent('me', 'full'), { decision: 'allow', scope: 'always' })).toEqual({ ok: false, code: 'agent_no_standing_grant' })
    // The mode is checked before "always".
    expect(canAnswerApproval(request('other', 'command'), agent('me', 'ask'), { decision: 'allow', scope: 'always' })).toEqual({ ok: false, code: 'mode_forbids' })
  })
})

describe('the settlement boundary', () => {
  const tag = (action: PermissionAction): ApprovalTag => ({
    action,
    permissionKey: `test:${action}`,
    options: [{ id: 'allow', ...once }, { id: 'allow_always', decision: 'allow', scope: 'always' }, { id: 'reject', decision: 'reject' }]
  })
  const ask = (service: UserQuestionService, threadId: string, action: PermissionAction) => {
    const waiter = service.requestAnswers(
      [{ id: 'permission', prompt: 'Allow?', options: [{ id: 'allow', label: 'Allow' }, { id: 'allow_always', label: 'Always' }, { id: 'reject', label: 'Reject' }] }],
      threadId,
      { approval: tag(action) }
    )
    waiter.catch(() => undefined)
    return { waiter, requestId: service.listPendingForThread(threadId)[0]!.requestId }
  }

  it('settles an approval of any other thread only when the rule allows, and keeps it pending otherwise', async () => {
    const questions = new UserQuestionService()
    const { waiter, requestId } = ask(questions, 'unrelated', 'command')
    expect(questions.settle(requestId, { permission: 'allow' }, agent('stranger', 'accept_edits'))).toEqual({ ok: false, reason: 'mode_forbids' })
    expect(questions.settle(requestId, { permission: 'allow_always' }, agent('stranger', 'full'))).toEqual({ ok: false, reason: 'agent_no_standing_grant' })
    expect(questions.getPending(requestId)).not.toBeNull()
    expect(questions.settle(requestId, { permission: 'allow' }, agent('stranger', 'full'))).toEqual({ ok: true, decision: 'allow' })
    await expect(waiter).resolves.toEqual({ permission: 'allow' })
    expect(questions.getPending(requestId)).toBeNull()
  })

  it('maps the chosen option to its declared decision, never by its id', () => {
    const questions = new UserQuestionService()
    const { requestId } = ask(questions, 'child', 'edit')
    expect(questions.settle(requestId, { permission: 'reject' }, { kind: 'user' })).toEqual({ ok: true, decision: 'reject' })
    const second = ask(questions, 'child', 'edit')
    expect(questions.settle(second.requestId, { permission: 'unlisted' }, { kind: 'user' })).toEqual({ ok: true, decision: 'reject' })
  })

  it('refuses an unnamed answerer', () => {
    const questions = new UserQuestionService()
    const { requestId } = ask(questions, 'child', 'edit')
    expect(questions.settle(requestId, { permission: 'allow' })).toEqual({ ok: false, reason: 'answerer_required' })
    expect(questions.getPending(requestId)).not.toBeNull()
  })

  it('treats a dismissal by an agent as a rejection that needs the same rights', () => {
    const questions = new UserQuestionService()
    const { waiter, requestId } = ask(questions, 'child', 'command')
    expect(questions.dismiss(requestId, agent('parent', 'ask'))).toBe(false)
    expect(questions.getPending(requestId)).not.toBeNull()
    expect(questions.dismiss(requestId, agent('parent', 'full'))).toBe(true)
    return expect(waiter).rejects.toThrow()
  })

  it('leaves a send\'s denial to those who may answer: an agent that may not, cannot deny either', async () => {
    const questions = new UserQuestionService()
    const refused = ask(questions, 'child', 'command')
    expect(questions.autoRejectPendingForThread('child', agent('parent', 'accept_edits'))).toEqual({ answered: 0, dismissed: 0, refused: 1 })
    expect(questions.getPending(refused.requestId)).not.toBeNull()
    expect(questions.autoRejectPendingForThread('child')).toEqual({ answered: 1, dismissed: 0, refused: 0 })
    await expect(refused.waiter).resolves.toEqual({ permission: 'reject' })
  })
})
