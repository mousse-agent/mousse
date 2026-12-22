/**
 * Bots on OpenCode, and on any provider whose driver says it holds a bot: the gateway admits a bot's policy on the
 * OpenCode entry and keeps a pick on it as picked; a bot's turn on OpenCode's server API (against the hand-authored
 * server, `fakeOpencodeServer.ts`) offers only the tools the bot's authority can check, answers every ask with that
 * authority and never a person, and resumes the thread's session on the next turn. What the real OpenCode does with a
 * bot's session is checked in `tests/live/opencodeServer.test.ts`.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createBotAuthority } from '../../src/mms/bots/authority/botAuthority'
import { NO_FILE_SCOPE } from '../../src/mms/bots/files/BotFileAccess'
import { createBotModelResolver } from '../../src/mms/bots/model/BotModelResolver'
import { RunCounters } from '../../src/mms/harness/budget'
import type { DriverRuntime, HarnessDriver } from '../../src/mms/harness/driver'
import { opencodeDriver } from '../../src/mms/harness/drivers/opencode'
import { instanceEnv } from '../../src/mms/harness/env'
import { ProviderInstanceService } from '../../src/mms/harness/instanceMap'
import { answerOpencodeBotAsk, botSessionRules, OPENCODE_BOT_CONFIG, OPENCODE_BOT_WITHHELD, opencodeBotEnv } from '../../src/mms/harness/opencode/botApprovals'
import { mousseServerName } from '../../src/mms/harness/opencode/rules'
import { adapterDriver, testHarness } from '../../src/mms/run/testkit/harness'
import { UserQuestionService } from '../../src/mms/orchestrator/UserQuestionService'
import type { BotAuthority, NormalisedCall } from '../../src/shared/bots/personal/authority'
import { NEUTRAL_TOOLS, type NeutralTool } from '../../src/shared/harness/tools'
import type { RunPolicy } from '../../src/shared/harness/types'
import { fakeOpencodeServer, type FakeOpencode } from './fakeOpencodeServer'
import { noDelivery } from '../../src/mms/orchestrator/DeliveryController'
import { fakeDelivery } from '../support/deliveryControl'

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

const botPolicy: RunPolicy = { origin: 'bot', tools: { allow: ['read'] }, approvals: 'grants', approve: 'host', permissionMode: 'ask', authority: { kind: 'bot', digest: 'd' } }

/** The real bot authority, granted `tools` in `folder` only, recording each call it checks. */
function botFor(folder: string, tools: NeutralTool[] = ['read', 'list', 'search', 'edit', 'write']): { bot: BotAuthority; checked: NormalisedCall[] } {
  const checked: NormalisedCall[] = []
  const base = createBotAuthority({
    files: NO_FILE_SCOPE,
    activationId: 'activation',
    role: 'activation',
    permissions: { tools, appTools: [], mcp: [], skills: [], workspace: { roots: [folder], access: 'write', scratch: tempDir('mousse-opencode-bot-scratch-') } },
    waiting: () => false,
    counters: new RunCounters(),
    time: { deadline: () => Number.MAX_SAFE_INTEGER, signal: new AbortController().signal },
    spend: null
  })
  return { bot: { ...base, check: (call) => { checked.push(call); return base.check(call) } }, checked }
}

/** An `opencode` that prints its version, for the gateway's probe. */
function fakeBinary(): string {
  const bin = join(tempDir('mousse-opencode-bin-'), process.platform === 'win32' ? 'opencode.cmd' : 'opencode')
  writeFileSync(bin, process.platform === 'win32' ? '@echo 2.5.1\r\n' : '#!/bin/sh\necho 2.5.1\n', { mode: 0o755 })
  return bin
}

describe('the bot authority answers OpenCode’s asks', () => {
  const folder = () => {
    const dir = tempDir('mousse-opencode-bot-files-')
    writeFileSync(join(dir, 'notes.txt'), 'hello')
    return dir
  }

  it('a granted read or search in the bot’s folder runs once; a path outside it is refused with the reason', () => {
    const cwd = folder()
    const { bot } = botFor(cwd)
    expect(answerOpencodeBotAsk(bot, { action: 'read', resources: ['notes.txt'], tool: { name: 'read', input: { path: join(cwd, 'notes.txt') } }, cwd })).toEqual({ decision: 'once' })
    expect(answerOpencodeBotAsk(bot, { action: 'glob', resources: ['*.txt'], metadata: { path: cwd }, tool: { name: 'glob', input: { pattern: '*.txt' } }, cwd })).toEqual({ decision: 'once' })
    const outside = answerOpencodeBotAsk(bot, { action: 'external_directory', resources: ['/etc/*'], tool: { name: 'read', input: { path: '/etc/hostname' } }, cwd })
    expect(outside).toMatchObject({ decision: 'reject', reason: expect.stringContaining('/etc') })
    // OpenCode's resource alone, relative to the session's folder, is checked too.
    expect(answerOpencodeBotAsk(bot, { action: 'edit', resources: ['../elsewhere.txt'], tool: { name: 'write', input: {} }, cwd })).toMatchObject({ decision: 'reject' })
  })

  it('a tool the grant does not hold is refused, and so is any tool Mousse cannot match', () => {
    const cwd = folder()
    const { bot } = botFor(cwd, ['read'])
    expect(answerOpencodeBotAsk(bot, { action: 'edit', resources: ['notes.txt'], tool: { name: 'edit', input: { path: join(cwd, 'notes.txt') } }, cwd })).toMatchObject({ decision: 'reject' })
    expect(answerOpencodeBotAsk(bot, { action: 'webfetch', resources: ['https://example.com'], tool: { name: 'webfetch', input: { url: 'https://example.com' } }, cwd })).toMatchObject({ decision: 'reject' })
    // OpenCode's worktree tool asks as `edit` on the session's folder: only the file tools themselves are allowed.
    const full = botFor(cwd).bot
    expect(answerOpencodeBotAsk(full, { action: 'edit', resources: ['.'], tool: { name: 'opencode_worktree_remove', input: {} }, cwd })).toMatchObject({ decision: 'reject', reason: expect.stringMatching(/could not match/) })
    // A file tool asking under another tool's action, or an ask with no tool call, is refused.
    expect(answerOpencodeBotAsk(full, { action: 'webfetch', resources: ['x'], tool: { name: 'read', input: { path: join(cwd, 'notes.txt') } }, cwd })).toMatchObject({ decision: 'reject' })
    expect(answerOpencodeBotAsk(full, { action: 'read', resources: ['notes.txt'], cwd })).toMatchObject({ decision: 'reject' })
  })

  it('a path OpenCode expands itself is refused as written, and a search outside the folder is checked by that folder too', () => {
    const cwd = folder()
    const { bot } = botFor(cwd)
    // OpenCode reads `~/private` from the owner's home; resolved against the folder it would look like the bot's own.
    expect(answerOpencodeBotAsk(bot, { action: 'grep', resources: ['secret'], tool: { name: 'grep', input: { pattern: 'secret', path: '~/private' } }, cwd })).toMatchObject({ decision: 'reject', reason: expect.stringContaining('~/private') })
    expect(answerOpencodeBotAsk(bot, { action: 'read', resources: ['$HOME/.ssh/id'], tool: { name: 'read', input: { path: '$HOME/.ssh/id' } }, cwd })).toMatchObject({ decision: 'reject' })
    expect(answerOpencodeBotAsk(bot, { action: 'external_directory', resources: ['/etc/*'], tool: { name: 'grep', input: { pattern: 'root' } }, cwd })).toMatchObject({ decision: 'reject', reason: expect.stringContaining('/etc') })
    // An ordinary relative path still resolves against the session's folder.
    expect(answerOpencodeBotAsk(bot, { action: 'grep', resources: ['hello'], tool: { name: 'grep', input: { pattern: 'hello', path: '.' } }, cwd })).toEqual({ decision: 'once' })
  })

  it('a new file is a write on its folder too, so a bot that may only create files can; replacing one stays an edit', () => {
    const parent = folder()
    const cwd = join(parent, 'session')
    mkdirSync(cwd)
    const { bot } = botFor(parent, ['write'])
    const created = join(parent, 'new.txt')
    expect(answerOpencodeBotAsk(bot, { action: 'external_directory', resources: [`${parent}/*`], tool: { name: 'write', input: { path: created, content: 'x' } }, cwd })).toEqual({ decision: 'once' })
    expect(answerOpencodeBotAsk(bot, { action: 'edit', resources: ['../new.txt'], tool: { name: 'write', input: { path: created, content: 'x' } }, cwd })).toEqual({ decision: 'once' })
    expect(answerOpencodeBotAsk(bot, { action: 'external_directory', resources: [`${parent}/*`], tool: { name: 'write', input: { path: join(parent, 'notes.txt'), content: 'x' } }, cwd })).toMatchObject({ decision: 'reject' })
  })

  it('the bots’ server reads no project config and runs no formatter, language server or snapshot, over the owner’s own config', () => {
    const env = opencodeBotEnv({ PATH: '/bin', OPENCODE_CONFIG_CONTENT: JSON.stringify({ providers: { stub: {} }, formatter: { mine: { command: ['x'] } } }) })
    expect(env).toMatchObject({ PATH: '/bin', OPENCODE_DISABLE_PROJECT_CONFIG: '1' })
    expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT!)).toEqual({ providers: { stub: {} }, ...OPENCODE_BOT_CONFIG })
    expect(JSON.parse(opencodeBotEnv({}).OPENCODE_CONFIG_CONTENT!)).toEqual({ formatter: false, lsp: false, snapshot: false })
    // Config content Mousse can't add to: no bot runs there, with the reason.
    expect(() => opencodeBotEnv({ OPENCODE_CONFIG_CONTENT: '[1]' })).toThrow(/OPENCODE_CONFIG_CONTENT/)
  })

  it('a bot’s session denies everything but the tools Mousse checks: no shell, no subagents, no questions', () => {
    const rules = botSessionRules('mousse_abc', true)
    expect(rules[0]).toEqual({ action: '*', resource: '*', effect: 'deny' })
    const effect = (action: string) => [...rules].reverse().find((rule) => rule.action === action || (rule.action.endsWith('*') && action.startsWith(rule.action.slice(0, -1))))?.effect
    for (const action of ['read', 'edit', 'glob', 'grep', 'list', 'webfetch', 'websearch', 'external_directory']) expect(effect(action), action).toBe('ask')
    for (const action of ['shell', 'bash', 'subagent', 'execute', 'question', 'skill', 'browser_click', 'mousse_other_tool']) expect(effect(action), action).toBe('deny')
    expect(effect('mousse_abc_thread_list')).toBe('allow')
    expect(effect('mousse_abc_relay_tool')).toBe('allow')
  })
})

describe('a bot’s turn on OpenCode', () => {
  async function setup() {
    const fake = await fakeOpencodeServer()
    const root = tempDir('mousse-opencode-bot-')
    const stateDir = join(root, 'state')
    const files = join(root, 'files')
    mkdirSync(stateDir, { recursive: true })
    mkdirSync(files, { recursive: true })
    writeFileSync(join(files, 'notes.txt'), 'hello')
    const driver = opencodeDriver({ startServer: (launch, signal) => fake.start(launch, signal), interruptWaitMs: 2_000 })
    const runtime = driver.create({
      instanceId: 'opencode:opencode',
      builtIn: false,
      config: driver.decodeConfig({ binaryPath: fakeBinary() }),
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
    cleanups.push(async () => { await runtime.stop(); await fake.close() })
    /** What the driver saved, as text. */
    const stateText = () => readdirSync(stateDir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile() && entry.name.endsWith('.json')).map((entry) => readFileSync(join(entry.parentPath, entry.name), 'utf8')).join('\n')
    return { fake, runtime, files, stateText }
  }

  /** One turn through the adapter as the gateway runs a bot's: the bot's authority on the host, and a person who must never be asked. */
  async function botTurn(runtime: DriverRuntime, cwd: string, bot: BotAuthority, prompt: string, history = '') {
    const asked: string[] = []
    const tools: Array<{ phase: string; activity?: { output?: string } }> = []
    const result = await runtime.adapter.startTurn(
      {
        runId: 'r', attemptId: 'a', threadId: 'thread:bot:b1', instanceId: 'opencode:opencode', llmProvider: '',
        model: 'anthropic/claude-haiku-5-5', modelPinned: true, mode: 'agent', permissionMode: 'ask',
        prompt, messages: [], cwd, nativeHistory: history, signal: new AbortController().signal
      } as never,
      { text: () => {}, thinking: () => {}, tool: (event: { phase: string; activity?: { output?: string } }) => tools.push(event), progress: () => {}, providerRef: () => {}, usage: () => {}, providerMetrics: () => {}, status: () => {}, toolAwaiting: () => {} } as never,
      { delivery: noDelivery(), heartbeat: () => {} } as never,
      {
        tools: {},
        bot,
        bridge: { mcp: null, turnToken: 't', sessionInstructions: 'You are Penny.', turnPreamble: '', userMcp: 'native', permission: { choose: async (request: { title: string }) => { asked.push(request.title); return 'once' } } },
        context: { headEntryIdAfterTurn: (text: string) => `${history}|${text}` }
      } as never
    )
    return { result, asked, tools }
  }

  /** A run that calls `name` with `input`, asking as `action` about `resources`, then replies `reply` once answered. */
  function callsTool(fake: FakeOpencode, step: { name: string; input: Record<string, unknown>; action: string; resources: string[] }, reply: string) {
    const replies: Array<Record<string, unknown>> = []
    fake.onPrompt = (session) => {
      fake.emit('session.execution.started', { sessionID: session.id })
      fake.emit('session.tool.input.started', { sessionID: session.id, assistantMessageID: 'm', id: 'call_1', name: step.name })
      fake.emit('session.tool.called', { sessionID: session.id, assistantMessageID: 'm', id: 'call_1', input: step.input, executed: false })
      fake.emit('permission.asked', { id: 'per_1', sessionID: session.id, action: step.action, resources: step.resources, source: { type: 'tool', messageID: 'm', id: 'call_1' } })
    }
    fake.onReply = (session, _requestId, body) => {
      replies.push(body)
      if (body.decision === 'once') fake.emit('session.tool.success', { sessionID: session.id, assistantMessageID: 'm', id: 'call_1', content: [{ type: 'text', text: 'hello' }], executed: true })
      else fake.emit('session.tool.failed', { sessionID: session.id, assistantMessageID: 'm', id: 'call_1', error: { type: 'permission.rejected', message: String(body.message) }, executed: false })
      fake.reply(session.id, reply)
    }
    return replies
  }

  it('attaches the thread’s Mousse server and allows only its tools', async () => {
    const { fake, runtime, files } = await setup()
    const { bot } = botFor(files)
    fake.onPrompt = (session) => fake.reply(session.id, 'ok')
    const asked: string[] = []
    await runtime.adapter.startTurn(
      { runId: 'r', attemptId: 'a', threadId: 'thread:bot:b2', instanceId: 'opencode:opencode', llmProvider: '', model: 'anthropic/claude-haiku-5-5', modelPinned: true, mode: 'agent', permissionMode: 'ask', prompt: 'hi', messages: [], cwd: files, nativeHistory: '', signal: new AbortController().signal } as never,
      { text: () => {}, thinking: () => {}, tool: () => {}, progress: () => {}, providerRef: () => {}, usage: () => {}, providerMetrics: () => {}, status: () => {}, toolAwaiting: () => {} } as never,
      { delivery: noDelivery(), heartbeat: () => {} } as never,
      { tools: {}, bot, bridge: { mcp: { url: 'http://127.0.0.1:1/mcp', token: 'tok' }, turnToken: 't', sessionInstructions: '', turnPreamble: '', userMcp: 'native', permission: { choose: async (request: { title: string }) => { asked.push(request.title); return 'once' } } }, context: { headEntryIdAfterTurn: (text: string) => text } } as never
    )
    const [session] = [...fake.sessions.values()]
    expect(session!.permissions).toEqual(botSessionRules(mousseServerName('thread:bot:b2')))
    expect(asked).toEqual([])
  })
  /**
   * A turn whose run starts a tool (`runs` false: it only writes the call) and waits there, with the turn's delivery port: `steerPrompts` are the steers Mousse
   * posted (each with its inbox id), `session` the turn's session once it runs.
   */
  async function steeredTurn({ stop = new AbortController(), runs = true, before }: { stop?: AbortController; runs?: boolean; before?: string } = {}) {
    const { fake, runtime, files, stateText } = await setup()
    const { bot } = botFor(files)
    const delivery = fakeDelivery()
    // A message queued before the turn began is offered as soon as the turn takes any.
    if (before) {
      const register = delivery.port.register
      delivery.port.register = (handler) => {
        const off = register(handler)
        delivery.offer(before, 'mid_turn')
        return off
      }
    }
    let session: { id: string } | undefined
    fake.onPrompt = (prompted, body) => {
      // A steer's prompt: OpenCode keeps it in the session's inbox until its loop reads it.
      if (body.delivery === 'steer') return fake.emit('session.inbox.enqueued', { sessionID: prompted.id, inboxID: body.id })
      session = prompted
      fake.emit('session.execution.started', { sessionID: prompted.id })
      fake.emit('session.tool.input.started', { sessionID: prompted.id, assistantMessageID: 'm', id: 'call_1', name: 'read' })
      if (runs) fake.emit('session.tool.called', { sessionID: prompted.id, assistantMessageID: 'm', id: 'call_1', input: { filePath: 'notes.md' } })
    }
    const turn = runtime.adapter.startTurn(
      { runId: 'r', attemptId: 'a', threadId: 'thread:bot:b3', instanceId: 'opencode:opencode', llmProvider: '', model: 'anthropic/claude-haiku-5-5', modelPinned: true, mode: 'agent', permissionMode: 'ask', prompt: 'read the notes', messages: [], cwd: files, nativeHistory: '', signal: stop.signal } as never,
      { text: () => {}, thinking: () => {}, tool: () => {}, progress: () => {}, providerRef: () => {}, usage: () => {}, providerMetrics: () => {}, status: () => {}, toolAwaiting: () => {}, compaction: () => {} } as never,
      { delivery: delivery.port, heartbeat: () => {} } as never,
      { tools: {}, bot, bridge: { mcp: null, turnToken: 't', sessionInstructions: '', turnPreamble: '', userMcp: 'native', permission: { choose: async () => 'once' } }, context: { headEntryIdAfterTurn: (text: string) => text } } as never
    )
    turn.catch(() => undefined)
    await vi.waitFor(() => expect(session).toBeDefined())
    await vi.waitFor(() => expect(delivery.registered()).toBe(true))
    const steerPrompts = () => fake.calls.filter((call) => call.path.endsWith('/prompt') && call.body?.delivery === 'steer').map((call) => call.body!)
    return { fake, delivery, turn, stop, session: () => session!, steerPrompts, stateText }
  }

  it('a queued message goes into the running run with `delivery: steer` under its own inbox id, and is read only when OpenCode delivers that id', async () => {
    const { fake, delivery, turn, session, steerPrompts } = await steeredTurn()
    // Offered while a tool runs: it goes in at once, and OpenCode waits for the tool itself.
    const token = delivery.offer('use pnpm', 'mid_turn')
    await vi.waitFor(() => expect(delivery.reports).toEqual([['providerOwned', token]]))
    const [steer] = steerPrompts()
    expect(steer).toMatchObject({ text: 'use pnpm', delivery: 'steer', id: expect.stringMatching(/^msg_/) })
    // Another item's delivery is not this one's.
    fake.emit('session.inbox.delivered', { sessionID: session().id, inboxID: 'msg_other' })
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(delivery.reports).toEqual([['providerOwned', token]])
    fake.emit('session.inbox.delivered', { sessionID: session().id, inboxID: steer!.id })
    await vi.waitFor(() => expect(delivery.reports).toEqual([['providerOwned', token], ['consumed', token]]))
    fake.emit('session.tool.success', { sessionID: session().id, assistantMessageID: 'm', id: 'call_1', content: [{ type: 'text', text: 'hello' }], executed: true })
    fake.reply(session().id, 'Using pnpm.')
    await expect(turn).resolves.toMatchObject({ text: expect.stringContaining('Using pnpm.') })
    expect(fake.calls.filter((call) => call.path.endsWith('/interrupt'))).toEqual([])
  })

  it('a steer while OpenCode only writes its calls interrupts the run at once, and is the next prompt: none of them starts first', async () => {
    const { fake, delivery, turn, steerPrompts } = await steeredTurn({ runs: false })
    // The run may end by itself just as the steer comes; either way the steer is the next prompt, never lost in the inbox.
    fake.onPrompt = (prompted) => fake.reply(prompted.id, 'Using pnpm.')
    const token = delivery.offer('use pnpm', 'mid_turn')
    await expect(turn).resolves.toMatchObject({ text: expect.stringContaining('Using pnpm.') })
    expect(steerPrompts()).toEqual([])
    expect(fake.calls.filter((call) => call.path.endsWith('/interrupt')).map((call) => call.search)).toEqual([''])
    expect(fake.calls.filter((call) => call.path.endsWith('/prompt')).map((call) => call.body?.text)).toEqual(['read the notes', 'use pnpm'].map((text) => expect.stringContaining(text)))
    expect(delivery.reports).toEqual([['providerOwned', token], ['consumed', token]])
  })

  it('an interrupt OpenCode refuses is tried again at its next step only, and the steer still goes in at the run\'s end', async () => {
    const { fake, delivery, turn, session } = await steeredTurn({ runs: false })
    fake.refuseInterrupt = true
    const interrupts = () => fake.calls.filter((call) => call.path.endsWith('/interrupt')).length
    const token = delivery.offer('use pnpm', 'mid_turn')
    await vi.waitFor(() => expect(delivery.reports).toEqual([['providerOwned', token], ['providerOwned', token]]))
    fake.emit('session.text.delta', { sessionID: session().id, assistantMessageID: 'm', ordinal: 1, delta: 'Still on it.' })
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(interrupts()).toBe(1)
    fake.emit('session.step.started', { sessionID: session().id })
    await vi.waitFor(() => expect(interrupts()).toBe(2))
    fake.onPrompt = (prompted) => fake.reply(prompted.id, 'Using pnpm.')
    fake.reply(session().id, 'Read them.')
    await expect(turn).resolves.toMatchObject({ text: expect.stringContaining('Using pnpm.') })
    expect(delivery.reports.at(-1)).toEqual(['consumed', token])
  })

  it('a second steer before OpenCode works on the first interrupts only once it does', async () => {
    const { fake, delivery, turn, session } = await steeredTurn({ runs: false })
    const interrupts = () => fake.calls.filter((call) => call.path.endsWith('/interrupt')).length
    const prompts = () => fake.calls.filter((call) => call.path.endsWith('/prompt')).length
    fake.onPrompt = () => {}
    delivery.offer('use pnpm', 'mid_turn')
    await vi.waitFor(() => expect(prompts()).toBe(2))
    const second = delivery.offer('and skip the docs', 'mid_turn')
    await new Promise((resolve) => setTimeout(resolve, 30))
    // Nothing runs for the prompt yet: an interrupt now would stop nothing.
    expect(interrupts()).toBe(1)
    fake.onPrompt = (prompted) => fake.reply(prompted.id, 'Skipping them.')
    fake.emit('session.execution.started', { sessionID: session().id })
    fake.emit('session.step.started', { sessionID: session().id })
    await expect(turn).resolves.toMatchObject({ text: expect.stringContaining('Skipping them.') })
    expect(interrupts()).toBe(2)
    expect(delivery.reports.at(-1)).toEqual(['consumed', second])
  })

  it('a run that ends as the interrupt is on its way: the next prompt waits for its answer, so it is not the one stopped', async () => {
    const { fake, delivery, turn, session } = await steeredTurn({ runs: false })
    const prompts = () => fake.calls.filter((call) => call.path.endsWith('/prompt')).length
    let answer!: () => void
    fake.interruptGate = new Promise<void>((resolve) => { answer = resolve })
    fake.onInterrupt = () => {}
    delivery.offer('use pnpm', 'mid_turn')
    await vi.waitFor(() => expect(fake.calls.some((call) => call.path.endsWith('/interrupt'))).toBe(true))
    fake.reply(session().id, 'Read them.')
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(prompts()).toBe(1)
    fake.onPrompt = (prompted) => fake.reply(prompted.id, 'Using pnpm.')
    answer()
    await expect(turn).resolves.toMatchObject({ text: expect.stringContaining('Using pnpm.') })
  })

  it('Send now that OpenCode answers "not interrupted" leaves the run going, and the next step cuts it', async () => {
    const { fake, delivery, turn, session } = await steeredTurn({ runs: false })
    const interrupts = () => fake.calls.filter((call) => call.path.endsWith('/interrupt')).length
    const prompts = () => fake.calls.filter((call) => call.path.endsWith('/prompt')).length
    fake.refuseInterrupt = 'not_active'
    const token = delivery.offer('use pnpm', 'mid_turn')
    await vi.waitFor(() => expect(delivery.reports).toHaveLength(2))
    delivery.interruptOwned([token])
    await vi.waitFor(() => expect(interrupts()).toBe(2))
    // Past the wait for an interrupt (2 s here) the run still counts as running.
    await new Promise((resolve) => setTimeout(resolve, 2_200))
    expect(prompts()).toBe(1)
    fake.refuseInterrupt = false
    fake.onPrompt = (prompted) => fake.reply(prompted.id, 'Using pnpm.')
    fake.emit('session.step.started', { sessionID: session().id })
    await expect(turn).resolves.toMatchObject({ text: expect.stringContaining('Using pnpm.') })
    expect(interrupts()).toBe(3)
    expect(delivery.reports.at(-1)).toEqual(['consumed', token])
  })

  it.each([['a cut', false], ['Send now', true]] as const)('the run ends while %s waits for an answer that never comes: Stop ends the turn at once', async (_name, sendNow) => {
    const { fake, delivery, turn, session, stop } = await steeredTurn({ runs: sendNow })
    const prompts = () => fake.calls.filter((call) => call.path.endsWith('/prompt') && call.body?.delivery !== 'steer').length
    let release!: () => void
    fake.interruptGate = new Promise<void>((resolve) => { release = resolve })
    fake.onInterrupt = () => {}
    delivery.offer('use pnpm', sendNow ? 'interrupt' : 'mid_turn')
    await vi.waitFor(() => expect(fake.calls.some((call) => call.path.endsWith('/interrupt'))).toBe(true))
    fake.reply(session().id, 'Read them.')
    await new Promise((resolve) => setTimeout(resolve, 30))
    // The next prompt would be the one stopped.
    expect(prompts()).toBe(1)
    const stopped = Date.now()
    stop.abort()
    await turn.catch(() => undefined)
    expect(Date.now() - stopped).toBeLessThan(1_000)
    expect(prompts()).toBe(1)
    expect(delivery.reports.at(-1)![0]).toBe('held')
    release()
  })

  it('a run that ends interrupted after OpenCode failed the interrupt request is still cut for the steer', async () => {
    const { fake, delivery, turn, session } = await steeredTurn({ runs: false })
    fake.refuseInterrupt = true
    const token = delivery.offer('use pnpm', 'mid_turn')
    await vi.waitFor(() => expect(delivery.reports).toHaveLength(2))
    fake.onPrompt = (prompted) => fake.reply(prompted.id, 'Using pnpm.')
    fake.emit('session.execution.interrupted', { sessionID: session().id })
    await expect(turn).resolves.toMatchObject({ text: expect.stringContaining('Using pnpm.') })
    expect(delivery.reports.at(-1)).toEqual(['consumed', token])
  })

  it('an interrupt that never got an answer may still come: the run ends the turn, and the steer is queued again, not sent into it', async () => {
    const { fake, delivery, turn, session, stateText } = await steeredTurn({ runs: false })
    let release!: () => void
    fake.interruptGate = new Promise<void>((resolve) => { release = resolve })
    fake.onInterrupt = () => {}
    expect(stateText()).toContain(session().id)
    const token = delivery.offer('use pnpm', 'mid_turn')
    await vi.waitFor(() => expect(fake.calls.some((call) => call.path.endsWith('/interrupt'))).toBe(true))
    fake.reply(session().id, 'Read them.')
    await expect(turn).resolves.toMatchObject({ text: expect.stringContaining('Read them.') })
    expect(fake.calls.filter((call) => call.path.endsWith('/prompt'))).toHaveLength(1)
    expect(delivery.reports.at(-1)).toEqual(['rejected', token])
    // Nor into the session the next turn would resume.
    expect(stateText()).not.toContain(session().id)
    release()
  })

  it('a next prompt OpenCode refuses gives its messages back, to be queued again', async () => {
    const { fake, delivery, turn } = await steeredTurn({ runs: false })
    fake.promptAnswer = () => ({ status: 400, value: { message: 'no' } })
    // The hold offers a message handed back again at once, while the turn still ends.
    const rejected = delivery.port.rejected
    let again: string | undefined
    delivery.port.rejected = (...args) => {
      rejected(...args)
      again ??= (again = '', delivery.offer('use pnpm', 'mid_turn', { person: false }))
    }
    const token = delivery.offer('use pnpm', 'mid_turn')
    await expect(turn).rejects.toThrow()
    expect(delivery.reports).toContainEqual(['rejected', token])
    expect(delivery.reports.at(-1)).toEqual(['rejected', again])
    expect(fake.calls.filter((call) => call.path.endsWith('/prompt') && call.body?.delivery === 'steer')).toEqual([])
  })

  it('a steer queued before the session is open goes in with the first prompt', async () => {
    const { fake, delivery, turn, session } = await steeredTurn({ before: 'use pnpm' })
    fake.emit('session.tool.success', { sessionID: session().id, assistantMessageID: 'm', id: 'call_1', content: [{ type: 'text', text: 'hello' }], executed: true })
    fake.reply(session().id, 'Using pnpm.')
    await turn
    expect(fake.calls.filter((call) => call.path.endsWith('/prompt')).map((call) => call.body?.text)).toEqual([expect.stringMatching(/read the notes\n\nAdditional guidance:\nuse pnpm$/)])
    expect(delivery.reports.map(([event]) => event)).toEqual(['providerOwned', 'consumed'])
  })

  it("a refused steer is never read through another item's inbox events (the turn's own prompt's, arriving late)", async () => {
    const { fake, delivery, session } = await steeredTurn()
    // The steer's prompt is refused; before the refusal arrives, OpenCode reports its own earlier item enqueued and read.
    fake.promptAnswer = (prompted) => {
      fake.emit('session.inbox.enqueued', { sessionID: prompted.id, inboxID: 'msg_original_prompt' })
      fake.emit('session.inbox.delivered', { sessionID: prompted.id, inboxID: 'msg_original_prompt' })
      return new Promise((resolve) => setTimeout(() => resolve({ status: 409, value: { _tag: 'ConflictError', message: 'busy' } }), 30))
    }
    const token = delivery.offer('use pnpm', 'mid_turn')
    await vi.waitFor(() => expect(delivery.reports).toEqual([['rejected', token]]))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(delivery.reports).toEqual([['rejected', token]])
    fake.reply(session().id, 'done')
  })

  it('Send now for a steer OpenCode holds interrupts with `resume=true`, and the turn follows the resumed run until the steer is read', async () => {
    const { fake, delivery, turn, session, steerPrompts } = await steeredTurn()
    const owned = delivery.offer('use pnpm', 'mid_turn')
    await vi.waitFor(() => expect(delivery.reports).toEqual([['providerOwned', owned]]))
    const inboxId = String(steerPrompts()[0]!.id)
    // OpenCode stops the tool, then resumes with the steer in its inbox.
    fake.onInterrupt = (interrupted, resume) => {
      fake.emit('session.execution.interrupted', { sessionID: interrupted.id, reason: 'user' })
      if (!resume) return
      fake.emit('session.execution.started', { sessionID: interrupted.id })
      fake.emit('session.inbox.delivered', { sessionID: interrupted.id, inboxID: inboxId })
      fake.reply(interrupted.id, 'Switched to pnpm.')
    }
    const click = delivery.interruptOwned([owned])
    await expect(turn).resolves.toMatchObject({ text: expect.stringContaining('Switched to pnpm.') })
    const interrupt = fake.calls.find((call) => call.path.endsWith('/interrupt'))
    expect(interrupt?.search).toBe('?resume=true')
    expect(delivery.reports).toEqual(expect.arrayContaining([['consumed', owned], ['consumed', click]]))
    expect(delivery.reports.filter(([event]) => event === 'uncertain')).toEqual([])
    // Nothing was sent again as a prompt of its own.
    expect(fake.calls.filter((call) => call.path.endsWith('/prompt')).map((call) => call.body?.text)).toEqual(['read the notes', 'use pnpm'].map((text) => expect.stringContaining(text)))
    expect(session()).toBeDefined()
  })

  it.each([
    ['confirms it removed', 'held', true],
    ['never confirms removing', 'uncertain', false]
  ] as const)('Stop cancels a steer OpenCode has not read in its inbox: one it %s is %s', async (_name, fate, confirms) => {
    const { fake, delivery, turn, stop, steerPrompts } = await steeredTurn()
    const token = delivery.offer('use pnpm', 'mid_turn')
    await vi.waitFor(() => expect(delivery.reports).toEqual([['providerOwned', token]]))
    const inboxId = String(steerPrompts()[0]!.id)
    if (!confirms) fake.onInboxCancel = () => {}
    stop.abort(new Error('Stopped'))
    await turn.catch(() => undefined)
    expect(fake.calls.filter((call) => call.method === 'DELETE' && call.path.endsWith(`/inbox/${inboxId}`))).toHaveLength(1)
    expect(delivery.reports).toEqual([['providerOwned', token], [fate, token]])
  }, 15_000)
})

describe('the gateway holds a bot on any runtime that says it can', () => {
  it('OpenCode holds a bot through its approvals, withholds only its shell, and keeps a pick on it as picked', async () => {
    const driver = opencodeDriver()
    expect(driver.caps({}).botControl).toBe('approvals')
    for (const tool of NEUTRAL_TOOLS.filter((name) => name !== 'shell_full')) expect(driver.nativeToolNames?.(tool, {}).length, tool).toBeGreaterThan(0)
    expect(driver.botWithheldTools?.({})).toEqual(OPENCODE_BOT_WITHHELD)
    // No command of OpenCode's own runs for a bot, so with the sandbox on its work is never held back for one.
    const sandbox = driver.botSandbox?.({}, { env: {} } as never)
    expect(sandbox).toMatchObject({ runtime: 'opencode', noCommands: true })
    expect(await sandbox!.probe({ kind: 'blocked' })).toBeUndefined()

    const fake = await fakeOpencodeServer()
    cleanups.push(() => fake.close())
    let stored: unknown = { 'opencode:opencode': { driver: 'opencode', enabled: true, config: { binaryPath: fakeBinary() } } }
    const instances = new ProviderInstanceService({ store: { read: () => ({ instances: stored, seedVersion: 1 }), write: (next) => { stored = next.instances } } })
    const harness = testHarness({ drivers: [opencodeDriver({ startServer: (launch, signal) => fake.start(launch, signal) })], instances, profileHome: tempDir('mousse-opencode-gateway-') })
    cleanups.push(() => harness.stop?.())
    expect(harness.canHoldBot('opencode:opencode', botPolicy)).toEqual({ ok: true })
    // Any other mode is refused: a bot turn runs only where every call it is not granted is asked about.
    expect(harness.canHoldBot('opencode:opencode', { ...botPolicy, permissionMode: 'full' })).toMatchObject({ ok: false })
    const snapshots = await harness.instances.snapshots({ kind: 'device' })
    const ready = snapshots.map((snapshot) => ({ ...snapshot, enabled: { ...snapshot.enabled, effective: true }, auth: { state: 'signed_in' as const, credential: 'subscription' as const }, runs: { state: 'yes' as const } }))
    const resolver = createBotModelResolver({
      snapshots: async () => ready as never,
      models: () => [{ id: 'opencode/big-pickle', label: 'Big Pickle', source: 'runtime', capabilities: { efforts: [], images: false }, hidden: false, favorite: false } as never],
      hold: { canHoldBot: (instanceId, policy, model) => harness.canHoldBot(instanceId, policy, model) }
    })
    expect(await resolver.resolve({ botId: 'b', pick: { instanceId: 'opencode:opencode', model: 'opencode/big-pickle' }, depth: 'normal', policy: botPolicy })).toMatchObject({ selection: { instanceId: 'opencode:opencode', model: 'opencode/big-pickle' } })
  })

  it('a runtime registered with bot approvals holds a bot whatever it is called; one that approves tools itself does not', () => {
    const adapter = { driver: 'acp', capabilities: { humanSteerMode: 'turn_end', agentNoticeDelivery: 'tool_boundary', interrupt: true, rollback: 'none', fork: 'none', events: 'rich', containment: 'weak', historyInjection: 'prompt', mcp: true, childPolicy: 'isolated_only' }, configured: () => true, startTurn: async () => { throw new Error('unused') } } as never
    const holds: HarnessDriver = adapterDriver(adapter, { toolControl: 'approval_only', botControl: 'approvals' })
    let stored: unknown = { 'acp:example': { driver: 'acp', enabled: true } }
    const instances = new ProviderInstanceService({ store: { read: () => ({ instances: stored, seedVersion: 1 }), write: (next) => { stored = next.instances } } })
    expect(testHarness({ drivers: [holds], instances }).canHoldBot('acp:example', botPolicy)).toEqual({ ok: true })
    const approvesItself: HarnessDriver = adapterDriver(adapter, { toolControl: 'uncontrolled', botControl: 'none' })
    expect(testHarness({ drivers: [approvesItself], instances }).canHoldBot('acp:example', botPolicy)).toMatchObject({ ok: false, error: { code: 'policy_unenforceable', missing: expect.arrayContaining(['botControl']), reason: 'This agent can run tools without asking Mousse.' } })
  })
})
