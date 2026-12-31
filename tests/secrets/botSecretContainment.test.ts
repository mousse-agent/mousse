import { createBotJournal } from '../../src/mms/bots/memory/capture'
import { memoryFixture, disposeFixtures } from '../bots/memory/memoryFixture'
import { resolveSecretBinding } from '../../src/mms/secrets/secretBinding'
/**
 * A personal bot's secrets, through the real path (bot/thread parity, "use secrets you give it").
 *
 * 1. A bot's `secret_run` goes through the real tool, the profile's real secret host and `runWithSecrets`. It never gets
 *    the service's environment: only the bot's locked command environment plus the secrets it names. It runs as its
 *    sandbox for Mousse's runner says (`BotCommandSandbox.runner('secret')`): open, in a shell from its files folder
 *    like the owner's own commands; held, in Mousse's sandbox with only its folders (Linux and macOS, where it runs);
 *    unavailable, not at all, with the words of the owner's card. A sandbox that fails to start is the sandbox's
 *    failure (`startFailed`), never the command's. A thread's agent (the control row) runs as before, with the
 *    service's environment and every folder.
 * 2. A secret the owner gave the bot (filed under its chat thread) is masked in what a turn of its work thread keeps:
 *    the stored messages, the run's recorded result, the native history, the reply to the caller and every file of the
 *    profile. Without the bot's chat thread (the control row), the same turn keeps it in the clear.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TurnInput, TurnResult } from '../../src/mms/harness/adapter'
import { secretTools, type SecretToolHost } from '../../src/mms/run/mcp/appTools/secrets'
import type { AppToolHost } from '../../src/mms/run/mcp/appTools/host'
import type { ToolCallContext } from '../../src/mms/run/mcp/appTools/types'
import { onChildPath } from '../../src/mms/bots/sandbox/probe'
import { runWithSecrets } from '../../src/mms/secrets/runWithSecrets'
import { secretMasker } from '../../src/mms/secrets/secretMasking'
import { SecretRequests } from '../../src/mms/secrets/SecretRequests'
import { SecretVault } from '../../src/mms/secrets/SecretVault'
import { createSecretToolHost } from '../../src/mms/secrets/secretToolHost'
import { botSandboxRefusal, type BotSandboxPolicy, type BotSandboxUnavailable } from '../../src/shared/bots/personal/sandbox'
import { phase6Daemon, piAdapter, waitFor, type Phase6Daemon } from '../run/phase6Fixture'

const VALUE = 'ghp_B0tSecretValue-that-must-never-leak'
/** An ambient credential of the owner's that no bot was given. */
const AMBIENT = 'ambient-credential-the-bot-was-never-given'
const WINDOWS = process.platform === 'win32'
/** Where Mousse's sandbox runs here: Linux with bubblewrap, or macOS. */
const HELD_HERE = (process.platform === 'linux' && onChildPath('bwrap', process.env) !== undefined) || process.platform === 'darwin'
const OPEN: BotSandboxPolicy = { kind: 'open', revision: 1 }
const MISSING: BotSandboxUnavailable = { reason: 'missing_packages', provider: 'Mousse', missing: ['bubblewrap'], repair: 'install' }

describe('a bot\'s secret command runs as its sandbox says', () => {
  let base: string
  let files: string
  let scratch: string
  let outside: string
  let vault: SecretVault
  let requests: SecretRequests

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-bot-secret-')))
    files = join(base, 'profile', 'bots', 'files', 'alpha')
    scratch = join(base, 'profile', 'bots', 'scratch', 'act-1')
    mkdirSync(files, { recursive: true })
    mkdirSync(join(scratch, 'tmp'), { recursive: true })
    // A file of the owner's, outside the bot's folders.
    mkdirSync(join(base, 'owner'))
    outside = join(base, 'owner', 'private.txt')
    writeFileSync(outside, 'OWNER-PRIVATE-CONTENT\n')
    vault = new SecretVault({ profileRoot: join(base, 'profile'), threadAlive: () => true })
    requests = new SecretRequests(vault)
    // Given to the bot: filed under its chat thread.
    vault.store('API_TOKEN', VALUE, { keep: 'thread', threadId: 'home' })
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    requests.dispose()
    rmSync(base, { recursive: true, force: true })
  })

  /**
   * `secret_run` as the bot's work (thread `work`) or a thread's agent (thread `home`, as its own) calls it. `policy`:
   * the bot's sandbox for Mousse's runner, as `BotCommandSandbox.runner` reads it; `host`: the secret host (default the
   * profile's real one); `name`: `command_run` in place of `secret_run`; `check`: the bot's grant check (default: allowed).
   */
  const tool = (options: { policy?: BotSandboxPolicy; host?: SecretToolHost; name?: 'command_run'; check?: () => unknown } = {}) => {
    const host = options.host ?? createSecretToolHost({ vault, requests, scratchRoot: join(base, 'profile', 'secrets', 'run'), baseEnv: { ...process.env, MOUSSE_TEST_AMBIENT: AMBIENT } })
    const run = secretTools({ secrets: () => host, botHomeOf: (id: string) => (id === 'work' ? 'home' : undefined) } as unknown as AppToolHost).find((entry) => entry.name === (options.name ?? 'secret_run'))
    const runner = vi.fn(async () => options.policy ?? OPEN)
    const startFailed = vi.fn()
    const runnerFailed = vi.fn()
    const call = (args: Record<string, unknown>, caller: 'bot' | 'thread') => run!.handler(args, {
      caller: { threadId: caller === 'bot' ? 'work' : 'home', runId: 'r', provider: 'pi', accessLevel: 'manage' },
      turn: {
        threadId: caller === 'bot' ? 'work' : 'home',
        runId: 'r',
        modeFacts: { readOnly: false, agent: true, build: false },
        ...(caller === 'bot'
          // The bot's check allows the command (an ordinary one, `commandRisk`).
          ? { bot: { appTools: new Set(['secret_run', 'command_run']), workspace: { roots: [], access: 'write', writeRoots: [], scratch, files }, check: options.check ?? (() => ({ ok: true })), sandbox: { policy: OPEN, computer: 'Studio', runner, startFailed, runnerFailed } } }
          : { projectPath: files })
      } as never,
      toolCallId: 'c',
      signal: new AbortController().signal,
      transport: 'mcp'
    } as ToolCallContext)
    return Object.assign(call, { runner, startFailed, runnerFailed })
  }

  /** Prints the ambient variable, reads the owner's file, prints the secret (masked), and leaves a mark where it ran. */
  const probe = () => WINDOWS
    ? `echo u=%MOUSSE_TEST_AMBIENT%& type "${outside}"& echo t=%API_TOKEN%& echo ran> ran.txt`
    : `printf "u=%s|" "$MOUSSE_TEST_AMBIENT"; cat "${outside}"; printf "|t=%s|" "$API_TOKEN"; echo ran > ran.txt`

  it('open: like the owner\'s own commands, from its files folder, with the locked environment and its secret only', async () => {
    const run = tool({ policy: OPEN })
    const ran = await run({ command: probe(), secrets: [{ name: 'API_TOKEN' }] }, 'bot')
    expect(run.runner).toHaveBeenCalledWith('secret')
    expect(ran.isError).toBeUndefined()
    // The secret it named is there (masked in what it prints); the owner's ambient credential is not.
    expect(ran.text).toContain('[secret API_TOKEN hidden]')
    expect(ran.text).not.toContain(VALUE)
    expect(ran.text).not.toContain(AMBIENT)
    // Open reaches what the owner's own commands reach.
    expect(ran.text).toContain('OWNER-PRIVATE-CONTENT')
    expect(existsSync(join(files, 'ran.txt'))).toBe(true)
  })

  it('unavailable: nothing runs, and the bot gets the words of its owner\'s card', async () => {
    const run = tool({ policy: { kind: 'unavailable', revision: 2, ...MISSING } })
    const ran = await run({ command: probe(), secrets: [{ name: 'API_TOKEN' }] }, 'bot')
    expect(ran).toEqual({ text: botSandboxRefusal(MISSING, 'Studio'), isError: true })
    expect(existsSync(join(files, 'ran.txt'))).toBe(false)
  })

  it('a sandbox that failed to start is reported as the runner\'s, never as the command\'s failure or the provider\'s', async () => {
    const failed: BotSandboxUnavailable = { reason: 'userns_blocked', provider: 'Mousse', repair: 'none', detail: 'bwrap: setting up uid map: Permission denied' }
    const host: SecretToolHost = { usableIn: () => true, masker: () => undefined, request: async () => ({ status: 'cancelled' }) as never, endThread: () => {}, run: async () => ({ exitCode: 1, output: 'bwrap: setting up uid map: Permission denied', timedOut: false, stopped: false, truncated: false, sandboxFailed: failed }) }
    const run = tool({ policy: { kind: 'held', revision: 3, network: { kind: 'open' } }, host })
    const ran = await run({ command: 'gh api user', secrets: [{ name: 'API_TOKEN' }] }, 'bot')
    // Mousse's runner failed to start, not the turn's provider entry.
    expect(run.runnerFailed).toHaveBeenCalledWith(failed)
    expect(run.startFailed).not.toHaveBeenCalled()
    expect(ran).toEqual({ text: botSandboxRefusal(failed, 'Studio'), isError: true })
  })

  it('held, where the sandbox\'s program is not on this computer: the sandbox\'s start failure, and nothing ran', async () => {
    // A Linux computer without bubblewrap (the shipped helpers off, bubblewrap looked up on an empty PATH); where
    // `/usr/bin/bwrap` is there after all, a macOS one without `sandbox-exec`.
    vi.stubEnv('MOUSSE_SANDBOX_HELPERS', 'system')
    const platform = existsSync('/usr/bin/bwrap') ? 'darwin' : 'linux'
    const result = await runWithSecrets({ command: 'echo ran > ran.txt', cwd: files, secrets: [], mask: (text) => text, scratchRoot: join(base, 'run'), baseEnv: { PATH: join(base, 'nothing') }, contain: { scratch, folders: { writable: [files, scratch], readOnly: [] }, sandbox: { kind: 'held', revision: 1, network: { kind: 'blocked' } } }, platform })
    expect(result.sandboxFailed).toMatchObject(platform === 'linux' ? { reason: 'missing_packages', missing: ['bubblewrap'], repair: 'install' } : { reason: 'start_failed' })
    expect(existsSync(join(files, 'ran.txt'))).toBe(false)
  })

  it.skipIf(WINDOWS)('held, where the sandbox prints the secret while failing to start: the failure it reports has it masked', async () => {
    // A stand-in for bubblewrap on PATH that fails as bubblewrap does, quoting the command's environment (the shipped
    // helpers off, so it is the one used).
    vi.stubEnv('MOUSSE_SANDBOX_HELPERS', 'system')
    const bin = join(base, 'fake-bin')
    mkdirSync(bin, { recursive: true })
    writeFileSync(join(bin, 'bwrap'), ['#!/bin/sh', 'echo "bwrap: Can not bind mount $API_TOKEN: No such file or directory" >&2', 'exit 1', ''].join(String.fromCharCode(10)), { mode: 0o755 })
    const result = await runWithSecrets({ command: 'true', cwd: files, secrets: [{ name: 'API_TOKEN', value: VALUE, as: 'env' }], mask: secretMasker([{ name: 'API_TOKEN', value: VALUE }])!, scratchRoot: join(base, 'run'), baseEnv: { PATH: `${bin}:/usr/bin:/bin` }, contain: { scratch, folders: { writable: [files, scratch], readOnly: [] }, sandbox: { kind: 'held', revision: 1, network: { kind: 'blocked' } } }, platform: 'linux' })
    expect(result.sandboxFailed).toMatchObject({ reason: 'start_failed', provider: 'Mousse' })
    expect(JSON.stringify(result)).not.toContain(VALUE)
  })

  describe('command_run, a command of the bot\'s work that its provider can\'t hold itself', () => {
    const blocked: BotSandboxPolicy = { kind: 'held', revision: 1, network: { kind: 'blocked' } }

    it.runIf(HELD_HERE)('held: its output and exit code are the result; a secret of the bot\'s is masked, and only its folders are written', async () => {
      const run = tool({ policy: blocked, name: 'command_run' })
      writeFileSync(join(files, 'note.txt'), `kept ${VALUE}`)
      const ran = await run({ command: `cat note.txt; printf "|u=%s|t=%s|" "$MOUSSE_TEST_AMBIENT" "$API_TOKEN"; echo no > "${join(base, 'owner', 'written.txt')}"; echo ran > ran.txt; exit 3` }, 'bot')
      expect(run.runner).toHaveBeenCalledWith('work')
      expect(ran).toMatchObject({ isError: true, ran: true })
      expect(ran.text).toContain('Exit code 3.')
      expect(ran.text).toContain('kept [secret API_TOKEN hidden]')
      expect(ran.text).toContain('|u=|t=|')
      expect(existsSync(join(base, 'owner', 'written.txt'))).toBe(false)
      expect(existsSync(join(files, 'ran.txt'))).toBe(true)
    })

    it.runIf(HELD_HERE)('held with the network Blocked: it does not reach a server on this computer; Direct does', async () => {
      const server = createServer((_request, response) => response.end('HERE'))
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      const command = `node -e "fetch('http://127.0.0.1:${(server.address() as AddressInfo).port}/').then(async r=>console.log(await r.text()),()=>console.log('none'))"`
      try {
        expect((await tool({ policy: blocked, name: 'command_run' })({ command }, 'bot')).text).not.toContain('HERE')
        const direct = await tool({ policy: { ...blocked, network: { kind: 'direct' } }, name: 'command_run' })({ command }, 'bot')
        expect(direct.text === 'Exit code 0.\nHERE\n' || /node: (command )?not found/.test(direct.text)).toBe(true)
      } finally {
        server.close()
      }
    })

    it('ends at its time limit, and a command waiting for the owner\'s OK does not run', async () => {
      const slow = await tool({ policy: OPEN, name: 'command_run' })({ command: WINDOWS ? 'ping -n 30 127.0.0.1' : 'sleep 30', timeoutSeconds: 1 }, 'bot')
      expect(slow).toMatchObject({ isError: true, ran: true })
      expect(slow.text).toContain('Timed out after 1 seconds.')
      const check = vi.fn(() => ({ ok: false, code: 'wall', reason: 'needs OK', wall: { kind: 'tool', tool: 'shell' } }))
      const run = tool({ policy: OPEN, name: 'command_run', check })
      expect(await run({ command: probe() }, 'bot')).toMatchObject({ isError: true })
      expect(check).toHaveBeenCalledWith(expect.objectContaining({ tool: 'shell', args: { command: probe(), cwd: files } }))
      expect(existsSync(join(files, 'ran.txt'))).toBe(false)
    })
  })

  it.runIf(HELD_HERE)('held: its secret and none of the owner\'s files or ambient credentials; it writes only its folders', async () => {
    const run = tool({ policy: { kind: 'held', revision: 1, network: { kind: 'blocked' } } })
    const ran = await run({
      command: `cat "$API_TOKEN_FILE" | wc -c; printf "u=%s|" "$MOUSSE_TEST_AMBIENT"; cat "${outside}" 2>&1 | head -1; touch "${join(base, 'owner', 'written.txt')}" 2>&1 | head -1; echo ran > ran.txt`,
      secrets: [{ name: 'API_TOKEN', as: 'file' }]
    }, 'bot')
    expect(run.startFailed).not.toHaveBeenCalled()
    expect(ran.text).toContain(String(VALUE.length))
    expect(ran.text).not.toContain(VALUE)
    expect(ran.text).toContain('u=|')
    expect(ran.text).not.toContain('OWNER-PRIVATE-CONTENT')
    expect(existsSync(join(base, 'owner', 'written.txt'))).toBe(false)
    expect(existsSync(join(files, 'ran.txt'))).toBe(true)
  })
})

describe('a bot\'s secret is masked in what a turn of its work keeps', () => {
  let home: string
  let daemon: Phase6Daemon | undefined
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'mousse-bot-secret-mask-'))
    process.env.MOUSSE_HOME = home
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    if (daemon) await daemon.shutdown()
    daemon = undefined
    rmSync(home, { recursive: true, force: true })
    delete process.env.MOUSSE_HOME
    disposeFixtures()
  })

  /** Every file under `root` but the secret store's own value file and the threads' private copies, with its text. */
  const filesUnder = (root: string): Array<{ path: string; text: string }> => {
    const out: Array<{ path: string; text: string }> = []
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir)) {
        const path = join(dir, entry)
        if (path === join(root, 'secrets', 'threads')) continue
        if (statSync(path).isDirectory()) walk(path)
        else if (!path.endsWith(join('secrets', 'refs.json'))) out.push({ path, text: readFileSync(path).toString('latin1') })
      }
    }
    walk(root)
    return out
  }

  /** A bot's work turn whose runtime echoes the secret in a tool's output and in its reply. */
  const run = async (botThreads: boolean, bound = false) => {
    const adapter = piAdapter(() => 'unused')
    adapter.startTurn = async (input: TurnInput, sink): Promise<TurnResult> => {
      sink.providerRef({ provider: input.llmProvider, model: input.model })
      sink.tool({ kind: 'build_tool_call', phase: 'start', callId: 'echo', title: 'Bash', summary: 'echo', details: [], response: 'echo $API_TOKEN' })
      sink.tool({ kind: 'build_tool_result', phase: 'complete', callId: 'echo', title: 'Bash', summary: 'done', details: [], response: `token=${VALUE}` })
      const text = `Done. The token was ${VALUE}.`
      sink.text({ phase: 'complete', content: text, contentIndex: 0 })
      return { text, aborted: false, modelName: 'Scripted', totalResponseTimeMs: 1, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, contextSignature: 's', nativeMessages: [], providerRef: { provider: input.llmProvider, model: input.model } }
    }
    daemon = phase6Daemon(home, [adapter])
    const { orch, store, engine } = daemon
    const chat = store.createThread('alpha')
    const work = store.createThread('alpha: open the pull request')
    // The bot's threads as its engine reports them: its work's thread belongs to the bot whose chat is `chat`.
    if (botThreads) orch.setBotThreads({ roleOf: () => undefined, homeOf: (threadId) => (threadId === work.id || threadId === chat.id ? chat.id : undefined) })
    const vault = new SecretVault({ profileRoot: home, threadAlive: (id) => Boolean(store.getThread(id)) })
    const requests = new SecretRequests(vault)
    vault.store('API_TOKEN', VALUE, { keep: 'thread', threadId: chat.id, ...(bound ? { binding: resolveSecretBinding({service: 'github'}) } : {}) })
    orch.setSecrets({ tools: createSecretToolHost({ vault, requests, scratchRoot: join(home, 'secrets', 'run') }), masker: (threadId) => vault.maskerFor(threadId) })
    orch.setPersistCallback((threadId) => {
      if (!threadId) return
      const existing = store.loadThreadData(threadId)
      store.saveThreadData(threadId, { messages: orch.liveMessagesForSave(threadId) as never, agents: existing.agents, tasks: existing.tasks, contextState: orch.getContextStateForSave(threadId) })
    })
    const results: Array<string | undefined> = []
    const markTerminal = engine.markTerminal.bind(engine)
    vi.spyOn(engine, 'markTerminal').mockImplementation((...args: Parameters<typeof markTerminal>) => {
      results.push(args[3]?.resultText)
      return markTerminal(...args)
    })
    const reply = await orch.send('Open the pull request', false, { threadId: work.id })
    await waitFor(() => results.length >= 1, 'the run to end')
    await waitFor(() => !orch.activeTurnThreadIds().includes(work.id), 'the turn to end')
    const memory = memoryFixture()
    const journal = createBotJournal({ store: memory.store, readThread: id => store.loadThreadData(id), listThreads: () => [] })
    await journal.syncThread({ botId: 'alpha', threadId: work.id, lane: 'run', activationId: 'act' })
    requests.dispose()
    return { journal: JSON.stringify(memory.store.journal('alpha')), reply: JSON.stringify(reply), messages: JSON.stringify(orch.getMessages(work.id)), native: JSON.stringify(orch.getContextStateForSave(work.id) ?? null), result: results.join('\n') }
  }

  it.each([false, true])('in its messages, recorded result, native history, reply and profile files (bound: %s)', async bound => {
    const logs: unknown[][] = []
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, level).mockImplementation((...args) => { logs.push(args) })
    const kept = await run(true, bound)
    expect(JSON.stringify(logs)).not.toContain(VALUE)
    expect(kept.journal).toContain('[secret API_TOKEN hidden]')
    for (const [where, text] of Object.entries(kept)) expect({ where, leaked: text.includes(VALUE) }).toEqual({ where, leaked: false })
    expect(kept.messages).toContain('[secret API_TOKEN hidden]')
    expect(kept.result).toContain('[secret API_TOKEN hidden]')
    for (const file of filesUnder(home)) expect({ path: file.path, leaked: file.text.includes(VALUE) }).toEqual({ path: file.path, leaked: false })
  })
})
