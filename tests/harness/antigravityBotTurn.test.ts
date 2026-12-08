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
import { ANTIGRAVITY_CAPS, antigravityDriver } from '../../src/mms/harness/drivers/antigravity'
import type { BotAuthority, NormalisedCall } from '../../src/shared/bots/personal/authority'
import { NEUTRAL_TOOLS } from '../../src/shared/harness/tools'
import { botSandboxReasonText, botSandboxRefusal, type BotSandboxPolicy } from '../../src/shared/bots/personal/sandbox'
import { holdControl } from '../support/steerHoldControl'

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

/** One bot turn on Antigravity's caps through the ACP adapter and the real session core. */
async function botTurn(agent: Pick<ReturnType<typeof agentSending>, 'connect'>, bot: Pick<BotAuthority, 'check' | 'sandbox'>, cwd: string, withMcp = false) {
  const saved = new Map<string, SavedAcpSession>()
  const questions = new UserQuestionService()
  const asked = vi.spyOn(questions, 'requestAnswers')
  const sessions = new AcpSessions({
    label: 'Antigravity',
    defaultInstanceId: 'antigravity',
    questions,
    connect: agent.connect,
    quirks: { ...NO_QUIRKS, clientFs: true },
    classifyOption: keepOption,
    store: { saved: (id) => saved.get(id), setSaved: (id, value) => (value ? saved.set(id, value) : saved.delete(id)), models: () => [], setModels: () => {} },
    launchGeneration: () => 0,
    signInGeneration: () => 0,
    markSignedOut: vi.fn(),
    signInRequiredMessage: 'Sign in first'
  })
  cleanups.push(() => sessions.stop())
  const hold = holdControl(ANTIGRAVITY_CAPS)
  const sink = hold.wrap({ text: () => {}, thinking: () => {}, tool: () => {}, progress: () => {}, providerRef: () => {}, usage: () => {} } as unknown as TurnSink)
  const adapter = new AcpAdapter(() => ({ chat: (input) => sessions.chat(input), commitConversation: () => {}, configured: () => true }), { driver: 'antigravity', label: 'Antigravity', capabilities: ANTIGRAVITY_CAPS })
  const input = { threadId: 'bot-thread', instanceId: 'antigravity', llmProvider: '', model: 'default', mode: 'agent', prompt: 'work', cwd, permissionMode: 'ask', signal: new AbortController().signal } as unknown as TurnInput
  const result = await adapter.startTurn(input, sink, hold.ctl, { bot, ...(withMcp ? { bridge: { mcp: { url: 'http://127.0.0.1:1/mcp', token: 'test' } } } : {}), context: { nativeHistoryAfterTurn: (text: string) => text } } as unknown as AdapterHost)
  return { result, asked }
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mousse-agy-bot-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

describe('a bot on Antigravity', () => {
  it('holds a bot through its approvals, with a name for every file, command and web tool', () => {
    const driver = antigravityDriver({ builtIn: () => ({ supportsBotTurns: () => true }) as ReturnType<Parameters<typeof antigravityDriver>[0]['builtIn']> })
    expect(driver.botApprovals?.({})).toBe(true)
    // Full commands is no runtime tool: it widens shell (FULL_COMMANDS_TOOL).
    for (const tool of NEUTRAL_TOOLS.filter((name) => name !== 'shell_full')) expect(driver.nativeToolNames?.(tool, {}).length, tool).toBeGreaterThan(0)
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

  it("has no command sandbox anywhere: with the bot's sandbox on, its commands are unavailable", () => {
    const driver = antigravityDriver({ builtIn: () => ({ supportsBotTurns: () => true }) as ReturnType<Parameters<typeof antigravityDriver>[0]['builtIn']> })
    const support = driver.botSandbox!({}, {} as never)
    expect(support.runtime).toBe('antigravity')
    const unsupported = support.unsupported!({ kind: 'open' })!
    expect(botSandboxReasonText(unsupported)).toMatch(/^Antigravity has no command sandbox on (Windows|macOS|Linux)\.$/)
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

  it('recognizes the attached Mousse server from the tool name, never from its display title', async () => {
    const cwd = tempDir()
    const agent = agentSending([
      { kind: 'other', name: 'mcp_mousse_get_memory' },
      { kind: 'other', title: 'Run mcp_mousse_get_memory' },
      { kind: 'other', name: 'mcp_mousse-relay_github__send' }
    ])
    const { bot } = botAllowing(cwd)
    await botTurn(agent, bot, cwd, true)
    expect(agent.outcomes).toEqual(['yes', 'no', 'no'])
  })

  it("runs a call of the attached Mousse server through Antigravity's call_mcp_tool, whatever kind it reports", async () => {
    const cwd = tempDir()
    // agy reports every MCP call as one tool, call_mcp_tool, with the server and tool in its arguments, and gives it the
    // kind of a command. Checked as a command, a chat turn (which never runs commands) was told to hand the job to its
    // work with thread_create, and that call was refused the same way: the chat could reach no Mousse tool at all.
    const call = (ServerName: string, ToolName: string, kind = 'execute', name = 'call_mcp_tool'): Ask => ({ kind, name, title: `MCP Tool ${ToolName}`, rawInput: { ServerName, ToolName, Arguments: {} } })
    const agent = agentSending([
      call('mousse', 'thread_create'),
      call('mousse', 'thread_read'),
      call('mousse', 'tool_catalogue', 'other'),
      call('mousse-relay', 'github__send'),
      call('elsewhere', 'thread_create'),
      call('mousse', 'Not_A_Tool'),
      // Only agy's MCP call carries its server in its arguments: a command that says the same is still a command, and
      // so is one the runtime names nothing at all.
      call('mousse', 'thread_create', 'execute', 'run_command'),
      { kind: 'execute', title: 'MCP Tool thread_create', rawInput: { ServerName: 'mousse', ToolName: 'thread_create', Arguments: {} } }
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
    await botTurn(agent, noCommands, cwd, true)
    // The Mousse server checks each call against the bot's grant itself; the relay was not attached, so its call is refused.
    expect(agent.outcomes).toEqual(['yes', 'yes', 'yes', 'no', 'no', 'no', 'no', 'no'])
    // Both commands were checked as commands, by the bot's command policy.
    expect(checked.map((asked) => asked.kind === 'builtin' ? asked.tool : asked.kind)).toEqual(['shell', 'shell'])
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

  it('sends no follow-up when nothing was refused', async () => {
    const cwd = tempDir()
    const agent = agentStoppingAtDenial({ kind: 'edit', path: join(cwd, 'notes.md') })
    const { bot } = botAllowing(cwd)
    await botTurn(agent, bot, cwd)
    expect(agent.prompts).toHaveLength(1)
  })
})
