/**
 * OpenCode turns on its server API, through the driver's runtime (the adapter the gateway calls), against
 * a hand-authored server (`fakeOpencodeServer.ts`): which rules each session gets in each mode, how an OpenCode ask
 * becomes a Mousse approval and how it is answered, what refuses an asking turn, resuming a thread's session (one saved
 * over ACP included) and Stop, and a read-only subagent's session, held in every mode. What the real OpenCode (2.0.20,
 * and 2.6.6 for a read-only subagent) does with these calls is checked in `tests/live/opencodeServer.test.ts`.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ClassifiedOption, PermissionPrompter } from '../../src/mms/harness/acp/permissions'
import type { DriverRuntime } from '../../src/mms/harness/driver'
import { opencodeDriver } from '../../src/mms/harness/drivers/opencode'
import { OpencodeServer } from '../../src/mms/harness/opencode/server'
import { savedGrantReachesMousseTools } from '../../src/mms/harness/opencode/readOnlyChild'
import { mcpNamespace, mousseServerName } from '../../src/mms/harness/opencode/rules'
import type { McpAttachment } from '../../src/mms/run/mcp/MousseMcpServer'
import { instanceEnv } from '../../src/mms/harness/env'
import { UserQuestionService } from '../../src/mms/orchestrator/UserQuestionService'
import { type PermissionMode } from '../../src/shared/permissionMode'
import { fakeOpencodeServer, type FakeOpencode } from './fakeOpencodeServer'
import { noDelivery } from '../../src/mms/orchestrator/DeliveryController'

const dirs: string[] = []
const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

async function setup() {
  const fake = await fakeOpencodeServer()
  const root = tempDir('mousse-opencode-server-')
  const bin = join(root, 'bin')
  mkdirSync(bin, { recursive: true })
  const binaryPath = join(bin, process.platform === 'win32' ? 'opencode.exe' : 'opencode')
  writeFileSync(binaryPath, '#!/bin/sh\n', { mode: 0o755 })
  const stateDir = join(root, 'state')
  mkdirSync(stateDir, { recursive: true })
  const project = join(root, 'project')
  mkdirSync(project, { recursive: true })
  const driver = opencodeDriver({ startServer: (launch, signal) => fake.start(launch, signal), interruptWaitMs: 2_000 })
  const create = () => driver.create({
    instanceId: 'opencode:opencode',
    builtIn: false,
    config: driver.decodeConfig({ binaryPath }),
    env: instanceEnv({ instanceId: 'opencode:opencode', driver: 'opencode', configRevision: 0, searchPath: [], base: { PATH: '' } }),
    profileHome: stateDir,
    installationHome: stateDir,
    stateDir,
    questions: new UserQuestionService(),
    findBinary: () => undefined,
    changed: () => {},
    signedOut: () => false,
    saveLaunch: async () => {}
  })
  /** The runtime of the next daemon, over the same files. */
  const restart = () => {
    const runtime = create()
    cleanups.unshift(() => runtime.stop())
    return runtime
  }
  cleanups.push(() => fake.close())
  return { fake, runtime: restart(), restart, project, stateDir, driver }
}

/** A prompter that answers every approval with `pick` and records what it was asked. */
function prompter(pick: 'once' | 'reject') {
  const asked: Array<{ title: string; options: ClassifiedOption[]; approval: unknown }> = []
  const value: PermissionPrompter = {
    choose: async (request) => {
      asked.push({ title: request.title, options: request.options, approval: request.approval })
      return pick
    }
  }
  return { asked, value }
}

interface TurnOptions {
  mode?: PermissionMode
  prompter?: PermissionPrompter
  history?: string
  threadId?: string
  signal?: AbortSignal
  /** A read-only subagent's turn (`TurnInput.child.readOnly`). */
  readOnly?: boolean
  /** The thread's Mousse MCP server. */
  mcp?: McpAttachment
}

/** One turn through the adapter, as the gateway runs it. */
async function turn(runtime: DriverRuntime, project: string, options: TurnOptions = {}) {
  const tools: Array<{ phase: string; callId?: string; title: string }> = []
  const result = await runtime.adapter.startTurn(
    {
      runId: 'r', attemptId: 'a', threadId: options.threadId ?? 't1', instanceId: 'opencode:opencode', llmProvider: '',
      model: 'anthropic/claude-haiku-5-5', modelPinned: true, mode: 'agent', permissionMode: options.mode ?? 'ask',
      ...(options.readOnly ? { child: { readOnly: true } } : {}),
      prompt: 'fix it', messages: [], cwd: project, headEntryId: options.history || null, priorHistory: options.history ?? '', signal: options.signal ?? new AbortController().signal
    } as never,
    { text: () => {}, thinking: () => {}, tool: (event: { phase: string; callId?: string; title: string }) => tools.push(event), progress: () => {}, providerRef: () => {}, usage: () => {}, providerMetrics: () => {}, status: () => {}, toolAwaiting: () => {} } as never,
    { delivery: noDelivery(), heartbeat: () => {} } as never,
    {
      tools: {},
      ...(options.prompter || options.mcp ? { bridge: { mcp: options.mcp ?? null, turnToken: 't', sessionInstructions: '', turnPreamble: '', userMcp: 'native', ...(options.prompter ? { permission: options.prompter } : {}) } } : {}),
    } as never
  )
  const committed = `${options.history ?? ''}|${result.text}`
  runtime.commitConversation?.(options.threadId ?? 't1', committed)
  return { result, tools, committed }
}

/** A run that asks about `action` for a tool call, then finishes once answered. */
function asksAbout(fake: FakeOpencode, action: string) {
  const replies: Array<{ requestId: string; body: Record<string, unknown> }> = []
  fake.onPrompt = (session) => {
    fake.emit('session.execution.started', { sessionID: session.id })
    fake.emit('session.tool.input.started', { sessionID: session.id, assistantMessageID: 'm', id: 'call_1', name: action === 'edit' ? 'write' : action })
    fake.emit('session.tool.called', { sessionID: session.id, assistantMessageID: 'm', id: 'call_1', input: { path: 'marker.txt' }, executed: false })
    fake.emit('permission.asked', { id: 'per_1', sessionID: session.id, action, resources: ['marker.txt'], source: { type: 'tool', messageID: 'm', id: 'call_1' } })
  }
  fake.onReply = (session, requestId, body) => {
    replies.push({ requestId, body })
    if (body.decision === 'once') fake.emit('session.tool.success', { sessionID: session.id, assistantMessageID: 'm', id: 'call_1', content: [{ type: 'text', text: 'wrote' }], executed: true })
    else fake.emit('session.tool.failed', { sessionID: session.id, assistantMessageID: 'm', id: 'call_1', error: { type: 'permission.rejected', message: 'rejected' }, executed: false })
    fake.reply(session.id, 'done')
  }
  return replies
}

describe('OpenCode on its server API', () => {
  it.each([
    ['ask', 'edit', 'once', true],
    ['ask', 'edit', 'reject', true],
    ['accept_edits', 'edit', 'once', false],
    ['accept_edits', 'webfetch', 'once', true],
    ['full', 'webfetch', 'once', false]
  ] as const)('in %s, a %s ask is answered %s (person asked: %s), before the tool runs', async (mode, action, pick, personAsked) => {
    const { fake, runtime, project } = await setup()
    const replies = asksAbout(fake, action)
    const person = prompter(pick)
    const { result, tools } = await turn(runtime, project, { mode, prompter: person.value })
    expect(result.text).toBe('done')
    expect(person.asked.length).toBe(personAsked ? 1 : 0)
    if (personAsked) expect(person.asked[0]!.options.map((option) => option.kind)).toEqual(['allow_once', 'reject_once'])
    // Answered once, and never "always", which OpenCode would save for the whole project.
    expect(replies).toEqual([{ requestId: 'per_1', body: expect.objectContaining({ decision: pick }) }])
    expect(tools.filter((event) => event.phase === 'complete').map((event) => event.callId)).toEqual(['call_1'])
  })

  it('a turn nobody may be asked in (approvals never) rejects every ask', async () => {
    const { fake, runtime, project } = await setup()
    const replies = asksAbout(fake, 'edit')
    await turn(runtime, project, { mode: 'ask', prompter: { approvals: 'never', choose: async () => 'once' } })
    expect(replies.map((reply) => reply.body.decision)).toEqual(['reject'])
  })

  it('a failure while asking counts as a reject', async () => {
    const { fake, runtime, project } = await setup()
    const replies = asksAbout(fake, 'edit')
    await turn(runtime, project, { mode: 'ask', prompter: { choose: async () => { throw new Error('the question service failed') } } })
    expect(replies.map((reply) => reply.body.decision)).toEqual(['reject'])
  })

  it('an allow OpenCode does not take is sent again as a reject, and the turn goes on', async () => {
    const { fake, runtime, project } = await setup()
    const replies = asksAbout(fake, 'edit')
    fake.replyFails = (decision) => decision === 'once'
    const { result } = await turn(runtime, project, { mode: 'ask', prompter: prompter('once').value })
    expect(result.text).toBe('done')
    expect(fake.calls.filter((call) => call.path.endsWith('/reply')).map((call) => call.body?.decision)).toEqual(['once', 'reject'])
    expect(replies.map((reply) => reply.body.decision)).toEqual(['reject'])
  })

  it.each(['once', 'reject'] as const)('when OpenCode cannot be told the answer (%s) at all, its run is interrupted and the turn fails instead of waiting', async (pick) => {
    const { fake, runtime, project } = await setup()
    asksAbout(fake, 'edit')
    fake.replyFails = () => true
    // The fake ends the run only when an answer arrives: only the failed answer can end this turn.
    await expect(turn(runtime, project, { mode: 'ask', prompter: prompter(pick).value })).rejects.toThrow(/could not answer its permission request/)
    await vi.waitFor(() => expect(fake.calls.some((call) => call.path.endsWith('/interrupt'))).toBe(true))
  })

  it('an error while choosing, with a reject OpenCode cannot take either, fails the turn instead of waiting', async () => {
    const { fake, runtime, project } = await setup()
    asksAbout(fake, 'edit')
    fake.replyFails = () => true
    await expect(turn(runtime, project, { mode: 'ask', prompter: { choose: async () => { throw new Error('the question service failed') } } })).rejects.toThrow(/could not answer its permission request/)
  })

  it.each([
    ['ask', 'ask', true],
    ['accept_edits', 'ask', true],
    ['full', 'allow', false]
  ] as const)('a session in %s starts from “%s everything”; the shell is offered: %s', async (mode, effect, shell) => {
    const { fake, runtime, project } = await setup()
    await turn(runtime, project, { mode })
    const [session] = fake.sessions.values()
    const rules = session!.permissions as Array<{ action: string; resource: string; effect: string }>
    expect(rules[0]).toEqual({ action: '*', resource: '*', effect })
    const shellRule = rules.findLast((rule) => rule.action === 'shell' || rule.action === '*')
    expect(shellRule!.effect !== 'deny').toBe(!shell)
    // Another thread's Mousse server is never usable, whatever the mode.
    expect(rules.findLast((rule) => rule.action === 'mousse_*' || rule.action === '*')).toMatchObject({ action: 'mousse_*', effect: 'deny' })
    expect(session!.body.model).toEqual({ providerID: 'anthropic', id: 'claude-haiku-5-5' })
  })

  it('a plugin of the user’s refuses a turn that must ask, before any session or prompt; Full access still runs', async () => {
    const { fake, runtime, project } = await setup()
    fake.plugins = [...fake.plugins, { id: 'my-plugin', source: { type: 'package', target: 'my-plugin' } }]
    await expect(turn(runtime, project, { mode: 'ask' })).rejects.toMatchObject({ code: 'permission_mode_unenforceable', message: expect.stringMatching(/loads plugins \(my-plugin\)/) })
    expect(fake.calls.filter((call) => call.method === 'POST')).toEqual([])
    const { result } = await turn(runtime, project, { mode: 'full' })
    expect(result.text).toBe('ok')
  })

  it('a server still loading its plugins (it lists none yet) is asked again, so a plugin of the user’s is not missed', async () => {
    const { fake, runtime, project } = await setup()
    fake.pluginsLoadingFor = 3
    fake.plugins = [...fake.plugins, { id: 'my-plugin', source: { type: 'local', path: '/plugins/my-plugin' } }]
    await expect(turn(runtime, project, { mode: 'ask' })).rejects.toMatchObject({ code: 'permission_mode_unenforceable' })
    expect(fake.calls.filter((call) => call.path === '/api/plugin').length).toBe(4)
  })

  it('a saved “always” grant in the session’s project refuses a turn that must ask before its prompt, and the new session goes; one in another project does not', async () => {
    const { fake, runtime, project } = await setup()
    fake.saved = [{ id: 'psv_1', projectID: 'prj_fake', action: 'shell', resource: 'npm *' }]
    await expect(turn(runtime, project, { mode: 'accept_edits' })).rejects.toMatchObject({ code: 'permission_mode_unenforceable', message: expect.stringMatching(/saved "always" permissions for this project \(shell\)/) })
    expect(fake.calls.some((call) => call.path.endsWith('/prompt'))).toBe(false)
    expect([...fake.sessions.values()].every((session) => session.deleted)).toBe(true)
    fake.saved = [{ id: 'psv_2', projectID: 'prj_other', action: 'shell', resource: '*' }]
    const { result } = await turn(runtime, project, { mode: 'ask' })
    expect(result.text).toBe('ok')
  })

  it('resumes the thread’s session while its history matches, with the new mode’s rules; a changed history starts a new one', async () => {
    const { fake, runtime, project } = await setup()
    const first = await turn(runtime, project, { mode: 'full' })
    await turn(runtime, project, { mode: 'ask', history: first.committed })
    expect(fake.sessions.size).toBe(1)
    const [session] = fake.sessions.values()
    expect((session!.permissions as Array<{ effect: string }>)[0]!.effect).toBe('ask')
    // The first turn handed no history; the resumed one sends only its request.
    const prompts = fake.calls.filter((call) => call.path.endsWith('/prompt')).map((call) => String(call.body?.text))
    expect(prompts[1]).not.toMatch(/Previous conversation/)
    await turn(runtime, project, { mode: 'ask', history: 'something else' })
    expect(fake.sessions.size).toBe(2)
    expect(String(fake.calls.filter((call) => call.path.endsWith('/prompt')).at(-1)!.body?.text)).toMatch(/Previous conversation[\s\S]*something else/)
  })

  it('a turn a restart cut off, once OpenCode took it, goes on in the same session from where its thread stopped', async () => {
    const { fake, runtime, restart, project } = await setup()
    const first = await turn(runtime, project)
    fake.onPrompt = (session) => fake.emit('session.execution.started', { sessionID: session.id })
    const prompts = () => fake.calls.filter((call) => call.path.endsWith('/prompt'))
    void turn(runtime, project, { history: first.committed }).catch(() => undefined)
    await vi.waitFor(() => expect(prompts()).toHaveLength(2))
    await new Promise((resolve) => setTimeout(resolve, 50))

    const next = restart()
    next.commitConversation!('t1', 'cut off')
    fake.onPrompt = (session) => fake.reply(session.id, 'carrying on')
    await turn(next, project, { history: 'cut off' })
    expect(fake.sessions.size).toBe(1)
    expect(String(prompts()[2]!.body?.text)).not.toMatch(/Previous conversation/)
  })

  it('a turn stopped before OpenCode took its prompt hands the history to a new session', async () => {
    const { fake, runtime, project } = await setup()
    const first = await turn(runtime, project)
    const stop = new AbortController()
    fake.promptAnswer = () => {
      stop.abort()
      return new Promise(() => {})
    }
    const stopped = await turn(runtime, project, { history: first.committed, signal: stop.signal })
    fake.promptAnswer = () => ({ status: 200, value: { data: { id: 'msg_3', type: 'user' } } })
    await turn(runtime, project, { history: stopped.committed })
    expect(fake.sessions.size).toBe(2)
    expect(String(fake.calls.filter((call) => call.path.endsWith('/prompt')).at(-1)!.body?.text)).toMatch(/Previous conversation/)
  })

  it('Stop interrupts the run on the server and ends the turn', async () => {
    const { fake, runtime, project } = await setup()
    const stop = new AbortController()
    fake.onPrompt = (session) => {
      fake.emit('session.execution.started', { sessionID: session.id })
      fake.emit('session.text.delta', { sessionID: session.id, assistantMessageID: 'm', ordinal: 0, delta: 'work' })
      setTimeout(() => stop.abort(), 20)
    }
    const { result } = await turn(runtime, project, { mode: 'full', signal: stop.signal })
    expect(result.aborted).toBe(true)
    expect(fake.calls.some((call) => call.path.endsWith('/interrupt'))).toBe(true)
  })

  it('a usage limit reads as one', async () => {
    const { fake, runtime, project } = await setup()
    fake.onPrompt = (session) => fake.emit('session.execution.failed', { sessionID: session.id, error: { type: 'provider.rate-limit', message: 'Too many requests', status: 429 } })
    await expect(turn(runtime, project, { mode: 'full' })).rejects.toMatchObject({ code: 'rate_limited' })
  })
})

/**
 * A read-only subagent on OpenCode (`opencode/readOnlyChild.ts`). What decides: the thread's permission mode (every one,
 * Full access the widest), the tool a call is for (OpenCode's read-only ones, its file tools and shell, a Mousse tool
 * that reads, one that writes, the MCP relay's), and what could undo the session's rules before its prompt (OpenCode
 * not keeping them, a plugin of the user's, a saved "always" grant that could match this thread's Mousse tools, one that
 * could not).
 */
describe('a read-only subagent on OpenCode', () => {
  const threadId = 'thread:review'
  const mousse = `${mcpNamespace(mousseServerName(threadId))}_`
  const mcp: McpAttachment = { url: 'http://127.0.0.1:9/mcp', token: 'tok' }

  /** The effect OpenCode gives `action` under `rules`: the last rule whose action matches (`*` any text), else ask. */
  const effectOf = (rules: Array<{ action: string; effect: string }>, action: string) =>
    rules.findLast((rule) => new RegExp(`^${rule.action.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`).test(action))?.effect ?? 'ask'

  it.each(['ask', 'full'] as const)('in %s, its session denies every tool but the read-only ones and asks about this thread’s Mousse tools', async (mode) => {
    const { fake, runtime, project } = await setup()
    await turn(runtime, project, { mode, readOnly: true, threadId, mcp, prompter: prompter('once').value })
    const [session] = fake.sessions.values()
    const rules = session!.permissions as Array<{ action: string; effect: string }>
    for (const action of ['read', 'glob', 'grep', 'webfetch', 'websearch', 'external_directory']) expect(effectOf(rules, action)).toBe('allow')
    // OpenCode's file tools (worktree removal asks as edit), shell, subagents, Code Mode, skills, todos, questions.
    for (const action of ['edit', 'write', 'patch', 'shell', 'bash', 'subagent', 'execute', 'skill', 'todowrite', 'question', 'opencode_worktree_create', 'my_server_write_file'])
      expect(effectOf(rules, action)).toBe('deny')
    expect(effectOf(rules, `${mousse}thread_read`)).toBe('ask')
    expect(effectOf(rules, `${mousse}relay_github_create_issue`)).toBe('deny')
    expect(effectOf(rules, 'mousse_0123456789ab_thread_read')).toBe('deny')
    // A plugin of the user's could act on its calls: checked in Full access too.
    expect(fake.calls.some((call) => call.path === '/api/plugin')).toBe(true)
  })

  it('in Full access, each ask is answered by the read-only rule and nobody is asked: a read and a Mousse tool that reads run; a write and a Mousse tool that writes are refused', async () => {
    const { fake, runtime, project } = await setup()
    const asks = [
      { tool: 'write', action: 'edit', input: { path: 'marker.txt' }, expected: 'reject' },
      { tool: 'read', action: 'read', input: { path: 'notes.txt' }, expected: 'once' },
      { tool: `${mousse}thread_read`, action: `${mousse}thread_read`, input: {}, expected: 'once' },
      { tool: `${mousse}thread_send`, action: `${mousse}thread_send`, input: { threadId: 'thread:other', message: 'hi' }, expected: 'reject' },
      { tool: 'write', action: `${mousse}thread_read`, input: {}, expected: 'reject' }
    ]
    const replies = new Map<string, string>()
    fake.onPrompt = (session) => {
      fake.emit('session.execution.started', { sessionID: session.id })
      asks.forEach((ask, index) => {
        fake.emit('session.tool.input.started', { sessionID: session.id, assistantMessageID: 'm', id: `call_${index}`, name: ask.tool })
        fake.emit('session.tool.called', { sessionID: session.id, assistantMessageID: 'm', id: `call_${index}`, input: ask.input, executed: false })
        fake.emit('permission.asked', { id: `per_${index}`, sessionID: session.id, action: ask.action, resources: ['*'], source: { type: 'tool', messageID: 'm', id: `call_${index}` } })
      })
    }
    fake.onReply = (session, requestId, body) => {
      replies.set(requestId, String(body.decision))
      if (replies.size === asks.length) fake.reply(session.id, 'done')
    }
    const person = prompter('once')
    const { result } = await turn(runtime, project, { mode: 'full', readOnly: true, threadId, mcp, prompter: person.value })
    expect(result.text).toBe('done')
    expect(Object.fromEntries(replies)).toEqual(Object.fromEntries(asks.map((ask, index) => [`per_${index}`, ask.expected])))
    expect(person.asked).toEqual([])
  })

  it.each([
    ['dropped', () => undefined],
    ['changed', (rules: unknown) => [...(rules as unknown[]), { action: 'edit', resource: '*', effect: 'allow' }]]
  ])('an OpenCode that %s the rules Mousse set refuses the turn before its prompt, and the new session goes', async (_, report) => {
    const { fake, runtime, project } = await setup()
    fake.reportedPermissions = report
    await expect(turn(runtime, project, { mode: 'full', readOnly: true, threadId, mcp })).rejects.toMatchObject({ code: 'permission_mode_unenforceable', message: expect.stringMatching(/did not keep the read-only rules/) })
    expect(fake.calls.some((call) => call.path.endsWith('/prompt'))).toBe(false)
    expect([...fake.sessions.values()].every((session) => session.deleted)).toBe(true)
  })

  it('a resumed session whose rules OpenCode does not keep is refused too', async () => {
    const { fake, runtime, project } = await setup()
    const first = await turn(runtime, project, { mode: 'full', readOnly: true, threadId, mcp })
    fake.reportedPermissions = () => [{ action: '*', resource: '*', effect: 'allow' }]
    await expect(turn(runtime, project, { mode: 'full', readOnly: true, threadId, mcp, history: first.committed })).rejects.toMatchObject({ code: 'permission_mode_unenforceable' })
    expect(fake.sessions.size).toBe(1)
    expect(fake.calls.filter((call) => call.path.endsWith('/prompt')).length).toBe(1)
  })

  it('a plugin of the user’s refuses it in Full access, before any session', async () => {
    const { fake, runtime, project } = await setup()
    fake.plugins = [...fake.plugins, { id: 'my-plugin', source: { type: 'package', target: 'my-plugin' } }]
    await expect(turn(runtime, project, { mode: 'full', readOnly: true, threadId, mcp })).rejects.toMatchObject({ code: 'permission_mode_unenforceable', message: expect.stringMatching(/loads plugins \(my-plugin\).*read-only/) })
    expect(fake.calls.filter((call) => call.method === 'POST')).toEqual([])
  })

  it('a saved "always" grant that could match this thread’s Mousse tools refuses it; one for edits or another thread’s server does not', async () => {
    const { fake, runtime, project } = await setup()
    fake.saved = [{ id: 'psv_1', projectID: 'prj_fake', action: 'edit', resource: '*' }, { id: 'psv_2', projectID: 'prj_fake', action: 'mousse_0123456789ab_thread_send', resource: '*' }]
    const { result } = await turn(runtime, project, { mode: 'full', readOnly: true, threadId, mcp })
    expect(result.text).toBe('ok')
    fake.saved = [...fake.saved, { id: 'psv_3', projectID: 'prj_fake', action: `${mousse}thread_send`, resource: '*' }]
    await expect(turn(runtime, project, { mode: 'full', readOnly: true, threadId: 'thread:review', mcp })).rejects.toMatchObject({ code: 'permission_mode_unenforceable', message: expect.stringMatching(/saved "always" permissions.*read-only/) })
  })

  it.each([
    ['edit', false],
    ['mousse_0123456789ab_*', false],
    ['*', true],
    ['mousse_*', true],
    ['MOUSSE_*', true],
    ['?ousse_*', true],
    [`${mousse}thread_send`, true],
    [mousse.slice(0, -1), false],
    ['', false]
  ])('a saved grant for "%s" could match this thread’s Mousse tools: %s', (action, reaches) => {
    expect(savedGrantReachesMousseTools(action, mousseServerName(threadId))).toBe(reaches)
  })
})

describe('the server', () => {
  it('a turn stopped before the server is ready does not leave it running: it closes once idle', async () => {
    const fake = await fakeOpencodeServer()
    let ready: () => void = () => {}
    let closed = false
    const server = new OpencodeServer({
      label: 'OpenCode',
      env: () => instanceEnv({ instanceId: 'opencode:opencode', driver: 'opencode', configRevision: 0, searchPath: [], base: { PATH: '' } }),
      launch: () => ({ command: 'opencode', args: [], env: {}, cwd: '.' }),
      // Ready only when the test says so.
      start: async (launch, signal) => {
        await new Promise<void>((resolve) => { ready = resolve })
        const started = await fake.start(launch, signal)
        return { ...started, close: () => { closed = true; started.close() } }
      },
      idleMs: 50,
      onEvent: () => {}
    })
    cleanups.push(async () => { server.stop(); await fake.close() })
    const release = server.hold()
    const stop = new AbortController()
    const waiting = server.client(stop.signal)
    stop.abort(new Error('stopped'))
    await expect(waiting).rejects.toThrow('stopped')
    release()
    ready()
    await vi.waitFor(() => expect(server.running()).toBe(true))
    await vi.waitFor(() => expect(closed).toBe(true), { timeout: 2_000 })
    expect(server.running()).toBe(false)
  })
})
