import { describe, expect, it, vi } from 'vitest'
import { describeApproval, handleApprovalCommand, type PendingApproval } from '../src/cli/interactive/approvals'

vi.mock('../src/cli/mmsContext', () => ({ openMms: vi.fn(), closeMmsContext: vi.fn(async () => undefined) }))

const options = [
  { id: 'allow', label: 'Allow once', decision: 'allow' as const, scope: 'once' as const },
  { id: 'reject', label: 'Reject', decision: 'reject' as const }
]
const request = (requestId: string, extra: Partial<PendingApproval> = {}): PendingApproval => ({
  requestId,
  threadId: 'thread-1234567890',
  questions: [{ id: 'permission', prompt: 'Allow Claude Code to run a command (Bash)?\nnpm test', options }],
  approval: { answerPath: 'live' },
  ...extra
})

const withAlways = [
  options[0]!,
  { id: 'allow_always', label: 'Always for this thread', decision: 'allow' as const, scope: 'always' as const },
  options[1]!
]
const alwaysRequest = (requestId: string, extra: Partial<PendingApproval> = {}): PendingApproval =>
  request(requestId, { questions: [{ id: 'permission', prompt: 'Allow Claude Code to run a command (Bash)?\nnpm test', options: withAlways }], ...extra })
const rule = (id: string, extra: Record<string, unknown> = {}) => ({ id, permissionKey: 'claude:command', action: 'command', summary: 'Allow Claude Code to run a command (Bash)? {"command":"npm test"}', grantedUnder: 'accept_edits', active: true, createdAt: '2026-10-27T00:00:00.000Z', ...extra })

/** A daemon that answers like the real one: the first answer wins, the second learns who did. */
function fakeDaemon(pending: PendingApproval[], rules: Array<ReturnType<typeof rule>> = []) {
  const settled = new Map<string, { decision: string; via: string }>()
  const calls: Array<{ method: string; params: Record<string, unknown> }> = []
  const client = {
    async request<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
      calls.push({ method, params })
      if (method === 'threads.approvalRules') return { threadId: params.threadId, rules } as T
      if (method === 'threads.clearApprovalRules') {
        const gone = rules.filter((entry) => params.ruleId === undefined || entry.id === params.ruleId)
        for (const entry of gone) rules.splice(rules.indexOf(entry), 1)
        return { threadId: params.threadId, removed: gone.length, rules } as T
      }
      if (method === 'orchestrator.pendingQuestions')
        return { pending: pending.filter((entry) => !settled.has(entry.requestId) && (!params.threadId || entry.threadId === params.threadId)) } as T
      if (method === 'orchestrator.answerQuestions') {
        const requestId = String(params.requestId)
        const prior = settled.get(requestId)
        if (prior) return { ok: false, reason: 'already_answered', decision: prior.decision, answeredBy: { kind: 'user', via: prior.via } } as T
        const entry = pending.find((candidate) => candidate.requestId === requestId)
        if (!entry) return { ok: false } as T
        const chosen = (params.answers as Record<string, string>)[entry.questions[0]!.id]
        settled.set(requestId, { decision: entry.questions[0]!.options.find((option) => option.id === chosen)?.decision ?? 'reject', via: 'cli' })
        return { ok: true } as T
      }
      throw new Error(`unexpected ${method}`)
    }
  }
  return { client, calls, settled, anotherClientAnswers: (requestId: string, decision: string) => settled.set(requestId, { decision, via: 'gui' }) }
}

describe('describing approval requests', () => {
  it('says what answering does after a restart, which tools may have run, and how far through the group the user is', () => {
    const lines = describeApproval(request('req-2', { approval: { answerPath: 'continue', uncertain: true, uncertainTools: ['Bash'], answered: 1, total: 3 } })).join('\n')
    expect(lines).toContain('Bash may already have run. Answering continues the thread.')
    expect(lines).toContain('1 of 3 answered')
    expect(lines).toContain('A message you send waits until these are answered.')
  })

  it('shows what would steer the terminal instead of sending it there', () => {
    const [first] = request('req-3').questions
    const lines = describeApproval(request('req-3', { questions: [{ ...first!, prompt: 'Run this?\nrm -r x\u001b[2K\recho ok' }] }))
    expect(lines[2]).toBe('  rm -r x\\u001b[2K\\u000decho ok')
  })
})

describe('interactive /approve and /deny', () => {
  it('with several waiting, answers only the one named by its id, never "the latest"', async () => {
    const daemon = fakeDaemon([request('req-1'), request('req-2')])
    const reply = await handleApprovalCommand('/approve', daemon.client, 'thread-1234567890')
    expect(reply).toContain('2 approvals are waiting')
    expect(reply).toContain('req-1')
    expect(reply).toContain('req-2')
    expect(daemon.calls.some((call) => call.method === 'orchestrator.answerQuestions')).toBe(false)
    // A short or unknown id answers nothing either.
    await expect(handleApprovalCommand('/approve rq', daemon.client, 'thread-1234567890')).resolves.toContain('2 approvals are waiting')
    // The id picks the request; the rest of a denial is the reason.
    await expect(handleApprovalCommand('/approve req-2', daemon.client, 'thread-1234567890')).resolves.toBe('Answered: allow')
    expect([...daemon.settled.keys()]).toEqual(['req-2'])
    await expect(handleApprovalCommand('/deny req-1 use pnpm', daemon.client, 'thread-1234567890')).resolves.toBe('Answered: reject')
    expect(daemon.calls.at(-1)!.params).toEqual({ requestId: 'req-1', threadId: 'thread-1234567890', answers: { permission: 'reject', feedback: 'use pnpm' } })
  })

  it('/approve always allows the request for the thread by the option that declares it, and plain /approve still allows once', async () => {
    const daemon = fakeDaemon([alwaysRequest('req-1')])
    await expect(handleApprovalCommand('/approve always', daemon.client, 'thread-1234567890')).resolves.toBe('Answered: allow_always')
    expect(daemon.calls.at(-1)!.params).toEqual({ requestId: 'req-1', threadId: 'thread-1234567890', answers: { permission: 'allow_always' } })
    expect(daemon.settled.get('req-1')).toMatchObject({ decision: 'allow' })

    const plain = fakeDaemon([alwaysRequest('req-2')])
    await expect(handleApprovalCommand('/approve', plain.client, 'thread-1234567890')).resolves.toBe('Answered: allow')
    expect(plain.calls.at(-1)!.params).toEqual({ requestId: 'req-2', threadId: 'thread-1234567890', answers: { permission: 'allow' } })
  })

  it('/approve always on a request that does not offer it says so and answers nothing', async () => {
    const daemon = fakeDaemon([request('req-1')])
    await expect(handleApprovalCommand('/approve always', daemon.client, 'thread-1234567890')).resolves.toContain('no "always" option')
    expect(daemon.calls.some((call) => call.method === 'orchestrator.answerQuestions')).toBe(false)
    // A reason that merely starts with the word is not the keyword.
    await expect(handleApprovalCommand('/approve alwaysnot', daemon.client, 'thread-1234567890')).resolves.toBe('Answered: allow')
    // "always" is not a way to deny.
    const denying = fakeDaemon([alwaysRequest('req-2')])
    await expect(handleApprovalCommand('/deny always', denying.client, 'thread-1234567890')).resolves.toBe('Answered: reject')
    expect(denying.calls.at(-1)!.params).toEqual({ requestId: 'req-2', threadId: 'thread-1234567890', answers: { permission: 'reject', feedback: 'always' } })
  })
})
