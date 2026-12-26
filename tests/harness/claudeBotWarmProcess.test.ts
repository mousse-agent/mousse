/**
 * A bot's chat keeps one Claude Code process warm between its turns on the owner's entry (docs/bots.md, Warm chat
 * process): reused only while its launch stays the same, refusing every call between turns, closed when a turn fails,
 * runs a command, or the bot's launch changes. Work turns stay one process per turn.
 */
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { HookCallback, Options } from '@anthropic-ai/claude-agent-sdk'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createBotAuthority } from '../../src/mms/bots/authority/botAuthority'
import type { ClaudeBotTurn } from '../../src/mms/harness/claude/botTurn'
import { UserQuestionService } from '../../src/mms/orchestrator/UserQuestionService'
import { BOT_LIVE_IDLE_CLOSE_MS, ClaudeSubscriptionProviderService } from '../../src/mms/harness/vendors/claude/ClaudeSubscriptionProviderService'
import type { NeutralTool } from '../../src/shared/harness/tools'
import { FakeClaudeCli, resultFrame, SESSION, textDelta } from '../run/fakeClaudeCli'
import { NO_FILE_SCOPE } from '../../src/mms/bots/files/BotFileAccess'

const dirs: string[] = []
const temp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
beforeEach(() => {
  const home = temp('claude-warm-user-')
  vi.stubEnv('CLAUDE_CONFIG_DIR', home)
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'test-account' } }))
})
afterEach(() => {
  vi.unstubAllEnvs()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function fixture(runAuth: () => Promise<string> = async () => JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' })) {
  const home = temp('claude-warm-home-')
  const binary = join(home, 'claude')
  writeFileSync(binary, 'fixture')
  chmodSync(binary, 0o755)
  mkdirSync(join(home, 'providers', 'claude-subscription'), { recursive: true })
  writeFileSync(join(home, 'providers', 'claude-subscription', 'settings.json'), JSON.stringify({ loginPolicy: 'cli', binaryPath: binary, models: [{ id: 'sonnet', label: 'Sonnet' }, { id: 'opus', label: 'Opus' }] }))
  const cli = new FakeClaudeCli()
  /** Each `claude auth status` the service runs. */
  const auth = vi.fn(runAuth)
  const service = new ClaudeSubscriptionProviderService(home, new UserQuestionService(), {
    launchConfig: () => ({ binaryPath: binary }),
    query: cli.query,
    live: { noticeDelayMs: 10 },
    runAuth: auth
  })
  const root = temp('claude-warm-files-')
  const scratch = temp('claude-warm-scratch-')
  /** A chat turn of the bot: `warm` is what `BotEngine.authorityFor` sets for the chat's own turns. */
  const lockedTurn = (options: { warm?: string; tools?: NeutralTool[]; systemPrompt?: string; commandsRefused?: string } = {}): ClaudeBotTurn => {
    const controller = new AbortController()
    const authority = createBotAuthority({ files: NO_FILE_SCOPE,
      activationId: 'act-1',
      role: 'activation',
      permissions: { tools: options.tools ?? ['read'], appTools: [], mcp: [], skills: [], workspace: { roots: [root], access: 'write', scratch } },
      waiting: () => false,
      counters: { charge: () => ({ ok: true, count: 1 }) },
      time: { deadline: () => Number.MAX_SAFE_INTEGER, signal: controller.signal },
      spend: null
    })
    const warm = 'warm' in options ? options.warm : 'chat:activation:grant-1'
    return {
      authority: { ...authority, ...(warm ? { warm } : {}) },
      cwd: root,
      // A refused command: the sandbox can't start here, so the gate refuses it.
      commands: options.commandsRefused ? { kind: 'unavailable', refusal: options.commandsRefused } : { kind: 'open' },
      temps: [],
      systemPrompt: options.systemPrompt ?? 'You are a bot.',
      ledger: { start: () => 'row', commit: () => undefined, failed: () => undefined }
    }
  }
  let head: string | null = null
  let seq = 0
  const turn = async (locked: ClaudeBotTurn, model = 'sonnet') => {
    const text = await service.chat({ threadId: 'bot-home', cwd: root, model, prompt: 'hi', locked, ...(head ? { headEntryId: head } : {}), onText: vi.fn() })
    head = `h${++seq}`
    service.commitConversation('bot-home', head)
    return text
  }
  /** All the service has on disk: its settings and each thread's session. */
  const saved = (): string => {
    const dir = join(home, 'providers', 'claude-subscription')
    const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    return files.map((entry) => readFileSync(join(entry.parentPath, entry.name), 'utf8')).join('\n')
  }
  return { service, cli, lockedTurn, turn, auth, root, saved }
}

const preToolUse = (options: Options) => options.hooks!.PreToolUse![0]!.hooks[0] as HookCallback
const decision = (output: unknown) => (output as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput?.permissionDecision
const canUse = (options: Options) =>
  options.canUseTool!('Read', { file_path: 'notes.md' }, { signal: new AbortController().signal, toolUseID: 'tu-late', requestId: 'r' } as never)

describe("a bot's warm chat process", () => {
  it('saves no session of a turn in a chat Group, resumes none, and carries nothing to the next one', async () => {
    const { service, cli, lockedTurn, turn, root, saved } = fixture()
    const inGroup = () => service.chat({ threadId: 'bot-groups', cwd: root, model: 'sonnet', prompt: 'asked in a Group', locked: lockedTurn(), unwritten: true, headEntryId: null, onText: vi.fn() })
    await inGroup()
    service.commitConversation('bot-groups', 'h1')
    expect(cli.last.options).toMatchObject({ persistSession: false })
    await inGroup()
    expect(cli.processes).toHaveLength(2)
    expect(cli.last.options.resume).toBeUndefined()
    expect(saved()).not.toContain('bot-groups')
    // Nor on a thread that has a session: neither that one nor its process.
    await turn(lockedTurn())
    const before = saved()
    const register = vi.fn(() => () => undefined)
    await service.chat({ threadId: 'bot-home', cwd: root, model: 'sonnet', prompt: 'asked in a Group', locked: lockedTurn(), unwritten: true, headEntryId: 'h1', delivery: { register, atBoundary: async () => undefined } as never, onText: vi.fn() })
    expect(cli.last.options).toMatchObject({ persistSession: false })
    expect(cli.last.options.resume).toBeUndefined()
    expect(register).not.toHaveBeenCalled()
    expect(saved()).toBe(before)
    // The bot's own chat is kept as before.
    await turn(lockedTurn())
    expect(cli.last.options.persistSession).toBeUndefined()
    expect(saved()).toContain('bot-home')
  })

  it('refuses every call between turns, through the hook and canUseTool', async () => {
    const { cli, lockedTurn, turn } = fixture()
    await turn(lockedTurn())
    const options = cli.last.options
    const hook = await preToolUse(options)({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: 'notes.md' }, tool_use_id: 'tu-late' } as never, 'tu-late', { signal: new AbortController().signal })
    expect(decision(hook)).toBe('deny')
    expect(await canUse(options)).toMatchObject({ behavior: 'deny' })
  })

  it.each([
    ['grant', { warm: 'chat:activation:grant-2' }, 'sonnet'],
    ['system prompt', { systemPrompt: 'You are a changed bot.' }, 'sonnet'],
    ['model', {}, 'opus']
  ] as const)('starts a fresh process when its %s changes, and closes the old one', async (_name, change, model) => {
    const { cli, lockedTurn, turn } = fixture()
    await turn(lockedTurn())
    await turn(lockedTurn(change), model)
    expect(cli.processes).toHaveLength(2)
    expect(cli.processes[0]!.closed).toBe(true)
  })

  // A spoken turn runs at a lower level than the typed ones around it (OrchestratorService's spoken level).
  it('switches its effort in place: a spoken turn at a lower level and the typed turn after it keep the process', async () => {
    const { cli, lockedTurn, turn } = fixture()
    await turn(lockedTurn(), 'sonnet:high')
    await turn(lockedTurn(), 'sonnet:low')
    await turn(lockedTurn(), 'sonnet:high')
    expect(cli.processes).toHaveLength(1)
    expect(cli.last.flagSettings.map((settings) => settings.effortLevel)).toEqual(['low', 'high'])
  })

  // A turn on the owner's entry takes the sign-in check its setup started (`warm`, as a thread's turn does) instead of
  // running a second one, unless the account it would run under changed since.
  it.each([
    ['takes the check its setup started', false, 1],
    ['reads again when the account changed after that check', true, 2]
  ] as const)('%s', async (_name, accountChanged, checks) => {
    const { service, lockedTurn, turn, auth } = fixture()
    await turn(lockedTurn())
    auth.mockClear()
    service.warm('bot-home')
    if (accountChanged) writeFileSync(join(process.env.CLAUDE_CONFIG_DIR!, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'other' } }))
    await turn(lockedTurn())
    expect(auth).toHaveBeenCalledTimes(checks)
  })

  it('closes the process when a turn fails; the next turn starts a fresh one', async () => {
    const { cli, lockedTurn, turn } = fixture()
    await turn(lockedTurn())
    cli.last.onInput = (message, process) => process.emit(resultFrame({ uuids: [String(message.uuid)], error: 'boom' }))
    await expect(turn(lockedTurn())).rejects.toThrow()
    expect(cli.processes[0]!.closed).toBe(true)
    await turn(lockedTurn())
    expect(cli.processes).toHaveLength(2)
  })

  it('closes an idle process when the bot asks (pause, delete, a permission change)', async () => {
    const { service, cli, lockedTurn, turn } = fixture()
    await turn(lockedTurn())
    expect(service.releaseBotProcess('bot-home')).toBe(true)
    expect(cli.last.closed).toBe(true)
    expect(service.releaseBotProcess('bot-home')).toBe(false)
  })

  it('warm keeps an idle process for its full idle time from then, and starts no process or turn', async () => {
    const { service, cli, lockedTurn, turn } = fixture()
    await turn(lockedTurn())
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      service.warm('bot-home')
      vi.advanceTimersByTime(BOT_LIVE_IDLE_CLOSE_MS - 1000)
      service.warm('bot-home')
      vi.advanceTimersByTime(BOT_LIVE_IDLE_CLOSE_MS - 1000)
      expect(cli.last.closed).toBe(false)
      vi.advanceTimersByTime(1000)
      expect(cli.last.closed).toBe(true)
      service.warm('bot-home')
      expect(cli.processes).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  // The process of the chat ended (idle), so a new warm one resumes its session and names another: it is closed there, its
  // calls are refused, and the chat goes on in a warm process of a new session that starts from the whole pack.
  it('a warm process that names another session than the one resumed is closed, and the turn starts over with the whole pack', async () => {
    const { service, cli, lockedTurn, turn, root } = fixture()
    await turn(lockedTurn())
    service.releaseBotProcess('bot-home')
    const reply = cli.reply!
    // A message of the owner's reaches the turn while that process starts: it is handed back, never read there.
    const settled: string[] = []
    let offer: ((batch: never, trigger: never) => void) | undefined
    const delivery = {
      register: (port: { offer: typeof offer }) => { offer = port.offer; return () => { offer = undefined } },
      atBoundary: async () => undefined,
      ...Object.fromEntries(['taken', 'providerOwned'].map((name) => [name, () => undefined])),
      ...Object.fromEntries(['consumed', 'rejected', 'held', 'uncertain'].map((name) => [name, (token: string) => { settled.push(`${name} ${token}`) }]))
    }
    let offered = false
    cli.reply = (message, process) => {
      if (!process.options.resume) return reply(message, process)
      if (offered) return
      offered = true
      offer!({ token: 'm1', text: 'And this too.', images: [], messages: [{}], owned: [], canProceed: () => true } as never, 'mid_turn' as never)
      process.emit({ type: 'system', subtype: 'init', session_id: 'another-session' })
    }
    const replacement = vi.fn(() => ({ turnPreamble: 'Whole pack.', history: '' }))
    const next = (head: string) => service.chat({ threadId: 'bot-home', cwd: root, model: 'sonnet', prompt: 'hi', locked: lockedTurn(), headEntryId: head, turnPreamble: 'Only what is new.', replacement, delivery: delivery as never, onText: vi.fn() })
    await expect(next('h1')).resolves.toBe('reply to 1')
    expect(cli.processes).toHaveLength(3)
    expect(cli.processes[1]!.closed).toBe(true)
    expect(await canUse(cli.processes[1]!.options)).toMatchObject({ behavior: 'deny' })
    expect(cli.last.text(0)).toContain('Whole pack.')
    expect(settled).toEqual(['rejected m1'])
    service.commitConversation('bot-home', 'h2')
    await next('h2')
    expect(cli.processes).toHaveLength(3)
    expect(cli.last.text(1)).toContain('Only what is new.')
    expect(replacement).toHaveBeenCalledOnce()
  })

  // The answer came in the result alone, and a message still waits in the process, which then names another session.
  it('a warm process that answered never has its request sent again, whatever session it names after', async () => {
    const { service, cli, lockedTurn, turn, root } = fixture()
    await turn(lockedTurn())
    service.releaseBotProcess('bot-home')
    let offer: ((batch: never, trigger: never) => void) | undefined
    const none = () => undefined
    const delivery = { register: (port: { offer: typeof offer }) => { offer = port.offer; return none }, atBoundary: async () => undefined, taken: none, consumed: none, rejected: none, held: none, uncertain: none, providerOwned: none }
    cli.reply = (message, process) => {
      if (process.inputs.length > 1) return
      const first = String(message.uuid)
      offer!({ token: 'm1', text: 'And this too.', images: [], messages: [{}], owned: [], canProceed: () => true } as never, 'mid_turn' as never)
      void vi.waitFor(() => expect(process.inputs).toHaveLength(2)).then(() => {
        const second = String(process.inputs[1]!.uuid)
        process.emit({ type: 'system', subtype: 'init', session_id: SESSION }, resultFrame({ uuids: [first], text: '', queued: 1 }))
        process.emit({ type: 'system', subtype: 'init', session_id: 'another-session' }, textDelta('Second answer.', second), resultFrame({ uuids: [second], text: 'Second answer.' }))
      })
    }
    const replacement = vi.fn(() => ({ turnPreamble: 'Whole pack.', history: '' }))
    await expect(service.chat({ threadId: 'bot-home', cwd: root, model: 'sonnet', prompt: 'Do it once.', locked: lockedTurn(), headEntryId: 'h1', delivery: delivery as never, replacement, onText: vi.fn() })).resolves.toContain('Second answer.')
    expect(cli.processes).toHaveLength(2)
    expect(replacement).not.toHaveBeenCalled()
  })

  it('an older bot probe cannot use a process after status observes another account', async () => {
    const signedIn = JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' })
    let holdNext = false
    let began!: () => void
    let finish!: () => void
    const started = new Promise<void>((resolve) => { began = resolve })
    const oldReading = new Promise<string>((resolve) => { finish = () => resolve(signedIn) })
    const { service, cli, lockedTurn, turn } = fixture(() => {
      if (!holdNext) return Promise.resolve(signedIn)
      holdNext = false
      began()
      return oldReading
    })
    await turn(lockedTurn())
    const old = cli.last
    holdNext = true
    const pending = turn(lockedTurn())
    void pending.catch(() => undefined)
    await started
    writeFileSync(join(process.env.CLAUDE_CONFIG_DIR!, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'other' } }))
    await expect(service.status({ force: true })).resolves.toMatchObject({ state: 'connected' })
    expect(old.closed).toBe(true)
    finish()
    await expect(pending).rejects.toThrow()
    expect(old.inputs).toHaveLength(1)
    await expect(turn(lockedTurn())).resolves.toBe('reply to 1')
  })

  it.each(['credential change', 'unknown subject', 'sign-out'] as const)('the warm bot waits for its own probe (%s)', async (change) => {
    const signedIn = JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' })
    let nextProbe: Promise<string> | undefined
    let probing!: () => void
    const started = new Promise<void>((resolve) => { probing = resolve })
    const { cli, lockedTurn, turn } = fixture(() => {
      if (!nextProbe) return Promise.resolve(signedIn)
      probing()
      return nextProbe
    })
    await turn(lockedTurn())
    const old = cli.last
    let finish!: (result: string) => void
    nextProbe = new Promise<string>((resolve) => { finish = resolve })
    if (change === 'unknown subject') rmSync(join(process.env.CLAUDE_CONFIG_DIR!, '.claude.json'))
    const replying = turn(lockedTurn())
    void replying.catch(() => undefined)
    await started
    expect(old.inputs).toHaveLength(1)
    expect(cli.processes).toHaveLength(1)
    if (change === 'sign-out') {
      finish(JSON.stringify({ loggedIn: false }))
      await expect(replying).rejects.toThrow()
      expect(cli.processes).toHaveLength(1)
    } else {
      finish(change === 'credential change' ? JSON.stringify({ loggedIn: true, authMethod: 'api_key' }) : signedIn)
      await expect(replying).resolves.toBe('reply to 1')
      expect(cli.processes).toHaveLength(2)
      if (change === 'unknown subject') {
        await expect(turn(lockedTurn())).resolves.toBe('reply to 1')
        expect(cli.processes).toHaveLength(3)
      }
    }
    expect(old.inputs).toHaveLength(1)
    expect(old.closed).toBe(true)
  })
})

// A chat turn offered commands keeps its process for the next turn unless it ran one. A command is noted before the
// call is let through, by the hook or by canUseTool, whichever comes first: it may outlive its call, so the process
// that ran it closes at the turn's end with everything it started.
type Call = { tool: string; input: Record<string, unknown>; through: 'hook' | 'canUseTool' | 'both' }
const BASH = { command: 'echo hi' }
describe('a warm chat turn offered commands', () => {
  it.each<{ case: string; calls: Call[]; commandsRefused?: string; kept: boolean }>([
    { case: 'runs none', calls: [], kept: true },
    { case: 'reads a file', calls: [{ tool: 'Read', input: { file_path: 'notes.md' }, through: 'both' }], kept: true },
    { case: 'runs a command', calls: [{ tool: 'Bash', input: BASH, through: 'both' }], kept: false },
    { case: 'runs a command only the hook saw', calls: [{ tool: 'Bash', input: BASH, through: 'hook' }], kept: false },
    { case: 'runs a command only canUseTool saw', calls: [{ tool: 'Bash', input: BASH, through: 'canUseTool' }], kept: false },
    { case: 'asks for a command that is refused', calls: [{ tool: 'Bash', input: BASH, through: 'both' }], commandsRefused: 'Commands are off for this bot.', kept: true }
  ])('$case: process kept $kept', async ({ calls, commandsRefused, kept }) => {
    const { cli, lockedTurn, turn } = fixture()
    const decisions: string[] = []
    let first = true
    cli.reply = async (message, process) => {
      if (first) {
        first = false
        for (const [index, call] of calls.entries()) {
          const id = `tu-${index}`
          if (call.through !== 'canUseTool') {
            const hooked = await preToolUse(process.options)({ hook_event_name: 'PreToolUse', tool_name: call.tool, tool_input: call.input, tool_use_id: id } as never, id, { signal: new AbortController().signal })
            decisions.push(`hook:${decision(hooked) ?? 'ask'}`)
          }
          if (call.through !== 'hook') {
            const allowed = await process.options.canUseTool!(call.tool, call.input, { signal: new AbortController().signal, toolUseID: id, requestId: 'r' } as never)
            decisions.push(`canUse:${allowed.behavior}`)
          }
        }
      }
      process.answer(String(message.uuid), `reply to ${process.inputs.length}`)
    }
    const offered = { tools: ['read', 'shell'] as NeutralTool[], ...(commandsRefused ? { commandsRefused } : {}) }
    expect(await turn(lockedTurn(offered))).toBe('reply to 1')
    // Calls the gate refused ran nothing; the rest were let through.
    expect(decisions.every((made) => commandsRefused ? made.endsWith('deny') : !made.endsWith('deny'))).toBe(true)
    await turn(lockedTurn(offered))
    expect(cli.processes).toHaveLength(kept ? 1 : 2)
    expect(cli.processes[0]!.closed).toBe(!kept)
  })
})
