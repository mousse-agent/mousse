/**
 * Issue #142: a Claude thread runs on a live query, so the helpers it started outlive a turn. These
 * tests drive the provider service against `FakeClaudeCli`, a peer that reads the prompt stream and
 * writes the frames a real Claude Code process would.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { UserQuestionService } from '../src/mms/orchestrator/UserQuestionService'
import {
  authCheckFailure,
  CLAUDE_AUTH_STATUS_RETRY_MS,
  ClaudeSubscriptionProviderService,
  runClaudeAuthCommand,
  type ClaudeLiveHost,
  type ClaudeSubscriptionChatInput
} from '../src/mms/harness/vendors/claude/ClaudeSubscriptionProviderService'
import { BackgroundObligations, LIVE_IDLE_CLOSE_MS, LiveSession, UNSURE_MEMORY_MS, type LiveTimings } from '../src/mms/harness/vendors/claude/liveSession'
import { claudeAccountSubject } from '../src/mms/harness/vendors/claude/accountSubject'
import { STOP_GRACE_MS } from '../src/mms/harness/stopProcesses'
import { FakeClaudeCli, lifecycle, messageStart, notification, resultFrame, roster, SESSION, taskStarted, textDelta, toolResult, toolStart, toolUse } from './run/fakeClaudeCli'

const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const homes: string[] = []
beforeEach(() => {
  // The user's own Claude settings (which may forbid bypassing permissions) must not reach a test.
  const claudeHome = mkdtempSync(join(tmpdir(), 'claude-config-test-'))
  homes.push(claudeHome)
  vi.stubEnv('CLAUDE_CONFIG_DIR', claudeHome)
  writeFileSync(join(claudeHome, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'test-account' } }))
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.useRealTimers()
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

function fixture(
  timings: Partial<LiveTimings> = {},
  cli = new FakeClaudeCli(),
  usageLimitHoldMs?: number,
  extra: Partial<ConstructorParameters<typeof ClaudeSubscriptionProviderService>[2]> = {}
) {
  const home = mkdtempSync(join(tmpdir(), 'claude-live-test-'))
  homes.push(home)
  const binary = join(home, 'claude')
  writeFileSync(binary, 'fixture')
  chmodSync(binary, 0o755)
  mkdirSync(join(home, 'providers', 'claude-subscription'), { recursive: true })
  writeFileSync(join(home, 'providers', 'claude-subscription', 'settings.json'), JSON.stringify({ loginPolicy: 'cli', binaryPath: binary, models: [{ id: 'sonnet', label: 'Sonnet' }] }))
  const questions = new UserQuestionService()
  const service = new ClaudeSubscriptionProviderService(home, questions, {
    launchConfig: () => ({ binaryPath: binary }),
    query: cli.query,
    live: { noticeDelayMs: 10, ...timings },
    usageLimitHoldMs,
    runAuth: vi.fn(async () => JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' })),
    ...extra
  })
  const host = { backgroundWork: vi.fn<(threadId: string, active: boolean) => void>(), backgroundTasks: vi.fn<NonNullable<ClaudeLiveHost['backgroundTasks']>>(), continuationStarted: vi.fn<NonNullable<ClaudeLiveHost['continuationStarted']>>(), notice: vi.fn<NonNullable<ClaudeLiveHost['notice']>>() }
  service.setLiveHost(host)
  const chat = (extra: Partial<ClaudeSubscriptionChatInput> = {}) =>
    service.chat({ threadId: 'thread', cwd: home, model: 'sonnet', prompt: 'hello', permissionMode: 'full', onText: vi.fn(), ...extra })
  /** One finished turn, committed the way the adapter commits it. */
  const turn = async (extra: Partial<ClaudeSubscriptionChatInput> = {}, history = '') => {
    const text = await chat({ history, ...extra })
    service.commitConversation(extra.threadId ?? 'thread', history)
    return text
  }
  return { home, service, cli, host, questions, chat, turn }
}

/** A turn whose prompt the process reads but never answers on its own. */
const silent = (cli: FakeClaudeCli) => {
  cli.reply = undefined
}
const inputs = (cli: FakeClaudeCli, count: number) => vi.waitFor(() => expect(cli.last.inputs.length).toBeGreaterThanOrEqual(count))

/**
 * A turn whose reply ends with its steer unread, held for it: Claude Code answered that it could not drop the steer
 * (`cancelAsyncMessage` false), though its turn dropped it unrun and says nothing about it, ever. The wait for a read
 * signal is far longer than the test, so the run is still held when this returns.
 */
async function heldForDroppedSteer() {
  const f = fixture({ lateSteerReadMs: 60_000 })
  silent(f.cli)
  const returned = vi.fn()
  const read = vi.fn()
  const stop = new AbortController()
  const turn = f.chat({
    prompt: 'go', signal: stop.signal, returnSteer: returned, onSteer: read,
    drainSteer: vi.fn<() => string | undefined>().mockReturnValueOnce('late steer').mockReturnValue(undefined)
  })
  turn.catch(() => undefined)
  await inputs(f.cli, 2)
  const process = f.cli.last
  const steer = process.uuid(1)
  process.cancelAsyncTakenThenDropped = 'silent'
  process.emit(textDelta('the reply', process.uuid(0)), resultFrame({ uuids: [process.uuid(0)], text: 'the reply', queued: 0 }))
  await vi.waitFor(() => expect(process.cancelAsyncCalls).toEqual([steer]))
  await later(30)
  return { f, process, steer, turn, stop, returned, read }
}

describe('a live Claude query', () => {
  it('serves three turns and a question preemption from one process, never resuming while it is live', async () => {
    const { cli, chat, turn, service, home } = fixture()
    for (const n of [1, 2, 3]) expect(await turn({ prompt: `turn ${n}` })).toBe(`reply to ${n}`)
    expect(cli.processes).toHaveLength(1)
    const process = cli.last
    expect(process.options.resume).toBeUndefined()
    expect(process.inputs.every((message) => message.uuid)).toBe(true)
    expect(process.inputEnded).toBe(false)

    // Question preemption: the turn is aborted, the process stays.
    process.onInput = null
    const preempt = new AbortController()
    const onText = vi.fn()
    const fourth = chat({ prompt: 'long', signal: preempt.signal, onText, history: '' })
    await inputs(cli, 4)
    process.emit(textDelta('working', process.uuid(3)))
    await vi.waitFor(() => expect(onText).toHaveBeenCalled())
    preempt.abort()
    await expect(fourth).rejects.toThrow()
    expect(process.interrupts).toBe(1)
    expect(process.closed).toBe(false)
    // The adapter fingerprints the stopped turn, so the next turn may reuse the process.
    service.commitInterrupted('thread', '')

    // The next turn runs on the same process; the result the interrupt produced is not its own.
    process.onInput = (message, self) => {
      if (message.priority === 'now') return
      self.emit(resultFrame({ uuids: [process.uuid(3)], terminalReason: 'aborted_streaming' }))
      self.answer(String(message.uuid), 'fifth answer')
    }
    expect(await chat({ prompt: 'fifth', history: '' })).toBe('fifth answer')
    expect(cli.processes).toHaveLength(1)
    expect(process.closed).toBe(false)
    void home
  })

  it.each(['project', 'local', 'managed drop-in'])('replaces the warm process when %s settings change the API key or add a helper', async (source) => {
    const managed = source === 'managed drop-in'
    const managedDir = join(process.env.CLAUDE_CONFIG_DIR!, 'policy')
    const { cli, turn, service, home } = fixture({}, undefined, undefined, managed ? {
      accountSubject: (env) => claudeAccountSubject(env, { managedFiles: [join(managedDir, 'managed-settings.json')] })
    } : {})
    const folder = managed ? join(managedDir, 'managed-settings.d') : join(home, '.claude')
    mkdirSync(folder, { recursive: true })
    const settings = join(folder, managed ? '10-credentials.json' : source === 'local' ? 'settings.local.json' : 'settings.json')
    const saveKey = (key: string) => writeFileSync(settings, JSON.stringify({ env: { ANTHROPIC_API_KEY: key } }))
    try {
      saveKey('first-fixture-key')
      await turn({ prompt: 'first' })
      const first = cli.last
      await turn({ prompt: 'same key' })
      expect(cli.last).toBe(first)

      saveKey('second-fixture-key')
      await turn({ prompt: 'new key' })
      expect(cli.last).not.toBe(first)
      expect(first.closed).toBe(true)
      expect(first.inputs).toHaveLength(2)

      writeFileSync(settings, JSON.stringify({ apiKeyHelper: 'fixture-credential-helper' }))
      const second = cli.last
      await turn({ prompt: 'helper' })
      expect(second.closed).toBe(true)
      const helper = cli.last
      await turn({ prompt: 'helper again' })
      expect(cli.last).not.toBe(helper)
    } finally {
      await service.stop()
    }
  })

  it('sends the prompt on a fresh process when a managed drop-in changes during warm setup', async () => {
    const managedDir = join(process.env.CLAUDE_CONFIG_DIR!, 'policy')
    const folder = join(managedDir, 'managed-settings.d')
    mkdirSync(folder, { recursive: true })
    const settings = join(folder, '10-credentials.json')
    const saveKey = (key: string) => writeFileSync(settings, JSON.stringify({ env: { ANTHROPIC_API_KEY: key } }))
    const { cli, turn, service } = fixture({}, undefined, undefined, {
      accountSubject: (env) => claudeAccountSubject(env, { managedFiles: [join(managedDir, 'managed-settings.json')] })
    })
    let releaseSetup!: () => void
    const finishSetup = new Promise<void>((done) => { releaseSetup = done })
    let enterSetup!: () => void
    const enteredSetup = new Promise<void>((done) => { enterSetup = done })
    const mcp = { url: 'http://127.0.0.1:9/mcp', token: 'first-token' }
    try {
      saveKey('first-fixture-key')
      await turn({ prompt: 'first', mcp }, 'first transcript')
      const warm = cli.last
      warm.mcpHold = () => {
        enterSetup()
        return finishSetup
      }

      const next = turn({ prompt: 'send after rotation', history: 'first transcript', mcp: { ...mcp, token: 'second-token' } }, 'first transcript')
      void next.catch(() => undefined)
      await enteredSetup
      saveKey('second-fixture-key')
      releaseSetup()

      expect(await next).toBe('reply to 1')
      expect(warm.inputs).toHaveLength(1)
      expect(warm.closed).toBe(true)
      expect(cli.last).not.toBe(warm)
      expect(cli.last.options.resume).toBeUndefined()
      expect(JSON.stringify(cli.last.inputs)).toContain('first transcript')
    } finally {
      releaseSetup()
      await service.stop()
    }
  })

  it('hands Claude the transcript when a managed drop-in rotates while turn settings are pending', async () => {
    const managedDir = join(process.env.CLAUDE_CONFIG_DIR!, 'policy')
    const folder = join(managedDir, 'managed-settings.d')
    mkdirSync(folder, { recursive: true })
    const settings = join(folder, '10-credentials.json')
    const saveKey = (key: string) => writeFileSync(settings, JSON.stringify({ env: { ANTHROPIC_API_KEY: key } }))
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let pending = false
    const { cli, turn, service } = fixture({}, undefined, undefined, {
      accountSubject: (env) => claudeAccountSubject(env, { managedFiles: [join(managedDir, 'managed-settings.json')] }),
      turnSettings: async () => {
        if (pending) {
          entered.resolve()
          await release.promise
        }
        return {}
      }
    })
    const history = 'transcript from the original credential'
    try {
      saveKey('first-fixture-key')
      await turn({ prompt: 'first' }, history)
      const warm = cli.last
      pending = true
      const next = turn({ prompt: 'send after rotation' }, history)
      void next.catch(() => undefined)
      await entered.promise
      saveKey('second-fixture-key')
      release.resolve()

      expect(await next).toBe('reply to 1')
      expect(warm.inputs).toHaveLength(1)
      expect(warm.closed).toBe(true)
      expect(cli.last).not.toBe(warm)
      expect(cli.last.options.resume).toBeUndefined()
      expect(JSON.stringify(cli.last.inputs)).toContain(history)
    } finally {
      release.resolve()
      await service.stop()
    }
  })

  it('a turn aborted before Claude started its prompt cancels the queued prompt and keeps the process', async () => {
    const { cli, chat } = fixture()
    silent(cli)
    const abort = new AbortController()
    const turn = chat({ signal: abort.signal })
    await inputs(cli, 1)
    const process = cli.last
    abort.abort()
    await expect(turn).rejects.toThrow()
    // The interrupt asks Claude to drop what it has queued; the process is not closed for it.
    // A plain interrupt first; its receipt names the prompt as still queued, so it is cancelled by id.
    await vi.waitFor(() => expect(process.interruptOptions).toEqual([undefined, { cancelQueued: true }]))
    expect(process.closed).toBe(false)
    expect(process.queued).toEqual([])
    cli.reply = (message, self) => self.answer(String(message.uuid), 'next')
    expect(await chat({ history: '' })).toBe('next')
  })

  it.each([true, false])('question preemption during startup keeps a running helper alive (receipts %s)', async (receipts) => {
    const f = fixture()
    f.cli.reply = (message, process) => {
      process.emit(roster({ id: 'bash-1' }))
      process.answer(String(message.uuid), 'started')
    }
    await f.turn()
    const process = f.cli.last
    process.receipts = receipts
    f.cli.reply = undefined
    const abort = new AbortController()
    const second = f.chat({ signal: abort.signal, history: '' })
    await inputs(f.cli, 2)
    // The prompt is queued and Claude has not echoed it yet: this is the startup window.
    abort.abort()
    await expect(second).rejects.toThrow()
    await vi.waitFor(() => expect(process.interrupts).toBe(receipts ? 2 : 1))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(process.closed).toBe(false)
    expect(f.service.hasBackgroundWork('thread')).toBe(true)
  })

  it('closes the process for an aborted, never-started prompt only when Claude cannot cancel it and no helper is running', async () => {
    const { cli, chat, turn } = fixture()
    await turn()
    cli.last.receipts = false
    silent(cli)
    const abort = new AbortController()
    const second = chat({ signal: abort.signal, history: '' })
    await inputs(cli, 2)
    abort.abort()
    await expect(second).rejects.toThrow()
    await vi.waitFor(() => expect(cli.last.closed).toBe(true))
    cli.reply = (message, process) => process.answer(String(message.uuid), 'fresh')
    expect(await chat({ history: '' })).toBe('fresh')
    expect(cli.processes).toHaveLength(2)
  })

  describe('MCP servers go over the process\'s input, never its command line (#358)', () => {
    const URL = 'http://127.0.0.1:9/mcp'
    const mcp = (token: string) => ({ mcp: { url: URL, token } })
    /** A user server with a secret header value, and one with a secret environment value. */
    const withUser = {
      integrations: {
        mcpServers: {
          web: { type: 'http' as const, url: 'https://example.test/mcp', headers: { 'X-Api-Key': 'user-header-secret-358' } },
          files: { type: 'stdio' as const, command: 'files-mcp', env: { API_KEY: 'user-env-secret-358' } }
        },
        proxiedServers: {}, warnings: [], toolRules: {}
      }
    }
    const warnings = () => vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const WINDOWS = process.platform === 'win32'
    /**
     * Said in the name of a test about the startup channel, skipped on Windows: Windows has none, and its own way (the
     * user's servers over the input after Mousse's) has the tests named "Windows".
     */
    const NO_CHANNEL = WINDOWS ? ' [skipped on Windows: no startup channel there; the user\'s servers go over the input]' : ''
    /** Said in the name of the test of Windows' own way, skipped elsewhere (the same code runs there for a user's --mcp-config). */
    const ONLY_WINDOWS = WINDOWS ? '' : ' [skipped: Windows only; elsewhere the test of a user\'s --mcp-config runs this way]'

    it.skipIf(WINDOWS)(`registers Mousse's server over the input before the first prompt and the user's through the startup pipe, with nothing in the options or the environment${NO_CHANNEL}`, async () => {
      const { cli, turn } = fixture()
      await turn({ ...mcp('mousse-token-one'), ...withUser })
      await turn({ ...mcp('mousse-token-one'), ...withUser })
      expect(cli.processes).toHaveLength(1)
      const process = cli.last
      // What the SDK would write on Claude Code's command line, and its environment: no server and no secret. The
      // command line names only the pipe, and the first turn waits for the user's servers at most 3 s.
      expect(process.options.mcpServers).toEqual({})
      // macOS: the process's fourth stream; Linux: a named pipe in a folder of its own.
      expect(process.options.extraArgs?.['mcp-config']).toMatch(globalThis.process.platform === 'darwin' ? /^\/dev\/fd\/3$/ : /\/mousse-mcp-[^/]+\/servers$/)
      expect(process.options.env?.CLAUDE_CODE_MCP_STARTUP_WAIT_MS).toBe('3000')
      expect(JSON.stringify(process.options)).not.toMatch(/mousse-token-one|user-header-secret-358|user-env-secret-358|MOUSSE_MCP_VALUE/)
      // Mousse's own, registered once and waited for; the user's values as they resolved, read from the pipe.
      expect(process.mcpRegistrations).toEqual([{ mousse: { type: 'http', url: URL, headers: { Authorization: 'Bearer mousse-token-one' }, timeout: 60 * 60 * 1000 } }])
      expect(await process.startup).toEqual(withUser.integrations.mcpServers)
    })

    it.runIf(WINDOWS)(`on Windows, Mousse's server is registered over the input before the first prompt and the user's after it, without waiting; nothing is in the options or the environment, a slow user server does not hold the turn, and only a server that failed is named${ONLY_WINDOWS}`, async () => {
      const warn = warnings()
      const { cli, chat, host } = fixture()
      // Claude Code answers the registration of the user's servers only once each has connected or timed out: here,
      // not before the turn has ended.
      let answer!: () => void
      const held = new Promise((resolve) => { answer = () => resolve(undefined) })
      cli.mcpHold = (servers) => 'web' in servers ? held : undefined
      expect(await chat({ ...mcp('mousse-token-one'), ...withUser })).toBe('reply to 1')
      const process = cli.last
      expect(process.options.extraArgs?.['mcp-config']).toBeUndefined()
      expect(process.options.spawnClaudeCodeProcess).toBeUndefined()
      expect(await process.startup).toBeUndefined()
      expect(process.options.mcpServers).toEqual({})
      // The bounds on how long the user's servers can hold Claude Code's first prompt, and no start-up wait.
      expect(process.options.env).toMatchObject({ MCP_TIMEOUT: '10000', MCP_SERVER_CONNECTION_BATCH_SIZE: '16' })
      expect(process.options.env?.CLAUDE_CODE_MCP_STARTUP_WAIT_MS).toBeUndefined()
      expect(JSON.stringify(process.options)).not.toMatch(/mousse-token-one|user-header-secret-358|user-env-secret-358|MOUSSE_MCP_VALUE/)
      expect(process.mcpRegistrations.map((servers) => Object.keys(servers))).toEqual([['mousse'], ['web', 'files', 'mousse']])
      expect(process.mcpRegistrations[1]).toMatchObject({ web: withUser.integrations.mcpServers.web, files: withUser.integrations.mcpServers.files, mousse: process.mcpRegistrations[0]!.mousse })
      // Every server connected: nothing is said. A server that did not is named once.
      answer()
      await later(20)
      expect(host.notice).not.toHaveBeenCalled()
      const failing = new FakeClaudeCli()
      failing.mcpErrors = { files: 'spawn files-mcp ENOENT' }
      const second = fixture({}, failing)
      expect(await second.chat({ ...mcp('mousse-token-one'), ...withUser })).toBe('reply to 1')
      await vi.waitFor(() => expect(second.host.notice).toHaveBeenCalledExactlyOnceWith('thread', 'Claude started this turn without an MCP server: files (could not connect).'))
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(/user-env-secret-358|ENOENT/)
      warn.mockRestore()
    })

    it('where the pipe cannot be used (a launch argument of the user\'s names --mcp-config), the user\'s servers are registered after Mousse\'s and the turn does not wait for them', async () => {
      const cli = new FakeClaudeCli()
      // The fixture's binary, not whatever `claude` is on PATH, with the user's own --mcp-config.
      let home = ''
      const f = fixture({}, cli, undefined, { launchConfig: () => ({ binaryPath: join(home, 'claude'), args: ['--mcp-config', 'mine.json'] }) })
      home = f.home
      // Claude Code answers the second registration only once every server connected; the turn does not wait for it.
      let answer!: () => void
      const held = new Promise((resolve) => { answer = () => resolve(undefined) })
      cli.mcpHold = (servers) => 'web' in servers ? held : undefined
      const turn = f.chat({ ...mcp('mousse-token-one'), ...withUser })
      expect(await turn).toBe('reply to 1')
      const process = cli.last
      expect(process.options.extraArgs?.['mcp-config']).toBe('mine.json')
      expect(await process.startup).toBeUndefined()
      expect(process.mcpRegistrations.map((servers) => Object.keys(servers))).toEqual([['mousse'], ['web', 'files', 'mousse']])
      // Mousse's server is sent again unchanged, so Claude Code keeps it connected; it does not list it as added, and
      // that is no failure: with every server connected, the thread is told nothing.
      expect(process.mcpRegistrations[1]!.mousse).toEqual(process.mcpRegistrations[0]!.mousse)
      answer()
      await later(20)
      expect(f.host.notice).not.toHaveBeenCalled()
    })

    it.each([['a live process', {}], ['a one-shot query', { live: false as const }]])('holds the first prompt until Claude Code has the servers (%s)', async (_, extra) => {
      const f = fixture({}, new FakeClaudeCli(), undefined, extra)
      let open!: () => void
      f.cli.mcpGate = new Promise((resolve) => { open = () => resolve(undefined) })
      const turn = f.chat(mcp('mousse-token-one'))
      await vi.waitFor(() => expect(f.cli.last?.mcpRegistrations).toHaveLength(1))
      await later(30)
      expect(f.cli.last.inputs).toHaveLength(0)
      open()
      expect(await turn).toBe('reply to 1')
      expect(f.cli.last.inputs).toHaveLength(1)
    })

    it('a new credential reaches the running process: the same servers, the new bearer, and its background work keeps running', async () => {
      const f = fixture()
      f.cli.reply = (message, process) => {
        process.emit(roster({ id: 'bash-1' }))
        process.answer(String(message.uuid), 'started')
      }
      await f.turn({ ...mcp('mousse-token-one'), ...withUser })
      const process = f.cli.last
      // What the process has: Mousse's own, and on Windows the user's too (registered over the input after Mousse's).
      const before = process.mcpServers!
      expect(Object.keys(before)).toEqual(WINDOWS ? ['web', 'files', 'mousse'] : ['mousse'])
      const sent = process.mcpRegistrations.length
      f.cli.reply = (message, self) => self.answer(String(message.uuid), 'renewed')
      // Background work is running: a new credential no longer needs a new process, so the turn is not refused.
      expect(await f.turn({ ...mcp('mousse-token-two'), ...withUser })).toBe('renewed')
      expect(f.cli.processes).toHaveLength(1)
      expect(process.closed).toBe(false)
      // One registration: the same servers (the user's kept, unchanged, where they came over the input), the new bearer.
      expect(process.mcpRegistrations).toHaveLength(sent + 1)
      expect(process.mcpServers).toEqual({ ...before, mousse: { ...(before.mousse as object), headers: { Authorization: 'Bearer mousse-token-two' } } })
      // The same credential again sends nothing.
      await f.turn({ ...mcp('mousse-token-two'), ...withUser })
      expect(process.mcpRegistrations).toHaveLength(sent + 1)
    })

    it('a new credential the process cannot take: a new process when it is idle, a refusal naming it while work runs', async () => {
      const warn = warnings()
      const idle = fixture()
      await idle.turn(mcp('mousse-token-one'))
      idle.cli.last.mcpErrors = { mousse: 'unauthorized' }
      expect(await idle.turn(mcp('mousse-token-two'))).toBe('reply to 1')
      expect(idle.cli.processes).toHaveLength(2)
      expect(idle.cli.processes[0].closed).toBe(true)
      expect(idle.cli.last.mcpServers).toMatchObject({ mousse: { headers: { Authorization: 'Bearer mousse-token-two' } } })

      const busy = fixture()
      busy.cli.reply = (message, process) => {
        process.emit(roster({ id: 'bash-1' }))
        process.answer(String(message.uuid), 'started')
      }
      await busy.turn(mcp('mousse-token-one'))
      busy.cli.last.mcpErrors = { mousse: 'unauthorized' }
      await expect(busy.turn(mcp('mousse-token-two'))).rejects.toMatchObject({ code: 'claude_background_work_blocks_change', message: expect.stringContaining('could not take Mousse\'s new credential in place') })
      expect(busy.cli.processes).toHaveLength(1)
      // Unknown now: the next turn registers it again, and a process that takes it runs the turn.
      busy.cli.last.mcpErrors = {}
      busy.cli.reply = (message, self) => self.answer(String(message.uuid), 'renewed')
      expect(await busy.turn(mcp('mousse-token-two'))).toBe('renewed')
      expect(busy.cli.last.mcpServers).toMatchObject({ mousse: { headers: { Authorization: 'Bearer mousse-token-two' } } })
      warn.mockRestore()
    })

    it.each([['a live process', {}], ['a one-shot query', { live: false as const }]])('a Mousse server Claude Code cannot attach fails the turn with an error naming the cause, before any prompt, and ends the process tree (%s)', async (_, extra) => {
      const warn = warnings()
      const causes = {
        error: /^Mousse's tools could not be attached to Claude Code, so this turn did not start\. Claude Code could not connect to Mousse's MCP server; try again\.$/,
        unsupported: /update Claude Code/,
        ended: /Claude Code ended before Mousse's MCP server was attached/
      }
      for (const failure of ['error', 'unsupported', 'ended'] as const) {
        const cli = new FakeClaudeCli()
        cli.pid = 4343
        const reap = vi.fn(async () => 'ended' as const)
        const f = fixture({}, cli, undefined, { ...extra, reap })
        if (failure === 'error') f.cli.mcpErrors = { mousse: 'HTTP 401 for Authorization: Bearer mousse-token-one' }
        else f.cli.mcpFail = failure === 'unsupported' ? 'unsupported' : 'throw'
        const error = await f.chat({ ...mcp('mousse-token-one'), ...withUser }).catch((caught: unknown) => caught)
        expect(error).toMatchObject({ code: 'claude_mcp_unavailable', message: expect.stringMatching(causes[failure]) })
        // "Update Claude Code" only when Claude Code lacks the request.
        if (failure !== 'unsupported') expect((error as Error).message).not.toMatch(/update Claude Code/)
        expect(f.cli.last.inputs).toHaveLength(0)
        await vi.waitFor(() => expect(f.cli.last.closed).toBe(true))
        // The process and what it started (stdio servers it was connecting) are ended, as every other close does.
        expect(reap).toHaveBeenCalledExactlyOnceWith(4343, expect.anything())
      }
      // Logged by server name only: Claude Code's error can repeat a header.
      const logged = JSON.stringify(warn.mock.calls)
      expect(logged).toContain('mousse')
      expect(logged).not.toMatch(/mousse-token-one|user-header-secret-358|user-env-secret-358|HTTP 401/)
      warn.mockRestore()
    })

    it.each([['a live process', {}], ['a one-shot query', { live: false as const }]])('a Stop while Claude Code connects Mousse\'s server ends the process tree (%s)', async (_, extra) => {
      const cli = new FakeClaudeCli()
      cli.pid = 4343
      cli.mcpFail = 'hang'
      const reap = vi.fn(async () => 'ended' as const)
      const f = fixture({}, cli, undefined, { ...extra, reap })
      const stop = new AbortController()
      const turn = f.chat({ ...mcp('mousse-token-one'), signal: stop.signal })
      await vi.waitFor(() => expect(cli.last?.mcpRegistrations).toHaveLength(1))
      stop.abort()
      await expect(turn).rejects.toThrow()
      expect(cli.last.inputs).toHaveLength(0)
      await vi.waitFor(() => expect(reap).toHaveBeenCalledExactlyOnceWith(4343, expect.anything()))
    })

    /** Claude Code's words (2.1.291) when `disableSideloadFlags` refuses `--mcp-config` servers, and its exit. */
    const SIDELOAD_REFUSAL = 'Error: --mcp-config is not allowed on this machine. Plugins, custom agents, and MCP servers can only be loaded from sources your administrator has approved. Ask your administrator to remove disableSideloadFlags from managed settings, or use an approved marketplace / settings file instead.\n'

    // Claude Code refuses only servers given at its start (`--mcp-config`); Windows gives none there, and its policy case
    // is the test after these (a policy Mousse sees before the start).
    it.skipIf(WINDOWS).each([['a live process', {}], ['a one-shot query', { live: false as const }]])(`a Claude Code whose policy refuses the user's servers at its start: the turn starts again with Mousse's own only, the thread is told once, and later starts leave them out (%s)${NO_CHANNEL}`, async (_, extra) => {
      const warn = warnings()
      const cli = new FakeClaudeCli()
      cli.startupRefusal = SIDELOAD_REFUSAL
      const f = fixture({}, cli, undefined, extra)
      expect(await f.chat({ ...mcp('mousse-token-one'), ...withUser })).toBe('reply to 1')
      expect(cli.processes).toHaveLength(2)
      // The refused process got the user's servers at its start and ended; the one that ran the turn has Mousse's own only.
      expect(cli.processes[0]!.inputs).toHaveLength(0)
      expect(cli.processes[1]!.options.extraArgs?.['mcp-config']).toBeUndefined()
      expect(cli.processes[1]!.mcpRegistrations.map((servers) => Object.keys(servers))).toEqual([['mousse']])
      expect(f.host.notice).toHaveBeenCalledExactlyOnceWith('thread', 'This computer\'s Claude Code policy does not allow added MCP servers, so Claude started without your servers: web, files. Mousse\'s own tools are attached.')
      // Never around the policy by another way: a later start sends them neither at its start nor over its input.
      f.service.stopThread('thread')
      expect(await f.chat({ ...mcp('mousse-token-one'), ...withUser })).toBe('reply to 1')
      expect(cli.last.options.extraArgs?.['mcp-config']).toBeUndefined()
      expect(cli.last.mcpRegistrations.map((servers) => Object.keys(servers))).toEqual([['mousse']])
      expect(f.host.notice).toHaveBeenCalledTimes(1)
      expect(JSON.stringify([f.host.notice.mock.calls, warn.mock.calls])).not.toMatch(/user-header-secret-358|user-env-secret-358|mousse-token-one/)
      warn.mockRestore()
    })

    it('a policy Mousse can see before the start (the managed settings) leaves the user\'s servers out of every way, Windows\' included', async () => {
      const cli = new FakeClaudeCli()
      // The user's own --mcp-config: the user's servers would go over the input, which Claude Code does not check.
      let home = ''
      const f = fixture({}, cli, undefined, { mcpPolicy: () => true, launchConfig: () => ({ binaryPath: join(home, 'claude'), args: ['--mcp-config', 'mine.json'] }) })
      home = f.home
      expect(await f.turn({ ...mcp('mousse-token-one'), ...withUser })).toBe('reply to 1')
      expect(cli.processes).toHaveLength(1)
      expect(cli.last.mcpRegistrations.map((servers) => Object.keys(servers))).toEqual([['mousse']])
      expect(f.host.notice).toHaveBeenCalledExactlyOnceWith('thread', expect.stringContaining('policy does not allow added MCP servers'))
    })

    // About the servers read at the start; on Windows a user server Claude Code cannot take is named in the thread and
    // the turn runs (the Windows test above).
    it.skipIf(WINDOWS)(`a start Claude Code ended because it could not read its servers says so, with what it wrote, redacted${NO_CHANNEL}`, async () => {
      const warn = warnings()
      const cli = new FakeClaudeCli()
      cli.startupRefusal = 'Error: Invalid MCP configuration:\nmcpServers.web.headers.X-Api-Key: bad value user-header-secret-358\n'
      const f = fixture({}, cli)
      const error = await f.chat({ ...mcp('mousse-token-one'), ...withUser }).catch((caught: unknown) => caught)
      expect(error).toMatchObject({ code: 'claude_mcp_unavailable', message: expect.stringContaining('Claude Code could not read the MCP servers Mousse gave it at its start, and ended. Claude Code said: Error: Invalid MCP configuration:') })
      expect((error as Error).message).not.toMatch(/user-header-secret-358|try again/)
      expect(cli.processes).toHaveLength(1)
      warn.mockRestore()
    })

    it('a value holding `${` reaches Claude Code so that its expansion gives it back as Mousse resolved it, and the variable it uses is never in its environment', async () => {
      let home = ''
      const f = fixture({}, new FakeClaudeCli(), undefined, { launchConfig: () => ({ binaryPath: join(home, 'claude'), args: ['--mcp-config', 'mine.json'], env: { MOUSSE_LITERAL_DOLLAR: 'x' } }) })
      home = f.home
      const integrations = { ...withUser.integrations, mcpServers: { web: { type: 'http' as const, url: 'https://example.test/mcp', headers: { 'X-Api-Key': 'a-${ANTHROPIC_API_KEY}-b' } } } }
      await f.turn({ ...mcp('mousse-token-one'), integrations })
      const process = f.cli.last
      // Over the input Claude Code expands a header once: the value is sent escaped once.
      expect(process.mcpRegistrations[1]!.web).toEqual({ type: 'http', url: 'https://example.test/mcp', headers: { 'X-Api-Key': 'a-${MOUSSE_LITERAL_DOLLAR:-$}{ANTHROPIC_API_KEY}-b' } })
      expect(process.options.env?.MOUSSE_LITERAL_DOLLAR).toBeUndefined()
    })

    it('the user\'s servers a turn started without are named once in the thread, and the turn runs', async () => {
      const warn = warnings()
      const f = fixture()
      const init = (servers: Array<{ name: string; status: string }>) => ({ type: 'system', subtype: 'init', session_id: SESSION, mcp_servers: servers })
      f.cli.reply = (message, process) => {
        process.emit(init([{ name: 'web', status: 'failed' }, { name: 'files', status: 'pending' }, { name: 'mousse', status: 'connected' }, { name: 'own-settings-server', status: 'failed' }]))
        process.answer(String(message.uuid), 'ran')
      }
      expect(await f.turn({ ...mcp('mousse-token-one'), ...withUser })).toBe('ran')
      expect(f.host.notice).toHaveBeenCalledExactlyOnceWith('thread', 'Claude started this turn without some MCP servers: files (still starting; it is offered once it has connected); web (could not connect).')
      // The same process says it once; a new state is said again.
      expect(await f.turn({ ...mcp('mousse-token-one'), ...withUser })).toBe('ran')
      expect(f.host.notice).toHaveBeenCalledTimes(1)
      f.cli.reply = (message, process) => {
        process.emit(init([{ name: 'files', status: 'failed' }]))
        process.answer(String(message.uuid), 'ran')
      }
      expect(await f.turn({ ...mcp('mousse-token-one'), ...withUser })).toBe('ran')
      expect(f.host.notice).toHaveBeenLastCalledWith('thread', 'Claude started this turn without an MCP server: files (could not connect).')
      expect(JSON.stringify(f.host.notice.mock.calls)).not.toMatch(/user-header-secret-358|user-env-secret-358/)
      warn.mockRestore()
    })

    it('a server Mousse runs in process that fails, or a Claude Code that cannot take servers on a turn without Mousse\'s, is named in the thread, and the turn runs', async () => {
      const warn = warnings()
      const proxied = { integrations: { mcpServers: {}, proxiedServers: { linear: { tools: [{ name: 'issues' }], call: vi.fn() } }, warnings: [], toolRules: {} } }
      const f = fixture()
      f.cli.mcpErrors = { linear: 'connect failed' }
      expect(await f.turn({ ...mcp('mousse-token-one'), ...proxied })).toBe('reply to 1')
      expect(f.host.notice).toHaveBeenCalledExactlyOnceWith('thread', 'Claude started this turn without an MCP server: linear (could not connect).')
      const old = fixture()
      old.cli.mcpFail = 'unsupported'
      expect(await old.turn(proxied)).toBe('reply to 1')
      expect(old.host.notice).toHaveBeenCalledExactlyOnceWith('thread', 'Claude started this turn without an MCP server: linear (could not connect).')
      expect(JSON.stringify(warn.mock.calls)).toContain('took none of these MCP servers')
      warn.mockRestore()
    })

    it('a token renewed for the same tools keeps the process; a change of the tools Mousse offers (access level or policy) starts a new one', async () => {
      const f = fixture()
      const attach = (token: string, tools?: string) => ({ mcp: { url: URL, token, ...(tools ? { tools } : {}) } })
      await f.turn(attach('mousse-token-one'))
      await f.turn(attach('mousse-token-two'))
      expect(f.cli.processes).toHaveLength(1)
      await f.turn(attach('mousse-token-three', 'access:read'))
      expect(f.cli.processes).toHaveLength(2)
      expect(f.cli.processes[0]!.closed).toBe(true)
      expect(f.cli.last.mcpServers).toMatchObject({ mousse: { headers: { Authorization: 'Bearer mousse-token-three' } } })
      // While background work runs, the change is refused, naming it.
      f.cli.reply = (message, process) => {
        process.emit(roster({ id: 'bash-1' }))
        process.answer(String(message.uuid), 'started')
      }
      await f.turn(attach('mousse-token-three', 'access:read'))
      await expect(f.turn(attach('mousse-token-four', 'access:manage'))).rejects.toMatchObject({ code: 'claude_background_work_blocks_change', message: expect.stringContaining('The Mousse server or its tools changed') })
    })
  })

  it('applies new integrations when the process restarts: now when it is idle, later when background work keeps it', async () => {
    const f = fixture()
    const withServer = (name: string) => ({
      integrations: { mcpServers: { [name]: { type: 'stdio' as const, command: 'srv' } }, proxiedServers: {}, env: {}, warnings: [], toolRules: {} }
    })
    await f.turn(withServer('one'))
    await f.turn(withServer('two'))
    expect(f.cli.processes).toHaveLength(2)
    f.cli.reply = (message, process) => {
      process.emit(roster({ id: 'bash-1' }))
      process.answer(String(message.uuid), 'started')
    }
    await f.turn(withServer('two'))
    f.cli.reply = (message, process) => process.answer(String(message.uuid), 'again')
    // Background work is pending: the integrations change waits for the process to end.
    expect(await f.turn(withServer('three'))).toBe('again')
    expect(f.cli.processes).toHaveLength(2)
  })

  it("a process under Mousse's client name switches to Auto in place, keeping its name", async () => {
    for (const name of ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_ENTRYPOINT']) vi.stubEnv(name, undefined)
    const f = fixture()
    await f.turn({ permissionMode: 'full' })
    await f.turn({ permissionMode: 'auto' })
    expect(f.cli.processes).toHaveLength(1)
    expect(f.cli.last.options.env?.CLAUDE_CODE_ENTRYPOINT).toBe('mousse')
    expect(f.cli.last.permissionModes.at(-1)).toBe('auto')
  })

  it('moves a steer into the live query as an immediate message and never interrupts, so helpers keep running', async () => {
    const { cli, service, chat, host } = fixture()
    silent(cli)
    const drainSteer = vi.fn<() => string | undefined>().mockReturnValueOnce('also do X').mockReturnValue(undefined)
    const onSteer = vi.fn()
    let ended = false
    const turn = chat({ drainSteer, onSteer }).finally(() => { ended = true })
    await inputs(cli, 1)
    const process = cli.last
    const first = process.uuid(0)
    process.emit(roster({ id: 'bash-1' }), textDelta('working', first))
    await inputs(cli, 2)
    expect(process.inputs[1]).toMatchObject({ priority: 'now' })
    expect(process.text(1)).toContain('also do X')
    // No foreground subagent: nothing is moved. The move with no id would also move a running command (#874).
    expect(process.backgroundCalls).toEqual([])
    expect(process.interrupts).toBe(0)
    // The interrupt the steer causes ends no run; the run ends at the steer turn's own result.
    process.emit(resultFrame({ uuids: [first], terminalReason: 'aborted_streaming', queued: 1 }))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(ended).toBe(false)
    const steerUuid = process.uuid(1)
    process.emit(messageStart(steerUuid), textDelta('after steer', steerUuid), resultFrame({ uuids: [steerUuid], text: 'after steer' }))
    expect(await turn).toBe('working\n\nafter steer')
    expect(onSteer).toHaveBeenCalledExactlyOnceWith('also do X')
    expect(service.hasBackgroundWork('thread')).toBe(true)
    expect(host.backgroundWork).toHaveBeenCalledExactlyOnceWith('thread', true)
  })

  it('a steer takes its place in the reply where the next message starts, after the words the cut message still sent', async () => {
    const { cli, chat } = fixture()
    silent(cli)
    const events: string[] = []
    const drainSteer = vi.fn<() => string | undefined>().mockReturnValueOnce('also do X').mockReturnValue(undefined)
    const onSteer = vi.fn((text: string) => void events.push(`steer:${text}`))
    const onText = vi.fn((text: string) => void events.push(`text:${text}`))
    const turn = chat({ drainSteer, onSteer, onText })
    await inputs(cli, 1)
    const process = cli.last
    const first = process.uuid(0)
    process.emit(textDelta('working', first))
    await inputs(cli, 2)
    // Pushed, but Claude Code has not cut the message it is writing yet: the steer has no place in the reply yet.
    expect(onSteer).not.toHaveBeenCalled()
    process.emit(textDelta(' tail', first), resultFrame({ uuids: [first], terminalReason: 'aborted_streaming', queued: 1 }))
    const steerUuid = process.uuid(1)
    process.emit(messageStart(steerUuid), textDelta('after steer', steerUuid), resultFrame({ uuids: [steerUuid], text: 'after steer' }))
    expect(await turn).toBe('working tail\n\nafter steer')
    expect(events).toEqual(['text:working', 'text:working tail', 'steer:also do X', 'text:working tail\n\nafter steer'])
  })

  it("hands the open run the process's first frame and a retry, but no retry while background agents run", async () => {
    const hooks = { backgroundWork: vi.fn(), continuationStarted: vi.fn(), ended: vi.fn() }
    const session = new LiveSession('thread', hooks)
    const cli = new FakeClaudeCli()
    silent(cli)
    session.attach(cli.query({ prompt: session.queue, options: {} as never }))
    const seen: Array<Record<string, unknown>> = []
    const run = session.beginRun((message) => seen.push(message as unknown as Record<string, unknown>))
    session.push(run, { type: 'user', message: { role: 'user', content: 'go' }, parent_tool_use_id: null, session_id: '' })
    await vi.waitFor(() => expect(cli.last.inputs).toHaveLength(1))
    const retry = (attempt: number) => ({ type: 'system', subtype: 'api_retry', attempt, max_retries: 10, retry_delay_ms: 500, error_status: 529, error: 'overloaded', session_id: SESSION })
    cli.last.emit({ type: 'system', subtype: 'init', session_id: SESSION }, retry(1))
    await vi.waitFor(() => expect(seen.map((frame) => `${frame.subtype}${frame.attempt ?? ''}`)).toEqual(['init', 'api_retry1']))
    // A background agent is listed: a retry that names no agent may be its own, so the turn is not told.
    cli.last.emit(roster({ id: 'agent-1', type: 'local_agent' }), retry(2))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(seen.filter((frame) => frame.subtype === 'api_retry').map((frame) => frame.attempt)).toEqual([1])
    session.close()
  })

  it('a steered run whose result already arrived is not steered: the text stays with the orchestrator', async () => {
    const hooks = { backgroundWork: vi.fn(), continuationStarted: vi.fn(), ended: vi.fn() }
    const session = new LiveSession('thread', hooks)
    const process = new FakeClaudeCli()
    session.attach(process.query({ prompt: session.queue, options: {} as never }))
    const run = session.beginRun(() => undefined)
    session.push(run, { type: 'user', message: { role: 'user', content: 'go' }, parent_tool_use_id: null, session_id: '' })
    await vi.waitFor(() => expect(process.last.inputs).toHaveLength(1))
    // (the default fake answers and ends the run)
    await run.done
    expect(await session.steer(run, 'too late')).toBe(false)
    expect(process.last.inputs).toHaveLength(1)
    session.close()
  })

  it('follows a change of the thread\'s permission mode from the next turn, on the same process', async () => {
    const { cli, turn } = fixture()
    await turn({ permissionMode: 'ask' })
    const process = cli.last
    expect(process.options.permissionMode).toBe('default')
    // A live query can later switch to bypass, so it starts with the flag.
    expect(process.options.allowDangerouslySkipPermissions).toBe(true)
    const hook = (name: string) => process.options.hooks!.PreToolUse![0].hooks[0](
      { hook_event_name: 'PreToolUse', tool_use_id: 't', tool_name: name, tool_input: {} } as never, 't', { signal: new AbortController().signal }
    )
    expect(await hook('Bash')).toMatchObject({ hookSpecificOutput: { permissionDecision: 'ask' } })
    expect(await hook('Edit')).toMatchObject({ hookSpecificOutput: { permissionDecision: 'ask' } })
    await turn({ permissionMode: 'accept_edits' })
    expect(process.permissionModes).toEqual(['acceptEdits'])
    // The hook reads the turn that is running now: commands still ask, edits no longer do.
    expect(await hook('PowerShell')).toMatchObject({ hookSpecificOutput: { permissionDecision: 'ask' } })
    expect(await hook('Edit')).toEqual({})
    await turn({ permissionMode: 'full' })
    expect(process.permissionModes).toEqual(['acceptEdits', 'bypassPermissions'])
    expect(await hook('Bash')).toEqual({})
    expect(cli.processes).toHaveLength(1)
  })

  it('never lets a live query bypass when Claude Code\'s settings forbid it', async () => {
    const f = fixture()
    mkdirSync(join(f.home, '.claude'), { recursive: true })
    writeFileSync(join(f.home, '.claude', 'settings.local.json'), JSON.stringify({ permissions: { disableBypassPermissionsMode: 'disable' } }))
    await f.turn({ permissionMode: 'full' })
    const process = f.cli.last
    expect(process.options.permissionMode).toBe('acceptEdits')
    expect(process.options.allowDangerouslySkipPermissions).toBeUndefined()
    const hook = await process.options.hooks!.PreToolUse![0].hooks[0](
      { hook_event_name: 'PreToolUse', tool_use_id: 't', tool_name: 'Bash', tool_input: {} } as never, 't', { signal: new AbortController().signal }
    )
    expect(hook).toMatchObject({ hookSpecificOutput: { permissionDecision: 'ask' } })
  })

  it('keeps the read-only policy of a child on a live query', async () => {
    const { cli, turn } = fixture()
    await turn({ child: { readOnly: true } })
    const process = cli.last
    expect(process.options.permissionMode).toBe('default')
    expect(process.options.allowDangerouslySkipPermissions).toBeUndefined()
    const decision = await process.options.canUseTool!('Bash', { command: 'rm x' }, { signal: new AbortController().signal } as never)
    expect(decision).toMatchObject({ behavior: 'deny', message: expect.stringContaining('read-only') })
  })
})

describe('background work', () => {
  /** A turn that started a shell and finished; the shell is still running. */
  const withHelper = async (f: ReturnType<typeof fixture>, id = 'bash-1') => {
    f.cli.reply = (message, process) => {
      process.emit(roster({ id }))
      process.answer(String(message.uuid), 'started it')
    }
    expect(await f.turn()).toBe('started it')
    f.cli.reply = undefined
  }

  it('a helper outlives the turn, and the result reaches the parent through a continuation turn', async () => {
    const f = fixture()
    const events: string[] = []
    f.host.continuationStarted.mockImplementation((threadId, info) => {
      events.push(`wake ${info.taskIds.join(',')}`)
      void f.service.chat({ threadId, cwd: f.home, model: 'sonnet', prompt: '', continuation: true, onText: () => undefined }).then((text) => {
        events.push(`continuation ${text}`)
        f.service.commitConversation(threadId, '')
      })
    })
    await withHelper(f)
    expect(f.service.hasBackgroundWork('thread')).toBe(true)
    const process = f.cli.last
    // The helper finished long after the turn; Claude starts a turn of its own to read the report.
    process.emit(notification('bash-1'), textDelta('The build passed.'), resultFrame({ text: 'The build passed.', origin: 'task-notification' }))
    await vi.waitFor(() => expect(events).toContain('continuation The build passed.'))
    expect(events[0]).toBe('wake bash-1')
    expect(f.cli.processes).toHaveLength(1)
    // The notification is consumed and committed with the continuation run.
    await vi.waitFor(() => expect(f.service.hasBackgroundWork('thread')).toBe(false))
    expect(f.host.backgroundWork.mock.calls).toEqual([['thread', true], ['thread', false]])
  })

  it('names each background task from the roster, and reports none once they are done', async () => {
    const f = fixture()
    f.cli.reply = (message, process) => {
      process.emit(roster({ id: 'bash-1' }, { id: 'agent-1', type: 'local_agent' }, { id: 'watch-1', type: 'local_bash', ambient: true }))
      process.answer(String(message.uuid), 'started them')
    }
    await f.turn()
    // The ambient watcher is not work; the rest are named as Claude described them.
    expect(f.host.backgroundTasks).toHaveBeenLastCalledWith('thread', [
      { id: 'bash-1', kind: 'shell', description: 'task bash-1', stoppable: true },
      { id: 'agent-1', kind: 'agent', description: 'task agent-1', stoppable: true }
    ])
    f.cli.reply = (message, process) => {
      process.emit(notification('bash-1'), notification('agent-1'))
      process.answer(String(message.uuid), 'read them')
    }
    await f.turn()
    await vi.waitFor(() => expect(f.host.backgroundTasks).toHaveBeenLastCalledWith('thread', []))
  })
  it('a task carries the command of the call that started it, and when that call came', async () => {
    const f = fixture()
    const before = Date.now()
    const long = `echo ${'x'.repeat(8_000)}`
    // The order Claude Code 0.2.111 writes them in: the call, the roster that lists its task, then the task's start.
    f.cli.reply = (message, process) => {
      process.emit(
        toolUse('call-1', 'Bash', { command: 'npm test -- --watch=false', run_in_background: true }),
        toolUse('call-2', 'Monitor', { command: 'tail -f build.log | grep --line-buffered ERROR' }),
        toolUse('call-3', 'Agent', { prompt: 'look into it', run_in_background: true }),
        toolUse('call-4', 'Bash', { command: long, run_in_background: true }),
        // A foreground command: not listed yet, but Claude may move it to the background later.
        toolUse('call-5', 'Bash', { command: 'sleep 600' }),
        roster({ id: 'bash-1' }, { id: 'watch-1' }, { id: 'agent-1', type: 'local_agent' }, { id: 'bash-4' }),
        taskStarted('call-1', 'bash-1'), taskStarted('call-2', 'watch-1'), taskStarted('call-3', 'agent-1'), taskStarted('call-4', 'bash-4'),
        taskStarted('call-5', 'bash-5', { is_backgrounded: false })
      )
      process.answer(String(message.uuid), 'started them')
    }
    await f.turn()
    const listed = () => new Map((f.host.backgroundTasks.mock.lastCall?.[1] ?? []).map((task) => [task.id, task]))
    await vi.waitFor(() => expect(listed().get('agent-1')?.startedAt).toBeDefined())
    expect(listed().get('bash-1')?.command).toBe('npm test -- --watch=false')
    expect(listed().get('watch-1')?.command).toBe('tail -f build.log | grep --line-buffered ERROR')
    // An agent has no command; one too long to carry whole carries none, rather than a cut one.
    expect(listed().get('agent-1')?.command).toBeUndefined()
    expect(listed().get('bash-4')).toMatchObject({ id: 'bash-4', stoppable: true })
    expect(listed().get('bash-4')?.command).toBeUndefined()
    for (const task of listed().values()) {
      const at = Date.parse(task.startedAt ?? '')
      expect(at).toBeGreaterThanOrEqual(before)
      expect(at).toBeLessThanOrEqual(Date.now())
    }

    // The foreground command moves to the background: its line has its command too.
    f.cli.last.emit(roster({ id: 'bash-1' }, { id: 'watch-1' }, { id: 'agent-1', type: 'local_agent' }, { id: 'bash-4' }, { id: 'bash-5' }))
    await vi.waitFor(() => expect(listed().get('bash-5')?.command).toBe('sleep 600'))
  })

  it('a task\'s start is when Claude asked for its call, not when Claude said the task started', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-07T10:00:00.000Z'))
    const f = fixture()
    f.cli.reply = (message, process) => {
      process.emit(toolUse('call-1', 'Bash', { command: 'npm run build' }))
      process.answer(String(message.uuid), 'building')
    }
    await f.turn()
    // Claude Code says a task started some seconds into its command, and lists it then.
    vi.setSystemTime(new Date('2026-12-07T10:00:05.000Z'))
    f.cli.last.emit(roster({ id: 'bash-1' }), taskStarted('call-1', 'bash-1'))
    await vi.waitFor(() => expect(f.host.backgroundTasks.mock.lastCall?.[1][0]).toMatchObject({ command: 'npm run build', startedAt: '2026-12-07T10:00:00.000Z' }))
  })

  it('a listed task keeps its command however many other tasks start after it', async () => {
    const f = fixture()
    f.cli.reply = (message, process) => {
      process.emit(toolUse('call-bg', 'Bash', { command: 'sleep 999', run_in_background: true }), roster({ id: 'bash-bg' }), taskStarted('call-bg', 'bash-bg'))
      process.answer(String(message.uuid), 'started it')
    }
    await f.turn()
    // More foreground commands than the session remembers, each with a task of its own.
    const many = Array.from({ length: 70 }, (_, n) => [toolUse(`call-${n}`, 'Bash', { command: `echo ${n}` }), taskStarted(`call-${n}`, `fg-${n}`, { is_backgrounded: false })]).flat()
    f.cli.last.emit(...many, roster({ id: 'bash-bg' }, { id: 'fg-69' }))
    await vi.waitFor(() => expect(f.host.backgroundTasks.mock.lastCall?.[1].map((task) => task.id)).toEqual(['bash-bg', 'fg-69']))
    expect(f.host.backgroundTasks.mock.lastCall?.[1].map((task) => task.command)).toEqual(['sleep 999', 'echo 69'])
  })

  it('reports no background task once the process ends with tasks still listed', async () => {
    const f = fixture()
    await withHelper(f)
    expect(f.host.backgroundTasks).toHaveBeenLastCalledWith('thread', [{ id: 'bash-1', kind: 'shell', description: 'task bash-1', stoppable: true }])
    expect(f.service.stopThread('thread')).toBe('stopped')
    await vi.waitFor(() => expect(f.host.backgroundTasks).toHaveBeenLastCalledWith('thread', []))
  })

  it('a task Claude no longer lists, or that reported, shows as finished until its result is read, with no Stop', async () => {
    const f = fixture()
    f.cli.reply = (message, process) => {
      process.emit(roster({ id: 'bash-1' }, { id: 'bash-2' }))
      process.answer(String(message.uuid), 'started them')
    }
    await f.turn()
    // bash-1 left the roster: it finished, and its notification is still on its way.
    f.cli.last.emit(roster({ id: 'bash-2' }))
    await vi.waitFor(() => expect(f.host.backgroundTasks).toHaveBeenLastCalledWith('thread', [
      { id: 'bash-1', kind: 'shell', description: 'task bash-1', ended: true },
      { id: 'bash-2', kind: 'shell', description: 'task bash-2', stoppable: true }
    ]))
    // bash-2 reported before any roster said so: finished too.
    f.cli.last.emit(notification('bash-2'))
    await vi.waitFor(() => expect(f.host.backgroundTasks.mock.lastCall?.[1].find((task) => task.id === 'bash-2')).toMatchObject({ ended: true }))
    expect(f.host.backgroundTasks.mock.lastCall?.[1].every((task) => !task.stoppable)).toBe(true)
    expect(f.service.hasBackgroundWork('thread')).toBe(true)
  })

  it('a task Claude took the stop of but never reports ended is offered a Stop again after a while', async () => {
    const f = fixture({ interruptTimeoutMs: 20 })
    await withHelper(f)
    f.cli.last.stopTaskReports = false
    expect(await f.service.stopBackgroundTask('thread', 'bash-1')).toBe('stopped')
    expect(f.host.backgroundTasks).toHaveBeenLastCalledWith('thread', [{ id: 'bash-1', kind: 'shell', description: 'task bash-1', stopping: true }])
    await vi.waitFor(() => expect(f.host.backgroundTasks).toHaveBeenLastCalledWith('thread', [{ id: 'bash-1', kind: 'shell', description: 'task bash-1', stoppable: true }]))
    expect(f.service.hasLiveProcess('thread')).toBe(true)
  })

  it('a stop Claude refuses, or does not answer in time, fails and leaves the task as it was', async () => {
    const f = fixture({ interruptTimeoutMs: 30 })
    await withHelper(f)
    const process = f.cli.last
    process.stopTaskFails = true
    await expect(f.service.stopBackgroundTask('thread', 'bash-1')).rejects.toThrow(/no task bash-1/)
    expect(f.host.backgroundTasks).toHaveBeenLastCalledWith('thread', [{ id: 'bash-1', kind: 'shell', description: 'task bash-1', stoppable: true }])
    // Claude never answers: the stop gives up at the deadline, and the process and its task go on.
    process.stopTaskFails = false
    process.stopTaskGate = new Promise(() => undefined)
    await expect(f.service.stopBackgroundTask('thread', 'bash-1')).rejects.toThrow(/did not answer the stop in time/)
    expect(f.host.backgroundTasks).toHaveBeenLastCalledWith('thread', [{ id: 'bash-1', kind: 'shell', description: 'task bash-1', stoppable: true }])
    expect(f.service.hasLiveProcess('thread')).toBe(true)
  })

  it('stops one background task by Claude\'s own stop, leaving the process and the other task running', async () => {
    const f = fixture()
    f.cli.reply = (message, process) => {
      process.emit(roster({ id: 'bash-1' }, { id: 'bash-2' }))
      process.answer(String(message.uuid), 'started them')
    }
    await f.turn()
    const process = f.cli.last
    let answer!: () => void
    process.stopTaskGate = new Promise((resolve) => { answer = resolve })
    const stopped = f.service.stopBackgroundTask('thread', 'bash-1')
    // While the stop is on its way, it shows as stopping and is not offered again: a second click sends nothing.
    await vi.waitFor(() => expect(f.host.backgroundTasks.mock.lastCall?.[1]).toEqual([
      { id: 'bash-1', kind: 'shell', description: 'task bash-1', stopping: true },
      { id: 'bash-2', kind: 'shell', description: 'task bash-2', stoppable: true }
    ]))
    expect(await f.service.stopBackgroundTask('thread', 'bash-1')).toBe('not_active')
    answer()
    expect(await stopped).toBe('stopped')
    expect(process.stoppedTasks).toEqual(['bash-1'])
    // Claude reports it stopped: it is no longer owed; the other task and the process go on.
    await vi.waitFor(() => expect(f.host.backgroundTasks).toHaveBeenLastCalledWith('thread', [{ id: 'bash-2', kind: 'shell', description: 'task bash-2', stoppable: true }]))
    expect(f.service.hasLiveProcess('thread')).toBe(true)
    expect(f.cli.processes).toHaveLength(1)
    // A task it does not run, or one already gone, is not stopped.
    expect(await f.service.stopBackgroundTask('thread', 'bash-1')).toBe('not_active')
    expect(await f.service.stopBackgroundTask('thread', 'nope')).toBe('not_active')
    expect(await f.service.stopBackgroundTask('other-thread', 'bash-2')).toBe('not_active')
    expect(process.stoppedTasks).toEqual(['bash-1'])
  })
  it('an empty roster before the notification does not end the obligation', async () => {
    const f = fixture()
    await withHelper(f)
    f.cli.last.emit(roster())
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(f.service.hasBackgroundWork('thread')).toBe(true)
    expect(f.host.backgroundWork).toHaveBeenCalledTimes(1)
  })

  it('a helper that finishes during the turn is consumed there and discharged when the turn commits, with no continuation', async () => {
    const f = fixture()
    f.cli.reply = (message, process) => {
      process.emit(roster({ id: 'agent-1', type: 'local_agent' }), notification('agent-1'))
      process.answer(String(message.uuid), 'agent said hi')
    }
    const text = await f.chat()
    expect(text).toBe('agent said hi')
    // Still owed until the turn commits.
    expect(f.service.hasBackgroundWork('thread')).toBe(true)
    f.service.commitConversation('thread', '')
    expect(f.service.hasBackgroundWork('thread')).toBe(false)
    expect(f.host.continuationStarted).not.toHaveBeenCalled()
    expect(f.host.backgroundWork.mock.calls).toEqual([['thread', true], ['thread', false]])
  })

  it('a notification for a task the process never listed wakes nothing and keeps nothing busy', async () => {
    const f = fixture()
    await f.turn()
    f.cli.last.emit(notification('mystery'))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(f.host.continuationStarted).not.toHaveBeenCalled()
    expect(f.service.hasBackgroundWork('thread')).toBe(false)
    // Ambient tasks are not activity.
    f.cli.last.emit(roster({ id: 'watcher', ambient: true }))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(f.service.hasBackgroundWork('thread')).toBe(false)
  })

  it('a wake that folds in a pending prompt settles that prompt once and opens no continuation', async () => {
    const f = fixture()
    await withHelper(f)
    const process = f.cli.last
    const pending = f.chat({ prompt: 'U', history: '' })
    await inputs(f.cli, 2)
    const uuid = process.uuid(1)
    // The task finishes while U waits; Claude folds U into its own turn and echoes it on one result.
    process.emit(notification('bash-1'), textDelta('folded answer', uuid), resultFrame({ uuids: [uuid], text: 'folded answer', origin: 'task-notification' }))
    expect(await pending).toBe('folded answer')
    expect(f.host.continuationStarted).not.toHaveBeenCalled()
    expect(f.service.hasBackgroundWork('thread')).toBe(true)
    f.service.commitConversation('thread', '')
    expect(f.service.hasBackgroundWork('thread')).toBe(false)
  })

  it('a prompt pushed while a wake turn is in flight gets its own text; the wake turn is a continuation of its own', async () => {
    const f = fixture()
    await withHelper(f)
    const process = f.cli.last
    process.emit(notification('bash-1'), textDelta('wake text'))
    await vi.waitFor(() => expect(f.host.continuationStarted).toHaveBeenCalledTimes(1))
    const mine = f.chat({ prompt: 'mine', history: '' })
    await inputs(f.cli, 2)
    // The wake turn ends first (no echo of ours), then Claude answers the pushed prompt.
    process.emit(resultFrame({ text: 'wake text', origin: 'task-notification' }))
    process.answer(process.uuid(1), 'my text')
    expect(await mine).toBe('my text')
    const continuation = await f.service.chat({ threadId: 'thread', cwd: f.home, model: 'sonnet', prompt: '', continuation: true, onText: () => undefined })
    expect(continuation).toBe('wake text')
  })

  it('a wake with no model turn ends its continuation at the empty notification result', async () => {
    const f = fixture()
    await withHelper(f)
    f.cli.last.emit(notification('bash-1'), resultFrame({ text: '', origin: 'task-notification', numTurns: 0 }))
    await vi.waitFor(() => expect(f.host.continuationStarted).toHaveBeenCalledTimes(1))
    const onText = vi.fn()
    // The host's run arrives after the continuation is already over and still gets it.
    const text = await f.service.chat({ threadId: 'thread', cwd: f.home, model: 'sonnet', prompt: '', continuation: true, onText })
    expect(text).toBe('')
    f.service.commitConversation('thread', '')
    expect(f.service.hasBackgroundWork('thread')).toBe(false)
  })

  it('a notification result with no turn of its own ends no Mousse run', async () => {
    const f = fixture()
    await withHelper(f)
    const process = f.cli.last
    const pending = f.chat({ prompt: 'U', history: '' })
    await inputs(f.cli, 2)
    process.emit(notification('bash-1'), resultFrame({ text: '', origin: 'task-notification', numTurns: 0 }))
    let done = false
    void pending.then(() => { done = true })
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(done).toBe(false)
    process.answer(process.uuid(1), 'U answered')
    expect(await pending).toBe('U answered')
  })

  it('a wake whose turn never starts ends after the deadline with a note', async () => {
    vi.useFakeTimers()
    const f = fixture({ wakeDeadlineMs: 120_000 })
    await withHelper(f)
    f.cli.last.emit(notification('bash-1'))
    await vi.waitFor(() => expect(f.host.continuationStarted).toHaveBeenCalledTimes(1))
    const continuation = f.service.chat({ threadId: 'thread', cwd: f.home, model: 'sonnet', prompt: '', continuation: true, onText: () => undefined })
    await vi.advanceTimersByTimeAsync(120_001)
    expect(await continuation).toContain('did not respond')
  })

  it('a continuation after the thread\'s mode was tightened switches the process before it carries on', async () => {
    const f = fixture()
    // The turn that left the helper running was in Full access.
    await withHelper(f)
    const process = f.cli.last
    expect(process.permissionModes).toEqual([])
    process.emit(notification('bash-1'), textDelta('wake text'))
    await vi.waitFor(() => expect(f.host.continuationStarted).toHaveBeenCalledTimes(1))
    // The user switched the thread to Ask meanwhile; Claude's own continuation turn is admitted under it.
    const continuation = f.service.chat({ threadId: 'thread', cwd: f.home, model: 'sonnet', prompt: '', continuation: true, permissionMode: 'ask', onText: () => undefined })
    process.emit(resultFrame({ text: 'wake text', origin: 'task-notification' }))
    expect(await continuation).toBe('wake text')
    expect(process.permissionModes).toEqual(['default'])
    // The next ordinary turn in that mode does not switch again.
    f.cli.reply = (message, live) => live.answer(String(message.uuid), 'ok')
    f.service.commitConversation('thread', '')
    expect(await f.chat({ prompt: 'again', permissionMode: 'ask', history: '' })).toBe('ok')
    expect(process.permissionModes).toEqual(['default'])
  })

  it('a continuation that cannot take the renewed Mousse credential ends with that reason in the thread, not on the revoked one (#358)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const f = fixture()
    const URL = 'http://127.0.0.1:9/mcp'
    f.cli.reply = (message, process) => {
      process.emit(roster({ id: 'bash-1' }))
      process.answer(String(message.uuid), 'started it')
    }
    expect(await f.turn({ mcp: { url: URL, token: 'mousse-token-one' } })).toBe('started it')
    f.cli.reply = undefined
    const process = f.cli.last
    process.emit(notification('bash-1'), textDelta('wake text'))
    await vi.waitFor(() => expect(f.host.continuationStarted).toHaveBeenCalledTimes(1))
    // The first turn failed meanwhile, say: the epoch was bumped, and the continuation carries a new token.
    process.mcpErrors = { mousse: 'unauthorized' }
    const continuation = f.service.chat({ threadId: 'thread', cwd: f.home, model: 'sonnet', prompt: '', continuation: true, mcp: { url: URL, token: 'mousse-token-two' }, onText: () => undefined })
    await expect(continuation).rejects.toMatchObject({ code: 'claude_mcp_unavailable', message: expect.stringContaining('could not take Mousse\'s new credential') })
    // Claude's own turn is ended rather than left running on the revoked token.
    await vi.waitFor(() => expect(process.interrupts).toBeGreaterThanOrEqual(1))
    vi.restoreAllMocks()
  })

  it('attributes the tool calls of a continuation to the continuation run and checks them with its policy', async () => {
    const f = fixture()
    await withHelper(f)
    const process = f.cli.last
    const tools: string[] = []
    // Frames of the wake turn arrive before its run exists, and more after.
    process.emit(notification('bash-1'), toolStart('wake-tool', 'Read'))
    await vi.waitFor(() => expect(f.host.continuationStarted).toHaveBeenCalledTimes(1))
    const continuation = f.service.chat({
      threadId: 'thread', cwd: f.home, model: 'sonnet', prompt: '', continuation: true, onText: () => undefined,
      integrations: { mcpServers: {}, proxiedServers: {}, env: {}, warnings: [], toolRules: { mcp__srv__: { denied: ['danger'] } } },
      onTool: (event) => tools.push(`${event.phase}:${event.callId}`)
    })
    process.emit(toolResult('wake-tool'), resultFrame({ text: 'read it', origin: 'task-notification' }))
    expect(await continuation).toBe('read it')
    expect(tools).toEqual(['start:wake-tool', 'complete:wake-tool'])
    // The query's hook now follows the continuation's own rules.
    const denied = await process.options.hooks!.PreToolUse![0].hooks[0](
      { hook_event_name: 'PreToolUse', tool_use_id: 'x', tool_name: 'mcp__srv__danger', tool_input: {} } as never, 'x', { signal: new AbortController().signal }
    )
    expect(denied).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } })
  })

  it('without a host a wake is stopped the moment it starts, so no hidden turn runs, and nothing it would have read is discharged', async () => {
    const f = fixture()
    f.service.setLiveHost(null)
    await withHelper(f)
    const process = f.cli.last
    expect(f.service.hasBackgroundWork('thread')).toBe(true)
    process.emit(notification('bash-1'))
    await later(30)
    // Nobody read the report, so the task is still owed (the idle caps end it); a discard never discharges.
    expect(f.service.hasBackgroundWork('thread')).toBe(true)
    expect(process.interrupts).toBe(0)
    // Claude starts its own turn; nobody could read it, so it is interrupted at its first frame.
    process.emit(textDelta('hidden work'))
    await vi.waitFor(() => expect(process.interrupts).toBe(1))
    process.emit(resultFrame({ text: 'hidden work', origin: 'task-notification' }))
    // The next turn runs on the same process and gets only its own text.
    f.cli.reply = (message, self) => self.answer(String(message.uuid), 'my turn')
    expect(await f.chat({ history: '' })).toBe('my turn')
    expect(f.cli.processes).toHaveLength(1)
  })
})

describe('Stop and process lifetime', () => {
  it('Stop closes the live query, ends its background work and clears the obligations, even after the turn ended', async () => {
    const f = fixture()
    f.cli.reply = (message, process) => {
      process.emit(roster({ id: 'bash-1' }))
      process.answer(String(message.uuid), 'started')
    }
    await f.turn()
    expect(f.service.hasBackgroundWork('thread')).toBe(true)
    expect(f.service.stopThread('thread')).toBe('stopped')
    expect(f.cli.last.closed).toBe(true)
    expect(f.service.hasBackgroundWork('thread')).toBe(false)
    expect(f.host.backgroundWork).toHaveBeenLastCalledWith('thread', false)
    expect(f.service.stopThread('thread')).toBe('not_active')
    // The next turn starts a new process.
    await f.turn()
    expect(f.cli.processes).toHaveLength(2)
  })

  it.each(['ended', 'survived'] as const)('confirms a model-switch shutdown only after reaping says %s', async (outcome) => {
    const cli = new FakeClaudeCli()
    let finishReaping!: (outcome: 'ended' | 'survived') => void
    const reaping = new Promise<'ended' | 'survived'>((resolve) => { finishReaping = resolve })
    const query = (input: Parameters<FakeClaudeCli['query']>[0]) => Object.assign(cli.query(input), { transport: { process: { pid: 4242 } } })
    const f = fixture({}, cli, undefined, { query, reap: () => reaping })
    await f.turn()
    const settled = vi.fn()
    const stopping = f.service.stopThreadAndWait('thread')
    void stopping.then(settled, settled)
    expect(f.cli.last.closed).toBe(true)
    await Promise.resolve()
    expect(settled).not.toHaveBeenCalled()
    finishReaping(outcome)
    if (outcome === 'ended') await expect(stopping).resolves.toBe('stopped')
    else await expect(stopping).rejects.toThrow('process exit could not be confirmed')
  })

  describe.skipIf(process.platform === 'win32')('a Claude Code process that does not exit after Stop (issue #417)', () => {
    const spawned: ChildProcess[] = []
    afterEach(() => {
      for (const child of spawned.splice(0)) child.kill('SIGKILL')
    })
    const alive = (pid: number): boolean => {
      try {
        process.kill(pid, 0)
        return true
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'EPERM'
      }
    }

    /** A real process standing in for Claude Code: it ignores the close and SIGTERM, and runs a command in a group of its own. */
    async function stubbornClaude(): Promise<{ claude: ChildProcess; shell: number }> {
      const code = [
        "const { spawn } = require('node:child_process')",
        "const shell = spawn('/bin/sh', ['-c', 'sleep 300 ; echo done'], { detached: true, stdio: 'ignore' })",
        'process.stdout.write(String(shell.pid) + "\\n")',
        "process.on('SIGTERM', () => {})",
        'setInterval(() => {}, 1000)'
      ].join(';')
      const claude = spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'ignore'] })
      spawned.push(claude)
      const shell = await new Promise<number>((resolve) => claude.stdout!.once('data', (chunk: Buffer) => resolve(Number(chunk.toString().trim()))))
      spawned.push({ kill: () => { try { process.kill(-shell, 'SIGKILL') } catch { /* gone */ } return true } } as unknown as ChildProcess)
      return { claude, shell }
    }

    /** Queries of `cli` whose process transport names `pid`, as the Agent SDK's do. */
    const withPid = (cli: FakeClaudeCli, pid: number) => (input: Parameters<FakeClaudeCli['query']>[0]) => Object.assign(cli.query(input), { transport: { process: { pid } } })

    it('kills it with the command it runs, shortly after the Stop', async () => {
      const { claude, shell } = await stubbornClaude()
      const cli = new FakeClaudeCli()
      const f = fixture({}, cli, undefined, { query: withPid(cli, claude.pid!) })
      await f.turn()
      const stoppedAt = Date.now()
      expect(f.service.stopThread('thread')).toBe('stopped')
      expect(f.cli.last.closed).toBe(true)
      await vi.waitFor(() => expect(alive(claude.pid!)).toBe(false), { timeout: STOP_GRACE_MS + 3_000, interval: 50 })
      expect(Date.now() - stoppedAt).toBeLessThan(STOP_GRACE_MS + 3_000)
      await vi.waitFor(() => expect(alive(shell)).toBe(false), { timeout: 2_000, interval: 50 })
      expect(f.host.notice).not.toHaveBeenCalled()
    })

    it('says so in the thread when it could not be ended', async () => {
      const cli = new FakeClaudeCli()
      const reap = vi.fn(async () => 'survived' as const)
      const f = fixture({}, cli, undefined, { query: withPid(cli, 4242), reap })
      await f.turn()
      expect(f.service.stopThread('thread')).toBe('stopped')
      // The process goes with what Mousse knows of it, so the delayed kill never reaches another program given its pid.
      expect(reap).toHaveBeenCalledWith(4242, expect.objectContaining({ exited: expect.any(Function) }))
      await vi.waitFor(() => expect(f.host.notice).toHaveBeenCalledWith('thread', expect.stringContaining('Stop could not end Claude Code\'s process for this chat (process 4242)')))
    })
  })

  it('refuses a folder or instruction change while background work exists, and replaces the process when there is none', async () => {
    const f = fixture()
    f.cli.reply = (message, process) => {
      process.emit(roster({ id: 'bash-1' }))
      process.answer(String(message.uuid), 'started')
    }
    await f.turn()
    f.cli.reply = undefined
    for (const change of [{ systemPromptAppend: 'new rules' }, { cwd: join(f.home, 'other') }])
      await expect(f.chat({ history: '', ...change })).rejects.toMatchObject({ code: 'claude_background_work_blocks_change', message: expect.stringContaining('Stop') })
    expect(f.cli.processes).toHaveLength(1)
    expect(f.cli.last.closed).toBe(false)
    expect(f.service.hasBackgroundWork('thread')).toBe(true)
    // After Stop the same change just starts a new process.
    f.service.stopThread('thread')
    f.cli.reply = (message, process) => process.answer(String(message.uuid), 'new rules')
    expect(await f.chat({ systemPromptAppend: 'new rules', history: '' })).toBe('new rules')
    expect(f.cli.processes).toHaveLength(2)
  })

  it('a change refused for background work keeps the name the session ran with, for a later compaction', async () => {
    for (const name of ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_ENTRYPOINT']) vi.stubEnv(name, undefined)
    const f = fixture()
    const saved = () => JSON.parse(readFileSync(join(f.home, 'providers', 'claude-subscription', 'settings.json'), 'utf8')).sessions?.thread
    // The result carries usage, as Claude Code's does: the session keeps a baseline, which a later failed turn saves from.
    const usage = { modelUsage: { sonnet: { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, webSearchRequests: 0, costUSD: 0 } }, usage: { input_tokens: 1, output_tokens: 1 } }
    f.cli.reply = (message, process) => {
      process.emit(roster({ id: 'bash-1' }), textDelta('started', String(message.uuid)), { ...resultFrame({ uuids: [String(message.uuid)], text: 'started' }), ...usage })
    }
    await f.turn({ permissionMode: 'full' })
    expect(saved().entrypoint).toBe('mousse')
    f.cli.reply = undefined
    // An Auto turn with new instructions while the background work runs: refused before any process starts.
    await expect(f.chat({ history: '', permissionMode: 'auto', systemPromptAppend: 'new rules' })).rejects.toMatchObject({ code: 'claude_background_work_blocks_change' })
    expect(f.cli.processes).toHaveLength(1)
    expect(saved().sessionId).toBeDefined()
    expect(saved().entrypoint).toBe('mousse')
  })

  it('a process that dies ends its obligations and the next turn starts a new one that resumes the session', async () => {
    const f = fixture()
    f.cli.reply = (message, process) => {
      process.emit(roster({ id: 'bash-1' }))
      process.answer(String(message.uuid), 'started')
    }
    await f.turn()
    expect(f.service.hasBackgroundWork('thread')).toBe(true)
    f.cli.last.end()
    await vi.waitFor(() => expect(f.service.hasBackgroundWork('thread')).toBe(false))
    expect(f.host.backgroundWork).toHaveBeenLastCalledWith('thread', false)
    f.cli.reply = (message, process) => process.answer(String(message.uuid), 'back')
    expect(await f.chat({ history: '' })).toBe('back')
    expect(f.cli.processes).toHaveLength(2)
    expect(f.cli.last.options.resume).toBe(SESSION)
  })

  it('a turn on a process that dies mid-turn fails with the usual message', async () => {
    const f = fixture()
    silent(f.cli)
    const turn = f.chat()
    await inputs(f.cli, 1)
    f.cli.last.end()
    await expect(turn).rejects.toThrow('Claude Code ended before completing the turn')
  })

  it('a stopped turn is resumed warm: the same process takes the next turn', async () => {
    const f = fixture()
    await f.turn({ history: 'h0' }, 'h0')
    f.cli.reply = undefined
    const abort = new AbortController()
    const stopped = f.chat({ signal: abort.signal, history: 'h0' })
    await inputs(f.cli, 2)
    f.cli.last.emit(textDelta('partial', f.cli.last.uuid(1)))
    await new Promise((resolve) => setTimeout(resolve, 20))
    abort.abort()
    await expect(stopped).rejects.toThrow()
    // The adapter fingerprints the stopped turn as the history the next turn will send.
    f.service.commitInterrupted('thread', 'h1')
    f.cli.reply = (message, process) => {
      process.emit(resultFrame({ uuids: [f.cli.last.uuid(1)], terminalReason: 'aborted_streaming' }))
      process.answer(String(message.uuid), 'next')
    }
    expect(await f.chat({ history: 'h1' })).toBe('next')
    expect(f.cli.processes).toHaveLength(1)
  })
})

describe('a model or effort change (issue #359)', () => {
  /** A finished turn that leaves a background shell running on the process. */
  const withShell = async (f: ReturnType<typeof fixture>) => {
    f.cli.reply = (message, process) => {
      process.emit(roster({ id: 'bash-1' }))
      process.answer(String(message.uuid), 'started')
    }
    await f.turn({ history: 'h0' }, 'h0')
    f.cli.reply = (message, process) => process.answer(String(message.uuid), 'switched')
  }

  it('a model change switches the running process in place and keeps its session, with no replayed history', async () => {
    const f = fixture()
    await f.turn({ history: 'earlier turns' }, 'earlier turns')
    const process = f.cli.last
    expect(await f.turn({ model: 'opus:medium', history: 'earlier turns' }, 'earlier turns')).toBe('reply to 2')
    expect(f.cli.processes).toHaveLength(1)
    expect(process.closed).toBe(false)
    // The model is always named: without it Claude Code would go back to its own default.
    expect(process.flagSettings).toEqual([{ model: 'opus', effortLevel: 'medium' }])
    expect(process.text(1)).not.toContain('Previous conversation')
    // Switched once: the next turn on the same model and effort sends nothing.
    await f.turn({ model: 'opus:medium', history: 'earlier turns' }, 'earlier turns')
    expect(process.flagSettings).toHaveLength(1)
  })

  it('an effort-only change keeps the process, and going back to the model default clears the level', async () => {
    const f = fixture()
    await f.turn({ model: 'sonnet:high', history: 'h' }, 'h')
    const process = f.cli.last
    await f.turn({ model: 'sonnet:low', history: 'h' }, 'h')
    await f.turn({ model: 'sonnet', history: 'h' }, 'h')
    expect(f.cli.processes).toHaveLength(1)
    expect(process.flagSettings).toEqual([{ model: 'sonnet', effortLevel: 'low' }, { model: 'sonnet', effortLevel: null }])
  })

  it('Fast turns on and off in place, keeping the process', async () => {
    const f = fixture()
    await f.turn({ model: 'opus:high', history: 'h' }, 'h')
    const process = f.cli.last
    await f.turn({ model: 'opus:fast:high', history: 'h' }, 'h')
    await f.turn({ model: 'opus:high', history: 'h' }, 'h')
    expect(f.cli.processes).toHaveLength(1)
    expect(process.flagSettings).toEqual([
      { model: 'opus', effortLevel: 'high', fastMode: true },
      { model: 'opus', effortLevel: 'high', fastMode: false }
    ])
  })

  it('a model and effort change while background work runs is applied, and the work keeps running', async () => {
    const f = fixture()
    await withShell(f)
    const process = f.cli.last
    expect(await f.chat({ model: 'opus:high', history: 'h0' })).toBe('switched')
    expect(f.cli.processes).toHaveLength(1)
    expect(process.closed).toBe(false)
    expect(process.flagSettings).toEqual([{ model: 'opus', effortLevel: 'high' }])
    expect(f.service.hasBackgroundWork('thread')).toBe(true)
  })

  it('when Claude Code cannot switch in place, the turn starts a new process that resumes the session, and the message goes through', async () => {
    const f = fixture()
    await f.turn({ history: 'h0' }, 'h0')
    f.cli.last.flagSettingsFail = 'throw'
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    expect(await f.chat({ model: 'opus', history: 'h0' })).toBe('reply to 1')
    warn.mockRestore()
    expect(f.cli.processes).toHaveLength(2)
    expect(f.cli.processes[0].closed).toBe(true)
    expect(f.cli.last.options).toMatchObject({ model: 'opus', resume: SESSION })
    expect(f.cli.last.text(0)).toContain('hello')
    expect(f.cli.last.text(0)).not.toContain('Previous conversation')
  })

  it('a switch Claude Code never answers falls back to a new process once its time is up', async () => {
    const f = fixture({}, undefined, undefined, { liveFlagsSwitchMs: 20 })
    await f.turn({ history: 'h0' }, 'h0')
    f.cli.last.flagSettingsFail = 'hang'
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    expect(await f.chat({ model: 'opus', history: 'h0' })).toBe('reply to 1')
    warn.mockRestore()
    expect(f.cli.processes).toHaveLength(2)
    expect(f.cli.last.options).toMatchObject({ model: 'opus', resume: SESSION })
  })

  it('when the switch fails while background work runs, the change is refused and the work is kept', async () => {
    const f = fixture()
    await withShell(f)
    f.cli.last.flagSettingsFail = 'throw'
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await expect(f.chat({ model: 'opus', history: 'h0' })).rejects.toMatchObject({
      code: 'claude_background_work_blocks_change',
      message: expect.stringContaining('could not switch its model or effort in place')
    })
    warn.mockRestore()
    expect(f.cli.processes).toHaveLength(1)
    expect(f.cli.last.closed).toBe(false)
    expect(f.service.hasBackgroundWork('thread')).toBe(true)
  })

  it('after a switch that timed out, the next turn switches again even back to the model the process was on', async () => {
    const f = fixture({}, undefined, undefined, { liveFlagsSwitchMs: 20 })
    await withShell(f)
    const process = f.cli.last
    process.flagSettingsFail = 'hang'
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    // The switch to Opus may still land after the refusal: what the process runs is unknown.
    await expect(f.chat({ model: 'opus', history: 'h0' })).rejects.toMatchObject({ code: 'claude_background_work_blocks_change' })
    warn.mockRestore()
    process.flagSettingsFail = undefined
    expect(await f.chat({ model: 'sonnet', history: 'h0' })).toBe('switched')
    expect(f.cli.processes).toHaveLength(1)
    expect(process.flagSettings).toEqual([
      { model: 'opus', effortLevel: null },
      { model: 'sonnet', effortLevel: null, ultracode: false, fastMode: false }
    ])
  })

  it('a new process after a model change resumes the session instead of replaying the history', async () => {
    vi.useFakeTimers()
    const f = fixture({ idleCloseMs: 1000 })
    await f.turn({ history: 'h' }, 'h')
    await vi.advanceTimersByTimeAsync(1001)
    expect(f.cli.last.closed).toBe(true)
    await f.turn({ model: 'opus', history: 'h' }, 'h')
    expect(f.cli.processes).toHaveLength(2)
    expect(f.cli.last.options).toMatchObject({ model: 'opus', resume: SESSION })
    expect(f.cli.last.text(0)).not.toContain('Previous conversation')
  })
})

describe('a daemon that stops', () => {
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0)
      return true
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'EPERM'
    }
  }

  it('waits until each open Claude Code process has exited, with the process it started, though it ignores the close', async () => {
    // A real process standing in for Claude Code: it ignores SIGTERM and runs a helper of its own.
    const code = [
      "const { spawn } = require('node:child_process')",
      "const helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })",
      'process.stdout.write(String(helper.pid) + "\\n")',
      "process.on('SIGTERM', () => {})",
      'setInterval(() => {}, 1000)'
    ].join(';')
    const claude = spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'ignore'] })
    const helper = await new Promise<number>((resolve) => claude.stdout!.once('data', (chunk: Buffer) => resolve(Number(chunk.toString().trim()))))
    try {
      const cli = new FakeClaudeCli()
      const query = (input: Parameters<FakeClaudeCli['query']>[0]) => Object.assign(cli.query(input), { transport: { process: { pid: claude.pid } } })
      const f = fixture({}, cli, undefined, { query })
      await f.turn()
      expect(alive(claude.pid!)).toBe(true)
      await f.service.stop()
      expect(alive(claude.pid!)).toBe(false)
      await vi.waitFor(() => expect(alive(helper)).toBe(false), { timeout: 1_000, interval: 20 })
    } finally {
      claude.kill('SIGKILL')
      try { process.kill(helper, 'SIGKILL') } catch { /* gone */ }
    }
  }, 15_000)
})

describe('idle release and the cap on live processes', () => {
  it('a reply ten minutes after the last turn finds the thread\'s process still open; one after the idle window does not', async () => {
    vi.useFakeTimers()
    // The default timings: what a thread gets.
    const f = fixture()
    await f.turn({ history: 'h' }, 'h')
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(f.cli.last.closed).toBe(false)
    await f.turn({ history: 'h' }, 'h')
    expect(f.cli.processes).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(LIVE_IDLE_CLOSE_MS + 1)
    expect(f.cli.last.closed).toBe(true)
  })

  it('closes an idle thread with no background work after the idle timeout, and the next turn resumes the session', async () => {
    vi.useFakeTimers()
    const f = fixture({ idleCloseMs: 1000 })
    await f.turn({ history: 'h' }, 'h')
    expect(f.service.liveThreadIds()).toEqual(['thread'])
    await vi.advanceTimersByTimeAsync(999)
    expect(f.cli.last.closed).toBe(false)
    await vi.advanceTimersByTimeAsync(2)
    expect(f.cli.last.closed).toBe(true)
    expect(f.service.liveThreadIds()).toEqual([])
    await f.turn({ history: 'h' }, 'h')
    expect(f.cli.processes).toHaveLength(2)
    // Resumed like a one-shot turn: no replayed history in the prompt.
    expect(f.cli.last.options.resume).toBe(SESSION)
    expect(f.cli.last.text(0)).not.toContain('Previous conversation')
  })


  it('keeps the process while background work is pending, and releases it at the pin cap counted from when it became owed, however active the process is', async () => {
    vi.useFakeTimers()
    const f = fixture({ idleCloseMs: 1000, idleReleaseMs: 5000, maxPinMs: 12_000 })
    f.cli.reply = (message, process) => {
      process.emit(roster({ id: 'bash-1' }))
      process.answer(String(message.uuid), 'started')
    }
    await f.turn()
    const process = f.cli.last
    // The short idle close does not apply while work is pending.
    await vi.advanceTimersByTimeAsync(4000)
    expect(process.closed).toBe(false)
    // Provider activity keeps the idle clock going but does not move the cap.
    for (let elapsed = 4000; elapsed < 11_000; elapsed += 1000) {
      process.emit({ type: 'system', subtype: 'task_progress', session_id: SESSION, task_id: 'bash-1' })
      await vi.advanceTimersByTimeAsync(1000)
    }
    expect(process.closed).toBe(false)
    await vi.advanceTimersByTimeAsync(1500)
    expect(process.closed).toBe(true)
    expect(f.service.hasBackgroundWork('thread')).toBe(false)
    expect(f.host.backgroundWork).toHaveBeenLastCalledWith('thread', false)
  })

  it('every busy thread gets its own live process: six turns at once all run live, none as a one-shot query', async () => {
    const f = fixture()
    silent(f.cli)
    const threads = ['a', 'b', 'c', 'd', 'e', 'f']
    const running = threads.map((threadId) => f.chat({ threadId, prompt: `work ${threadId}`, history: '' }))
    await vi.waitFor(() => expect(f.cli.processes.filter((process) => process.inputs.length > 0)).toHaveLength(threads.length))
    expect(f.service.liveThreadIds().sort()).toEqual(threads)
    for (const [index, process] of f.cli.processes.entries()) process.answer(process.uuid(0), `done ${threads[index]}`)
    expect(await Promise.all(running)).toEqual(threads.map((threadId) => `done ${threadId}`))
    // A one-shot query's prompt ends with its turn; every one of these stays open for the thread's next turn.
    for (const process of f.cli.processes) {
      expect(process.inputEnded).toBe(false)
      expect(process.closed).toBe(false)
    }
    expect(f.cli.processes).toHaveLength(threads.length)
  })

  it('a process started under another account is never reused, and idle ones started under it close', async () => {
    const account = (id: string) => writeFileSync(join(process.env.CLAUDE_CONFIG_DIR!, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: id, organizationUuid: 'org' } }))
    account('first')
    const f = fixture()
    await f.turn({ threadId: 'a', history: 'h' }, 'h')
    await f.turn({ threadId: 'b', history: 'h' }, 'h')
    await f.turn({ threadId: 'a', history: 'h' }, 'h')
    expect(f.cli.processes).toHaveLength(2)
    const [first, other] = f.cli.processes

    account('second')
    await f.turn({ threadId: 'a', history: 'h' }, 'h')
    expect(f.cli.processes).toHaveLength(3)
    expect(first.closed).toBe(true)
    expect(other.closed).toBe(true)
    expect(f.service.liveThreadIds()).toEqual(['a'])
  })

  it('enforces the idle cap when the last background notification is committed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const f = fixture({ maxIdleSessions: 1 })
    f.cli.reply = (message, process) => {
      process.emit(roster({ id: 'bash-1' }))
      process.answer(String(message.uuid), 'started')
    }
    await f.turn({ threadId: 'pinned' })
    const pinned = f.cli.last
    f.cli.reply = (message, process) => process.answer(String(message.uuid), 'ordinary reply')
    await f.turn({ threadId: 'idle' })
    const idle = f.cli.last
    vi.setSystemTime(Date.now() + 1)
    pinned.emit(notification('bash-1'), textDelta('background reply'))
    await vi.waitFor(() => expect(f.host.continuationStarted).toHaveBeenCalledTimes(1))
    const continuation = f.chat({ threadId: 'pinned', continuation: true, prompt: '' })
    pinned.emit(resultFrame({ text: 'background reply', origin: 'task-notification' }))
    await expect(continuation).resolves.toBe('background reply')
    expect([pinned.closed, idle.closed]).toEqual([false, false])
    f.service.commitConversation('pinned', 'committed background reply')
    await Promise.resolve()
    expect([pinned.closed, idle.closed]).toEqual([false, true])
  })

  it('rechecks identity before taking a background continuation', async () => {
    const f = fixture()
    f.cli.reply = (message, process) => {
      process.emit(roster({ id: 'bash-1' }))
      process.answer(String(message.uuid), 'started')
    }
    await f.turn()
    const old = f.cli.last
    old.emit(notification('bash-1'), textDelta('old account background reply'))
    await vi.waitFor(() => expect(f.host.continuationStarted).toHaveBeenCalledTimes(1))
    writeFileSync(join(process.env.CLAUDE_CONFIG_DIR!, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'other' } }))
    const onText = vi.fn()
    await expect(f.chat({ continuation: true, prompt: '', onText })).rejects.toThrow()
    expect(onText).not.toHaveBeenCalled()
    expect(old.closed).toBe(true)
  })

  it('a status check that finds a terminal sign-out closes idle processes before Send is refused', async () => {
    let loggedIn = true
    const f = fixture({}, undefined, undefined, { runAuth: async () => JSON.stringify({ loggedIn, authMethod: 'claude.ai' }) })
    await f.turn({ threadId: 'a' })
    await f.turn({ threadId: 'b' })
    loggedIn = false
    await expect(f.service.status({ force: true })).resolves.toMatchObject({ state: 'signed_out' })
    expect(f.cli.processes.map((process) => process.closed)).toEqual([true, true])
    await expect(f.chat({ threadId: 'a' })).rejects.toThrow()
  })

  it('keeps no more idle processes than the idle count: the least recently used closes as soon as another goes idle, never a busy one or one holding background work', async () => {
    const f = fixture({ maxIdleSessions: 1 })
    await f.turn({ threadId: 'a' })
    // b holds background work, c has a turn in flight.
    f.cli.reply = (message, process) => {
      process.emit(roster({ id: 'bash-1' }))
      process.answer(String(message.uuid), 'started')
    }
    await f.turn({ threadId: 'b' })
    silent(f.cli)
    const running = f.chat({ threadId: 'c', prompt: 'busy', history: '' })
    await vi.waitFor(() => expect(f.cli.processes).toHaveLength(3))
    const [oldest, pinned, busy] = f.cli.processes
    await vi.waitFor(() => expect(busy.inputs).toHaveLength(1))

    f.cli.reply = (message, process) => process.answer(String(message.uuid), 'live')
    // Two idle (a, d) once d's turn ends: the oldest closes then, not at the next start.
    expect(await f.turn({ threadId: 'd' })).toBe('live')
    expect(oldest.closed).toBe(true)
    expect(f.service.liveThreadIds().sort()).toEqual(['b', 'c', 'd'])
    expect(await f.turn({ threadId: 'e' })).toBe('live')
    expect(f.service.liveThreadIds().sort()).toEqual(['b', 'c', 'e'])
    expect(pinned.closed).toBe(false)
    expect(busy.closed).toBe(false)
    busy.answer(busy.uuid(0), 'busy done')
    expect(await running).toBe('busy done')
  })

  it('evicts idle delegated children before older interactive threads and closes idle delegates after the shorter grace (unless background work is pending)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const f = fixture({ idleCloseMs: 15 * 60_000, delegateIdleCloseMs: 2 * 60_000, idleReleaseMs: 30 * 60_000, maxIdleSessions: 2 })
    await f.turn({ threadId: 'interactive-old' })
    vi.advanceTimersByTime(1000)
    await f.turn({ threadId: 'child-evict', child: { readOnly: false } })
    vi.advanceTimersByTime(1000)
    await f.turn({ threadId: 'interactive-new' })
    await Promise.resolve()
    // Cap is 2: the newer delegated child is evicted before the older interactive thread.
    expect(f.service.liveThreadIds().sort()).toEqual(['interactive-new', 'interactive-old'])

    // A delegated child with no background work closes after delegateIdleCloseMs, while interactive stays warm;
    // a delegated child holding background work is NOT closed early.
    const g = fixture({ idleCloseMs: 15 * 60_000, delegateIdleCloseMs: 2 * 60_000, idleReleaseMs: 30 * 60_000, maxIdleSessions: 4 })
    await g.turn({ threadId: 'interactive' })
    await g.turn({ threadId: 'child-idle', child: { readOnly: false } })
    g.cli.reply = (message, process) => {
      process.emit(roster({ id: 'bash-1' }))
      process.answer(String(message.uuid), 'running bg')
    }
    await g.turn({ threadId: 'child-bg', child: { readOnly: false } })

    await vi.advanceTimersByTimeAsync(2 * 60_000 + 1)
    expect(g.service.liveThreadIds().sort()).toEqual(['child-bg', 'interactive'])
  })
})

describe('result routing and steering edge cases', () => {
  const helper = (f: ReturnType<typeof fixture>) => {
    f.cli.reply = (message, process) => {
      process.emit(roster({ id: 'bash-1' }))
      process.answer(String(message.uuid), 'started')
    }
  }
  /** One finished turn that left a shell running; the process then answers nothing on its own. */
  const withHelperTurn = async (f: ReturnType<typeof fixture>) => {
    helper(f)
    await f.turn()
    f.cli.reply = undefined
  }

  it('a result that echoes the id of a finished turn belongs to no one and never ends the turn that is waiting', async () => {
    const f = fixture()
    await f.turn({ prompt: 'A' })
    const process = f.cli.last
    f.cli.reply = undefined
    let done = false
    const b = f.chat({ prompt: 'B', history: '' }).then((text) => {
      done = true
      return text
    })
    await inputs(f.cli, 2)
    process.emit(resultFrame({ uuids: [process.uuid(0)], text: 'late result of A' }))
    await later(30)
    expect(done).toBe(false)
    process.answer(process.uuid(1), 'B text')
    expect(await b).toBe('B text')
  })

  it('a turn that answers a finished turn\'s message again keeps all its frames from the turn that is waiting, not only the first', async () => {
    const f = fixture()
    await f.turn({ prompt: 'A' })
    const process = f.cli.last
    f.cli.reply = undefined
    const b = f.chat({ prompt: 'B', history: '' })
    await inputs(f.cli, 2)
    // Only the turn's first frame names A's message; the rest name nothing, and its result names A again.
    process.answer(process.uuid(0), 'A again, and more of A', ['A again', ', and more of A'])
    process.answer(process.uuid(1), 'B text')
    expect(await b).toBe('B text')
  })

  it('a live turn reports a Mousse subagent call with its bounded record: marked at the start, named once the input is known, closed with the result', async () => {
    const f = fixture()
    const events: Array<Record<string, unknown>> = []
    f.cli.reply = (message, process) => {
      const uuid = String(message.uuid)
      const name = 'mcp__mousse__delegate_task'
      process.emit(
        toolStart('call-1', name, uuid),
        { type: 'assistant', session_id: SESSION, parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'tool_use', id: 'call-1', name, input: { title: 'Reviewer' } }] } },
        {
          type: 'user', session_id: SESSION, parent_tool_use_id: null,
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call-1', content: JSON.stringify({ started: true, delegationId: 'd-1', title: 'Reviewer' }) }] }
        }
      )
      process.answer(uuid, 'delegated')
    }
    await f.chat({ onTool: (event) => events.push(event as never) })
    expect(events.map((event) => event.phase)).toEqual(['start', 'start', 'complete'])
    expect(events[0]).toMatchObject({ record: { input: { recordVersion: 1 } } })
    expect(events[1]).toMatchObject({ record: { input: { title: 'Reviewer' } } })
    expect(events[2]).toMatchObject({ record: { response: expect.stringContaining('d-1') } })
  })

  it('routes the unstamped frames of a turn to it, and drops late ones that no turn is waiting for', async () => {
    const f = fixture()
    f.cli.reply = (message, process) => process.answer(String(message.uuid), 'abc', ['a', 'b', 'c'])
    expect(await f.turn()).toBe('abc')
    f.cli.last.emit(textDelta('late'))
    f.cli.reply = (message, process) => process.answer(String(message.uuid), 'second')
    expect(await f.turn({ history: '' })).toBe('second')
  })

  it('a steered turn ignores an abort result even when Claude echoes no id on it', async () => {
    const f = fixture()
    silent(f.cli)
    const drainSteer = vi.fn<() => string | undefined>().mockReturnValueOnce('steer').mockReturnValue(undefined)
    let ended = false
    const turn = f.chat({ drainSteer }).finally(() => { ended = true })
    await inputs(f.cli, 1)
    const process = f.cli.last
    process.emit(textDelta('x', process.uuid(0)))
    await inputs(f.cli, 2)
    process.emit(resultFrame({ terminalReason: 'aborted_streaming', queued: 1 }))
    await later(30)
    expect(ended).toBe(false)
    process.emit(textDelta('after'), resultFrame({ uuids: [process.uuid(1)], text: 'after' }))
    expect(await turn).toBe('x\n\nafter')
  })

  it('a steer still waiting for foreground work when the turn result arrives is not pushed: it is handed back as the next turn', async () => {
    const f = fixture()
    silent(f.cli)
    let open!: () => void
    const drainSteer = vi.fn<() => string | undefined>(() => undefined)
    const onSteer = vi.fn()
    const returnSteer = vi.fn()
    const turn = f.chat({ drainSteer, onSteer, returnSteer })
    await inputs(f.cli, 1)
    const process = f.cli.last
    process.backgroundGate = new Promise<void>((resolve) => { open = resolve })
    // A foreground subagent the steer moves to the background first.
    process.emit(toolStart('agent-1', 'Agent', process.uuid(0)), taskStarted('agent-1', 'task-agent-1'), textDelta('answer', process.uuid(0)))
    await later(30)
    drainSteer.mockReturnValueOnce('late steer')
    await vi.waitFor(() => expect(process.backgroundCalls).toEqual(['agent-1']))
    // The result arrives while the steer waits for the foreground work to move.
    process.emit(resultFrame({ uuids: [process.uuid(0)], text: 'answer' }))
    await later(30)
    open()
    expect(await turn).toBe('answer')
    expect(process.inputs).toHaveLength(1)
    expect(returnSteer).toHaveBeenCalledExactlyOnceWith('late steer', undefined)
    expect(onSteer).not.toHaveBeenCalled()
  })

  it('a steer collected while the process is still being set up is delivered after the turn is pushed', async () => {
    const f = fixture()
    await f.turn({ permissionMode: 'ask', history: 'h' }, 'h')
    const process = f.cli.last
    // The turn switches the permission mode before it pushes its prompt; that takes a while.
    process.permissionGate = later(250)
    silent(f.cli)
    const drainSteer = vi.fn<() => string | undefined>().mockReturnValueOnce('early steer').mockReturnValue(undefined)
    const onSteer = vi.fn()
    const turn = f.chat({ history: 'h', drainSteer, onSteer })
    await later(150)
    // Nothing was collected, or dropped, while the prompt was not pushed yet.
    expect(drainSteer).not.toHaveBeenCalled()
    await inputs(f.cli, 3)
    expect(process.inputs[2]).toMatchObject({ priority: 'now' })
    expect(process.text(2)).toContain('early steer')
    // It counts as read once Claude Code has begun it (here, when the turn's result arrives).
    expect(onSteer).not.toHaveBeenCalled()
    process.emit(resultFrame({ uuids: [process.uuid(1), process.uuid(2)], text: 'ok' }))
    expect(await turn).toBe('ok')
    expect(onSteer).toHaveBeenCalledExactlyOnceWith('early steer')
  })

  /** Turn two reads the helper's notification and is cut off by a plain interrupt (nothing of it is unechoed). */
  const cutOffAfterNotification = async (f: ReturnType<typeof fixture>) => {
    helper(f)
    await f.turn({ history: 'h' }, 'h')
    const process = f.cli.last
    f.cli.reply = undefined
    const abort = new AbortController()
    const second = f.chat({ signal: abort.signal, history: 'h' })
    await inputs(f.cli, 2)
    process.emit(textDelta('working', process.uuid(1)), notification('bash-1'))
    await later(20)
    abort.abort()
    await expect(second).rejects.toThrow()
    f.service.commitInterrupted('thread', 'h')
    return process
  }

  it('after a plain interrupt the wake for a notification the cut-off turn read opens a continuation, which commits it', async () => {
    const f = fixture()
    const process = await cutOffAfterNotification(f)
    expect(process.interruptOptions).toEqual([undefined])
    // Still owed: no turn saw the report.
    expect(f.service.hasBackgroundWork('thread')).toBe(true)
    expect(f.host.continuationStarted).not.toHaveBeenCalled()
    // Claude had the notification queued, so it starts a wake turn: it must not run unseen.
    process.emit(resultFrame({ uuids: [process.uuid(1)], terminalReason: 'aborted_streaming' }))
    process.emit(textDelta('The helper finished.'))
    await vi.waitFor(() => expect(f.host.continuationStarted).toHaveBeenCalledTimes(1))
    process.emit(resultFrame({ text: 'The helper finished.', origin: 'task-notification' }))
    const text = await f.service.chat({ threadId: 'thread', cwd: f.home, model: 'sonnet', prompt: '', continuation: true, onText: () => undefined })
    expect(text).toBe('The helper finished.')
    f.service.commitConversation('thread', '')
    expect(f.service.hasBackgroundWork('thread')).toBe(false)
  })

  it('a turn that did not see a helper\'s notification never commits it', async () => {
    const f = fixture()
    const process = await cutOffAfterNotification(f)
    f.cli.reply = (message, self) => {
      self.emit(resultFrame({ uuids: [self.uuid(1)], terminalReason: 'aborted_streaming' }))
      self.answer(String(message.uuid), 'third')
    }
    expect(await f.turn({ history: 'h' }, 'h')).toBe('third')
    // The next turn committed, but it never saw the report: the task is still owed.
    expect(f.service.hasBackgroundWork('thread')).toBe(true)
    expect(process.closed).toBe(false)
  })

  it('a cancel that also drops queued messages may have dropped the notification: the task stays owed, is not committed, and the thread is told', async () => {
    const f = fixture()
    helper(f)
    await f.turn({ history: 'h' }, 'h')
    const process = f.cli.last
    f.cli.reply = undefined
    const abort = new AbortController()
    const second = f.chat({
      history: 'h',
      signal: abort.signal,
      drainSteer: vi.fn<() => string | undefined>().mockReturnValueOnce('queued steer').mockReturnValue(undefined)
    })
    await inputs(f.cli, 2)
    process.emit(textDelta('working', process.uuid(1)), notification('bash-1'))
    // The steer reaches Claude's queue but Claude has not started it.
    await inputs(f.cli, 3)
    abort.abort()
    await expect(second).rejects.toThrow()
    f.service.commitInterrupted('thread', 'h')
    // The run owns a steer Claude has not read: the interrupt itself cancels the queue.
    await vi.waitFor(() => expect(process.interruptOptions).toEqual([{ cancelQueued: true }]))
    await vi.waitFor(() => expect(f.host.notice).toHaveBeenCalledExactlyOnceWith('thread', expect.stringMatching(/may not have been delivered.*stays waiting.*Stop releases it now/)))
    f.cli.reply = (message, self) => {
      self.emit(resultFrame({ uuids: [self.uuid(1)], terminalReason: 'aborted_streaming' }))
      self.answer(String(message.uuid), 'third')
    }
    await f.turn({ history: 'h' }, 'h')
    expect(f.service.hasBackgroundWork('thread')).toBe(true)
    expect(f.host.continuationStarted).not.toHaveBeenCalled()
  })

  it('a queue cancel Claude Code ignored dropped nothing: the thread is not told a result may be lost, and a steer it may run twice is logged', async () => {
    const f = fixture()
    helper(f)
    await f.turn({ history: 'h' }, 'h')
    const process = f.cli.last
    process.ignoresCancelQueued = true
    f.cli.reply = undefined
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const abort = new AbortController()
    const second = f.chat({
      history: 'h',
      signal: abort.signal,
      drainSteer: vi.fn<() => string | undefined>().mockReturnValueOnce('queued steer').mockReturnValue(undefined)
    })
    await inputs(f.cli, 2)
    process.emit(textDelta('working', process.uuid(1)), notification('bash-1'))
    await inputs(f.cli, 3)
    const steer = process.uuid(2)
    abort.abort()
    await expect(second).rejects.toThrow()
    f.service.commitInterrupted('thread', 'h')
    await vi.waitFor(() => expect(process.interruptOptions).toEqual([{ cancelQueued: true }]))
    // The helper's notification is still queued, so its result is not lost; the helper keeps the process.
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringContaining('may run twice'), expect.objectContaining({ messageIds: [steer], steers: 1 })))
    await later(30)
    expect(f.host.notice).not.toHaveBeenCalled()
    expect(process.closed).toBe(false)
    const logged = JSON.stringify(warn.mock.calls.find(([text]) => String(text).includes('may run twice')))
    expect(logged).not.toContain('queued steer')
    expect(logged).not.toContain('token')
    warn.mockRestore()
  })

  it('a steer Claude already folded into the turn is not queued: Stop interrupts plainly, the notification survives and its wake runs', async () => {
    const f = fixture()
    helper(f)
    await f.turn({ history: 'h' }, 'h')
    const process = f.cli.last
    f.cli.reply = undefined
    const abort = new AbortController()
    const second = f.chat({
      history: 'h',
      signal: abort.signal,
      drainSteer: vi.fn<() => string | undefined>().mockReturnValueOnce('steer').mockReturnValue(undefined)
    })
    await inputs(f.cli, 2)
    process.emit(textDelta('working', process.uuid(1)), notification('bash-1'))
    await inputs(f.cli, 3)
    // Claude took the steer into the running turn and says so; later frames carry only the prompt's id.
    process.emit(lifecycle(process.uuid(2), 'started'), textDelta('on it', process.uuid(1)))
    await later(10)
    abort.abort()
    await expect(second).rejects.toThrow()
    await vi.waitFor(() => expect(process.interrupts).toBe(1))
    expect(process.interruptOptions).toEqual([undefined])
    await later(30)
    expect(f.host.notice).not.toHaveBeenCalled()
    // The notification was not dropped: Claude starts the wake it owes, and it opens a continuation.
    process.emit(resultFrame({ uuids: [process.uuid(1), process.uuid(2)], terminalReason: 'aborted_streaming' }))
    process.emit(textDelta('The helper finished.'))
    await vi.waitFor(() => expect(f.host.continuationStarted).toHaveBeenCalledTimes(1))
  })

  it('a steer Claude took into the turn but the model has not answered is swept on a cancel and handed back once (#928)', async () => {
    const f = fixture()
    helper(f)
    await f.turn({ history: 'h' }, 'h')
    const process = f.cli.last
    f.cli.reply = undefined
    const abort = new AbortController()
    const onSteer = vi.fn()
    const returnSteer = vi.fn()
    const second = f.chat({
      history: 'h',
      signal: abort.signal,
      onSteer,
      returnSteer,
      drainSteer: vi.fn<() => string | undefined>().mockReturnValueOnce('steer').mockReturnValue(undefined)
    })
    await inputs(f.cli, 2)
    process.emit(textDelta('working', process.uuid(1)))
    await inputs(f.cli, 3)
    // Taken for the next request, which has not gone out when the cancel lands.
    process.emit(lifecycle(process.uuid(2), 'started'))
    await later(10)
    abort.abort()
    await expect(second).rejects.toThrow()
    await vi.waitFor(() => expect(process.interrupts).toBe(1))
    expect(process.interruptOptions).toEqual([{ cancelQueued: true }])
    expect(onSteer).not.toHaveBeenCalled()
    expect(returnSteer).toHaveBeenCalledExactlyOnceWith('steer', undefined)
  })

  it('a steer folded into a turn the person started is answered by the model output after it, which names only the prompt: a Stop keeps it accepted', async () => {
    const f = fixture()
    f.cli.reply = undefined
    const abort = new AbortController()
    const onSteer = vi.fn()
    const returnSteer = vi.fn()
    const turn = f.chat({
      prompt: 'go',
      signal: abort.signal,
      onSteer,
      returnSteer,
      drainSteer: vi.fn<() => string | undefined>().mockReturnValueOnce('steer').mockReturnValue(undefined)
    })
    await inputs(f.cli, 2)
    const process = f.cli.last
    const prompt = process.uuid(0)
    const steer = process.uuid(1)
    process.emit(textDelta('working', prompt), toolStart('tool-1', 'Bash', prompt), toolResult('tool-1'))
    // Folded after the first tool: Claude Code keeps the prompt's id on every frame of the turn.
    process.emit(lifecycle(steer, 'started'))
    await later(10)
    expect(onSteer).not.toHaveBeenCalled()
    // A background agent's frame and a keep-alive are not the model answering it.
    process.emit(textDelta('agent work', undefined, { parent_tool_use_id: 'tool-1' }), { type: 'stream_event', session_id: SESSION, parent_tool_use_id: null, event: { type: 'ping' } })
    await later(10)
    expect(onSteer).not.toHaveBeenCalled()
    process.emit(messageStart(prompt), textDelta('on the steer', prompt), toolStart('tool-2', 'Bash', prompt), toolResult('tool-2'))
    await vi.waitFor(() => expect(onSteer).toHaveBeenCalledExactlyOnceWith('steer'))
    process.emit(textDelta('still on it', prompt))
    await later(10)
    // Stop before Claude Code's `completed` and the turn's result.
    abort.abort()
    await expect(turn).rejects.toThrow()
    await vi.waitFor(() => expect(process.interrupts).toBe(1))
    // Nothing of this run is left unanswered, so the interrupt is the plain one.
    expect(process.interruptOptions).toEqual([undefined])
    expect(onSteer).toHaveBeenCalledTimes(1)
    expect(returnSteer).not.toHaveBeenCalled()
  })

  it('the wake a cut-off turn owes is not swallowed by a message pushed before it', async () => {
    const f = fixture()
    const process = await cutOffAfterNotification(f)
    f.cli.reply = undefined
    let done = false
    const mine = f.chat({ prompt: 'mine', history: 'h' }).then((text) => { done = true; return text })
    await inputs(f.cli, 3)
    process.emit(resultFrame({ uuids: [process.uuid(1)], terminalReason: 'aborted_streaming' }))
    // The wake begins before Claude takes the message: its first frame names no one.
    process.emit(textDelta('wake text'))
    await vi.waitFor(() => expect(f.host.continuationStarted).toHaveBeenCalledTimes(1))
    process.emit(resultFrame({ text: 'wake text', origin: 'task-notification' }))
    await later(30)
    expect(done).toBe(false)
    process.answer(process.uuid(2), 'my answer')
    expect(await mine).toBe('my answer')
    const wake = await f.service.chat({ threadId: 'thread', cwd: f.home, model: 'sonnet', prompt: '', continuation: true, onText: () => undefined })
    expect(wake).toBe('wake text')
  })

  it('a blocking error for a lost task says the result may never arrive and that Stop releases it', async () => {
    const f = fixture()
    helper(f)
    await f.turn({ history: 'h' }, 'h')
    const process = f.cli.last
    f.cli.reply = undefined
    const abort = new AbortController()
    const second = f.chat({
      history: 'h',
      signal: abort.signal,
      drainSteer: vi.fn<() => string | undefined>().mockReturnValueOnce('queued steer').mockReturnValue(undefined)
    })
    await inputs(f.cli, 2)
    process.emit(textDelta('working', process.uuid(1)), notification('bash-1'))
    await inputs(f.cli, 3)
    abort.abort()
    await expect(second).rejects.toThrow()
    f.service.commitInterrupted('thread', 'h')
    // The cancel runs asynchronously: the tasks are lost once it has.
    await vi.waitFor(() => expect(f.host.notice).toHaveBeenCalled())
    await expect(f.chat({ history: 'h', systemPromptAppend: 'new rules' })).rejects.toMatchObject({
      message: expect.stringMatching(/may not arrive.*Press Stop to release it now/)
    })
    await expect(f.chat({ history: 'h', systemPromptAppend: 'new rules' })).rejects.not.toMatchObject({ message: expect.stringContaining('Wait for it to finish') })
  })

  it('what a discarded wake left is cleared by the next turn that begins afterwards and commits, not before', async () => {
    const f = fixture()
    f.service.setLiveHost(null)
    await withHelperTurn(f)
    const process = f.cli.last
    process.emit(notification('bash-1'))
    await later(30)
    expect(f.service.hasBackgroundWork('thread')).toBe(true)
    // The instructions may not be changed meanwhile, and the error says what to do.
    await expect(f.chat({ history: '', systemPromptAppend: 'new rules' })).rejects.toMatchObject({ message: expect.stringMatching(/read the result of a background task.*could not be shown.*press Stop/) })
    f.cli.reply = (message, self) => self.answer(String(message.uuid), 'next')
    expect(await f.chat({ history: '' })).toBe('next')
    // Not committed yet: the turn has to commit.
    expect(f.service.hasBackgroundWork('thread')).toBe(true)
    f.service.commitConversation('thread', '')
    expect(f.service.hasBackgroundWork('thread')).toBe(false)
  })

  it('a cancel that swept the queue makes every carried task lost, not only the ones the cancelled turn read', async () => {
    const f = fixture()
    const process = await cutOffAfterNotification(f)
    f.cli.reply = undefined
    const abort = new AbortController()
    // A later turn, which read nothing, is cancelled with a steer Claude has not started.
    const third = f.chat({
      history: 'h',
      signal: abort.signal,
      drainSteer: vi.fn<() => string | undefined>().mockReturnValueOnce('queued steer').mockReturnValue(undefined)
    })
    await inputs(f.cli, 4)
    abort.abort()
    await expect(third).rejects.toThrow()
    f.service.commitInterrupted('thread', 'h')
    await vi.waitFor(() => expect(process.interruptOptions).toEqual([undefined, { cancelQueued: true }]))
    await vi.waitFor(() => expect(f.host.notice).toHaveBeenCalledExactlyOnceWith('thread', expect.stringContaining('four-hour limit')))
    await expect(f.chat({ history: 'h', systemPromptAppend: 'new rules' })).rejects.toMatchObject({ message: expect.stringMatching(/may not arrive/) })
  })

  it('a discarded wake never discharges anything, not even what a cut-off turn left for it', async () => {
    const f = fixture()
    const process = await cutOffAfterNotification(f)
    f.service.setLiveHost(null)
    process.emit(resultFrame({ uuids: [process.uuid(1)], terminalReason: 'aborted_streaming' }))
    // The wake Claude owes for the notification starts; there is no host to run it, so it is stopped.
    process.emit(textDelta('hidden work'))
    await vi.waitFor(() => expect(process.interrupts).toBe(2))
    process.emit(resultFrame({ text: 'hidden work', origin: 'task-notification' }))
    await later(30)
    expect(f.service.hasBackgroundWork('thread')).toBe(true)
    await vi.waitFor(() => expect(f.host.notice).not.toHaveBeenCalled())
  })

  it('a steer still queued when a steered continuation is cancelled is cancelled with it, or stays owned', async () => {
    for (const receipts of [true, false]) {
      const f = fixture()
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      await withHelperTurn(f)
      const process = f.cli.last
      process.receipts = receipts
      process.emit(notification('bash-1'), textDelta('reading the report'))
      await vi.waitFor(() => expect(f.host.continuationStarted).toHaveBeenCalledTimes(1))
      const abort = new AbortController()
      const continuation = f.service.chat({
        threadId: 'thread', cwd: f.home, model: 'sonnet', prompt: '', continuation: true, onText: () => undefined, signal: abort.signal,
        drainSteer: vi.fn<() => string | undefined>().mockReturnValueOnce('queued steer').mockReturnValue(undefined)
      })
      // The steer reaches Claude's queue; Claude has not started it.
      await inputs(f.cli, 2)
      const steer = process.uuid(1)
      abort.abort()
      await expect(continuation).rejects.toThrow()
      await vi.waitFor(() => expect(process.interrupts).toBe(1))
      // Claude is asked to cancel it in the interrupt itself; a Claude that cannot says so, and the cancelled wake keeps
      // owning it (its helpers keep the process).
      expect(process.interruptOptions).toEqual([{ cancelQueued: true }])
      const session = (f.service as unknown as { live: Map<string, { owedResults: number }> }).live.get('thread')!
      const runTwice = () => warn.mock.calls.filter(([text]) => String(text).includes('may run twice'))
      if (receipts) {
        expect(process.queued).toEqual([])
        await vi.waitFor(() => expect(session.owedResults).toBe(0))
        expect(runTwice()).toEqual([])
      } else {
        expect(session.owedResults).toBe(1)
        // The cancel is unconfirmed and the helpers keep the process: the steer may run there too, which is logged.
        await vi.waitFor(() => expect(runTwice()).toEqual([[expect.any(String), expect.objectContaining({ messageIds: [steer], messages: 1, steers: 1 })]]))
        // The steer's own result belongs to the cancelled wake, not to the next turn.
        f.service.commitInterrupted('thread', '')
        f.cli.reply = undefined
        let done = false
        const next = f.chat({ history: '' }).then((text) => { done = true; return text })
        await inputs(f.cli, 3)
        process.emit(resultFrame({ uuids: [steer], text: 'stray' }))
        await later(30)
        expect(done).toBe(false)
        process.answer(process.uuid(2), 'next')
        expect(await next).toBe('next')
      }
      warn.mockRestore()
    }
  })

  it('a turn that failed before pushing leaves no boundary: the next request does not reuse the process', async () => {
    const f = fixture()
    helper(f)
    await f.turn({ history: 'h' }, 'h')
    f.cli.reply = (message, process) => process.emit(resultFrame({ uuids: [String(message.uuid)], error: 'rate limit' }))
    await expect(f.chat({ history: 'h' })).rejects.toThrow('rate limit')
    f.service.commitFailed('thread', 'h + A')
    // Turn B fails before it pushes anything (an image Claude cannot take).
    await expect(f.chat({ history: 'h + A', images: [{ name: 'x.bmp', mimeType: 'image/bmp', data: 'AAAA' }] as never })).rejects.toThrow('Unsupported Claude image')
    f.service.commitFailed('thread', 'h + A + B')
    // Claude never saw B, so a request that carries B must not continue on the process.
    await expect(f.chat({ history: 'h + A + B' })).rejects.toMatchObject({ message: expect.stringContaining('conversation changed') })
  })

  it('a message pushed before the wake that folds the cut-off notification in sees it, and commits it', async () => {
    const f = fixture()
    const process = await cutOffAfterNotification(f)
    f.cli.reply = undefined
    const mine = f.chat({ prompt: 'mine', history: 'h' })
    await inputs(f.cli, 3)
    process.emit(resultFrame({ uuids: [process.uuid(1)], terminalReason: 'aborted_streaming' }))
    // The wake Claude owed folds the message in.
    process.emit(textDelta('report and answer', process.uuid(2)), resultFrame({ uuids: [process.uuid(2)], text: 'report and answer', origin: 'task-notification' }))
    expect(await mine).toBe('report and answer')
    f.service.commitConversation('thread', 'h')
    expect(f.service.hasBackgroundWork('thread')).toBe(false)
  })

  it('Stop right after a cancel that dropped queued messages posts no note: the helpers it ended have no result to miss', async () => {
    const f = fixture()
    helper(f)
    await f.turn({ history: 'h' }, 'h')
    const process = f.cli.last
    f.cli.reply = undefined
    const abort = new AbortController()
    const second = f.chat({
      history: 'h',
      signal: abort.signal,
      drainSteer: vi.fn<() => string | undefined>().mockReturnValueOnce('queued steer').mockReturnValue(undefined)
    })
    await inputs(f.cli, 2)
    process.emit(textDelta('working', process.uuid(1)), notification('bash-1'))
    await inputs(f.cli, 3)
    abort.abort()
    await expect(second).rejects.toThrow()
    expect(f.service.stopThread('thread')).toBe('stopped')
    await later(60)
    expect(f.host.notice).not.toHaveBeenCalled()
  })

  it('tells the drain token to the provider when a steer is pushed, so the drain is never restored', async () => {
    const f = fixture()
    silent(f.cli)
    const steerTaken = vi.fn()
    const turn = f.chat({
      drainSteer: () => undefined,
      drainSteerEntry: vi.fn<() => { text: string; token: string } | undefined>().mockReturnValueOnce({ text: 'steer', token: 'drain-1' }).mockReturnValue(undefined),
      steerTaken
    })
    await inputs(f.cli, 2)
    expect(steerTaken).toHaveBeenCalledExactlyOnceWith('drain-1')
    const process = f.cli.last
    process.emit(resultFrame({ uuids: [process.uuid(0), process.uuid(1)], text: 'ok' }))
    await turn
  })

  it('a steer sent with an image reaches Claude Code with the image', async () => {
    const f = fixture()
    silent(f.cli)
    const data = Buffer.from('png bytes').toString('base64')
    const turn = f.chat({
      drainSteer: () => undefined,
      drainSteerEntry: vi.fn<NonNullable<ClaudeSubscriptionChatInput['drainSteerEntry']>>()
        .mockReturnValueOnce({ text: 'look at this', token: 'drain-1', images: [{ mimeType: 'image/png', data, name: 'shot.png' }] })
        .mockReturnValue(undefined)
    })
    await inputs(f.cli, 2)
    const process = f.cli.last
    expect(process.inputs[1]!.message.content).toEqual([
      expect.objectContaining({ type: 'text', text: 'look at this' }),
      expect.objectContaining({ type: 'image', source: expect.objectContaining({ type: 'base64', media_type: 'image/png', data }) })
    ])
    process.emit(resultFrame({ uuids: [process.uuid(0), process.uuid(1)], text: 'ok' }))
    await turn
  })

  it('a result held back for a steer still lets the folded run adopt the cut-off notification', async () => {
    const f = fixture()
    const process = await cutOffAfterNotification(f)
    f.cli.reply = undefined
    let open!: () => void
    process.backgroundGate = new Promise<void>((resolve) => { open = resolve })
    const drainSteer = vi.fn<() => string | undefined>(() => undefined)
    const mine = f.chat({
      prompt: 'mine',
      history: 'h',
      drainSteer,
      returnSteer: vi.fn()
    })
    await inputs(f.cli, 3)
    const uuid = process.uuid(2)
    // A foreground subagent the steer moves to the background first.
    process.emit(toolStart('agent-1', 'Agent', uuid), taskStarted('agent-1', 'task-agent-1'))
    await later(30)
    drainSteer.mockReturnValueOnce('late steer')
    await vi.waitFor(() => expect(process.backgrounded).toBe(1))
    // The wake that folds the message in answers while the steer still waits for foreground work to move.
    process.emit(resultFrame({ uuids: [process.uuid(1)], terminalReason: 'aborted_streaming' }))
    process.emit(textDelta('report and answer', uuid), resultFrame({ uuids: [uuid], text: 'report and answer', origin: 'task-notification' }))
    await later(30)
    open()
    expect(await mine).toBe('report and answer')
    f.service.commitConversation('thread', 'h')
    expect(f.service.hasBackgroundWork('thread')).toBe(false)
  })

  /** Turn A is cancelled with a steer Claude has not started; its interrupt then never answers. */
  const cancelThatNeverAnswers = async (f: ReturnType<typeof fixture>) => {
    await f.turn({ history: 'h' }, 'h')
    const process = f.cli.last
    f.cli.reply = undefined
    const abort = new AbortController()
    const first = f.chat({
      history: 'h',
      signal: abort.signal,
      drainSteer: vi.fn<() => string | undefined>().mockReturnValueOnce('queued steer').mockReturnValue(undefined)
    })
    await inputs(f.cli, 3)
    process.interruptGate = new Promise(() => undefined)
    abort.abort()
    await expect(first).rejects.toThrow()
    f.service.commitInterrupted('thread', 'h')
    await vi.waitFor(() => expect(process.interrupts).toBe(1))
    return process
  }

  it('an interrupt that never answers fails the waiting push within the bound, closes the process and the next turn starts a fresh one', async () => {
    const f = fixture({ interruptTimeoutMs: 150 })
    const process = await cancelThatNeverAnswers(f)
    const started = Date.now()
    const second = f.chat({ history: 'h' })
    await expect(second).rejects.toThrow(/did not answer a cancel in time/)
    expect(Date.now() - started).toBeLessThan(3000)
    expect(process.closed).toBe(true)
    expect(f.service.liveThreadIds()).toEqual([])
    f.cli.reply = (message, self) => self.answer(String(message.uuid), 'fresh')
    expect(await f.chat({ history: 'h' })).toBe('fresh')
    expect(f.cli.processes).toHaveLength(2)
  })

  it('cancelling a turn that waits on a cancel frees its call at once', async () => {
    const f = fixture({ interruptTimeoutMs: 600_000 })
    await cancelThatNeverAnswers(f)
    const abort = new AbortController()
    const second = f.chat({ history: 'h', signal: abort.signal })
    second.catch(() => undefined)
    await later(100)
    expect(f.cli.last.inputs).toHaveLength(3)
    const before = Date.now()
    abort.abort()
    await expect(second).rejects.toThrow()
    expect(Date.now() - before).toBeLessThan(1000)
    // The process is not closed for it: the first cancel is still unanswered, and Stop ends it.
    expect(f.cli.last.closed).toBe(false)
  })

  it('a sweep that took a wake\'s steer does not fail the wake that is still running', async () => {
    const f = fixture()
    await withHelperTurn(f)
    const process = f.cli.last
    process.emit(notification('bash-1'), textDelta('reading the report'))
    await vi.waitFor(() => expect(f.host.continuationStarted).toHaveBeenCalledTimes(1))
    const id = f.host.continuationStarted.mock.calls[0][1].id
    let ended = false
    const wake = f.service.chat({
      threadId: 'thread', cwd: f.home, model: 'sonnet', prompt: '', continuation: true, continuationId: id, onText: () => undefined,
      drainSteer: vi.fn<() => string | undefined>().mockReturnValueOnce('steer for the wake').mockReturnValue(undefined)
    }).finally(() => { ended = true })
    await inputs(f.cli, 2)
    const steerId = process.uuid(1)
    // Another run's cancel sweeps the wake's queued steer up.
    const live = (f.service as unknown as { live: Map<string, { cancelId(id: string): void }> }).live.get('thread')!
    live.cancelId(steerId)
    await later(50)
    expect(ended).toBe(false)
    process.emit(textDelta('the report is read'), resultFrame({ text: 'the report is read', origin: 'task-notification' }))
    expect(await wake).toContain('the report is read')
  })

  it('a cancel that never answers tells the thread its helpers ended, though no push is left waiting', async () => {
    const f = fixture({ interruptTimeoutMs: 100 })
    helper(f)
    await f.turn({ history: 'h' }, 'h')
    const process = f.cli.last
    f.cli.reply = undefined
    const abort = new AbortController()
    const first = f.chat({
      history: 'h',
      signal: abort.signal,
      drainSteer: vi.fn<() => string | undefined>().mockReturnValueOnce('queued steer').mockReturnValue(undefined)
    })
    await inputs(f.cli, 3)
    process.interruptGate = new Promise(() => undefined)
    abort.abort()
    await expect(first).rejects.toThrow()
    await vi.waitFor(() => expect(process.closed).toBe(true))
    expect(f.host.notice).toHaveBeenCalledExactlyOnceWith('thread', expect.stringContaining('background helpers it was running ended'))
    expect(f.service.hasBackgroundWork('thread')).toBe(false)
  })

  it('a refusal for an undone or edited conversation does not let the next request continue on the process', async () => {
    const f = fixture()
    helper(f)
    await f.turn({ history: 'h' }, 'h')
    f.cli.reply = undefined
    // The conversation was edited: the history before this request is not what the process holds.
    await expect(f.chat({ history: 'edited', model: 'sonnet' })).rejects.toMatchObject({ message: expect.stringContaining('conversation changed') })
    f.service.commitFailed('thread', 'edited + the refused request')
    await expect(f.chat({ history: 'edited + the refused request' })).rejects.toMatchObject({ message: expect.stringContaining('conversation changed') })
    expect(f.cli.processes).toHaveLength(1)
    // Whereas a refusal that only the new message caused leaves the boundary.
    await expect(f.chat({ history: 'h', systemPromptAppend: 'new rules' })).rejects.toMatchObject({ message: expect.stringContaining('instructions changed') })
    f.service.commitFailed('thread', 'h + refused')
    f.cli.reply = (message, process) => process.answer(String(message.uuid), 'ok')
    expect(await f.chat({ history: 'h + refused' })).toBe('ok')
    expect(f.cli.processes).toHaveLength(1)
  })

  it('closing the process while a push waits on a cancel releases the push', async () => {
    const f = fixture({ interruptTimeoutMs: 600_000 })
    await cancelThatNeverAnswers(f)
    const second = f.chat({ history: 'h' })
    second.catch(() => undefined)
    await later(100)
    expect(f.cli.last.inputs).toHaveLength(3)
    expect(f.service.stopThread('thread')).toBe('stopped')
    await expect(second).rejects.toThrow()
  })

  it('a prompt pushed while a cancel waits for its receipt is not swept up by it', async () => {
    const f = fixture()
    await f.turn({ history: 'h' }, 'h')
    const process = f.cli.last
    f.cli.reply = undefined
    const abort = new AbortController()
    const first = f.chat({
      history: 'h',
      signal: abort.signal,
      drainSteer: vi.fn<() => string | undefined>().mockReturnValueOnce('queued steer').mockReturnValue(undefined)
    })
    await inputs(f.cli, 3)
    // The first interrupt's receipt is slow.
    let release!: () => void
    process.interruptGate = new Promise<void>((resolve) => { release = resolve })
    abort.abort()
    await expect(first).rejects.toThrow()
    f.service.commitInterrupted('thread', 'h')
    await vi.waitFor(() => expect(process.interrupts).toBe(1))
    // A new turn starts meanwhile: its prompt waits for the cancel to finish instead of racing it.
    f.cli.reply = (message, self) => self.answer(String(message.uuid), 'second answer')
    const second = f.chat({ history: 'h' })
    await later(150)
    expect(process.inputs).toHaveLength(3)
    process.interruptGate = undefined
    release()
    expect(await second).toBe('second answer')
    expect(process.interruptOptions).toEqual([{ cancelQueued: true }])
  })

  it('a continuation a run already claimed that Claude then folded a message into ends without a result of its own', async () => {
    const f = fixture()
    await withHelperTurn(f)
    const process = f.cli.last
    process.emit(notification('bash-1'), textDelta('reading the report'))
    await vi.waitFor(() => expect(f.host.continuationStarted).toHaveBeenCalledTimes(1))
    const id = f.host.continuationStarted.mock.calls[0][1].id
    const claimed = f.service.chat({ threadId: 'thread', cwd: f.home, model: 'sonnet', prompt: '', continuation: true, continuationId: id, onText: () => undefined })
    claimed.catch(() => undefined)
    // A message of ours is pushed straight into the live session (a race the host cannot normally lose).
    const live = (f.service as unknown as { live: Map<string, { beginRun(consumer: () => void): { done: Promise<unknown> }; push(run: unknown, message: unknown): string }> }).live.get('thread')!
    const run = live.beginRun(() => undefined)
    live.push(run, { type: 'user', message: { role: 'user', content: 'mine' }, parent_tool_use_id: null, session_id: '' })
    await inputs(f.cli, 2)
    const uuid = process.uuid(1)
    process.emit(textDelta('report and answer', uuid), resultFrame({ uuids: [uuid], text: 'report and answer', origin: 'task-notification' }))
    await run.done
    // The claimed wake has no turn of its own: it fails as folded, with no text to publish as "Done.".
    await expect(claimed).rejects.toMatchObject({ code: 'claude_continuation_folded' })
  })

  it('a discarded wake that is still in flight is reported, so its tool calls are refused', async () => {
    const f = fixture()
    f.host.continuationStarted.mockImplementation(() => {
      throw new Error('no worker')
    })
    await withHelperTurn(f)
    const process = f.cli.last
    // The wake is reported and discarded; then a message of ours is pushed, so the wake is not interrupted at its first frame.
    process.emit(notification('bash-1'))
    await later(30)
    const mine = f.chat({ prompt: 'mine', history: '' })
    mine.catch(() => undefined)
    await inputs(f.cli, 2)
    process.emit(textDelta('hidden wake work'))
    await vi.waitFor(() => expect(f.service.inFlightContinuation('thread')).toMatchObject({ discarded: true }))
    expect(process.interrupts).toBe(0)
    process.emit(textDelta('answer', process.uuid(1)), resultFrame({ uuids: [process.uuid(1)], text: 'answer' }))
    await mine
  })

  it('a steered wake held at its result for a steer Claude Code took leaves another wake its own frames and result', async () => {
    const f = fixture({ lateSteerReadMs: 60_000 })
    await withHelperTurn(f)
    const process = f.cli.last
    process.emit(roster({ id: 'bash-1' }, { id: 'bash-2' }))
    process.emit(notification('bash-1'), textDelta('wake one'))
    await vi.waitFor(() => expect(f.host.continuationStarted).toHaveBeenCalledTimes(1))
    const first = f.service.chat({
      threadId: 'thread', cwd: f.home, model: 'sonnet', prompt: '', continuation: true, continuationId: f.host.continuationStarted.mock.calls[0][1].id, onText: () => undefined,
      drainSteer: vi.fn<() => string | undefined>().mockReturnValueOnce('steer for wake one').mockReturnValue(undefined)
    })
    await inputs(f.cli, 2)
    const steer = process.uuid(1)
    // The wake's result comes before the steer was read, and a turn has taken the steer without saying so yet.
    process.markStarted(steer)
    process.emit(resultFrame({ text: 'wake one', origin: 'task-notification', queued: 0 }))
    await vi.waitFor(() => expect(process.cancelAsyncCalls).toEqual([steer]))
    // Meanwhile another task finishes, and Claude Code wakes for it: a frame and a result that name nothing.
    process.emit(notification('bash-2'))
    await vi.waitFor(() => expect(f.host.continuationStarted).toHaveBeenCalledTimes(2))
    process.emit(textDelta('wake two'), resultFrame({ text: 'wake two', origin: 'task-notification' }))
    await later(30)
    // Then the steer's turn shows itself, and the held wake goes on to its answer.
    process.emit(textDelta('steer answered', steer), resultFrame({ uuids: [steer], text: 'steer answered' }))
    const firstText = await first
    expect(firstText).toContain('wake one')
    expect(firstText).toContain('steer answered')
    expect(firstText).not.toContain('wake two')
    // Asked once: the other wake's result did not end the held one again.
    expect(process.cancelAsyncCalls).toEqual([steer])
    // The other wake kept what it said, for the run that takes it.
    const secondText = await f.service.chat({
      threadId: 'thread', cwd: f.home, model: 'sonnet', prompt: '', continuation: true, continuationId: f.host.continuationStarted.mock.calls[1][1].id, onText: () => undefined
    })
    expect(secondText).toContain('wake two')
    expect(secondText).not.toContain('wake one')
    expect(secondText).not.toContain('steer answered')
  })

  it('a late steer handed back with no read signal: its stand-in owns it until the cutoff, and a turn for it after that reaches no run', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const f = fixture({ lateSteerReadMs: 20, lateSteerStandInMs: 200 })
      silent(f.cli)
      const returned = vi.fn()
      const turn = f.turn({
        prompt: 'go', returnSteer: returned,
        drainSteer: vi.fn<() => string | undefined>().mockReturnValueOnce('late steer').mockReturnValue(undefined)
      })
      await inputs(f.cli, 2)
      const process = f.cli.last
      const steer = process.uuid(1)
      // Claude Code answers that it could not drop the steer, and never says anything about it again.
      process.cancelAsyncTakenThenDropped = 'silent'
      process.emit(textDelta('the reply', process.uuid(0)), resultFrame({ uuids: [process.uuid(0)], text: 'the reply', queued: 0 }))
      expect(await turn).toBe('the reply')
      expect(returned).toHaveBeenCalledTimes(1)
      expect(returned).toHaveBeenCalledWith('late steer', undefined)
      const session = (f.service as unknown as { live: Map<string, { owedResults: number }> }).live.get('thread')!
      // A stand-in owns the steer until the cutoff, then ends.
      expect(session.owedResults).toBe(1)
      await vi.waitFor(() => expect(session.owedResults).toBe(0))

      // A turn for the steer after all, while the next prompt waits: none of it reaches that prompt.
      const next = f.chat({ prompt: 'next', history: '' })
      await inputs(f.cli, 3)
      process.answer(steer, 'STEERANSWER-1STEERANSWER-2', ['STEERANSWER-1', 'STEERANSWER-2'])
      process.answer(process.uuid(2), 'next answer')
      expect(await next).toBe('next answer')
    } finally {
      warn.mockRestore()
    }
  })

  it('a late steer handed back with no read signal that Claude Code then reads is marked as one that may run twice, and its turn is dropped', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const f = fixture({ lateSteerReadMs: 20 })
      silent(f.cli)
      const returned = vi.fn()
      const turn = f.turn({
        prompt: 'go', returnSteer: returned,
        drainSteer: vi.fn<() => string | undefined>().mockReturnValueOnce('late steer').mockReturnValue(undefined)
      })
      await inputs(f.cli, 2)
      const process = f.cli.last
      const steer = process.uuid(1)
      process.markStarted(steer)
      process.emit(textDelta('the reply', process.uuid(0)), resultFrame({ uuids: [process.uuid(0)], text: 'the reply', queued: 0 }))
      expect(await turn).toBe('the reply')
      expect(returned).toHaveBeenCalledTimes(1)
      const session = (f.service as unknown as { live: Map<string, { owedResults: number }> }).live.get('thread')!
      expect(session.owedResults).toBe(1)
      process.emit(lifecycle(steer, 'started'))
      await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringContaining('may run twice'), expect.objectContaining({ messageIds: [steer] })))
      process.answer(steer, 'steer answered late')
      await vi.waitFor(() => expect(session.owedResults).toBe(0))
      // The next turn gets only its own answer.
      process.onInput = (message, self) => self.answer(String(message.uuid), 'next answer')
      expect(await f.chat({ prompt: 'next', history: '' })).toBe('next answer')
    } finally {
      warn.mockRestore()
    }
  })

  it.each(['taken', 'taken then dropped'] as const)(
    'Stop while Claude Code answers whether it could drop a late steer (%s): false is no read, so the steer is handed back once',
    async (how) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      try {
        const f = fixture()
        silent(f.cli)
        const returned = vi.fn()
        const read = vi.fn()
        const stop = new AbortController()
        const turn = f.chat({
          prompt: 'go', signal: stop.signal, returnSteer: returned, onSteer: read,
          drainSteer: vi.fn<() => string | undefined>().mockReturnValueOnce('late steer').mockReturnValue(undefined)
        })
        await inputs(f.cli, 2)
        const process = f.cli.last
        const steer = process.uuid(1)
        if (how === 'taken') process.markStarted(steer)
        else process.cancelAsyncTakenThenDropped = 'silent'
        let answer!: () => void
        process.cancelAsyncGate = new Promise<void>((resolve) => { answer = resolve })
        process.emit(textDelta('the reply', process.uuid(0)), resultFrame({ uuids: [process.uuid(0)], text: 'the reply', queued: 0 }))
        await vi.waitFor(() => expect(process.cancelAsyncCalls).toEqual([steer]))
        // Stop comes first; then Claude Code answers that it could not drop the steer, and nothing shows it read.
        stop.abort()
        await later(30)
        answer()
        await turn.catch(() => undefined)
        expect(returned).toHaveBeenCalledExactlyOnceWith('late steer', undefined)
        expect(read).not.toHaveBeenCalled()
        // Still queued in the fake when it is dropped: Stop's sweep drops it first, and its receipt hands it back.
        if (how === 'taken') expect(warn).toHaveBeenCalledWith(expect.stringContaining('handed back'), expect.objectContaining({ messageIds: [steer] }))
      } finally {
        warn.mockRestore()
      }
    }
  )

  it('Stop while a run waits for a read signal of a late steer Claude Code could not drop: it is handed back once, and a turn for it later is marked', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const { f, process, steer, turn, stop, returned, read } = await heldForDroppedSteer()
      stop.abort()
      await turn.catch(() => undefined)
      expect(returned).toHaveBeenCalledExactlyOnceWith('late steer', undefined)
      expect(read).not.toHaveBeenCalled()
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('handed back'), expect.objectContaining({ messageIds: [steer] }))
      // A stand-in owns it, so a turn Claude Code runs for it after all is marked and reaches no other run.
      const session = (f.service as unknown as { live: Map<string, { owedResults: number }> }).live.get('thread')!
      expect(session.owedResults).toBe(1)
      process.emit(lifecycle(steer, 'started'))
      await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringContaining('may run twice'), expect.objectContaining({ messageIds: [steer] })))
      process.answer(steer, 'STEERANSWER')
      await vi.waitFor(() => expect(session.owedResults).toBe(0))
      expect(returned).toHaveBeenCalledTimes(1)
      expect(read).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  it('Stop hands back a late steer Claude Code could not drop; the interrupted turn\'s error result that names it is no sign it may run twice', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const { f, process, steer, turn, stop, returned, read } = await heldForDroppedSteer()
      stop.abort()
      await turn.catch(() => undefined)
      expect(returned).toHaveBeenCalledExactlyOnceWith('late steer', undefined)
      const session = (f.service as unknown as { live: Map<string, { owedResults: number }> }).live.get('thread')!
      expect(session.owedResults).toBe(1)
      process.emit(resultFrame({ uuids: [steer], error: 'interrupted', terminalReason: 'aborted_streaming' }))
      await vi.waitFor(() => expect(session.owedResults).toBe(0))
      await later(20)
      expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('may run twice'), expect.anything())
      expect(returned).toHaveBeenCalledTimes(1)
      expect(read).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  it.each(['stopThread', 'close'] as const)(
    'the process is released (%s) while a run waits for a read signal of a late steer Claude Code could not drop: it is handed back once',
    async (how) => {
      const { f, turn, returned, read } = await heldForDroppedSteer()
      if (how === 'stopThread') expect(f.service.stopThread('thread')).toBe('stopped')
      else (f.service as unknown as { live: Map<string, { close(): void }> }).live.get('thread')!.close()
      await turn.catch(() => undefined)
      expect(returned).toHaveBeenCalledExactlyOnceWith('late steer', undefined)
      expect(read).not.toHaveBeenCalled()
    }
  )

  it('Claude Code dies while a run waits for a read signal of a late steer it could not drop: it is handed back once', async () => {
    const { process, turn, returned, read } = await heldForDroppedSteer()
    process.end()
    await turn.catch(() => undefined)
    expect(returned).toHaveBeenCalledExactlyOnceWith('late steer', undefined)
    expect(read).not.toHaveBeenCalled()
  })

  it('a late steer Claude Code could not drop that then says it started, and the model answers, counts as read: Stop after that does not hand it back', async () => {
    const { process, steer, turn, stop, returned, read } = await heldForDroppedSteer()
    process.emit(lifecycle(steer, 'started'))
    await later(20)
    // Taken for the next request is not read yet.
    expect(read).not.toHaveBeenCalled()
    process.emit(messageStart(steer))
    await vi.waitFor(() => expect(read).toHaveBeenCalledExactlyOnceWith('late steer'))
    stop.abort()
    await turn.catch(() => undefined)
    expect(returned).not.toHaveBeenCalled()
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('a late steer Claude Code took for its next request, then a Stop before the model answered: handed back once, never read', async () => {
    const { process, steer, turn, stop, returned, read } = await heldForDroppedSteer()
    process.emit(lifecycle(steer, 'started'))
    await later(20)
    stop.abort()
    await turn.catch(() => undefined)
    expect(read).not.toHaveBeenCalled()
    expect(returned).toHaveBeenCalledExactlyOnceWith('late steer', undefined)
  })

  it('a steered continuation ignores an abort result that echoes no id and ends at its own result', async () => {
    const f = fixture()
    await withHelperTurn(f)
    const process = f.cli.last
    process.emit(notification('bash-1'), textDelta('reading the report'))
    await vi.waitFor(() => expect(f.host.continuationStarted).toHaveBeenCalledTimes(1))
    let ended = false
    const continuation = f.service.chat({
      threadId: 'thread', cwd: f.home, model: 'sonnet', prompt: '', continuation: true, onText: () => undefined,
      drainSteer: vi.fn<() => string | undefined>().mockReturnValueOnce('please also check X').mockReturnValue(undefined)
    }).finally(() => { ended = true })
    await inputs(f.cli, 2)
    expect(process.inputs[1]).toMatchObject({ priority: 'now' })
    process.emit(resultFrame({ terminalReason: 'aborted_streaming', origin: 'task-notification', queued: 1 }))
    await later(30)
    expect(ended).toBe(false)
    process.emit(textDelta('checked X', process.uuid(1)), resultFrame({ uuids: [process.uuid(1)], text: 'checked X', origin: 'task-notification' }))
    expect(await continuation).toContain('checked X')
  })

  it('with no host, a message folded into the wake turn is not interrupted with it, and the abandoned wake ends', async () => {
    const f = fixture()
    f.service.setLiveHost(null)
    await withHelperTurn(f)
    const process = f.cli.last
    process.emit(notification('bash-1'))
    await later(30)
    f.cli.reply = undefined
    const mine = f.chat({ prompt: 'mine', history: '' })
    await inputs(f.cli, 2)
    // The wake turn begins before Claude takes the message; it may carry it.
    process.emit(textDelta('wake text'))
    await later(30)
    expect(process.interrupts).toBe(0)
    process.emit(textDelta('answer to mine', process.uuid(1)), resultFrame({ uuids: [process.uuid(1)], text: 'answer to mine', origin: 'task-notification' }))
    expect(await mine).toBe('answer to mine')
    expect(process.interrupts).toBe(0)
    f.service.commitConversation('thread', '')
    // The abandoned wake is over: the next turn's unstamped frames are its own.
    f.cli.reply = (message, self) => self.answer(String(message.uuid), 'next', ['n', 'ext'])
    expect(await f.turn({ history: '' })).toBe('next')
  })

  it('after a failed turn a plain resend continues on the process, an undone conversation does not', async () => {
    const f = fixture()
    helper(f)
    await f.turn({ history: 'h' }, 'h')
    const failing = (message: { uuid?: string }, process: { emit(...frames: Record<string, unknown>[]): void }) =>
      process.emit(resultFrame({ uuids: [String(message.uuid)], error: 'rate limit' }))
    f.cli.reply = failing as never
    await expect(f.chat({ history: 'h' })).rejects.toThrow('rate limit')
    // The adapter reports what the failed turn left: the history with its request in it. The process holds it, so a
    // turn that continues the failed one may go on there.
    expect(f.service.commitFailed('thread', 'h + failed request')).toBe(true)
    f.cli.reply = (message, process) => process.answer(String(message.uuid), 'again')
    // The conversation was undone back to before the failed request: the process still holds it.
    await expect(f.chat({ history: 'h' })).rejects.toMatchObject({ message: expect.stringContaining('conversation changed') })
    expect(f.cli.processes).toHaveLength(1)
    // A plain resend carries the boundary the failed turn left.
    expect(await f.chat({ history: 'h + failed request' })).toBe('again')
    expect(f.cli.processes).toHaveLength(1)
    expect(f.cli.last.text(2)).not.toContain('Previous conversation')
  })

  it('the idle release cannot close the process between acquiring it and pushing the turn', async () => {
    vi.useFakeTimers()
    const f = fixture({ idleCloseMs: 1000 })
    await f.turn({ permissionMode: 'ask', history: 'h' }, 'h')
    const process = f.cli.last
    process.permissionGate = new Promise((resolve) => setTimeout(resolve, 5000))
    f.cli.reply = (message, self) => self.answer(String(message.uuid), 'ok')
    const turn = f.chat({ history: 'h' })
    await vi.advanceTimersByTimeAsync(2500)
    expect(process.closed).toBe(false)
    await vi.advanceTimersByTimeAsync(4000)
    expect(await turn).toBe('ok')
    expect(f.cli.processes).toHaveLength(1)
  })

  it('what a helper asks for after a cancelled turn is not refused as "Turn cancelled"', async () => {
    const f = fixture()
    await f.turn({ child: { readOnly: true }, history: 'h' }, 'h')
    const process = f.cli.last
    silent(f.cli)
    const abort = new AbortController()
    const second = f.chat({ child: { readOnly: true }, history: 'h', signal: abort.signal })
    await inputs(f.cli, 2)
    process.emit(textDelta('working', process.uuid(1)))
    await later(20)
    abort.abort()
    await expect(second).rejects.toThrow()
    const decision = await process.options.canUseTool!('Read', {}, { signal: new AbortController().signal } as never)
    expect(decision).toMatchObject({ behavior: 'allow' })
  })

  it('a stray root frame that no task announced opens no continuation and does not pin the process', async () => {
    vi.useFakeTimers()
    const f = fixture({ idleCloseMs: 1000 })
    await f.turn()
    const process = f.cli.last
    process.emit(textDelta('stray'))
    await vi.advanceTimersByTimeAsync(10)
    expect(f.host.continuationStarted).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1500)
    expect(process.closed).toBe(true)
  })

  it.each([true, false])('a steer still queued when its turn is cancelled never ends a later turn (receipts %s)', async (receipts) => {
    const f = fixture()
    await f.turn({ history: 'h' }, 'h')
    const process = f.cli.last
    process.receipts = receipts
    silent(f.cli)
    const abort = new AbortController()
    const drainSteer = vi.fn<() => string | undefined>().mockReturnValueOnce('queued steer').mockReturnValue(undefined)
    const second = f.chat({ history: 'h', drainSteer, signal: abort.signal })
    await inputs(f.cli, 2)
    process.emit(textDelta('go', process.uuid(1)))
    await inputs(f.cli, 3)
    abort.abort()
    await expect(second).rejects.toThrow()
    f.service.commitInterrupted('thread', 'h')
    if (!receipts) {
      // A Claude Code with no receipt ignored the queue cancel, and nothing keeps its process: it is closed, so the
      // steer handed back to Mousse does not also run there. The next turn starts a fresh process.
      await vi.waitFor(() => expect(process.closed).toBe(true))
      f.cli.reply = (message, self) => self.answer(String(message.uuid), 'third')
      expect(await f.chat({ history: 'h' })).toBe('third')
      return
    }
    process.emit(resultFrame({ uuids: [process.uuid(1)], terminalReason: 'aborted_streaming' }))
    // The next turn runs; the steer's own result, if Claude still produces one, is not the next turn's.
    let done = false
    const third = f.chat({ history: 'h' }).then((text) => {
      done = true
      return text
    })
    await inputs(f.cli, 4)
    process.emit(resultFrame({ uuids: [process.uuid(2)], text: 'steer result' }))
    await later(30)
    expect(done).toBe(false)
    process.answer(process.uuid(3), 'third')
    expect(await third).toBe('third')
  })

  it('never stops individual tasks: aborts, steers and Stop interrupt or close, and the process is created without a per-task stop', async () => {
    const f = fixture()
    f.cli.reply = (message, process) => {
      process.emit(roster({ id: 'bash-1' }, { id: 'agent-1', type: 'local_agent' }))
      process.answer(String(message.uuid), 'started')
    }
    await f.turn({ history: 'h' }, 'h')
    const process = f.cli.last
    silent(f.cli)
    const abort = new AbortController()
    const steered = f.chat({ history: 'h', signal: abort.signal, drainSteer: vi.fn<() => string | undefined>().mockReturnValueOnce('steer').mockReturnValue(undefined) })
    await inputs(f.cli, 2)
    process.emit(textDelta('x', process.uuid(1)))
    await inputs(f.cli, 3)
    abort.abort()
    await expect(steered).rejects.toThrow()
    expect(f.service.stopThread('thread')).toBe('stopped')
    expect(process.stoppedTasks).toEqual([])
    expect(JSON.stringify(process.options)).not.toContain('perTaskStopAffordance')
    expect(process.closed).toBe(true)
  })
})

/**
 * What a check against Claude Code 2.1.308 (SDK 0.3.291) showed: an interrupt stops background agents
 * (each reports `stopped` and no turn follows) and leaves shells running; a wake turn that was cut off has
 * already read its notification; and messages Claude reads together are answered by one result that names
 * all of them.
 */
describe('background helpers as the real Claude Code reports them', () => {
  const startedWith = (f: ReturnType<typeof fixture>, ...tasks: Array<{ id: string; type: string }>) => {
    f.cli.reply = (message, process) => {
      process.emit(roster(...tasks))
      process.answer(String(message.uuid), 'started')
    }
  }
  /** Lets a moment pass, whether the clock is real or faked. */
  const moment = (ms: number) => (vi.isFakeTimers() ? vi.advanceTimersByTimeAsync(ms) : later(ms))
  const agent = (f: ReturnType<typeof fixture>) => startedWith(f, { id: 'agent-1', type: 'local_agent' })
  const shell = (f: ReturnType<typeof fixture>) => startedWith(f, { id: 'bash-1', type: 'local_bash' })
  /** Turn two is cut off while it streams; the interrupt is the plain one. */
  const cutOff = async (f: ReturnType<typeof fixture>) => {
    await f.turn({ history: 'h' }, 'h')
    const process = f.cli.last
    f.cli.reply = undefined
    const abort = new AbortController()
    const second = f.chat({ signal: abort.signal, history: 'h' })
    await inputs(f.cli, 2)
    process.emit(textDelta('working', process.uuid(1)))
    await moment(20)
    abort.abort()
    await expect(second).rejects.toThrow()
    f.service.commitInterrupted('thread', 'h')
    await vi.waitFor(() => expect(process.interrupts).toBe(1))
    await moment(30)
    return process
  }

  it('a stopped task is not owed any more and wakes nothing', async () => {
    const f = fixture()
    agent(f)
    await f.turn()
    const process = f.cli.last
    expect(f.service.hasBackgroundWork('thread')).toBe(true)
    process.emit(notification('agent-1', 'stopped'))
    await later(30)
    expect(f.host.continuationStarted).not.toHaveBeenCalled()
    expect(f.service.hasBackgroundWork('thread')).toBe(false)
    expect(f.host.backgroundWork).toHaveBeenLastCalledWith('thread', false)
  })

  it('a turn cut off while an agent runs: the interrupt stops the agent, which leaves nothing owed and starts no wake', async () => {
    const f = fixture()
    agent(f)
    const process = await cutOff(f)
    expect(f.host.continuationStarted).not.toHaveBeenCalled()
    expect(f.service.hasBackgroundWork('thread')).toBe(false)
    expect(process.closed).toBe(false)
  })

  it('a turn cut off while a shell runs: the shell survives, stays owed, and its end wakes the thread', async () => {
    const f = fixture()
    shell(f)
    const process = await cutOff(f)
    expect(f.service.hasBackgroundWork('thread')).toBe(true)
    expect(process.closed).toBe(false)
    expect(f.host.continuationStarted).not.toHaveBeenCalled()
    // The cut-off turn's aborted result comes first, then the shell ends.
    process.emit(resultFrame({ uuids: [process.uuid(1)], terminalReason: 'aborted_streaming' }))
    process.finishTask('bash-1')
    await vi.waitFor(() => expect(f.host.continuationStarted).toHaveBeenCalledTimes(1))
    process.emit(textDelta('The shell finished.'), resultFrame({ text: 'The shell finished.', origin: 'task-notification' }))
    await f.service.chat({ threadId: 'thread', cwd: f.home, model: 'sonnet', prompt: '', continuation: true, onText: () => undefined })
    f.service.commitConversation('thread', '')
    expect(f.service.hasBackgroundWork('thread')).toBe(false)
  })

  it('a shell that survived a cut-off turn is released by the four-hour cap, however active the process is', async () => {
    vi.useFakeTimers()
    const f = fixture({ idleCloseMs: 1000, idleReleaseMs: 5000, maxPinMs: 12_000 })
    shell(f)
    const process = await cutOff(f)
    // Provider activity does not move the cap, which counts from when the shell first became owed.
    for (let elapsed = 0; elapsed < 10_000; elapsed += 1000) {
      process.emit({ type: 'system', subtype: 'task_progress', session_id: SESSION, task_id: 'bash-1' })
      await vi.advanceTimersByTimeAsync(1000)
    }
    expect(process.closed).toBe(false)
    await vi.advanceTimersByTimeAsync(2500)
    expect(process.closed).toBe(true)
    expect(f.service.hasBackgroundWork('thread')).toBe(false)
  })

  it('Stop releases a shell that survived a cut-off turn at once', async () => {
    const f = fixture()
    shell(f)
    const process = await cutOff(f)
    expect(f.service.hasBackgroundWork('thread')).toBe(true)
    expect(f.service.stopThread('thread')).toBe('stopped')
    expect(process.closed).toBe(true)
    expect(f.service.hasBackgroundWork('thread')).toBe(false)
    expect(f.host.backgroundWork).toHaveBeenLastCalledWith('thread', false)
  })

  it('a wake that was cut off after it started has read its notification: nothing is left for a second wake, and the next turn that commits clears it', async () => {
    const f = fixture()
    shell(f)
    await f.turn()
    const process = f.cli.last
    f.cli.reply = undefined
    process.emit(notification('bash-1'), textDelta('reading the report'))
    await vi.waitFor(() => expect(f.host.continuationStarted).toHaveBeenCalledTimes(1))
    const abort = new AbortController()
    const wake = f.service.chat({ threadId: 'thread', cwd: f.home, model: 'sonnet', prompt: '', continuation: true, onText: () => undefined, signal: abort.signal })
    await later(20)
    abort.abort()
    await expect(wake).rejects.toThrow()
    await vi.waitFor(() => expect(process.interrupts).toBe(1))
    process.emit(resultFrame({ terminalReason: 'aborted_streaming', origin: 'task-notification' }))
    await later(30)
    f.service.commitInterrupted('thread', '')
    f.cli.reply = (message, self) => self.answer(String(message.uuid), 'next')
    expect(await f.turn({ history: '' })).toBe('next')
    expect(f.service.hasBackgroundWork('thread')).toBe(false)
    expect(f.host.continuationStarted).toHaveBeenCalledTimes(1)
  })

  it('a task that finished while a wake ran, and was not read yet, still gets its own wake when the first is cut off', async () => {
    const f = fixture()
    startedWith(f, { id: 'bash-1', type: 'local_bash' }, { id: 'bash-2', type: 'local_bash' })
    await f.turn()
    const process = f.cli.last
    f.cli.reply = undefined
    process.emit(notification('bash-1'), textDelta('reading the first report'))
    await vi.waitFor(() => expect(f.host.continuationStarted).toHaveBeenCalledTimes(1))
    // The second shell finishes while the wake runs: its notification is assigned to the wake.
    process.emit(notification('bash-2'))
    await later(20)
    const abort = new AbortController()
    const wake = f.service.chat({ threadId: 'thread', cwd: f.home, model: 'sonnet', prompt: '', continuation: true, onText: () => undefined, signal: abort.signal })
    await later(20)
    abort.abort()
    await expect(wake).rejects.toThrow()
    await vi.waitFor(() => expect(process.interrupts).toBe(1))
    // Frames the cut-off wake had already written arrive before its aborted result: they are dropped, and
    // do not open the wake that is owed for the second shell.
    process.emit(textDelta('leftover of the first wake'))
    await later(30)
    expect(f.host.continuationStarted).toHaveBeenCalledTimes(1)
    expect(process.interrupts).toBe(1)
    process.emit(resultFrame({ terminalReason: 'aborted_streaming', origin: 'task-notification' }))
    // Claude had not read the second notification: it starts a wake for it, which must not run unseen.
    process.emit(textDelta('The second shell finished.'))
    await vi.waitFor(() => expect(f.host.continuationStarted).toHaveBeenCalledTimes(2))
    expect(f.host.continuationStarted).toHaveBeenLastCalledWith('thread', expect.objectContaining({ taskIds: ['bash-2'] }))
    const second = f.service.chat({ threadId: 'thread', cwd: f.home, model: 'sonnet', prompt: '', continuation: true, onText: () => undefined })
    process.emit(resultFrame({ text: 'The second shell finished.', origin: 'task-notification' }))
    expect(await second).toBe('The second shell finished.')
  })

  /** The wake for `bash-1` is cut off after it began; `bash-2` (when listed) keeps running. */
  const cutOffWake = async (f: ReturnType<typeof fixture>, listed: Array<{ id: string; type: string }>) => {
    startedWith(f, ...listed)
    await f.turn()
    const process = f.cli.last
    f.cli.reply = undefined
    process.emit(notification('bash-1'), textDelta('reading the report'))
    await vi.waitFor(() => expect(f.host.continuationStarted).toHaveBeenCalledTimes(1))
    const abort = new AbortController()
    const wake = f.service.chat({ threadId: 'thread', cwd: f.home, model: 'sonnet', prompt: '', continuation: true, onText: () => undefined, signal: abort.signal })
    await later(20)
    abort.abort()
    await expect(wake).rejects.toThrow()
    await vi.waitFor(() => expect(process.interrupts).toBe(1))
    process.emit(resultFrame({ terminalReason: 'aborted_streaming', origin: 'task-notification' }))
    await later(30)
    f.service.commitInterrupted('thread', '')
    return f.chat({ history: '', systemPromptAppend: 'new rules' }).then(() => undefined, (caught: Error) => caught)
  }

  it('a task a cut-off wake had read is not described as one whose result may not arrive, or as work a change would end', async () => {
    const f = fixture()
    // Claude read the report; only the reply was cut off. Sending a message clears it.
    const error = await cutOffWake(f, [{ id: 'bash-1', type: 'local_bash' }])
    expect(error?.message).toMatch(/read the result of a background task for this thread, but its reply was cut off.*Send a message without the change to clear it, or press Stop/)
    expect(error?.message).not.toMatch(/may not arrive|would end that work/)
  })

  it('when a task is still running as well, the refusal says the running one would end, and mentions the one that was read', async () => {
    const f = fixture()
    const error = await cutOffWake(f, [{ id: 'bash-1', type: 'local_bash' }, { id: 'bash-2', type: 'local_bash' }])
    expect(error?.message).toMatch(/still running a background task for this thread, and read the result of another background task, whose reply was cut off.*would end the running work.*Wait for it to finish or press Stop/)
    expect(error?.message).not.toMatch(/may not arrive/)
  })

  it('when a lost task and a read one coexist, only the lost one is counted and the other is mentioned', async () => {
    const f = fixture()
    startedWith(f, { id: 'bash-1', type: 'local_bash' }, { id: 'bash-2', type: 'local_bash' })
    await f.turn()
    const { obligations } = (f.service as unknown as { live: Map<string, { obligations: import('../src/mms/harness/vendors/claude/liveSession').BackgroundObligations }> }).live.get('thread')!
    const lost = {}
    const read = {}
    obligations.consume('bash-1', lost)
    obligations.release(lost, 'lost')
    obligations.consume('bash-2', read)
    obligations.release(read, 'discarded')
    const error = await f.chat({ history: '', systemPromptAppend: 'new rules' }).then(() => undefined, (caught: Error) => caught)
    expect(error?.message).toMatch(/holding a background task for this thread whose result may not arrive, along with another background task\..*Press Stop/)
  })

  it.each([
    ['after the wake began', true],
    ['before the wake began', false]
  ])('a task assigned to a wake that was cut off %s, whose own wake never comes, is cleared by the next turn that commits', async (_when, afterFirstFrame) => {
    const f = fixture()
    startedWith(f, { id: 'bash-1', type: 'local_bash' }, { id: 'bash-2', type: 'local_bash' })
    await f.turn()
    const process = f.cli.last
    f.cli.reply = undefined
    if (afterFirstFrame) {
      process.emit(notification('bash-1'), textDelta('reading the first report'))
      await vi.waitFor(() => expect(f.host.continuationStarted).toHaveBeenCalledTimes(1))
      process.emit(notification('bash-2'))
    } else {
      // Both notifications arrive before Claude begins the wake turn; the second is assigned to the wake.
      process.emit(notification('bash-1'), notification('bash-2'))
      await vi.waitFor(() => expect(f.host.continuationStarted).toHaveBeenCalledTimes(1))
      process.emit(textDelta('reading the reports'))
    }
    await later(20)
    const abort = new AbortController()
    const wake = f.service.chat({ threadId: 'thread', cwd: f.home, model: 'sonnet', prompt: '', continuation: true, onText: () => undefined, signal: abort.signal })
    await later(20)
    abort.abort()
    await expect(wake).rejects.toThrow()
    await vi.waitFor(() => expect(process.interrupts).toBe(1))
    process.emit(resultFrame({ terminalReason: 'aborted_streaming', origin: 'task-notification' }))
    await later(30)
    // No wake follows (Claude may have handed the notification to the turn that was running).
    expect(f.host.continuationStarted).toHaveBeenCalledTimes(1)
    expect(f.service.hasBackgroundWork('thread')).toBe(true)
    f.service.commitInterrupted('thread', '')
    f.cli.reply = (message, self) => self.answer(String(message.uuid), 'next')
    expect(await f.turn({ history: '' })).toBe('next')
    expect(f.service.hasBackgroundWork('thread')).toBe(false)
    expect(f.host.backgroundWork).toHaveBeenLastCalledWith('thread', false)
  })

  it('a task that finishes while a cut-off wake still owes its result gets its own wake afterwards, and the old result does not settle it', async () => {
    const f = fixture()
    startedWith(f, { id: 'bash-1', type: 'local_bash' }, { id: 'bash-2', type: 'local_bash' })
    await f.turn()
    const process = f.cli.last
    f.cli.reply = undefined
    process.emit(notification('bash-1'), textDelta('reading the first report'))
    await vi.waitFor(() => expect(f.host.continuationStarted).toHaveBeenCalledTimes(1))
    const abort = new AbortController()
    const wakeA = f.service.chat({ threadId: 'thread', cwd: f.home, model: 'sonnet', prompt: '', continuation: true, onText: () => undefined, signal: abort.signal })
    await later(20)
    abort.abort()
    await expect(wakeA).rejects.toThrow()
    await vi.waitFor(() => expect(process.interrupts).toBe(1))
    // The second shell finishes before the cut-off wake's aborted result: no wake opens for it yet.
    process.emit(notification('bash-2'))
    process.emit(textDelta('leftover of wake A'))
    await later(30)
    expect(f.host.continuationStarted).toHaveBeenCalledTimes(1)
    process.emit(resultFrame({ terminalReason: 'aborted_streaming', origin: 'task-notification' }))
    // Claude's turn for the second shell opens its own continuation, which only that turn's text and result settle.
    process.emit(textDelta('B text'))
    await vi.waitFor(() => expect(f.host.continuationStarted).toHaveBeenCalledTimes(2))
    // The note for the wake still says what the task reported.
    expect(f.host.continuationStarted).toHaveBeenLastCalledWith('thread', expect.objectContaining({ taskIds: ['bash-2'], summaries: ['task bash-2 completed'] }))
    const wakeB = f.service.chat({ threadId: 'thread', cwd: f.home, model: 'sonnet', prompt: '', continuation: true, onText: () => undefined })
    process.emit(resultFrame({ text: 'B text', origin: 'task-notification' }))
    expect(await wakeB).toBe('B text')
  })

  it('a wake cut off while it owns an unanswered steer still owes its result: a task that finishes meanwhile waits for its own wake', async () => {
    const f = fixture()
    startedWith(f, { id: 'bash-1', type: 'local_bash' }, { id: 'bash-2', type: 'local_bash' })
    await f.turn()
    const process = f.cli.last
    f.cli.reply = undefined
    process.emit(notification('bash-1'), textDelta('reading the first report'))
    await vi.waitFor(() => expect(f.host.continuationStarted).toHaveBeenCalledTimes(1))
    const abort = new AbortController()
    const wakeA = f.service.chat({
      threadId: 'thread', cwd: f.home, model: 'sonnet', prompt: '', continuation: true, onText: () => undefined, signal: abort.signal,
      drainSteer: vi.fn<() => string | undefined>().mockReturnValueOnce('a steer').mockReturnValue(undefined)
    })
    await inputs(f.cli, 2)
    // Claude took the steer into the turn and the model answered it: nothing is queued, so the cancel is the plain
    // interrupt, and it answers late.
    const steerId = process.uuid(1)
    process.emit(lifecycle(steerId, 'started'), textDelta('on the steer', steerId))
    await later(10)
    let open!: () => void
    process.interruptGate = new Promise<void>((resolve) => { open = resolve })
    abort.abort()
    await expect(wakeA).rejects.toThrow()
    // The second shell finishes, and the cut-off wake's leftovers arrive, before its aborted result.
    process.emit(notification('bash-2'))
    process.emit(textDelta('leftover of wake A'))
    await later(30)
    expect(f.host.continuationStarted).toHaveBeenCalledTimes(1)
    process.emit(resultFrame({ uuids: [steerId], terminalReason: 'aborted_streaming', origin: 'task-notification' }))
    open()
    await later(30)
    process.emit(textDelta('B text'))
    await vi.waitFor(() => expect(f.host.continuationStarted).toHaveBeenCalledTimes(2))
    const wakeB = f.service.chat({ threadId: 'thread', cwd: f.home, model: 'sonnet', prompt: '', continuation: true, onText: () => undefined })
    process.emit(resultFrame({ text: 'B text', origin: 'task-notification' }))
    expect(await wakeB).toBe('B text')
    expect(f.host.continuationStarted).toHaveBeenCalledTimes(2)
  })

  it('a cut-off turn Claude had started still owes its result: a task that finishes meanwhile waits for its own wake', async () => {
    const f = fixture()
    shell(f)
    const process = await cutOff(f)
    // The aborted result has not arrived yet; the shell finishes and the turn's leftovers arrive.
    process.finishTask('bash-1')
    process.emit(textDelta('leftover of the cut-off turn'))
    await later(30)
    expect(f.host.continuationStarted).not.toHaveBeenCalled()
    process.emit(resultFrame({ uuids: [process.uuid(1)], terminalReason: 'aborted_streaming' }))
    process.emit(textDelta('B text'))
    await vi.waitFor(() => expect(f.host.continuationStarted).toHaveBeenCalledTimes(1))
    const wake = f.service.chat({ threadId: 'thread', cwd: f.home, model: 'sonnet', prompt: '', continuation: true, onText: () => undefined })
    process.emit(resultFrame({ text: 'B text', origin: 'task-notification' }))
    expect(await wake).toBe('B text')
  })

  it('a cut-off turn whose aborted result never names it stops owing once the next turn\'s own frame arrives: a task that finishes afterwards opens its wake', async () => {
    const f = fixture()
    shell(f)
    const process = await cutOff(f)
    // The aborted result never comes. The next turn starts and Claude answers it.
    f.cli.reply = (message, self) => self.answer(String(message.uuid), 'next')
    expect(await f.turn({ history: 'h' }, 'h')).toBe('next')
    process.finishTask('bash-1')
    await vi.waitFor(() => expect(f.host.continuationStarted).toHaveBeenCalledTimes(1))
    expect(f.host.continuationStarted).toHaveBeenLastCalledWith('thread', expect.objectContaining({ taskIds: ['bash-1'] }))
  })

  it('the same when the later turn\'s first named event is its result', async () => {
    const f = fixture()
    shell(f)
    const process = await cutOff(f)
    f.cli.reply = (message, self) => self.emit(resultFrame({ uuids: [String(message.uuid)], text: 'next' }))
    expect(await f.turn({ history: 'h' }, 'h')).toBe('next')
    process.finishTask('bash-1')
    await vi.waitFor(() => expect(f.host.continuationStarted).toHaveBeenCalledTimes(1))
  })

  it('a late frame naming an older cut-off turn does not pass a newer cut-off turn over', async () => {
    const hooks = { backgroundWork: vi.fn(), continuationStarted: vi.fn(), ended: vi.fn() }
    const session = new LiveSession('thread', hooks)
    const cli = new FakeClaudeCli()
    cli.reply = undefined
    session.attach(cli.query({ prompt: session.queue, options: {} as never }))
    const process = cli.last
    const message = { type: 'user', message: { role: 'user', content: 'go' }, parent_tool_use_id: null, session_id: '' } as never
    const older = session.beginRun(() => undefined)
    const olderId = session.push(older, message)
    const newer = session.beginRun(() => undefined)
    const newerId = session.push(newer, message)
    // Both started (named by frames) while live, then both were cut off before any result.
    process.emit(textDelta('a', olderId), textDelta('b', newerId))
    await later(20)
    session.abandon(older)
    session.abandon(newer)
    expect(session.owedResults).toBe(2)
    // A frame naming the older turn passes nothing over: the newer turn still owes its result.
    process.emit(textDelta('late a', olderId))
    await later(20)
    expect(session.owedResults).toBe(2)
    // A frame naming the newer turn shows Claude moved past the older one.
    process.emit(textDelta('late b', newerId))
    await later(20)
    expect(session.owedResults).toBe(1)
    session.close()
  })

  it('a cut-off wake whose result was already held back for a steer ends at once and sends no interrupt, so the next wake is not dropped or hit', async () => {
    const f = fixture()
    startedWith(f, { id: 'bash-1', type: 'local_bash' }, { id: 'bash-2', type: 'local_bash' })
    await f.turn()
    const process = f.cli.last
    f.cli.reply = undefined
    process.emit(notification('bash-1'), textDelta('reading the first report'))
    await vi.waitFor(() => expect(f.host.continuationStarted).toHaveBeenCalledTimes(1))
    let open!: () => void
    process.backgroundGate = new Promise<void>((resolve) => { open = resolve })
    const abort = new AbortController()
    const drainSteer = vi.fn<() => string | undefined>(() => undefined)
    const wakeA = f.service.chat({
      threadId: 'thread', cwd: f.home, model: 'sonnet', prompt: '', continuation: true, onText: () => undefined, signal: abort.signal,
      drainSteer
    })
    wakeA.catch(() => undefined)
    // A foreground subagent of the wake, which the steer moves to the background first.
    process.emit(toolStart('agent-1', 'Agent'), taskStarted('agent-1', 'task-agent-1'))
    await later(30)
    drainSteer.mockReturnValueOnce('a steer')
    // The steer waits for foreground work to move, and the wake's result arrives meanwhile: it is held back.
    await vi.waitFor(() => expect(process.backgrounded).toBe(1))
    process.emit(resultFrame({ text: 'A done', origin: 'task-notification' }))
    await later(30)
    abort.abort()
    // The wake's turn is over: an interrupt now could hit the next wake, so none is sent.
    await later(50)
    expect(process.interrupts).toBe(0)
    open()
    await later(30)
    // The second shell's wake runs: nothing is waiting for a result that already came.
    process.emit(notification('bash-2'))
    process.emit(textDelta('B text'))
    await vi.waitFor(() => expect(f.host.continuationStarted).toHaveBeenCalledTimes(2))
    const wakeB = f.service.chat({ threadId: 'thread', cwd: f.home, model: 'sonnet', prompt: '', continuation: true, onText: () => undefined })
    process.emit(resultFrame({ text: 'B text', origin: 'task-notification' }))
    expect(await wakeB).toBe('B text')
  })

  it('a wake that comes after the next turn cleared its task on a guess still opens a continuation and gets its text', async () => {
    const f = fixture()
    startedWith(f, { id: 'bash-1', type: 'local_bash' }, { id: 'bash-2', type: 'local_bash' })
    await f.turn()
    const process = f.cli.last
    f.cli.reply = undefined
    process.emit(notification('bash-1'), textDelta('reading the first report'))
    await vi.waitFor(() => expect(f.host.continuationStarted).toHaveBeenCalledTimes(1))
    process.emit(notification('bash-2'))
    await later(20)
    const abort = new AbortController()
    const wakeA = f.service.chat({ threadId: 'thread', cwd: f.home, model: 'sonnet', prompt: '', continuation: true, onText: () => undefined, signal: abort.signal })
    await later(20)
    abort.abort()
    await expect(wakeA).rejects.toThrow()
    await vi.waitFor(() => expect(process.interrupts).toBe(1))
    process.emit(resultFrame({ terminalReason: 'aborted_streaming', origin: 'task-notification' }))
    await later(30)
    // The next turn commits and clears bash-2, guessing that its wake will not come.
    f.service.commitInterrupted('thread', '')
    f.cli.reply = (message, self) => self.answer(String(message.uuid), 'next')
    expect(await f.turn({ history: '' })).toBe('next')
    expect(f.service.hasBackgroundWork('thread')).toBe(false)
    // It does come after all.
    process.emit(textDelta('B text'))
    await vi.waitFor(() => expect(f.host.continuationStarted).toHaveBeenCalledTimes(2))
    // bash-2 was read by the open wake, not carried, and its note still says what the task reported.
    expect(f.host.continuationStarted).toHaveBeenLastCalledWith('thread', expect.objectContaining({ taskIds: ['bash-2'], summaries: ['task bash-2 completed'] }))
    const wakeB = f.service.chat({ threadId: 'thread', cwd: f.home, model: 'sonnet', prompt: '', continuation: true, onText: () => undefined })
    process.emit(resultFrame({ text: 'B text', origin: 'task-notification' }))
    expect(await wakeB).toBe('B text')
  })

  /** A session with tasks `bash-1`..`bash-n` listed, each carried and then cleared on a guess (so remembered in `recent`). */
  const rememberedTasks = async (...ids: string[]) => {
    const hooks = { backgroundWork: vi.fn(), continuationStarted: vi.fn(), ended: vi.fn() }
    const session = new LiveSession('thread', hooks)
    const cli = new FakeClaudeCli()
    cli.reply = undefined
    session.attach(cli.query({ prompt: session.queue, options: {} as never }))
    const process = cli.last
    process.emit(roster(...ids.map((id) => ({ id }))))
    await vi.waitFor(() => expect(session.obligations.size).toBe(ids.length))
    for (const id of ids) session.obligations.carry(id, `task ${id} completed`)
    expect(session.obligations.clearDiscarded(session.obligations.discardedIds())).toBe(true)
    expect(session.obligations.recentlyCleared()).toEqual(ids)
    return { hooks, session, process }
  }

  it('two tasks cleared on a guess get one late wake each, oldest first', async () => {
    const { hooks, session, process } = await rememberedTasks('bash-1', 'bash-2')
    process.emit(textDelta('first wake'))
    await vi.waitFor(() => expect(hooks.continuationStarted).toHaveBeenCalledTimes(1))
    expect(hooks.continuationStarted).toHaveBeenLastCalledWith(expect.anything(), { id: expect.any(String), taskIds: ['bash-1'], summaries: ['task bash-1 completed'], tasks: [{ taskId: 'bash-1' }] })
    process.emit(resultFrame({ text: 'first wake', origin: 'task-notification' }))
    await later(20)
    process.emit(textDelta('second wake'))
    await vi.waitFor(() => expect(hooks.continuationStarted).toHaveBeenCalledTimes(2))
    expect(hooks.continuationStarted).toHaveBeenLastCalledWith(expect.anything(), { id: expect.any(String), taskIds: ['bash-2'], summaries: ['task bash-2 completed'], tasks: [{ taskId: 'bash-2' }] })
    session.close()
  })

  it('an unlisted task\'s notification labels the next late wake with that task, and the remembered task\'s wake still opens afterwards', async () => {
    const { hooks, session, process } = await rememberedTasks('bash-2')
    process.emit(notification('opaque'))
    await later(20)
    process.emit(textDelta('a wake'))
    await vi.waitFor(() => expect(hooks.continuationStarted).toHaveBeenCalledTimes(1))
    expect(hooks.continuationStarted).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ taskIds: ['opaque'], summaries: ['task opaque completed'] }))
    expect(session.obligations.recentlyCleared()).toEqual(['bash-2'])
    process.emit(resultFrame({ text: 'a wake', origin: 'task-notification' }))
    await later(20)
    process.emit(textDelta('another wake'))
    await vi.waitFor(() => expect(hooks.continuationStarted).toHaveBeenCalledTimes(2))
    expect(hooks.continuationStarted).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ taskIds: ['bash-2'], summaries: ['task bash-2 completed'] }))
    session.close()
  })

  it('a repeat notification for a remembered task opens one wake for it, not two', async () => {
    const { hooks, session, process } = await rememberedTasks('bash-2')
    process.emit(notification('bash-2'))
    await later(20)
    process.emit(textDelta('a wake'))
    await vi.waitFor(() => expect(hooks.continuationStarted).toHaveBeenCalledTimes(1))
    expect(hooks.continuationStarted).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ taskIds: ['bash-2'], summaries: ['task bash-2 completed'] }))
    expect(session.obligations.recentlyCleared()).toEqual([])
    process.emit(resultFrame({ text: 'a wake', origin: 'task-notification' }))
    await later(20)
    process.emit(textDelta('a stray frame'))
    await later(20)
    expect(hooks.continuationStarted).toHaveBeenCalledTimes(1)
    session.close()
  })

  it('a stopped notification for an unlisted task changes no label', async () => {
    const { hooks, session, process } = await rememberedTasks('bash-2')
    process.emit(notification('opaque', 'stopped'))
    await later(20)
    process.emit(textDelta('a wake'))
    await vi.waitFor(() => expect(hooks.continuationStarted).toHaveBeenCalledTimes(1))
    expect(hooks.continuationStarted).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ taskIds: ['bash-2'] }))
    session.close()
  })

  it('a stray label survives the aborted result of a cut-off turn', async () => {
    const hooks = { backgroundWork: vi.fn(), continuationStarted: vi.fn(), ended: vi.fn() }
    const session = new LiveSession('thread', hooks)
    const cli = new FakeClaudeCli()
    cli.reply = undefined
    session.attach(cli.query({ prompt: session.queue, options: {} as never }))
    const process = cli.last
    const run = session.beginRun(() => undefined)
    const id = session.push(run, { type: 'user', message: { role: 'user', content: 'go' }, parent_tool_use_id: null, session_id: '' } as never)
    process.emit(textDelta('working', id))
    await later(20)
    session.abandon(run)
    // The cut-off turn still owes its result, so no live turn folds the notification in.
    process.emit(notification('opaque'))
    await later(20)
    process.emit(resultFrame({ uuids: [id], terminalReason: 'aborted_streaming' }))
    await later(20)
    expect(session.owedResults).toBe(0)
    process.emit(textDelta('a wake'))
    await vi.waitFor(() => expect(hooks.continuationStarted).toHaveBeenCalledTimes(1))
    expect(hooks.continuationStarted).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ taskIds: ['opaque'] }))
    session.close()
  })

  describe('the summaries of tasks', () => {
    const listed = (...ids: string[]) => {
      const obligations = new BackgroundObligations()
      obligations.observeRoster(ids.map((id) => ({ task_id: id })))
      return obligations
    }

    it('end with the task: a commit, a discard and a task that was never listed leave none behind', () => {
      const obligations = listed('a', 'b')
      const owner = {}
      obligations.consume('a', owner, 'sa')
      obligations.consume('b', owner, 'sb')
      obligations.consume('never-listed', owner, 'sn')
      expect(obligations.takeSummary('never-listed')).toBeUndefined()
      obligations.discard('b')
      expect(obligations.takeSummary('b')).toBeUndefined()
      obligations.commit(owner)
      expect(obligations.takeSummary('a')).toBeUndefined()
    })

    it('outlive a hand-over to a new owner that is cut off in turn, and are handed out once', () => {
      const obligations = listed('a', 'b')
      const first = {}
      const second = {}
      obligations.consume('a', first, 'sa')
      obligations.reassign(first, second)
      obligations.release(second, 'carried')
      expect(obligations.takeSummary('a')).toBe('sa')
      expect(obligations.takeSummary('a')).toBeUndefined()
      const cutOff = {}
      const adopter = {}
      obligations.consume('b', cutOff, 'sb')
      obligations.release(cutOff, 'carried')
      expect(obligations.adoptCarried(adopter).sort()).toEqual(['a', 'b'])
      obligations.release(adopter, 'carried')
      expect(obligations.takeSummary('b')).toBe('sb')
    })

    it('stay for a task a guess cleared until its memory ends, and not for one that was read', () => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
      const obligations = listed('a', 'b')
      const owner = {}
      obligations.carry('a', 'sa')
      obligations.consume('b', owner, 'sb')
      obligations.release(owner, 'discarded')
      expect(obligations.clearDiscarded(obligations.discardedIds())).toBe(true)
      expect(obligations.takeSummary('b')).toBeUndefined()
      expect(obligations.recentlyCleared()).toEqual(['a'])
      vi.setSystemTime(Date.now() + UNSURE_MEMORY_MS + 1)
      expect(obligations.recentlyCleared()).toEqual([])
      expect(obligations.takeSummary('a')).toBeUndefined()
    })
  })

  it('Stop forgets the tasks a guess cleared, so a closed process owes nothing and a new one starts clean', () => {
    const session = new LiveSession('thread', { backgroundWork: vi.fn(), continuationStarted: vi.fn(), ended: vi.fn() })
    session.obligations.observeRoster([{ task_id: 'bash-2' }])
    session.obligations.carry('bash-2')
    const [id] = session.obligations.discardedIds()
    expect(session.obligations.clearDiscarded([id])).toBe(true)
    expect(session.obligations.recentlyCleared()).toEqual(['bash-2'])
    session.close()
    expect(session.obligations.recentlyCleared()).toEqual([])
  })

  it.each([
    ['carried for it', false],
    ['cleared on a guess by a turn that committed meanwhile', true]
  ])('the same for a wake nobody could run: a later task\'s wake, %s, opens after the discarded one is over', async (_how, clearedOnAGuess) => {
    const f = fixture()
    f.service.setLiveHost(null)
    startedWith(f, { id: 'bash-1', type: 'local_bash' }, { id: 'bash-2', type: 'local_bash' })
    await f.turn()
    const process = f.cli.last
    f.cli.reply = undefined
    process.emit(notification('bash-1'))
    await later(30)
    process.emit(textDelta('hidden work of A'))
    await vi.waitFor(() => expect(process.interrupts).toBe(1))
    // The second shell finishes before the discarded wake's result.
    process.emit(notification('bash-2'))
    await later(30)
    process.emit(resultFrame({ terminalReason: 'aborted_streaming', origin: 'task-notification' }))
    await later(30)
    if (clearedOnAGuess) {
      // The next turn commits and clears the second shell, guessing that its wake will not come.
      f.cli.reply = (message, self) => self.answer(String(message.uuid), 'next')
      expect(await f.turn({ history: '' })).toBe('next')
      expect(f.service.hasBackgroundWork('thread')).toBe(false)
    }
    // Claude's turn for the second shell is a wake of its own, and it is stopped at its first frame like the first.
    process.emit(textDelta('hidden work of B'))
    await vi.waitFor(() => expect(process.interrupts).toBe(2))
  })

  it('a background agent\'s frame does not stop a discarded wake that has not begun; its own first frame does', async () => {
    const f = fixture()
    f.service.setLiveHost(null)
    shell(f)
    await f.turn()
    const process = f.cli.last
    f.cli.reply = undefined
    process.emit(notification('bash-1'))
    await later(30)
    process.emit(textDelta('agent talking', undefined, { parent_tool_use_id: 'tool-1' }))
    await later(30)
    expect(process.interrupts).toBe(0)
    process.emit(textDelta('hidden work'))
    await vi.waitFor(() => expect(process.interrupts).toBe(1))
  })

  it('what a wake adopts from a cut-off turn is read by that wake: cutting the wake off discards it instead of carrying it', async () => {
    const hooks = { backgroundWork: vi.fn(), continuationStarted: vi.fn(), ended: vi.fn() }
    const session = new LiveSession('thread', hooks)
    const cli = new FakeClaudeCli()
    cli.reply = undefined
    session.attach(cli.query({ prompt: session.queue, options: {} as never }))
    const process = cli.last
    process.emit(roster({ id: 'bash-1' }, { id: 'bash-2' }))
    await vi.waitFor(() => expect(session.obligations.size).toBe(2))
    // A cut-off turn left bash-2 for the wake Claude owes.
    const cutOffTurn = {}
    session.obligations.consume('bash-2', cutOffTurn)
    session.obligations.release(cutOffTurn, 'carried')
    // The wake for bash-1 begins and takes a steer, which Claude answers in the wake's result.
    process.emit(notification('bash-1'), textDelta('reading the report'))
    await vi.waitFor(() => expect(hooks.continuationStarted).toHaveBeenCalledTimes(1))
    const wake = hooks.continuationStarted.mock.calls[0][0] as ReturnType<typeof session.beginRun>
    await session.steer(wake, 'first steer')
    const steerId = process.uuid(0)
    // A second steer is still waiting for foreground work, so the wake is not settled by the result.
    let open!: () => void
    process.backgroundGate = new Promise<void>((resolve) => { open = resolve })
    const waiting = session.steer(wake, 'second steer', undefined, { subagents: ['agent-1'] })
    process.emit(resultFrame({ uuids: [steerId], text: 'done', origin: 'task-notification' }))
    await later(30)
    expect(session.obligations.carriedIds()).toEqual([])
    session.abandon(wake)
    // Both tasks were read by the wake: nothing is carried for a second wake.
    expect(session.obligations.carriedIds()).toEqual([])
    expect(session.obligations.discardedIds().sort()).toEqual(['bash-1', 'bash-2'])
    open()
    await waiting
    session.close()
  })

  it('a background agent\'s frames do not count as the wake having begun: a wake cut off before its own first frame is still owed', async () => {
    const f = fixture()
    shell(f)
    await f.turn()
    const process = f.cli.last
    f.cli.reply = undefined
    process.emit(notification('bash-1'))
    await vi.waitFor(() => expect(f.host.continuationStarted).toHaveBeenCalledTimes(1))
    // An agent's frame (it names a parent tool call) arrives before Claude begins the wake turn.
    process.emit(textDelta('agent talking', undefined, { parent_tool_use_id: 'tool-1' }))
    await later(20)
    const abort = new AbortController()
    const wake = f.service.chat({ threadId: 'thread', cwd: f.home, model: 'sonnet', prompt: '', continuation: true, onText: () => undefined, signal: abort.signal })
    await later(20)
    abort.abort()
    await expect(wake).rejects.toThrow()
    await vi.waitFor(() => expect(process.interrupts).toBe(1))
    // The wake never began, so Claude still runs it, and it opens a continuation again.
    process.emit(textDelta('The shell finished.'))
    await vi.waitFor(() => expect(f.host.continuationStarted).toHaveBeenCalledTimes(2))
  })

  it('messages Claude read together are answered by one result: the newest live turn gets it and the cancelled one is finished', async () => {
    const f = fixture()
    shell(f)
    await f.turn()
    const process = f.cli.last
    // Claude cannot cancel what it has queued, so the cancelled turn still owns its message.
    process.receipts = false
    f.cli.reply = undefined
    const abort = new AbortController()
    const cancelled = f.chat({ prompt: 'cancelled', signal: abort.signal, history: '' })
    await inputs(f.cli, 2)
    abort.abort()
    await expect(cancelled).rejects.toThrow()
    f.service.commitInterrupted('thread', '')
    const second = f.chat({ prompt: 'second', history: '' })
    await inputs(f.cli, 3)
    process.answerBatch([process.uuid(1), process.uuid(2)], 'both answered')
    expect(await second).toBe('both answered')
    const session = (f.service as unknown as { live: Map<string, { owedResults: number }> }).live.get('thread')!
    expect(session.owedResults).toBe(0)
    // The next turn is not confused by what the batch named.
    f.service.commitConversation('thread', '')
    f.cli.reply = (message, self) => self.answer(String(message.uuid), 'third')
    expect(await f.turn({ history: '' })).toBe('third')
  })
})

describe('closing the service', () => {
  it('logout() and stop() close every live process', async () => {
    const f = fixture()
    await f.turn({ threadId: 'a' })
    await f.turn({ threadId: 'b' })
    await f.service.logout()
    expect(f.cli.processes.every((process) => process.closed)).toBe(true)
    expect(f.service.liveThreadIds()).toEqual([])
    const g = fixture()
    await g.turn()
    g.service.stop()
    expect(g.cli.last.closed).toBe(true)
  })
})

beforeEach(() => {
  vi.useRealTimers()
})

describe('a plan usage limit', () => {
  const rejected = (extra: Record<string, unknown> = {}) => ({
    type: 'rate_limit_event',
    rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: Math.floor(Date.now() / 1000) + 3600, ...extra },
    uuid: 'event',
    session_id: SESSION
  })

  it('a rejected window and then an error result end the turn with the typed limit', async () => {
    const f = fixture()
    f.cli.reply = (message, process) => process.emit(rejected(), resultFrame({ uuids: [String(message.uuid)], error: 'limit' }))
    const error = await f.chat().catch((caught: unknown) => caught)
    expect(error).toMatchObject({ code: 'provider_usage_limit', details: { provider: 'claude', limitKind: 'five_hour', estimated: false } })
  })

  it('a rejected window and then a success is no error', async () => {
    const f = fixture()
    f.cli.reply = (message, process) => {
      process.emit(rejected())
      process.answer(String(message.uuid), 'covered by extra usage')
    }
    expect(await f.chat()).toBe('covered by extra usage')
  })

  it('a window Claude Code can cover with extra usage is not a limit', async () => {
    const f = fixture()
    f.cli.reply = (message, process) => process.emit(rejected({ overageStatus: 'allowed' }), resultFrame({ uuids: [String(message.uuid)], error: 'boom' }))
    const error = await f.chat().catch((caught: unknown) => caught)
    expect(error).not.toMatchObject({ code: 'provider_usage_limit' })
    expect((error as Error).message).toBe('boom')
  })

  it('a turn Claude Code holds after a rejected window is interrupted by Mousse and fails with the limit', async () => {
    const f = fixture({}, new FakeClaudeCli(), 150)
    f.cli.reply = (message, process) => {
      process.emit(rejected())
      process.onInterrupt = (self) => self.emit(resultFrame({ uuids: [String(message.uuid)], error: 'interrupted', terminalReason: 'aborted_streaming' }))
    }
    const error = await f.chat({ history: 'H1' }).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ code: 'provider_usage_limit', details: { limitKind: 'five_hour' } })
    expect(f.cli.last.interrupts).toBe(1)
    // The process keeps the session: the next turn runs on it and reads only its own result.
    f.service.commitFailed('thread', 'H1 + request')
    f.cli.reply = (message, process) => process.answer(String(message.uuid), 'continued')
    expect(await f.chat({ history: 'H1 + request' })).toBe('continued')
    expect(f.cli.processes).toHaveLength(1)
  })

  it('a turn that goes on after a rejected window is not interrupted by the hold timer', async () => {
    const f = fixture({}, new FakeClaudeCli(), 150)
    f.cli.reply = (message, process) => {
      process.emit(rejected(), toolStart('tool-1', 'Bash', String(message.uuid)))
      // A long tool: far longer than the hold, with no frame the session routes to the turn.
      setTimeout(() => process.emit(toolResult('tool-1'), resultFrame({ uuids: [String(message.uuid)], text: 'built' })), 500)
    }
    expect(await f.chat()).toBe('built')
    expect(f.cli.last.interrupts).toBe(0)
  })

  it('a later failure that is not a limit stays a plain failure after the turn went on', async () => {
    const f = fixture()
    f.cli.reply = (message, process) => process.emit(rejected(), textDelta('working', String(message.uuid)), resultFrame({ uuids: [String(message.uuid)], error: 'connection dropped' }))
    const error = await f.chat().catch((caught: unknown) => caught)
    expect(error).not.toMatchObject({ code: 'provider_usage_limit' })
    expect((error as Error).message).toBe('connection dropped')
  })

  it('a held turn whose process ends after the interrupt, with no result, still fails with the limit', async () => {
    const f = fixture({}, new FakeClaudeCli(), 150)
    f.cli.reply = (_message, process) => {
      process.emit(rejected())
      process.onInterrupt = (self) => self.end()
    }
    const error = await f.chat({ history: 'H1' }).catch((caught: unknown) => caught)
    expect(f.cli.last.interrupts).toBe(1)
    expect(error).toMatchObject({ code: 'provider_usage_limit', details: { limitKind: 'five_hour', estimated: false } })
  })

  it('a user Stop during the hold cancels the turn; Mousse does not end it as a limit', async () => {
    const f = fixture({}, new FakeClaudeCli(), 600)
    f.cli.reply = (_message, process) => process.emit(rejected())
    const stop = new AbortController()
    const turn = f.chat({ signal: stop.signal })
    await inputs(f.cli, 1)
    await later(150)
    stop.abort()
    const error = await turn.catch((caught: unknown) => caught)
    expect(error).not.toMatchObject({ code: 'provider_usage_limit' })
  })

  it('a rejected window that arrives with no turn open is dropped', async () => {
    const f = fixture()
    await f.turn()
    f.cli.last.emit(rejected())
    await later(30)
    f.cli.reply = (message, process) => process.emit(resultFrame({ uuids: [String(message.uuid)], error: 'boom' }))
    const error = await f.chat({ history: '' }).catch((caught: unknown) => caught)
    expect(error).not.toMatchObject({ code: 'provider_usage_limit' })
    expect((error as Error).message).toBe('boom')
  })
})

/**
 * A pushed steer counts as read only when the model answers it (model output that names its id or follows its
 * `command_lifecycle` `started` frame, a `completed` frame, or a successful result that names it). One the model has not
 * answered when the turn ends is handed back by its token, and only
 * once Claude Code can no longer run it, so it is neither lost nor run twice.
 */
describe('a steer Claude Code has not read when the turn ends', () => {
  /** A turn running a command, steered with B under `drain-1`; B is pushed and Claude Code has not read it. */
  const steeredDuringCommand = async (f: ReturnType<typeof fixture>) => {
    silent(f.cli)
    const abort = new AbortController()
    const onSteer = vi.fn()
    const returnSteer = vi.fn()
    const steerTaken = vi.fn()
    const turn = f.chat({
      signal: abort.signal,
      onSteer,
      returnSteer,
      steerTaken,
      drainSteer: () => undefined,
      drainSteerEntry: vi.fn<() => { text: string; token: string } | undefined>().mockReturnValueOnce({ text: 'B', token: 'drain-1' }).mockReturnValue(undefined)
    })
    turn.catch(() => undefined)
    await inputs(f.cli, 1)
    const process = f.cli.last
    process.emit(textDelta('running sleep', process.uuid(0)), toolStart('bash-call', 'Bash'))
    await inputs(f.cli, 2)
    expect(process.inputs[1]).toMatchObject({ priority: 'now' })
    await vi.waitFor(() => expect(steerTaken).toHaveBeenCalledExactlyOnceWith('drain-1'))
    return { process, abort, turn, onSteer, returnSteer, steer: process.uuid(1) }
  }

  it('Stop hands B back once, never saves it as read, and Claude Code does not also run it', async () => {
    const f = fixture()
    const { process, abort, turn, onSteer, returnSteer, steer } = await steeredDuringCommand(f)
    // Stop, as the app sends it: the turn is aborted, then the process is closed.
    abort.abort()
    f.service.stopThread('thread')
    await expect(turn).rejects.toThrow()
    expect(onSteer).not.toHaveBeenCalled()
    expect(returnSteer).toHaveBeenCalledExactlyOnceWith('B', 'drain-1')
    // Claude Code cannot run it as well: its process is gone, or it no longer has B queued.
    expect(process.closed || !process.queued.includes(steer)).toBe(true)
  })

  it('a cancelled turn on a process that stays hands B back once, after Claude Code dropped it from its queue', async () => {
    const f = fixture()
    const { process, abort, turn, onSteer, returnSteer, steer } = await steeredDuringCommand(f)
    abort.abort()
    await expect(turn).rejects.toThrow()
    expect(onSteer).not.toHaveBeenCalled()
    expect(returnSteer).toHaveBeenCalledExactlyOnceWith('B', 'drain-1')
    expect(process.closed).toBe(false)
    expect(process.queued).not.toContain(steer)
  })

  it('a message that starts without B, such as an interrupt\'s, does not make B read; Stop then hands it back', async () => {
    const f = fixture()
    const { process, abort, turn, onSteer, returnSteer } = await steeredDuringCommand(f)
    process.emit(toolResult('bash-call'), resultFrame({ uuids: [process.uuid(0)], terminalReason: 'aborted_tools', queued: 1 }), messageStart())
    await later(30)
    expect(onSteer).not.toHaveBeenCalled()
    abort.abort()
    f.service.stopThread('thread')
    await expect(turn).rejects.toThrow()
    expect(onSteer).not.toHaveBeenCalled()
    expect(returnSteer).toHaveBeenCalledExactlyOnceWith('B', 'drain-1')
  })

  it('B Claude Code took for its next request, then a Stop before the model answered: B is handed back once and never accepted (#928)', async () => {
    const f = fixture()
    const { process, abort, turn, onSteer, returnSteer, steer } = await steeredDuringCommand(f)
    process.emit(lifecycle(steer, 'queued'))
    await later(20)
    expect(onSteer).not.toHaveBeenCalled()
    // Taken about 200 ms before the request that carries it goes out; the Stop lands in between (hands-on t8).
    process.emit(lifecycle(steer, 'started'))
    await later(20)
    expect(onSteer).not.toHaveBeenCalled()
    abort.abort()
    f.service.stopThread('thread')
    await expect(turn).rejects.toThrow()
    expect(onSteer).not.toHaveBeenCalled()
    expect(returnSteer).toHaveBeenCalledExactlyOnceWith('B', 'drain-1')
    // The queue is swept in the interrupt itself, which also cancels a message taken for a request not yet sent.
    expect(process.interruptOptions[0]).toEqual({ cancelQueued: true })
  })

  it('B the model answered before the Stop is accepted once and never handed back', async () => {
    const f = fixture()
    const { process, abort, turn, onSteer, returnSteer, steer } = await steeredDuringCommand(f)
    process.emit(lifecycle(steer, 'started'))
    await later(20)
    expect(onSteer).not.toHaveBeenCalled()
    process.emit(messageStart(steer))
    await vi.waitFor(() => expect(onSteer).toHaveBeenCalledExactlyOnceWith('B', 'drain-1'))
    abort.abort()
    f.service.stopThread('thread')
    await expect(turn).rejects.toThrow()
    expect(onSteer).toHaveBeenCalledOnce()
    expect(returnSteer).not.toHaveBeenCalled()
  })

  it('B whose only reply naming it is a message Claude Code made up itself is handed back once on a Stop', async () => {
    const f = fixture()
    const { process, abort, turn, onSteer, returnSteer, steer } = await steeredDuringCommand(f)
    process.emit(lifecycle(steer, 'started'), {
      type: 'assistant',
      session_id: SESSION,
      parent_tool_use_id: null,
      user_message_uuid: steer,
      user_message_uuids: [steer],
      message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: 'API Error' }] }
    })
    await later(20)
    abort.abort()
    f.service.stopThread('thread')
    await expect(turn).rejects.toThrow()
    expect(onSteer).not.toHaveBeenCalled()
    expect(returnSteer).toHaveBeenCalledExactlyOnceWith('B', 'drain-1')
  })

  it('B taken with no answer when the turn ends with its result is read: the request that carries it goes out', async () => {
    const f = fixture()
    const { process, turn, onSteer, returnSteer, steer } = await steeredDuringCommand(f)
    process.emit(lifecycle(steer, 'started'))
    await later(20)
    process.emit(resultFrame({ uuids: [process.uuid(0)], text: 'done', queued: 0 }))
    await turn
    expect(onSteer).toHaveBeenCalledExactlyOnceWith('B', 'drain-1')
    expect(returnSteer).not.toHaveBeenCalled()
  })

  it('B with only a `completed` lifecycle is accepted at once; a Stop after that never hands it back', async () => {
    const f = fixture()
    const { process, abort, turn, onSteer, returnSteer, steer } = await steeredDuringCommand(f)
    process.emit(lifecycle(steer, 'completed'))
    await vi.waitFor(() => expect(onSteer).toHaveBeenCalledExactlyOnceWith('B', 'drain-1'))
    abort.abort()
    f.service.stopThread('thread')
    await expect(turn).rejects.toThrow()
    expect(onSteer).toHaveBeenCalledTimes(1)
    expect(returnSteer).not.toHaveBeenCalled()
  })

  it('B taken, then an error result that names it: not a read, so B is handed back once and never accepted', async () => {
    const f = fixture()
    const { process, turn, onSteer, returnSteer, steer } = await steeredDuringCommand(f)
    process.emit(lifecycle(steer, 'started'))
    await later(20)
    // A failed turn's error result names the messages it had taken, though the model may never have had them.
    process.emit(resultFrame({ uuids: [process.uuid(0), steer], error: 'request failed' }))
    await expect(turn).rejects.toThrow()
    expect(onSteer).not.toHaveBeenCalled()
    expect(returnSteer).toHaveBeenCalledExactlyOnceWith('B', 'drain-1')
  })

  it('the cancel sweeps Claude Code\'s queue in the interrupt itself, so B cannot start between a plain interrupt and a second cancel', async () => {
    const f = fixture()
    const { process, abort, turn, returnSteer, steer } = await steeredDuringCommand(f)
    // A slow receipt: the turn still ends at once, with B handed back.
    let answer!: () => void
    process.interruptGate = new Promise<void>((resolve) => { answer = resolve })
    abort.abort()
    await expect(turn).rejects.toThrow()
    expect(returnSteer).toHaveBeenCalledExactlyOnceWith('B', 'drain-1')
    expect(process.interruptOptions).toEqual([{ cancelQueued: true }])
    answer()
    await vi.waitFor(() => expect(process.queued).not.toContain(steer))
    expect(process.interrupts).toBe(1)
  })

  it('a read that arrives after B was handed back changes nothing: B is settled once', async () => {
    const f = fixture()
    const { process, abort, turn, onSteer, returnSteer, steer } = await steeredDuringCommand(f)
    abort.abort()
    await expect(turn).rejects.toThrow()
    process.emit(lifecycle(steer, 'started'), textDelta('late', steer))
    await later(30)
    expect(onSteer).not.toHaveBeenCalled()
    expect(returnSteer).toHaveBeenCalledOnce()
  })

  it('a Claude Code that sends no receipt ignored the queue cancel: its process is closed, so B does not run there too', async () => {
    const f = fixture()
    const { process, abort, turn, onSteer, returnSteer } = await steeredDuringCommand(f)
    process.receipts = false
    abort.abort()
    await expect(turn).rejects.toThrow()
    expect(onSteer).not.toHaveBeenCalled()
    expect(returnSteer).toHaveBeenCalledExactlyOnceWith('B', 'drain-1')
    await vi.waitFor(() => expect(process.closed).toBe(true))
  })

  it.each(['cancel', 'stop'])(
    'a Claude Code that answers the queue cancel with no cancelled list ignored it: B is handed back once and never runs there (%s)',
    async (how) => {
      const f = fixture()
      const { process, abort, turn, onSteer, returnSteer, steer } = await steeredDuringCommand(f)
      process.ignoresCancelQueued = true
      abort.abort()
      if (how === 'stop') f.service.stopThread('thread')
      await expect(turn).rejects.toThrow()
      expect(returnSteer).toHaveBeenCalledExactlyOnceWith('B', 'drain-1')
      await vi.waitFor(() => expect(process.closed).toBe(true))
      await later(30)
      expect(process.ranAfterInterrupt).not.toContain(steer)
      expect(onSteer).not.toHaveBeenCalled()
      expect(returnSteer).toHaveBeenCalledOnce()
      expect(f.host.notice).not.toHaveBeenCalled()
    }
  )

  it('a Claude Code that ignored the queue cancel and runs on after its input closes gets SIGTERM at once, so B never runs there', async () => {
    const cli = new FakeClaudeCli()
    cli.lingersAfterClose = true
    cli.pid = 4343
    const reap = vi.fn(async () => 'ended' as const)
    const f = fixture({}, cli, undefined, { reap })
    const { process, abort, turn, onSteer, returnSteer, steer } = await steeredDuringCommand(f)
    process.ignoresCancelQueued = true
    abort.abort()
    await expect(turn).rejects.toThrow()
    expect(returnSteer).toHaveBeenCalledExactlyOnceWith('B', 'drain-1')
    await vi.waitFor(() => expect(process.signals).toEqual(['SIGTERM']), { timeout: 200, interval: 5 })
    expect(reap).toHaveBeenCalledExactlyOnceWith(4343, expect.objectContaining({ exited: expect.any(Function) }))
    process.emit(toolResult('bash-call'), resultFrame({ uuids: [process.uuid(0)], text: 'done' }))
    await later(30)
    expect(process.ranAfterClose).not.toContain(steer)
    expect(onSteer).not.toHaveBeenCalled()
    f.service.stopThread('thread')
  })

  it('a Claude Code whose init says it cannot cancel the queue is closed without an interrupt, so B never starts there', async () => {
    const f = fixture()
    const { process, abort, turn, returnSteer, steer } = await steeredDuringCommand(f)
    process.ignoresCancelQueued = true
    process.emit({ type: 'system', subtype: 'init', session_id: SESSION, capabilities: ['interrupt_receipt_v1'] })
    await later(10)
    abort.abort()
    await expect(turn).rejects.toThrow()
    expect(returnSteer).toHaveBeenCalledExactlyOnceWith('B', 'drain-1')
    await vi.waitFor(() => expect(process.closed).toBe(true))
    expect(process.interrupts).toBe(0)
    await later(30)
    expect(process.ranAfterInterrupt).not.toContain(steer)
  })

  it.each(['cancel', 'stop'])(
    'a Claude Code that cannot cancel the queue and runs on after its input closes gets SIGTERM at once and its tree reaped, so B never runs there (%s)',
    async (how) => {
      const cli = new FakeClaudeCli()
      cli.lingersAfterClose = true
      cli.pid = 4242
      const reap = vi.fn(async () => 'ended' as const)
      const f = fixture({}, cli, undefined, { reap })
      const { process, abort, turn, onSteer, returnSteer, steer } = await steeredDuringCommand(f)
      process.emit({ type: 'system', subtype: 'init', session_id: SESSION, capabilities: ['interrupt_receipt_v1'] })
      await later(10)
      abort.abort()
      if (how === 'stop') expect(f.service.stopThread('thread')).toBe('stopped')
      await expect(turn).rejects.toThrow()
      expect(returnSteer).toHaveBeenCalledExactlyOnceWith('B', 'drain-1')
      // Signalled at once, not after the SDK's delay, and its tree goes to the reap Stop uses, once.
      await vi.waitFor(() => expect(process.signals).toEqual(['SIGTERM']), { timeout: 200, interval: 5 })
      expect(process.interrupts).toBe(0)
      expect(reap).toHaveBeenCalledExactlyOnceWith(4242, expect.objectContaining({ exited: expect.any(Function) }))
      // The command finishes: a process still running would end the turn and start B now.
      process.emit(toolResult('bash-call'), resultFrame({ uuids: [process.uuid(0)], text: 'done' }))
      await later(30)
      expect(process.ranAfterClose).not.toContain(steer)
      expect(onSteer).not.toHaveBeenCalled()
      expect(returnSteer).toHaveBeenCalledOnce()
      // The session is gone: the next turn starts a fresh process.
      expect(f.service.hasLiveProcess('thread')).toBe(false)
      f.cli.reply = (message, next) => {
        if (message.priority !== 'now') next.answer(String(message.uuid), 'fresh')
      }
      expect(await f.chat({ history: '' })).toBe('fresh')
      expect(f.cli.processes).toHaveLength(2)
      f.service.stopThread('thread')
    }
  )

  it('a turn that ends with B still unread hands it back once, after Claude Code dropped it from its queue', async () => {
    const f = fixture()
    const { process, turn, onSteer, returnSteer, steer } = await steeredDuringCommand(f)
    // The result names only the prompt and reports nothing queued: the run ends without B.
    process.emit(toolResult('bash-call'), resultFrame({ uuids: [process.uuid(0)], text: 'done' }))
    await turn
    expect(process.cancelAsyncCalls).toEqual([steer])
    expect(process.queued).not.toContain(steer)
    expect(onSteer).not.toHaveBeenCalled()
    expect(returnSteer).toHaveBeenCalledExactlyOnceWith('B', 'drain-1')
  })

  it('a turn that ends after Claude Code took B without naming it keeps B read and does not hand it back', async () => {
    const f = fixture()
    const { process, turn, onSteer, returnSteer, steer } = await steeredDuringCommand(f)
    process.markStarted(steer)
    process.emit(toolResult('bash-call'), resultFrame({ uuids: [process.uuid(0)], text: 'done' }))
    await vi.waitFor(() => expect(process.cancelAsyncCalls).toEqual([steer]))
    // Claude Code could not drop it; its turn says it started.
    process.emit(lifecycle(steer, 'started'))
    process.answer(steer, 'B answered')
    await turn
    expect(onSteer).toHaveBeenCalledExactlyOnceWith('B', 'drain-1')
    expect(returnSteer).not.toHaveBeenCalled()
  })

  it('a turn that ends after Claude Code could not drop B, with nothing showing it read B, hands B back once: at least once, never lost', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const f = fixture({ lateSteerReadMs: 20 })
      const { process, turn, onSteer, returnSteer, steer } = await steeredDuringCommand(f)
      process.markStarted(steer)
      process.emit(toolResult('bash-call'), resultFrame({ uuids: [process.uuid(0)], text: 'done' }))
      await turn
      expect(process.cancelAsyncCalls).toEqual([steer])
      expect(onSteer).not.toHaveBeenCalled()
      expect(returnSteer).toHaveBeenCalledExactlyOnceWith('B', 'drain-1')
    } finally {
      warn.mockRestore()
    }
  })

  it('a Claude Code with no per-message cancel still gets B handed back at the turn\'s end: at least once, never lost', async () => {
    const f = fixture()
    const { process, turn, onSteer, returnSteer } = await steeredDuringCommand(f)
    process.cancelAsync = false
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    process.emit(toolResult('bash-call'), resultFrame({ uuids: [process.uuid(0)], text: 'done' }))
    await turn
    expect(onSteer).not.toHaveBeenCalled()
    expect(returnSteer).toHaveBeenCalledExactlyOnceWith('B', 'drain-1')
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('may run twice'), expect.anything())
    warn.mockRestore()
  })
})

/**
 * `claude auth status` as each check finds it: signed in, signed out, or a real Node process the real runner
 * (`runClaudeAuthCommand`) ends at a shortened timeout. A function answers one check itself.
 */
type AuthAnswer = 'ok' | 'out' | 'hang' | ((env: NodeJS.ProcessEnv, signal?: AbortSignal) => Promise<string>)
function authScript() {
  const script = {
    next: [] as AuthAnswer[],
    otherwise: 'ok' as AuthAnswer,
    runAuth: vi.fn(async (_binary: string, _args: string[], env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<string> => {
      const answer = script.next.shift() ?? script.otherwise
      if (typeof answer === 'function') return answer(env, signal)
      if (answer === 'hang') return hangs(env, signal)
      return JSON.stringify({ loggedIn: answer === 'ok', authMethod: 'claude.ai' })
    })
  }
  return script
}
const hangs = (env: NodeJS.ProcessEnv, signal?: AbortSignal) =>
  runClaudeAuthCommand(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], env, signal, 100)
const writeAccount = (oauthAccount?: object) =>
  writeFileSync(join(process.env.CLAUDE_CONFIG_DIR!, '.claude.json'), JSON.stringify(oauthAccount ? { oauthAccount } : {}))

describe('a Claude sign-in check that gives no answer', () => {
  it('keeps the same account\'s processes and its running turn, says what happened, and a new message waits for a check that answers', async () => {
    const auth = authScript()
    const f = fixture({}, undefined, undefined, { runAuth: auth.runAuth })
    await f.turn({ threadId: 'idle' })
    silent(f.cli)
    const running = f.chat({ threadId: 'busy', prompt: 'long', history: '' })
    await vi.waitFor(() => expect(f.cli.processes).toHaveLength(2))
    const [idle, busy] = f.cli.processes
    await vi.waitFor(() => expect(busy.inputs).toHaveLength(1))

    auth.otherwise = 'hang'
    const status = await f.service.status({ force: true })
    expect(status.state).toBe('error')
    expect(status.message).toMatch(/did not answer its sign-in check/)
    expect(status.message).toMatch(/keep going/)
    // No timer checks again: the message names what does.
    expect(status.message).toMatch(/A new message checks the sign-in again before it is sent; Check again checks now/)
    expect([idle.closed, busy.closed]).toEqual([false, false])
    // A title or branch name is refused as before, saying the check gave no answer rather than that the user signed out.
    const queries = f.cli.processes.length
    await expect(f.service.oneShotTransport({ model: 'sonnet', task: 'title' }).send({ model: 'sonnet', system: 's', prompt: 'p' }, { activity: () => {}, text: () => {}, tool: () => {}, launching: () => {}, sending: () => {} }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'service_unavailable', message: expect.stringMatching(/did not answer its sign-in check.*not sent/) })
    expect(f.cli.processes).toHaveLength(queries)
    busy.answer(busy.uuid(0), 'done')
    await expect(running).resolves.toBe('done')

    // A new message runs its own check, tried once more, and is refused before anything reaches Claude Code.
    const checks = auth.runAuth.mock.calls.length
    const sent = idle.inputs.length
    await expect(f.chat({ threadId: 'idle', prompt: 'next', history: '' })).rejects.toThrow(/did not answer its sign-in check.*nothing was sent/)
    expect(auth.runAuth.mock.calls.length - checks).toBe(2)
    expect(idle.inputs).toHaveLength(sent)
    expect(idle.closed).toBe(false)

    // The first check that answers lets the next message through, on the same process.
    auth.otherwise = 'ok'
    f.cli.reply = (message, self) => self.answer(String(message.uuid), 'back')
    await expect(f.chat({ threadId: 'idle', prompt: 'again', history: '' })).resolves.toBe('back')
    expect(f.cli.processes).toHaveLength(2)
    await expect(f.service.status()).resolves.toMatchObject({ state: 'connected' })
  })

  it('a new message whose check times out once is sent once the retry answers', async () => {
    const auth = authScript()
    const f = fixture({}, undefined, undefined, { runAuth: auth.runAuth })
    await f.turn()
    const checks = auth.runAuth.mock.calls.length
    auth.next.push('hang')
    await expect(f.turn({ prompt: 'second' })).resolves.toMatch(/^reply to/)
    expect(auth.runAuth.mock.calls.length - checks).toBe(2)
    expect(f.cli.processes).toHaveLength(1)
  })

  // Only an unanswered check with the account proven the same keeps processes; every other case closes them as before.
  it.each<[string, () => AuthAnswer]>([
    ['the account changed before the check', () => { writeAccount({ accountUuid: 'other' }); return 'hang' }],
    ['the account changed while the check ran', () => async (env, signal) => { writeAccount({ accountUuid: 'other' }); return hangs(env, signal) }],
    ['the account can no longer be named', () => { writeAccount(); return 'hang' }],
    ['the check read a sign-out', () => 'out']
  ])('closes every process when %s', async (_case, answer) => {
    const auth = authScript()
    const f = fixture({}, undefined, undefined, { runAuth: auth.runAuth })
    await f.turn({ threadId: 'a' })
    await f.turn({ threadId: 'b' })
    auth.next.push(answer())
    const status = await f.service.status({ force: true })
    expect(status.state).not.toBe('connected')
    expect(status.message).not.toMatch(/keep going/)
    expect(f.cli.processes.map((process) => process.closed)).toEqual([true, true])
  })

  it.each<[string, AuthAnswer, boolean]>([
    ['an unanswered check never replaces the newer reading', 'hang', false],
    ['a sign-out still closes everything', 'out', true]
  ])('a check that started first and ended last: %s', async (_case, late, closes) => {
    const auth = authScript()
    const f = fixture({}, undefined, undefined, { runAuth: auth.runAuth })
    await f.turn()
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    auth.next.push(async (env, signal) => {
      await gate
      return late === 'hang' ? hangs(env, signal) : JSON.stringify({ loggedIn: false })
    }, 'ok')
    const older = f.service.authState()
    await expect(f.service.authState()).resolves.toBe('signed_in')
    release()
    await expect(older).resolves.toBe(late === 'hang' ? 'unknown' : 'signed_out')
    expect(f.cli.last.closed).toBe(closes)
    expect(f.service.configured()).toBe(!closes)
  })

  it('a failed check is tried again after half a minute, not after the five minutes a result stands', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const auth = authScript()
    const f = fixture({}, undefined, undefined, { runAuth: auth.runAuth })
    await expect(f.service.status()).resolves.toMatchObject({ state: 'connected' })
    auth.otherwise = 'hang'
    await expect(f.service.status({ force: true })).resolves.toMatchObject({ state: 'error' })
    const checks = auth.runAuth.mock.calls.length
    vi.setSystemTime(Date.now() + CLAUDE_AUTH_STATUS_RETRY_MS - 1_000)
    await expect(f.service.status()).resolves.toMatchObject({ state: 'error' })
    expect(auth.runAuth.mock.calls.length).toBe(checks)
    auth.otherwise = 'ok'
    vi.setSystemTime(Date.now() + 2_000)
    await expect(f.service.status()).resolves.toMatchObject({ state: 'connected' })
    expect(auth.runAuth.mock.calls.length).toBe(checks + 1)
  })

  it('names how the command failed from its exit alone, never from what it printed', async () => {
    const failure = (binary: string, args: string[]) =>
      runClaudeAuthCommand(binary, args, process.env, undefined, 200).then(() => { throw new Error('expected a failure') }, authCheckFailure)
    const printsSecret = 'process.stderr.write("secret-token"); '
    const exited = await failure(process.execPath, ['-e', `${printsSecret}process.exit(3)`])
    expect(exited).toMatchObject({ failure: 'exit', message: expect.stringMatching(/exited with code 3/) })
    expect(exited.message).not.toMatch(/secret-token/)
    await expect(failure(process.execPath, ['-e', `${printsSecret}setTimeout(() => {}, 10000)`])).resolves.toMatchObject({ failure: 'timeout', message: expect.stringMatching(/within 15 seconds/) })
    await expect(failure(join(tmpdir(), 'no-claude-here', 'claude'), [])).resolves.toMatchObject({ failure: 'spawn', message: expect.stringMatching(/\(ENOENT\)/) })
  })
})

/** `claude auth status` as a real Node process that prints `stdout` and then exits with `exit`, or hangs until the runner ends it. */
const printsThen = (stdout: object, exit: number | 'hang') => (env: NodeJS.ProcessEnv, signal?: AbortSignal) =>
  runClaudeAuthCommand(process.execPath, ['-e', `process.stdout.write(${JSON.stringify(JSON.stringify(stdout))}); ${exit === 'hang' ? 'setTimeout(() => {}, 10000)' : `process.exitCode = ${exit}`}`], env, signal, 1_000)
const SIGNED_IN = { loggedIn: true, authMethod: 'claude.ai' }

describe('what a Claude sign-in check proves', () => {
  it('a command that printed signed in and then hung past its timeout is no proof: no Claude Code starts and no prompt is sent', async () => {
    // The real runner hands back what the command printed before it was ended.
    const ended = await printsThen(SIGNED_IN, 'hang')(process.env).catch((error: unknown) => error as { stdout?: string; exit?: { killed?: boolean } })
    expect(ended).toMatchObject({ stdout: JSON.stringify(SIGNED_IN), exit: { killed: true } })
    const auth = authScript()
    auth.otherwise = printsThen(SIGNED_IN, 'hang')
    const f = fixture({}, undefined, undefined, { runAuth: auth.runAuth })
    await expect(f.chat({ prompt: 'hello' })).rejects.toThrow(/did not answer its sign-in check.*nothing was sent/)
    expect(f.cli.processes).toHaveLength(0)
    await expect(f.service.status()).resolves.toMatchObject({ state: 'error' })
  })

  it.each<[string, object, number | 'hang', string]>([
    ['printed signed in and exited 0 reads as connected', SIGNED_IN, 0, 'connected'],
    ['printed signed out and exited 1 (how Claude Code reports a sign-out) reads as signed out', { loggedIn: false }, 1, 'signed_out'],
    ['printed signed in and exited 1 reads as an error', SIGNED_IN, 1, 'error'],
    ['printed signed in and was ended at its timeout reads as an error', SIGNED_IN, 'hang', 'error']
  ])('a command that %s', async (_case, stdout, exit, state) => {
    const auth = authScript()
    auth.otherwise = printsThen(stdout, exit)
    const f = fixture({}, undefined, undefined, { runAuth: auth.runAuth })
    await expect(f.service.status({ force: true })).resolves.toMatchObject({ state })
  })

  /** A fixture whose launch settings (the executable) the test changes; both executables exist. */
  function launchFixture(auth: ReturnType<typeof authScript>) {
    const other = mkdtempSync(join(tmpdir(), 'claude-launch-test-'))
    homes.push(other)
    const first = join(other, 'claude')
    writeFileSync(first, 'fixture')
    chmodSync(first, 0o755)
    let binaryPath = first
    let args: string[] = []
    const f = fixture({}, undefined, undefined, { runAuth: auth.runAuth, launchConfig: () => ({ binaryPath, args }) })
    return { ...f, changeLaunch: () => { binaryPath = join(f.home, 'claude') }, changeArgs: (next: string[]) => { args = next } }
  }
  const gated = () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    return { release, answer: (async () => { await gate; return JSON.stringify(SIGNED_IN) }) as AuthAnswer }
  }

  it.each<[string, (f: ReturnType<typeof launchFixture>) => void]>([
    ['executable', (f) => f.changeLaunch()],
    // Stored arguments every turn adds: another settings file can bring another sign-in, which the turn's credential
    // key cannot name (it is unknown with `--settings`).
    ['stored arguments', (f) => f.changeArgs(['--settings', join(f.home, 'chosen-settings.json')])]
  ])('a new message whose check started before its %s changed is refused before anything is sent', async (_case, change) => {
    const auth = authScript()
    const f = launchFixture(auth)
    await f.turn()
    const sent = f.cli.last.inputs.length
    const check = gated()
    auth.next.push(check.answer)
    const checks = auth.runAuth.mock.calls.length
    const sending = f.chat({ prompt: 'next', history: '' })
    await vi.waitFor(() => expect(auth.runAuth.mock.calls.length).toBe(checks + 1))
    change(f)
    check.release()
    await expect(sending).rejects.toThrow(/launch settings changed during its sign-in check/)
    expect(f.cli.last.inputs).toHaveLength(sent)
    expect(f.cli.processes).toHaveLength(1)
  })

  it.each([
    ['taken as is when nothing changed', false, 1],
    ['read again when the launch settings changed since', true, 2]
  ])('the reading a turn\'s setup took is %s', async (_case, change, checks) => {
    const auth = authScript()
    const f = launchFixture(auth)
    f.service.warm('thread')
    await f.service.status()
    expect(auth.runAuth).toHaveBeenCalledTimes(1)
    if (change) f.changeLaunch()
    await expect(f.chat({ prompt: 'hello' })).resolves.toMatch(/^reply to/)
    expect(auth.runAuth).toHaveBeenCalledTimes(checks)
  })

  it('a check that gives no answer after the launch settings changed keeps nothing', async () => {
    const auth = authScript()
    const f = launchFixture(auth)
    await f.turn({ threadId: 'a' })
    f.changeLaunch()
    auth.next.push('hang')
    const status = await f.service.status({ force: true })
    expect(status.message).not.toMatch(/keep going/)
    expect(f.cli.last.closed).toBe(true)
  })
})

describe('a message refused because its sign-in check gave no answer, as the adapter reports it', () => {
  /**
   * The thread as Mousse runs it: a turn that leaves a background task running commits the history after it (`H1`); the
   * next message carries `incoming` and both its checks give no answer, so it is refused; the adapter keeps the refused
   * message in the transcript and reports that boundary (`commitFailed`, `H2`).
   */
  async function refusedAfterBackgroundWork(incoming: string) {
    const auth = authScript()
    const f = fixture({}, undefined, undefined, { runAuth: auth.runAuth })
    f.cli.reply = (message, self) => {
      self.emit(roster({ id: 'bash-1' }))
      self.answer(String(message.uuid), 'started')
    }
    await f.chat({ prompt: 'start the build', history: '' })
    f.service.commitConversation('thread', 'H1')
    const process = f.cli.last
    const sent = process.inputs.length
    auth.otherwise = 'hang'
    await expect(f.chat({ prompt: 'and then?', history: incoming })).rejects.toThrow(/nothing was sent/)
    expect(process.inputs).toHaveLength(sent)
    f.service.commitFailed('thread', `${incoming} + refused`)
    auth.otherwise = 'ok'
    f.cli.reply = (message, self) => self.answer(String(message.uuid), 'continued')
    return { f, process, sent }
  }

  it('the next message, which carries the refused one, continues the process that still runs the background task', async () => {
    const { f, process, sent } = await refusedAfterBackgroundWork('H1')
    await expect(f.chat({ prompt: 'and then?', history: 'H1 + refused' })).resolves.toBe('continued')
    expect(f.cli.processes).toEqual([process])
    expect(process.inputs).toHaveLength(sent + 1)
    expect(process.closed).toBe(false)
  })

  it.each([
    ['the next message carries another history (an undo or an edit after the refusal)', 'H1', 'H1 edited'],
    ['the refused message itself carried a history the process does not hold', 'H0 undone', 'H0 undone + refused']
  ])('nothing reuses the process when %s: the change stays refused while the task runs', async (_case, incoming, next) => {
    const { f, process, sent } = await refusedAfterBackgroundWork(incoming)
    await expect(f.chat({ prompt: 'and then?', history: next })).rejects.toMatchObject({ code: 'claude_background_work_blocks_change' })
    expect(f.cli.processes).toEqual([process])
    expect(process.inputs).toHaveLength(sent)
    expect(process.closed).toBe(false)
  })
})

describe('a message stopped while its sign-in check was retried after no answer, as the adapter reports it', () => {
  /**
   * A turn that leaves a background task running commits `H1`; the next message carries `incoming`, its own check gives
   * no answer (the real runner ends it at its timeout), and the run is stopped while the retry runs. The adapter keeps
   * the stopped message and reports that boundary (`commitInterrupted`).
   */
  async function stoppedDuringRetry(incoming: string) {
    const auth = authScript()
    const f = fixture({}, undefined, undefined, { runAuth: auth.runAuth })
    f.cli.reply = (message, self) => {
      self.emit(roster({ id: 'bash-1' }))
      self.answer(String(message.uuid), 'started')
    }
    await f.chat({ prompt: 'start the build', history: '' })
    f.service.commitConversation('thread', 'H1')
    const process = f.cli.last
    const sent = process.inputs.length
    const stop = new AbortController()
    let retried = false
    auth.next.push('hang', (env, signal) => {
      retried = true
      stop.abort()
      return hangs(env, signal)
    })
    await expect(f.chat({ prompt: 'and then?', history: incoming, signal: stop.signal })).rejects.toThrow()
    expect(retried).toBe(true)
    expect(process.inputs).toHaveLength(sent)
    f.service.commitInterrupted('thread', `${incoming} + stopped`)
    f.cli.reply = (message, self) => self.answer(String(message.uuid), 'continued')
    return { f, process, sent }
  }

  it('the next message, once checks answer, continues the process that still runs the background task', async () => {
    const { f, process, sent } = await stoppedDuringRetry('H1')
    await expect(f.chat({ prompt: 'and then?', history: 'H1 + stopped' })).resolves.toBe('continued')
    expect(f.cli.processes).toEqual([process])
    expect(process.inputs).toHaveLength(sent + 1)
    expect(process.closed).toBe(false)
  })

  it('a stopped message that carried a history the process does not hold leaves nothing to continue: the change stays refused', async () => {
    const { f, process, sent } = await stoppedDuringRetry('H0 undone')
    await expect(f.chat({ prompt: 'and then?', history: 'H0 undone + stopped' })).rejects.toMatchObject({ code: 'claude_background_work_blocks_change' })
    expect(f.cli.processes).toEqual([process])
    expect(process.inputs).toHaveLength(sent)
    expect(process.closed).toBe(false)
  })
})
