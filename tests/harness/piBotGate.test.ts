import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createBotAuthority } from '../../src/mms/bots/authority/botAuthority'
import { onChildPath } from '../../src/mms/bots/sandbox/probe'
import { BOT_BASH_NO_SANDBOX, botBashOperations } from '../../src/mms/harness/pi/extension/shell'
import type { PiCommandSandbox } from '../../src/mms/harness/pi/extension/protocol'
import { botSandboxRefusal, type BotSandboxPolicy, type BotSandboxUnavailable } from '../../src/shared/bots/personal/sandbox'
import { RunCounters, TurnBudget } from '../../src/mms/harness/budget'
import type { BotAuthority, BotCommandSandbox } from '../../src/shared/bots/personal/authority'
import type { NeutralTool } from '../../src/shared/harness/tools'
import { harness, script, setup } from './piRpcEngineFixture'
import { NO_FILE_SCOPE } from '../../src/mms/bots/files/BotFileAccess'

// PR 6 6c-1: a bot's authority over Pi's built-in tools at the gate (`/pi/gate`), on the real pinned
// Pi child: the tool must be granted, and every path must sit in a granted root (write access for a
// write) or in the activation's scratch folder. Nobody is asked. Fake key, local mock only.

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** The bot's command sandbox as the engine reads it for the turn (default off: commands run like the owner's own). */
function sandboxOf(policy: BotSandboxPolicy = { kind: 'open', revision: 1 }, startFailed?: BotCommandSandbox['startFailed']): BotCommandSandbox {
  return { policy, computer: 'Studio', runner: async () => policy, ...(startFailed ? { startFailed } : {}) }
}

function bot(root: string, scratch: string, tools: NeutralTool[], access: 'read' | 'write' = 'read'): BotAuthority {
  return createBotAuthority({ files: NO_FILE_SCOPE,
    activationId: 'act-1',
    role: 'activation',
    sandbox: sandboxOf(),
    permissions: { tools, appTools: [], mcp: [], skills: [], workspace: { roots: [root], access, scratch } },
    waiting: () => false,
    counters: new RunCounters(),
    time: { deadline: () => Number.MAX_SAFE_INTEGER, signal: new AbortController().signal },
    spend: null
  })
}

const refused = (event: { summary?: unknown }) => event.summary === 'The tool returned an error.'

/** Bot turns run only with process supervision (Bot Phase 1 §5.9); these tests record the pids. */
const supervised = { onBotProcess: () => {} }

describe('a bot’s authority over Pi’s built-in tools (Pi RPC engine, real child)', () => {
  it('a built-in whose ledger row cannot be written never runs', async () => {
    const { engine, recorder, project } = await setup(cleanups, supervised)
    const root = realpathSync(project)
    const scratch = join(root, '..', 'scratch')
    mkdirSync(scratch, { recursive: true })
    recorder.respond(script([{ tool: { name: 'write', args: { path: join(scratch, 'x.md'), content: 'x' } } }, { text: 'done' }]))
    const toolLedger = { start: () => undefined, commit: () => {}, failed: () => {} }
    const turn = harness(root, {}, { bot: bot(root, scratch, ['write']), tools: { toolLedger } })
    await engine.startTurn(turn.input, turn.sink, turn.ctl, turn.host)
    expect(existsSync(join(scratch, 'x.md'))).toBe(false)
  }, 120_000)

  it('reads inside the root, writes only to scratch, and is walled outside', async () => {
    const { engine, recorder, project } = await setup(cleanups, supervised)
    const root = realpathSync(project)
    const scratch = join(root, '..', 'scratch')
    mkdirSync(scratch, { recursive: true })
    writeFileSync(join(root, 'inside.txt'), 'inside-content')
    writeFileSync(join(root, '..', 'outside.txt'), 'outside-secret')
    recorder.respond(script([
      { tool: { name: 'read', args: { path: 'inside.txt' } } },
      { tool: { name: 'read', args: { path: '../outside.txt' } } },
      { tool: { name: 'write', args: { path: 'blocked.txt', content: 'x' } } },
      { tool: { name: 'write', args: { path: join(scratch, 'notes.md'), content: 'draft' } } },
      { tool: { name: 'edit', args: { path: 'inside.txt', oldText: 'inside', newText: 'changed' } } },
      { text: 'done' }
    ]))
    const counts = new RunCounters()
    const budget = new TurnBudget({ maxToolCalls: 10 }, counts)
    // The run's tool ledger, as the orchestrator hands it to the runtime.
    const rows: Array<{ id: string; tool: string; idempotent?: boolean; status: 'started' | 'committed' | 'failed' }> = []
    const toolLedger = {
      start: (call: { name: string }, options?: { idempotent?: boolean }) => {
        const id = `row-${rows.length + 1}`
        rows.push({ id, tool: call.name, idempotent: options?.idempotent, status: 'started' })
        return id
      },
      commit: (id: string) => { rows.find((row) => row.id === id)!.status = 'committed' },
      failed: (id: string) => { rows.find((row) => row.id === id)!.status = 'failed' }
    }
    const turn = harness(root, {}, { bot: bot(root, scratch, ['read', 'write']), budget, tools: { toolLedger } })
    const result = await engine.startTurn(turn.input, turn.sink, turn.ctl, turn.host)
    expect(result.text).toBe('done')
    const results = turn.events.filter((event) => event.kind === 'tool' && event.phase === 'complete')
    expect(results.map(refused)).toEqual([false, true, true, false, true])
    expect(String(results[0].response)).toContain('inside-content')
    for (const event of results) expect(String(event.response)).not.toContain('outside-secret')
    // Outside the folders allowed: refused, and told which folder to ask for. A write in the read-only root is no folder ask.
    expect(String(results[1].response)).toContain("is outside the folders you're allowed. Ask with permission_ask, folder")
    expect(String(results[2].response)).toContain('This bot is not allowed to change')
    // `edit` was never granted, so the turn never offered it: it does not exist for the model.
    expect(String(results[4].response)).toBe('Tool edit not found')
    expect(existsSync(join(root, 'blocked.txt'))).toBe(false)
    expect(readFileSync(join(scratch, 'notes.md'), 'utf8')).toBe('draft')
    expect(readFileSync(join(root, 'inside.txt'), 'utf8')).toBe('inside-content')
    // A refused call costs no tool call: only the two that ran were counted.
    expect(counts.toolCalls).toBe(2)
    // Each allowed built-in was in the ledger before it ran, by its class's idempotency, and its
    // end settled the row; a refused call has none.
    expect(rows.map(({ tool, idempotent, status }) => ({ tool, idempotent, status }))).toEqual([
      { tool: 'read', idempotent: true, status: 'committed' },
      { tool: 'write', idempotent: false, status: 'committed' }
    ])
  }, 120_000)
})

describe('paths Pi rewrites before it opens them (PR 6 review: `~` and `@`)', () => {
  it('a home-folder, `@` or padded path is walled, whatever it would become', async () => {
    const { engine, recorder, project } = await setup(cleanups, supervised)
    const root = realpathSync(project)
    const scratch = join(root, '..', 'scratch')
    mkdirSync(scratch, { recursive: true })
    const outside = join(root, '..', 'outside.txt')
    writeFileSync(outside, 'outside-secret')
    recorder.respond(script([
      { tool: { name: 'read', args: { path: `@${outside}` } } },
      { tool: { name: 'read', args: { path: '~/outside.txt' } } },
      { tool: { name: 'grep', args: { pattern: 'secret', path: '~' } } },
      { tool: { name: 'ls', args: { path: '~' } } },
      // Padded or trailing-space/dot spellings (review r2): walled whatever Pi would make of them.
      { tool: { name: 'read', args: { path: ` ${outside}` } } },
      { tool: { name: 'read', args: { path: ' ../outside.txt' } } },
      { tool: { name: 'grep', args: { pattern: 'secret', path: '.. ' } } },
      { tool: { name: 'ls', args: { path: `${root}\t` } } },
      { text: 'done' }
    ]))
    const turn = harness(root, {}, { bot: bot(root, scratch, ['read', 'search', 'list']) })
    const result = await engine.startTurn(turn.input, turn.sink, turn.ctl, turn.host)
    expect(result.text).toBe('done')
    const results = turn.events.filter((event) => event.kind === 'tool' && event.phase === 'complete')
    expect(results.map(refused)).toEqual([true, true, true, true, true, true, true, true])
    for (const event of results) expect(String(event.response)).not.toContain('outside-secret')
  }, 120_000)
})

describe('the built-ins a bot\'s turn offers', () => {
  const ledger = () => ({ start: () => 'row', commit: () => {}, failed: () => {} })

  it('are its granted ones only: an ungranted call (bash without "run commands") reaches no gate and asks nobody', async () => {
    const { engine, recorder, project } = await setup(cleanups, supervised)
    const root = realpathSync(project)
    const scratch = join(root, '..', 'scratch')
    mkdirSync(scratch, { recursive: true })
    const base = bot(root, scratch, ['read'])
    const checked: string[] = []
    const watching: BotAuthority = { ...base, check: (call) => { if (call.kind === 'builtin') checked.push(call.tool); return base.check(call) }, checkAny: undefined }
    recorder.respond(script([
      { tool: { name: 'bash', args: { command: 'echo hi' } } },
      { tool: { name: 'write', args: { path: join(scratch, 'x.md'), content: 'x' } } },
      { text: 'done' }
    ]))
    const turn = harness(root, {}, { bot: watching, tools: { toolLedger: ledger() } })
    const result = await engine.startTurn(turn.input, turn.sink, turn.ctl, turn.host)
    expect(result.text).toBe('done')
    const results = turn.events.filter((event) => event.kind === 'tool' && event.phase === 'complete')
    expect(results.map((event) => String(event.response))).toEqual(['Tool bash not found', 'Tool write not found'])
    expect(checked).toEqual([])
    expect(existsSync(join(scratch, 'x.md'))).toBe(false)
  }, 120_000)

  it('offer bash with "run commands": an ordinary command runs, from the bot\'s files folder, with no ask', async () => {
    const { engine, recorder, project } = await setup(cleanups, supervised)
    const root = realpathSync(project)
    const scratch = join(root, '..', 'scratch')
    const files = join(root, '..', 'files')
    for (const dir of [scratch, files]) mkdirSync(dir, { recursive: true })
    const base = createBotAuthority({ files: NO_FILE_SCOPE,
      activationId: 'act-1',
      role: 'activation',
      sandbox: sandboxOf(),
      permissions: { tools: ['read', 'shell'], appTools: [], mcp: [], skills: [], workspace: { roots: [root], access: 'read', scratch, files } },
      waiting: () => false,
      counters: new RunCounters(),
      time: { deadline: () => Number.MAX_SAFE_INTEGER, signal: new AbortController().signal },
      spend: null
    })
    const checked: string[] = []
    const watching: BotAuthority = { ...base, check: (call) => { if (call.kind === 'builtin') checked.push(call.tool); return base.check(call) }, checkAny: undefined }
    recorder.respond(script([
      { tool: { name: 'bash', args: { command: 'pwd && echo made > made.txt' } } },
      { text: 'done' }
    ]))
    const turn = harness(root, {}, { bot: watching, tools: { toolLedger: ledger() } })
    const result = await engine.startTurn(turn.input, turn.sink, turn.ctl, turn.host)
    expect(result.text).toBe('done')
    const results = turn.events.filter((event) => event.kind === 'tool' && event.phase === 'complete')
    expect(results.map(refused)).toEqual([false])
    expect(String(results[0].response)).toContain(realpathSync(files))
    expect(readFileSync(join(files, 'made.txt'), 'utf8')).toBe('made\n')
    expect(checked).toEqual(['shell'])
  }, 120_000)
})

describe('a permission the owner switched off for the bot, at Pi\'s gate (real child)', () => {
  it('Run commands switched off while the turn runs: a command is refused at the gate, nothing runs, its own folder still works', async () => {
    const { engine, recorder, project } = await setup(cleanups, supervised)
    const root = realpathSync(project)
    const scratch = join(root, '..', 'scratch')
    const files = join(root, '..', 'files')
    for (const dir of [scratch, files]) mkdirSync(dir, { recursive: true })
    writeFileSync(join(files, 'own.txt'), 'own-file')
    let commandsOff = false
    const authority = createBotAuthority({ files: NO_FILE_SCOPE,
      activationId: 'act-1',
      role: 'activation',
      sandbox: sandboxOf(),
      permissions: { tools: ['read', 'shell'], appTools: [], mcp: [], skills: [], workspace: { roots: [root], access: 'read', scratch, files } },
      waiting: () => false,
      counters: new RunCounters(),
      time: { deadline: () => Number.MAX_SAFE_INTEGER, signal: new AbortController().signal },
      spend: null,
      // As the engine answers for a permission switched off in About (`permissionOff`), read at each call.
      disabled: (call) => (commandsOff && call.kind === 'builtin' && call.tool === 'shell' ? 'Your owner has switched that off for now.' : undefined)
    })
    // The turn was offered bash and read; the owner switches commands off before its calls.
    commandsOff = true
    recorder.respond(script([
      { tool: { name: 'bash', args: { command: 'echo made > made.txt' } } },
      { tool: { name: 'read', args: { path: join(files, 'own.txt') } } },
      { text: 'done' }
    ]))
    const turn = harness(root, {}, { bot: authority, tools: { toolLedger: { start: () => 'row', commit: () => {}, failed: () => {} } } })
    const result = await engine.startTurn(turn.input, turn.sink, turn.ctl, turn.host)
    expect(result.text).toBe('done')
    const results = turn.events.filter((event) => event.kind === 'tool' && event.phase === 'complete')
    expect(results.map(refused)).toEqual([true, false])
    expect(String(results[0]!.response)).toMatch(/Your owner has switched that off/)
    expect(String(results[1]!.response)).toContain('own-file')
    expect(existsSync(join(files, 'made.txt'))).toBe(false)
    expect(existsSync(join(root, 'made.txt'))).toBe(false)
  }, 120_000)
})

describe('a refused call (an unattended run\'s missing permission, Bot Phase 1 §5.1.1)', () => {
  it('reaches the model as the tool\'s error, and the turn carries on', async () => {
    const { engine, recorder, project } = await setup(cleanups, supervised)
    const root = realpathSync(project)
    const scratch = join(root, '..', 'scratch')
    mkdirSync(scratch, { recursive: true })
    writeFileSync(join(root, 'inside.txt'), 'inside-content')
    const base = bot(root, scratch, ['read', 'write'])
    // `write` is outside what this run may do: the run's authority refuses it with an ask instead of a wall.
    const asking: BotAuthority = {
      ...base,
      check: (call) => (call.kind === 'builtin' && call.tool === 'write' ? { ok: false, refused: { text: 'Asked the owner; carry on without it.', askId: 'ask-1' } } : base.check(call)),
      checkAny: undefined
    }
    recorder.respond(script([
      { tool: { name: 'write', args: { path: join(scratch, 'x.md'), content: 'x' } } },
      { tool: { name: 'read', args: { path: 'inside.txt' } } },
      { text: 'done' }
    ]))
    // A bot's built-in runs only once its row is in the run's tool ledger.
    let rows = 0
    const toolLedger = { start: () => `row-${++rows}`, commit: () => {}, failed: () => {} }
    const turn = harness(root, {}, { bot: asking, tools: { toolLedger } })
    const result = await engine.startTurn(turn.input, turn.sink, turn.ctl, turn.host)
    expect(result.text).toBe('done')
    expect(result.aborted).toBe(false)
    const results = turn.events.filter((event) => event.kind === 'tool' && event.phase === 'complete')
    expect(results.map(refused)).toEqual([true, false])
    expect(String(results[0].response)).toContain('Asked the owner; carry on without it.')
    expect(String(results[1].response)).toContain('inside-content')
    expect(existsSync(join(scratch, 'x.md'))).toBe(false)
    // Only the read was recorded: the refused call never ran.
    expect(rows).toBe(1)
  }, 120_000)
})

/** Where Mousse's sandbox runs here: Linux with bubblewrap, or macOS. */
const BWRAP = process.platform === 'linux' ? onChildPath('bwrap', process.env) : undefined
const HELD_HERE = BWRAP !== undefined || process.platform === 'darwin'

describe("a bot's bash runs as its command sandbox says (Pi RPC engine, real child)", () => {
  /** A turn that runs `command` with bash, then reads its own file, under `sandbox`. */
  async function turnUnder(sandbox: (folders: { root: string; files: string; scratch: string }) => BotCommandSandbox, command: (folders: { root: string; files: string }) => string, workspace?: (folders: { root: string; files: string; scratch: string }) => Partial<NonNullable<BotAuthority['workspace']>>) {
    const { engine, recorder, project } = await setup(cleanups, supervised)
    const root = realpathSync(project)
    const scratch = join(root, '..', 'scratch')
    const files = join(root, '..', 'files')
    for (const dir of [scratch, files]) mkdirSync(dir, { recursive: true })
    writeFileSync(join(files, 'own.txt'), 'own-file')
    const folders = { root, files, scratch }
    const base = createBotAuthority({ files: NO_FILE_SCOPE,
      activationId: 'act-1',
      role: 'activation',
      sandbox: sandbox(folders),
      permissions: { tools: ['read', 'shell'], appTools: [], mcp: [], skills: [], workspace: { roots: [root], access: 'read', scratch, files } },
      waiting: () => false,
      counters: new RunCounters(),
      time: { deadline: () => Number.MAX_SAFE_INTEGER, signal: new AbortController().signal },
      spend: null
    })
    const authority: BotAuthority = workspace ? { ...base, workspace: { ...base.workspace!, ...workspace(folders) } } : base
    recorder.respond(script([
      { tool: { name: 'bash', args: { command: command(folders) } } },
      { tool: { name: 'read', args: { path: join(files, 'own.txt') } } },
      { text: 'done' }
    ]))
    const turn = harness(root, {}, { bot: authority, tools: { toolLedger: { start: () => 'row', commit: () => {}, failed: () => {} } } })
    const result = await engine.startTurn(turn.input, turn.sink, turn.ctl, turn.host)
    expect(result.text).toBe('done')
    const results = turn.events.filter((event) => event.kind === 'tool' && event.phase === 'complete')
    return { ...folders, results, bash: String(results[0]!.response) }
  }

  it("unavailable: no command runs; the model gets the words of its owner's card, and its other tools work", async () => {
    const missing: BotSandboxUnavailable = { reason: 'missing_packages', provider: 'Pi', missing: ['bubblewrap'], repair: 'install' }
    const ran = await turnUnder(() => sandboxOf({ kind: 'unavailable', revision: 2, ...missing }), () => 'echo made > made.txt')
    expect(ran.results.map(refused)).toEqual([true, false])
    expect(ran.bash).toContain(botSandboxRefusal(missing, 'Studio'))
    expect(String(ran.results[1]!.response)).toContain('own-file')
    expect(existsSync(join(ran.files, 'made.txt'))).toBe(false)
  }, 120_000)

  it.runIf(HELD_HERE)('held: it changes its own folder, and nothing outside its folders', async () => {
    let outside = ''
    const ran = await turnUnder(
      () => sandboxOf({ kind: 'held', revision: 3, network: { kind: 'blocked' } }),
      ({ root, files }) => {
        // A sibling folder outside the bot's own folders (not mounted into bwrap's private `/tmp`, and not writable under Seatbelt).
        outside = join(root, '..', 'outside')
        mkdirSync(outside, { recursive: true })
        // The write outside sits in a script of its own, which the command classifier can't read, so the sandbox is what stops it.
        writeFileSync(join(files, 'escape.sh'), `touch "${join(outside, 'outside.txt')}"\n`)
        return 'echo made > made.txt; sh ./escape.sh; echo exit=$?'
      }
    )
    expect(ran.bash).toMatch(/exit=[1-9]/)
    expect(readFileSync(join(ran.files, 'made.txt'), 'utf8')).toBe('made\n')
    expect(existsSync(join(outside, 'outside.txt'))).toBe(false)
  }, 120_000)

  it.runIf(BWRAP !== undefined)("held, the sandbox fails to start: the owner's card (startFailed), and the model is told it did not run", async () => {
    const startFailed = vi.fn()
    // A folder it may change that is not there: bubblewrap refuses to start before the command runs.
    const ran = await turnUnder(() => sandboxOf({ kind: 'held', revision: 3, network: { kind: 'open' } }, startFailed), () => 'echo made > made.txt', ({ root }) => ({ writeRoots: [join(root, '..', 'gone')], access: 'write' }))
    expect(startFailed).toHaveBeenCalledWith(expect.objectContaining({ reason: 'start_failed', provider: 'Pi' }))
    expect(ran.bash).toContain('This command did not run')
    expect(existsSync(join(ran.files, 'made.txt'))).toBe(false)
  }, 120_000)
})

/**
 * The extension's `bash` for a bot (`botBashOperations`), by its turn's sandbox: which way a command goes, and what a
 * failed start of the sandbox itself becomes. The runners are hand-authored stand-ins; the real child is above.
 */
describe("a bot's bash, by its turn's sandbox (the extension's decision)", () => {
  const held: PiCommandSandbox = { kind: 'held', network: 'blocked', writable: ['/bots/files/a', '/bots/scratch/1'], readOnly: [], computer: 'Studio' }
  function operations(sandbox: PiCommandSandbox | undefined, heldRun: (wrapped: { program: string; args: string[] }, onData: (data: Buffer) => void) => Promise<{ exitCode: number | null }> = async () => ({ exitCode: 0 })) {
    const calls: string[] = []
    const failed = vi.fn(async () => undefined)
    const ops = botBashOperations({
      sandbox: () => sandbox,
      open: { exec: async () => { calls.push('open'); return { exitCode: 0 } } },
      held: (wrap) => ({ exec: async (_command, cwd, exec) => { calls.push('held'); return heldRun(wrap(['/bin/sh', '-c', 'gate'], cwd), exec.onData) } }),
      failed,
      platform: 'linux',
      env: { PATH: '' }
    })
    const run = () => ops.exec('make', '/bots/files/a', { onData: () => {} })
    return { run, calls, failed }
  }

  it('open: as the owner\'s own commands run', async () => {
    const ops = operations({ kind: 'open' })
    await expect(ops.run()).resolves.toEqual({ exitCode: 0 })
    expect(ops.calls).toEqual(['open'])
  })

  it.each([
    ['unavailable', { kind: 'unavailable', refusal: 'This command did not run: your command sandbox can\'t start on Studio.' } as const, "can't start on Studio"],
    ['nothing said of it', undefined, BOT_BASH_NO_SANDBOX]
  ])('%s: nothing runs, and the bot is told why', async (_name, sandbox, text) => {
    const ops = operations(sandbox)
    await expect(ops.run()).rejects.toThrow(text)
    expect(ops.calls).toEqual([])
  })

  it('held: the gate runs inside bubblewrap with the turn\'s folders and network', async () => {
    let started: { program: string; args: string[] } | undefined
    const ops = operations(held, async (wrapped) => { started = wrapped; return { exitCode: 0 } })
    await ops.run()
    expect(started!.program).toMatch(/bwrap$/)
    expect(started!.args).toEqual(expect.arrayContaining(['--unshare-net', '--bind', '/bots/scratch/1']))
    expect(started!.args.slice(-3)).toEqual(['/bin/sh', '-c', 'gate'])
    expect(ops.failed).not.toHaveBeenCalled()
  })

  it.each([
    ['bubblewrap refuses user namespaces', async (_w: unknown, onData: (data: Buffer) => void) => { onData(Buffer.from('bwrap: setting up uid map: Permission denied\n')); return { exitCode: 1 } }, 'userns_blocked'],
    ['bubblewrap exits before the gate group is recorded', async (_w: unknown, onData: (data: Buffer) => void) => { onData(Buffer.from("bwrap: Can't find source path /gone: No such file or directory\n")); throw Object.assign(new Error('unverified group'), { exitCode: 1 }) }, 'start_failed'],
    ['bubblewrap is not there', async () => { throw Object.assign(new Error('The shell did not start'), { code: 'ENOENT' }) }, 'missing_packages']
  ] as const)('held, %s: a start failure reported to Mousse, never the command\'s', async (_name, heldRun, reason) => {
    const ops = operations(held, heldRun)
    await expect(ops.run()).rejects.toThrow("your command sandbox can't start on Studio")
    expect(ops.failed).toHaveBeenCalledWith(expect.objectContaining({ reason, provider: 'Pi' }))
  })

  it('held, the command itself fails: its exit code, nothing reported', async () => {
    const ops = operations(held, async (_w, onData) => { onData(Buffer.from('make: *** No targets.\n')); return { exitCode: 2 } })
    await expect(ops.run()).resolves.toEqual({ exitCode: 2 })
    expect(ops.failed).not.toHaveBeenCalled()
  })
})
