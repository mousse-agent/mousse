/**
 * A bot runs on Antigravity: the gateway admits a bot policy on its entry, and in the bot's turn every permission and
 * file request the agent sends is answered by the bot's authority, through the ACP adapter and the real session core.
 * Nobody is asked. The agent is a hand-authored in-process ACP stand-in; it proves Mousse's side only.
 *
 * Requests the agent may send in a bot's turn:
 * - a permission of a kind the bot's permissions name (`read`, `edit`, `execute`, `fetch`), allowed or not;
 * - one naming several paths (`locations`), one of them not allowed;
 * - one of a kind no permission names (`other` or omitted): refused;
 * - a client file write, allowed or not;
 * - a command (`execute`) with the bot's command sandbox off (runs) or on (Antigravity has none: refused with the words
 *   of the owner's card), while reads and edits go on as before.
 *
 * A read-only subagent on Antigravity (issue #3496) gets the same treatment from the read-only rule, in Full access:
 * - each kind the agent reports: `read`, `search`, `think`, `fetch` (allowed); `edit`, `delete`, `move`, `execute`,
 *   `other`, none (refused);
 * - an MCP call, as agy's `call_mcp_tool` or by its exact name: a Mousse tool that reads, one that writes, the relay,
 *   another server;
 * - a client file write; a refusal the agent stops at.
 */
import { mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { methods, PROTOCOL_VERSION, type AgentApp } from '@agentclientprotocol/sdk'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AcpSessions, type SavedAcpSession } from '../../src/mms/harness/acp/session'
import { NO_QUIRKS } from '../../src/mms/harness/acp/quirks'
import { keepOption } from '../../src/mms/harness/acp/permissions'
import { UserQuestionService } from '../../src/mms/orchestrator/UserQuestionService'
import { inProcessAgent } from '../../src/mms/run/testkit/acpAgent'
import type { AdapterHost, TurnInput, TurnSink } from '../../src/mms/harness/adapter'
import { AcpAdapter } from '../../src/mms/harness/drivers/acp/adapter'
import { ANTIGRAVITY_CAPS } from '../../src/mms/harness/drivers/antigravity'
import type { BotAuthority, NormalisedCall } from '../../src/shared/bots/personal/authority'
import { botSandboxRefusal, type BotSandboxPolicy } from '../../src/shared/bots/personal/sandbox'
import { deliveryControl } from '../support/deliveryControl'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

type Ask = { kind?: string; path?: string; paths?: string[]; name?: string; title?: string; rawInput?: Record<string, unknown> }

/** The real agy 1.5.13 after a denied request: it ends the prompt with no reply. A later prompt gets an answer. */
function agentStoppingAtDenial(ask: Ask) {
  const prompts: string[] = []
  const agent = inProcessAgent((app: AgentApp) => {
    app
      .onRequest(methods.agent.initialize, () => ({ protocolVersion: PROTOCOL_VERSION, agentCapabilities: {}, authMethods: [] }))
      .onRequest(methods.agent.session.new, () => ({ sessionId: 'native-1' }) as never)
      .onRequest(methods.agent.session.prompt, async (c) => {
        const text = c.params.prompt.map((block) => (block as { text?: string }).text ?? '').join('\n')
        prompts.push(text)
        if (prompts.length > 1) {
          await c.client.notify(methods.client.session.update, { sessionId: c.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Wrote what I could; the other file was refused.' } } })
          return { stopReason: 'end_turn' }
        }
        await c.client.request(methods.client.session.requestPermission, {
          sessionId: c.params.sessionId,
          toolCall: { toolCallId: 'call-0', title: 'File secret.txt', kind: (ask.kind ?? 'edit') as 'edit', locations: (ask.path ? [ask.path] : []).map((path) => ({ path })) },
          options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }]
        })
        return { stopReason: 'end_turn' }
      })
  })
  return { ...agent, prompts }
}

/** An agent whose one prompt sends `asks` as permission requests and `writes` as client file writes, in order. */
function agentSending(asks: Ask[], writes: string[] = []) {
  const outcomes: unknown[] = []
  const writeErrors: string[] = []
  let promptCount = 0
  const agent = inProcessAgent((app: AgentApp) => {
    app
      .onRequest(methods.agent.initialize, () => ({ protocolVersion: PROTOCOL_VERSION, agentCapabilities: {}, authMethods: [] }))
      .onRequest(methods.agent.session.new, () => ({ sessionId: 'native-1' }) as never)
      .onRequest(methods.agent.session.prompt, async (c) => {
        // Only the first prompt works; a follow-up (after a refusal) just ends.
        if (++promptCount > 1) return { stopReason: 'end_turn' }
        for (const [index, ask] of asks.entries()) {
          const paths = ask.paths ?? (ask.path ? [ask.path] : [])
          if (ask.name) {
            await c.client.notify(methods.client.session.update, {
              sessionId: c.params.sessionId,
              update: { sessionUpdate: 'tool_call', toolCallId: `call-${index}`, name: ask.name, title: `call ${index}` }
            })
          }
          const answer = await c.client.request(methods.client.session.requestPermission, {
            sessionId: c.params.sessionId,
            toolCall: { toolCallId: `call-${index}`, title: ask.title ?? `call ${index}`, ...(ask.kind ? { kind: ask.kind as 'read' } : {}), ...(ask.rawInput ? { rawInput: ask.rawInput } : {}), locations: paths.map((path) => ({ path })) },
            options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }]
          })
          outcomes.push((answer as { outcome: { outcome: string; optionId?: string } }).outcome.optionId ?? 'cancelled')
        }
        for (const path of writes) {
          try {
            await c.client.request(methods.client.fs.writeTextFile, { sessionId: c.params.sessionId, path, content: 'bot wrote this' })
          } catch (error) {
            writeErrors.push(error instanceof Error ? error.message : String(error))
          }
        }
        return { stopReason: 'end_turn' }
      })
  })
  return { ...agent, outcomes, writeErrors, prompts: () => promptCount }
}

/**
 * A bot authority that allows calls whose every path is inside `allowed` (a stand-in for its roots and grant), with its
 * command sandbox as `policy` says (default off).
 */
function botAllowing(allowed: string, policy: BotSandboxPolicy = { kind: 'open', revision: 1 }) {
  const checked: NormalisedCall[] = []
  const bot: Pick<BotAuthority, 'check' | 'sandbox'> = {
    sandbox: { policy, computer: 'Studio', runner: async () => policy },
    check: (call) => {
      checked.push(call)
      const path = call.kind === 'builtin' ? call.args.path : undefined
      return typeof path === 'string' && !path.startsWith(allowed)
        ? { ok: false, refused: { text: 'Outside the bot folder.', askId: 'ask-1' } }
        : { ok: true }
    }
  }
  return { bot, checked }
}

const BOT_MOUSSE = 'mousse_214d19c86ebe'
const BOT_RELAY = 'mousse-relay_214d19c86ebe'
const REVIEW_MOUSSE = 'mousse_3391465e077a'
const REVIEW_RELAY = 'mousse-relay_3391465e077a'
const OTHER_MOUSSE = 'mousse_e17fe68a2c46'
const OTHER_RELAY = 'mousse-relay_e17fe68a2c46'

/** One bot turn on Antigravity's caps through the ACP adapter and the real session core. */
async function botTurn(
  agent: Pick<ReturnType<typeof agentSending>, 'connect'>,
  bot: Pick<BotAuthority, 'check' | 'sandbox'>,
  cwd: string,
  mcp: false | 'mousse' | 'relay' = false,
  threadScopedMcp = true,
  seen: string[] = []
) {
  const saved = new Map<string, SavedAcpSession>()
  const questions = new UserQuestionService()
  const asked = vi.spyOn(questions, 'requestAnswers')
  const sessions = new AcpSessions({
    label: 'Antigravity',
    defaultInstanceId: 'antigravity',
    questions,
    connect: agent.connect,
    quirks: { ...NO_QUIRKS, clientFs: true, ...(threadScopedMcp ? { threadScopedMcp: true } : {}) },
    classifyOption: keepOption,
    store: { saved: (id) => saved.get(id), setSaved: (id, value) => (value ? saved.set(id, value) : saved.delete(id)), models: () => [], setModels: () => {} },
    launchGeneration: () => 0,
    signInGeneration: () => 0,
    markSignedOut: vi.fn(),
    signInRequiredMessage: 'Sign in first'
  })
  cleanups.push(() => sessions.stop())
  const hold = deliveryControl(ANTIGRAVITY_CAPS)
  cleanups.push(() => hold.close())
  const sink = hold.wrap({ text: () => {}, thinking: () => {}, tool: (event: { phase: string }) => { if (event.phase === 'start') seen.push('call') }, progress: () => {}, providerRef: () => {}, usage: () => {}, contextWindow: () => {}, compaction: (phase: string) => { seen.push(phase) } } as unknown as TurnSink)
  const adapter = new AcpAdapter(() => ({ chat: (input) => sessions.chat(input), commitConversation: () => {}, configured: () => true }), { driver: 'antigravity', label: 'Antigravity', capabilities: ANTIGRAVITY_CAPS, contextUsage: ANTIGRAVITY_CAPS.contextUsage })
  const input = { threadId: 'bot-thread', instanceId: 'antigravity', llmProvider: '', model: 'default', mode: 'agent', prompt: 'work', cwd, permissionMode: 'ask', signal: new AbortController().signal } as unknown as TurnInput
  const bridge = mcp === false
    ? undefined
    : { mcp: { url: 'http://127.0.0.1:1/mcp', token: 'test', ...(mcp === 'relay' ? { relay: { url: 'http://127.0.0.1:1/mcp/relay', revision: 'rev-1' } } : {}) } }
  const result = await adapter.startTurn(input, sink, hold.ctl, { bot, ...(bridge ? { bridge } : {}), context: { headEntryIdAfterTurn: (text: string) => text } } as unknown as AdapterHost)
  return { result, asked }
}

/** One read-only subagent turn on Antigravity's caps, in Full access, through the ACP adapter and the real session core. */
async function readOnlyChildTurn(
  agent: Pick<ReturnType<typeof agentSending>, 'connect'>,
  cwd: string,
  mcp: false | 'mousse' | 'relay' = 'mousse'
) {
  const saved = new Map<string, SavedAcpSession>()
  const questions = new UserQuestionService()
  const asked = vi.spyOn(questions, 'requestAnswers')
  const sessions = new AcpSessions({
    label: 'Antigravity',
    defaultInstanceId: 'antigravity',
    questions,
    connect: agent.connect,
    quirks: { ...NO_QUIRKS, clientFs: true, threadScopedMcp: true },
    classifyOption: keepOption,
    store: { saved: (id) => saved.get(id), setSaved: (id, value) => (value ? saved.set(id, value) : saved.delete(id)), models: () => [], setModels: () => {} },
    launchGeneration: () => 0,
    signInGeneration: () => 0,
    markSignedOut: vi.fn(),
    signInRequiredMessage: 'Sign in first'
  })
  cleanups.push(() => sessions.stop())
  const hold = deliveryControl(ANTIGRAVITY_CAPS)
  cleanups.push(() => hold.close())
  const sink = hold.wrap({ text: () => {}, thinking: () => {}, tool: () => {}, progress: () => {}, providerRef: () => {}, usage: () => {}, compaction: () => {} } as unknown as TurnSink)
  const adapter = new AcpAdapter(() => ({ chat: (input) => sessions.chat(input), commitConversation: () => {}, configured: () => true }), { driver: 'antigravity', label: 'Antigravity', capabilities: ANTIGRAVITY_CAPS })
  const input = { threadId: 'review-thread', instanceId: 'antigravity', llmProvider: '', model: 'default', mode: 'agent', prompt: 'review', cwd, permissionMode: 'full', child: { readOnly: true }, signal: new AbortController().signal } as unknown as TurnInput
  const bridge = mcp === false
    ? undefined
    : { mcp: { url: 'http://127.0.0.1:1/mcp', token: 'test', ...(mcp === 'relay' ? { relay: { url: 'http://127.0.0.1:1/mcp/relay', revision: 'rev-1' } } : {}) } }
  const result = await adapter.startTurn(input, sink, hold.ctl, { ...(bridge ? { bridge } : {}), context: { headEntryIdAfterTurn: (text: string) => text } } as unknown as AdapterHost)
  return { result, asked }
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mousse-agy-bot-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

describe('a bot on Antigravity', () => {
  // agy 1.6.4 compacts inside a turn and says nothing of it: `41_050, 18_869` is what the real one reported around one
  // (`agy acp` with AGY_CLI_AUTO_COMPACT_OVERRIDE). A number is a `usage_update`; each step's comes before its call.
  it.each([
    ['its next call follows the compaction', [18_505, 'call', 41_050, 'call', 18_869, 'call'], ['call', 'call', 'start', 'complete', 'call']],
    ['a compaction is told once', [41_050, 'call', 18_869, 'call', 19_081, 'call'], ['call', 'start', 'complete', 'call', 'call']],
    ['a second one is told too', [41_050, 'call', 18_869, 'call', 45_000, 'call', 19_000, 'call'], ['call', 'start', 'complete', 'call', 'call', 'start', 'complete', 'call']],
    ['nothing follows it in the turn', [41_050, 'call', 18_869], ['call']],
    ['the conversation only grows, or shrinks a little', [18_505, 'call', 41_050, 'call', 30_000, 'call'], ['call', 'call', 'call']],
    ['a size of 0 is no size yet', [0, 'call', 18_505, 'call', 0, 'call', 19_000, 'call'], ['call', 'call', 'call', 'call']]
  ] as const)('a bot gets its memory again after a compaction agy names no event for: %s', async (_name, updates, expected) => {
    const agent = inProcessAgent((app: AgentApp) => {
      app
        .onRequest(methods.agent.initialize, () => ({ protocolVersion: PROTOCOL_VERSION, agentCapabilities: {}, authMethods: [] }))
        .onRequest(methods.agent.session.new, () => ({ sessionId: 'native-1' }) as never)
        .onRequest(methods.agent.session.prompt, async (c) => {
          const send = (update: unknown) => c.client.notify(methods.client.session.update, { sessionId: c.params.sessionId, update: update as never })
          for (const [index, update] of updates.entries()) {
            if (typeof update === 'number') await send({ sessionUpdate: 'usage_update', used: update, size: 1_000_000 })
            else {
              await send({ sessionUpdate: 'tool_call', toolCallId: `c-${index}`, name: 'read_file', title: 'Read', status: 'in_progress' })
              await send({ sessionUpdate: 'tool_call_update', toolCallId: `c-${index}`, name: 'read_file', status: 'completed' })
            }
          }
          return { stopReason: 'end_turn' }
        })
    })
    const cwd = tempDir()
    const seen: string[] = []
    await botTurn(agent, botAllowing(cwd).bot, cwd, false, true, seen)
    expect(seen).toEqual(expected)
  })

  it("answers each permission request with the bot's authority and never asks a person", async () => {
    const cwd = tempDir()
    const inside = join(cwd, 'notes.md')
    const outside = join(tmpdir(), 'elsewhere', 'secret.txt')
    const existing = join(cwd, 'existing.md')
    writeFileSync(existing, 'already here')
    const agent = agentSending([
      { kind: 'edit', path: existing },
      { kind: 'read', path: inside },
      { kind: 'edit', path: outside },
      { kind: 'execute' },
      { kind: 'edit', paths: [inside, outside] },
      { kind: 'other' },
      {}
    ])
    const { bot, checked } = botAllowing(cwd)
    const { asked } = await botTurn(agent, bot, cwd)
    expect(agent.outcomes).toEqual(['yes', 'yes', 'no', 'yes', 'no', 'no', 'no'])
    expect(asked).not.toHaveBeenCalled()
    // The read and the command were checked as the bot's tools; both paths of the two-path edit were checked.
    // A path that does not exist yet is a new file: a `write`.
    expect(checked.map((call) => call.kind === 'builtin' ? `${call.tool}:${String(call.args.path ?? '')}` : call.kind)).toEqual([
      `edit:${existing}`, `read:${inside}`, `write:${outside}`, 'shell:', `write:${inside}`, `write:${outside}`
    ])
  })

  it("refuses a command while the bot's sandbox is on (it can't start here), with the owner's words; reads and edits go on", async () => {
    const cwd = tempDir()
    const inside = join(cwd, 'notes.md')
    const unavailable = { kind: 'unavailable', revision: 2, reason: 'unsupported_os', provider: 'Antigravity', os: 'Windows', repair: 'none' } as const
    const agent = agentSending([{ kind: 'execute' }, { kind: 'read', path: inside }, { kind: 'edit', path: inside }])
    const { asked } = await botTurn(agent, botAllowing(cwd, unavailable).bot, cwd)
    expect(agent.outcomes).toEqual(['no', 'yes', 'yes'])
    expect(asked).not.toHaveBeenCalled()
    // The agent is told why, in the words the owner's card has.
    const stopping = agentStoppingAtDenial({ kind: 'execute' })
    await botTurn(stopping, botAllowing(cwd, unavailable).bot, cwd)
    expect(stopping.prompts[1]).toContain(botSandboxRefusal(unavailable, 'Studio'))
  })

  it('recognizes only the exact attached thread-scoped Mousse and relay server names, never titles, bare names, or other suffixes', async () => {
    const cwd = tempDir()
    const { bot } = botAllowing(cwd)

    // Without relay attached: only this thread's exact Mousse server is allowed.
    const mousseOnly = agentSending([
      { kind: 'other', name: `mcp_${BOT_MOUSSE}_get_memory` },
      { kind: 'other', title: `Run mcp_${BOT_MOUSSE}_get_memory` },
      { kind: 'other', name: 'mcp_mousse_get_memory' },
      { kind: 'other', name: `mcp_${OTHER_MOUSSE}_get_memory` },
      { kind: 'other', name: 'mcp_mousse_deadbeef_get_memory' },
      { kind: 'other', name: `mcp_${BOT_MOUSSE}x_get_memory` },
      { kind: 'other', name: `mcp_${BOT_RELAY}_github__send` },
      { kind: 'other', name: 'mcp_mousse-relay_github__send' }
    ])
    await botTurn(mousseOnly, bot, cwd, 'mousse')
    expect(mousseOnly.outcomes).toEqual(['yes', 'no', 'no', 'no', 'no', 'no', 'no', 'no'])

    // With relay attached: both exact thread-scoped servers are allowed; bare, other-thread and arbitrary suffixes remain refused.
    const withRelay = agentSending([
      { kind: 'other', name: `mcp_${BOT_MOUSSE}_get_memory` },
      { kind: 'other', name: `mcp_${BOT_RELAY}_github__send` },
      { kind: 'other', name: 'mcp_mousse-relay_github__send' },
      { kind: 'other', name: `mcp_${OTHER_RELAY}_github__send` },
      { kind: 'other', name: 'mcp_mousse-relay_deadbeef_github__send' },
      { kind: 'other', name: `mcp_${BOT_RELAY}x_github__send` }
    ])
    await botTurn(withRelay, bot, cwd, 'relay')
    expect(withRelay.outcomes).toEqual(['yes', 'yes', 'no', 'no', 'no', 'no'])

    // Without MCP attached: even the thread's own server name is refused.
    const noMcp = agentSending([
      { kind: 'other', name: `mcp_${BOT_MOUSSE}_get_memory` },
      { kind: 'execute', name: 'call_mcp_tool', title: 'MCP Tool thread_read', rawInput: { ServerName: BOT_MOUSSE, ToolName: 'thread_read', Arguments: {} } }
    ])
    await botTurn(noMcp, bot, cwd, false)
    expect(noMcp.outcomes).toEqual(['no', 'no'])

    // Non-scoped ACP keeps bare server names and refuses thread-scoped ones.
    const nonScoped = agentSending([
      { kind: 'other', name: 'mcp_mousse_get_memory' },
      { kind: 'other', name: `mcp_${BOT_MOUSSE}_get_memory` }
    ])
    await botTurn(nonScoped, bot, cwd, 'mousse', false)
    expect(nonScoped.outcomes).toEqual(['yes', 'no'])
  })

  it("runs a call of the attached Mousse server through Antigravity's call_mcp_tool, whatever kind it reports", async () => {
    const cwd = tempDir()
    // agy reports every MCP call as one tool, call_mcp_tool, with the server and tool in its arguments, and gives it the
    // kind of a command. Checked as a command, a chat turn (which never runs commands) was told to hand the job to its
    // work with thread_create, and that call was refused the same way: the chat could reach no Mousse tool at all.
    const call = (ServerName: string, ToolName: string, kind = 'execute', name = 'call_mcp_tool'): Ask => ({ kind, name, title: `MCP Tool ${ToolName}`, rawInput: { ServerName, ToolName, Arguments: {} } })
    const agent = agentSending([
      call(BOT_MOUSSE, 'thread_create'),
      call(BOT_MOUSSE, 'thread_read'),
      call(BOT_MOUSSE, 'tool_catalogue', 'other'),
      call(BOT_RELAY, 'github__send'),
      call('mousse', 'thread_create'),
      call('mousse-relay', 'github__send'),
      call(OTHER_MOUSSE, 'thread_create'),
      call('mousse_deadbeef', 'thread_create'),
      call(`${BOT_MOUSSE}_extra`, 'thread_create'),
      call('elsewhere', 'thread_create'),
      call(BOT_MOUSSE, 'Not_A_Tool'),
      // Only agy's MCP call carries its server in its arguments: a command that says the same is still a command, and
      // so is one the runtime names nothing at all.
      call(BOT_MOUSSE, 'thread_create', 'execute', 'run_command'),
      { kind: 'execute', title: 'MCP Tool thread_create', rawInput: { ServerName: BOT_MOUSSE, ToolName: 'thread_create', Arguments: {} } }
    ])
    const { bot, checked } = botAllowing(cwd)
    const noCommands: Pick<BotAuthority, 'check' | 'sandbox'> = {
      ...bot,
      check: (asked) => {
        if (asked.kind !== 'builtin' || asked.tool !== 'shell') return bot.check(asked)
        checked.push(asked)
        return { ok: false, refused: { text: 'Your work already has this; the chat does not use it.', askId: '' } }
      }
    }
    await botTurn(agent, noCommands, cwd, 'mousse')
    // The Mousse server checks each call against the bot's grant itself; the relay was not attached, so its call is refused.
    expect(agent.outcomes).toEqual(['yes', 'yes', 'yes', 'no', 'no', 'no', 'no', 'no', 'no', 'no', 'no', 'no', 'no'])
    // Both commands were checked as commands, by the bot's command policy.
    expect(checked.map((asked) => asked.kind === 'builtin' ? asked.tool : asked.kind)).toEqual(['shell', 'shell'])

    // With relay attached, only the exact thread-scoped relay ServerName is accepted.
    const relayAgent = agentSending([
      call(BOT_RELAY, 'github__send'),
      call('mousse-relay', 'github__send'),
      call(OTHER_RELAY, 'github__send'),
      call('mousse-relay_deadbeef', 'github__send'),
      call(`${BOT_RELAY}_extra`, 'github__send')
    ])
    await botTurn(relayAgent, bot, cwd, 'relay')
    expect(relayAgent.outcomes).toEqual(['yes', 'no', 'no', 'no', 'no'])
  })

  it("writes a file the bot may change without asking, and refuses one it may not", async () => {
    const cwd = tempDir()
    const allowed = join(cwd, 'bot', 'out.txt')
    const denied = join(cwd, 'private.txt')
    const agent = agentSending([], [allowed, denied])
    const { bot } = botAllowing(join(cwd, 'bot'))
    const { asked } = await botTurn(agent, bot, cwd)
    expect(readFileSync(allowed, 'utf8')).toBe('bot wrote this')
    expect(existsSync(denied)).toBe(false)
    expect(agent.writeErrors).toHaveLength(1)
    expect(asked).not.toHaveBeenCalled()
  })

  it('tells the agent what was refused when it stops at a denial, and the turn ends with its reply', async () => {
    const cwd = tempDir()
    const agent = agentStoppingAtDenial({ kind: 'edit', path: join(tmpdir(), 'elsewhere', 'secret.txt') })
    const { bot } = botAllowing(cwd)
    const { result } = await botTurn(agent, bot, cwd)
    expect(agent.prompts).toHaveLength(2)
    expect(agent.prompts[1]).toContain('File secret.txt: Outside the bot folder.')
    expect(JSON.stringify(result)).toContain('Wrote what I could')
  })
})

describe('a read-only subagent on Antigravity', () => {
  const mcpCall = (ServerName: string, ToolName: string): Ask => ({ kind: 'execute', name: 'call_mcp_tool', title: `MCP Tool ${ToolName}`, rawInput: { ServerName, ToolName, Arguments: {} } })

  it('reads, searches, thinks and fetches in Full access, and is refused every edit, command and unnamed tool without anyone asked', async () => {
    const cwd = tempDir()
    const file = join(cwd, 'notes.md')
    writeFileSync(file, 'notes')
    const agent = agentSending([
      { kind: 'read', path: file },
      { kind: 'search' },
      { kind: 'think' },
      { kind: 'fetch' },
      { kind: 'edit', path: file },
      { kind: 'delete', path: file },
      { kind: 'move', paths: [file, join(cwd, 'moved.md')] },
      { kind: 'execute' },
      { kind: 'other' },
      {}
    ])
    const { asked } = await readOnlyChildTurn(agent, cwd)
    expect(agent.outcomes).toEqual(['yes', 'yes', 'yes', 'yes', 'no', 'no', 'no', 'no', 'no', 'no'])
    expect(asked).not.toHaveBeenCalled()
    expect(readFileSync(file, 'utf8')).toBe('notes')
  })

  it("calls only this thread's Mousse tools that only read, and no tool that writes, no relayed tool, no bare/other-thread/suffixed server, and no other server's", async () => {
    const cwd = tempDir()
    const agent = agentSending([
      mcpCall(REVIEW_MOUSSE, 'thread_read'),
      mcpCall(REVIEW_MOUSSE, 'git_diff'),
      mcpCall(REVIEW_MOUSSE, 'thread_send'),
      mcpCall(REVIEW_MOUSSE, 'queue_enqueue'),
      mcpCall(REVIEW_RELAY, 'github__send'),
      mcpCall('mousse', 'thread_read'),
      mcpCall('mousse-relay', 'thread_read'),
      mcpCall(OTHER_MOUSSE, 'thread_read'),
      mcpCall('mousse_deadbeef', 'thread_read'),
      mcpCall(`${REVIEW_MOUSSE}_extra`, 'thread_read'),
      mcpCall('elsewhere', 'thread_read'),
      { kind: 'other', name: `mcp_${REVIEW_MOUSSE}_thread_list` },
      { kind: 'other', name: `mcp__${REVIEW_MOUSSE}__thread_list` },
      { kind: 'read', name: `mcp_${REVIEW_RELAY}_github__read` },
      // A relayed tool named as one of Mousse's read-only tools is still another server's.
      mcpCall(REVIEW_RELAY, 'thread_read'),
      { kind: 'other', name: `mcp_${REVIEW_RELAY}_thread_read` },
      // Bare, other-thread, 8-hex, and arbitrary-suffix server names are refused even when they claim read.
      { kind: 'read', name: 'mcp_mousse_thread_list' },
      { kind: 'read', name: 'mcp__mousse__thread_list' },
      { kind: 'read', name: `mcp_${OTHER_MOUSSE}_thread_list` },
      { kind: 'read', name: 'mcp_mousse_deadbeef_thread_list' },
      { kind: 'read', name: `mcp_${REVIEW_MOUSSE}x_thread_list` },
      // Another server's tool that says it reads is still another server's, in either spelling.
      { kind: 'read', name: 'mcp_other_read' },
      { kind: 'fetch', name: 'mcp__other__search' },
      // A name on Mousse's server that is no Mousse tool.
      { kind: 'read', name: `mcp_${REVIEW_MOUSSE}_Not_A_Tool` }
    ])
    await readOnlyChildTurn(agent, cwd, 'relay')
    expect(agent.outcomes).toEqual([
      'yes', 'yes', 'no', 'no', 'no', 'no', 'no', 'no', 'no', 'no', 'no',
      'yes', 'yes', 'no', 'no', 'no',
      'no', 'no', 'no', 'no', 'no',
      'no', 'no', 'no'
    ])

    // Without MCP attached: even the thread's own read-only tool is refused.
    const noMcp = agentSending([
      mcpCall(REVIEW_MOUSSE, 'thread_read'),
      { kind: 'read', name: `mcp_${REVIEW_MOUSSE}_thread_list` }
    ])
    await readOnlyChildTurn(noMcp, cwd, false)
    expect(noMcp.outcomes).toEqual(['no', 'no'])
  })

  it('is refused a client file write, and the file is not made', async () => {
    const cwd = tempDir()
    const target = join(cwd, 'out.txt')
    const agent = agentSending([], [target])
    await readOnlyChildTurn(agent, cwd)
    expect(existsSync(target)).toBe(false)
    expect(agent.writeErrors).toEqual([expect.stringContaining('read-only')])
  })

  it('tells the agent what was refused when it stops at a denial, so the review still answers', async () => {
    const cwd = tempDir()
    const agent = agentStoppingAtDenial({ kind: 'edit', path: join(cwd, 'secret.txt') })
    const { result } = await readOnlyChildTurn(agent, cwd)
    expect(agent.prompts).toHaveLength(2)
    expect(agent.prompts[1]).toContain('this subagent is read-only')
    expect(JSON.stringify(result)).toContain('Wrote what I could')
  })
})
