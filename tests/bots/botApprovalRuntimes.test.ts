/**
 * Bots on the owner's own Claude Code and Codex entries: every approval those runtimes raise in a
 * bot turn is answered by the bot's authority, the one `BotEngine` builds for Pi too. Allowed calls
 * run; in the chat lane a missing permission is a wall the owner answers; in a run it is refused
 * with an ask, and the run carries on; anything that can't be asked for is just refused. Nobody is
 * shown a normal approval prompt.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BOT_ASK_REFUSED_TEXT, BotEngine } from '../../src/mms/bots/activation/BotEngine'
import { CLAUDE_TOPS_UNLISTED, claudeBotTemp, claudeMacBotTemp, claudeCommandsRefusal, ClaudeLockedGate, claudeLockedOptions, claudeLockedSandbox, claudeLockedTools, claudeOwnStorage, claudeProjectName, holdClaudeBotTemp, removeClaudeBotTemp, type ClaudeLockedTurn } from '../../src/mms/harness/claude/locked'
import { CODEX_BOT_UNSANDBOXED_REFUSAL, codexBotCommand, codexBotFileChange } from '../../src/mms/harness/vendors/codex/botApprovals'
import { CODEX_BOT_PROFILE, codexBotSandbox, codexBotSandboxConfig, codexTurnPolicy } from '../../src/mms/harness/vendors/codex/childPolicy'
import { codexBotSandboxSupport } from '../../src/mms/harness/vendors/codex/botSandbox'
import type { BotAuthority } from '../../src/shared/bots/personal/authority'
import { botSandboxRefusal } from '../../src/shared/bots/personal/sandbox'
import type { ToolLedger } from '../../src/mms/run/mcp/appTools/types'
import { botFixture, chatOf, createBot, finish, start, type BotFixture } from './botFixture'
import { sandboxOn } from './sandboxSupport'
import { CODEX_BOT_SETUP_UNREADABLE_TEXT } from '../../src/shared/harness/codexBotRefusals'

let f: BotFixture
let botId: string
let invoices: string

/**
 * Codex's adapter for the bot sandbox on Linux, whose start is taken to work: the bot's commands are held by default (a
 * new bot has the sandbox on, with the network).
 */
const codexOnLinux = codexBotSandboxSupport({
  platform: 'linux',
  program: { launch: { path: '/opt/codex/bin/codex', command: '/opt/codex/bin/codex', args: [] }, env: { PATH: '/usr/bin' }, args: [], codexPackage: '/opt/codex' },
  run: async () => ({ code: 0, output: '' })
})

beforeEach(async () => {
  f = botFixture()
  f.host.harness.botSandbox = () => codexOnLinux
  invoices = join(f.base, 'Invoices')
  mkdirSync(invoices)
  botId = (await createBot(f, { name: 'Penny', reply: 'Hello.', commands: false })).botId
  sandboxOn(f.store, botId)
})

afterEach(() => f.close())

const ledger: ToolLedger = { start: (call) => `row-${call.id}`, commit: () => {}, failed: () => {} }

/** Claude Code's grant gate on the owner's entry, over the dispatch's authority. */
function claudeGate(authority: BotAuthority): ClaudeLockedGate {
  const turn: ClaudeLockedTurn = { authority, ownerEntry: true, ledger, cwd: authority.workspace!.files!, commands: { kind: 'open' }, temps: [], systemPrompt: '' }
  return new ClaudeLockedGate(turn, true)
}

async function chat(text: string, id: string) {
  await f.bots.service.chatSend({ botId, text, clientRequestId: id })
  const activation = f.store.laneActivations(botId, 'chat', ['running'])[0]!
  return { activation, ...(await start(f, activation.id)) }
}

async function run(id: string) {
  const activation = await f.bots.activate({ botId, input: 'Sort the invoices', clientRequestId: id })
  return { activation, ...(await start(f, activation.id)) }
}

describe('Claude Code\'s own storage never asks (bot-architecture.md §3.7)', () => {
  /** The gate of a turn whose Claude home is `home`: its project folder for the bot's files folder. */
  function gateWithOwn(authority: BotAuthority, home: string): ClaudeLockedGate {
    const cwd = authority.workspace!.files!
    const turn: ClaudeLockedTurn = { authority, ownerEntry: true, ledger, cwd, commands: { kind: 'open' }, temps: [], systemPrompt: '', own: claudeOwnStorage(home, cwd) }
    return new ClaudeLockedGate(turn, true)
  }

  it('reading back its saved tool output needs no permission, in a run and in the chat, and writes no ask', async () => {
    const home = join(f.base, 'claude-home')
    for (const [lane, started] of [['run', () => run('r1')], ['chat', () => chat('Search the web', 'm1')]] as const) {
      const { activation, prepared, payload } = await started()
      const gate = gateWithOwn(prepared.authority, home)
      // As Claude Code names it: `<home>/projects/<files folder as a name>/<session>/tool-results/<id>.txt`.
      const saved = join(home, 'projects', claudeProjectName(prepared.authority.workspace!.files!), '7ec7e746-78f2-47fb-b3f6-58781eecebc3', 'tool-results', 'toolu_1.txt')
      expect(gate.canUse('Read', { file_path: saved }, `tu-${lane}-1`)).toEqual({ ok: true })
      expect(gate.canUse('Grep', { pattern: 'price', path: join(saved, '..') }, `tu-${lane}-2`)).toEqual({ ok: true })
      // Another bot's sessions, or Claude Code's other folders, are not its own storage.
      const another = join(home, 'projects', claudeProjectName(join(f.base, 'other-bot')), 's', 'tool-results', 'x.txt')
      expect(gate.canUse('Read', { file_path: another }, `tu-${lane}-3`)).toMatchObject({ ok: false })
      // A file outside the bot's folders is nothing it can be given: refused with no ask, and nothing waits for the owner.
      expect(f.store.openAsks(botId)).toEqual([])
      expect(f.store.activation(activation.id)!.status).toBe('running')
      await finish(f, payload, 'completed', { text: 'Done.' })
    }
  })

  it('a link put in its storage is checked where it leads: one to a folder (a junction on Windows) or a file outside it is refused, as that path would be', async () => {
    const home = join(f.base, 'claude-home')
    const { prepared, payload } = await run('r1')
    const gate = gateWithOwn(prepared.authority, home)
    const session = join(home, 'projects', claudeProjectName(prepared.authority.workspace!.files!), 's1', 'tool-results')
    mkdirSync(session, { recursive: true })
    const outside = join(f.base, 'elsewhere')
    mkdirSync(outside)
    writeFileSync(join(outside, 'secret.txt'), 'x')
    symlinkSync(outside, join(session, 'folder-link'), 'junction')
    expect(gate.canUse('Read', { file_path: join(session, 'folder-link', 'secret.txt') }, 'tu-1')).toMatchObject({ ok: false })
    expect(gate.canUse('Grep', { pattern: 'x', path: join(session, 'folder-link') }, 'tu-2')).toMatchObject({ ok: false })
    let fileLinked = true
    try {
      symlinkSync(join(outside, 'secret.txt'), join(session, 'file-link.txt'), 'file')
    } catch {
      fileLinked = false // Windows without the privilege to make a file link
    }
    if (fileLinked) expect(gate.canUse('Read', { file_path: join(session, 'file-link.txt') }, 'tu-3')).toMatchObject({ ok: false })
    // The storage itself still needs nothing.
    writeFileSync(join(session, 'toolu_1.txt'), 'saved')
    expect(gate.canUse('Read', { file_path: join(session, 'toolu_1.txt') }, 'tu-4')).toEqual({ ok: true })
    await finish(f, payload, 'completed', { text: 'Done.' })
  })

  it('names project folders as Claude Code does, and matches a cut name by its cut part', () => {
    expect(claudeProjectName('/home/aeon/.mousse/profiles/ea94983f-8da5-449f-af74-d5e9d338c430/bots/files/bot-14007dd649d7'))
      .toBe('-home-aeon--mousse-profiles-ea94983f-8da5-449f-af74-d5e9d338c430-bots-files-bot-14007dd649d7')
    const home = join(f.base, 'claude-home')
    const long = join(f.base, 'x'.repeat(240))
    const own = claudeOwnStorage(home, long)
    const cut = `${claudeProjectName(long).slice(0, 200)}-1a2b3c`
    expect(own.holds(join(home, 'projects', cut, 's', 'tool-results', 'a.txt'))).toBe(true)
    expect(own.holds(join(home, 'projects', claudeProjectName(long).slice(0, 200), 's', 'a.txt'))).toBe(false)
    // The project folder itself, and anything beside it, is not a session's storage.
    const short = claudeOwnStorage(home, join(f.base, 'files'))
    expect(short.holds(join(home, 'projects', claudeProjectName(join(f.base, 'files'))))).toBe(false)
    expect(short.holds(join(home, 'settings.json'))).toBe(false)
    expect(short.folders).toEqual([join(home, 'projects', claudeProjectName(join(f.base, 'files')))])
  })
})

describe('approvals on the owner\'s entries are answered by the bot\'s authority', () => {
  it('allows what the grant holds: a change in its files folder, a read there', async () => {
    const { prepared, payload } = await chat('Write a note', 'm1')
    const files = prepared.authority.workspace!.files!
    expect(codexBotFileChange(prepared.authority, { changes: [{ path: 'note.md', kind: 'add' }], cwd: files })).toEqual({ decision: 'accept' })
    expect(claudeGate(prepared.authority).canUse('Write', { file_path: join(files, 'note.md'), content: 'x' }, 'tu-1')).toEqual({ ok: true })
    expect(claudeGate(prepared.authority).canUse('Read', { file_path: 'note.md' }, 'tu-2')).toEqual({ ok: true })
    expect(f.store.openAsks(botId)).toEqual([])
    await finish(f, payload, 'completed', { text: 'Done.' })
  })

  it('in the chat lane a missing permission is a wall: the call is declined and the activation waits for the owner', async () => {
    const codex = await chat('Sort my invoices', 'm1')
    const declined = codexBotCommand(codex.prepared.authority, { command: 'ls', cwd: codex.prepared.authority.workspace!.files! })
    expect(declined).toMatchObject({ decision: 'decline', reason: expect.stringContaining('Paused: waiting for the owner') })
    expect(f.store.activation(codex.activation.id)!.status).toBe('waiting_grant')
    expect(f.store.openAsks(botId)).toMatchObject([{ mode: 'wall' }])
    await finish(f, codex.payload, 'interrupted', { text: 'I need your invoices.', outcome: { interruptedBy: 'bot_wall' } })
  })

  it('on Claude Code the same: a wall in the chat lane', async () => {
    const { activation, prepared, payload } = await chat('Read my invoices', 'm1')
    const denied = claudeGate(prepared.authority).preToolUse('Bash', { command: 'ls' })
    expect(denied).toMatchObject({ ok: false, reason: expect.stringContaining('Paused: waiting for the owner') })
    expect(f.store.activation(activation.id)!.status).toBe('waiting_grant')
    await finish(f, payload, 'interrupted', { text: 'I need your invoices.', outcome: { interruptedBy: 'bot_wall' } })
  })

  it('in a run a missing permission is refused with an ask, and the run carries on', async () => {
    const { activation, prepared, payload } = await run('r1')
    const files = prepared.authority.workspace!.files!
    expect(codexBotCommand(prepared.authority, { command: 'ls', cwd: files })).toEqual({ decision: 'decline', reason: BOT_ASK_REFUSED_TEXT })
    expect(claudeGate(prepared.authority).preToolUse('Bash', { command: 'make' })).toEqual({ ok: false, reason: BOT_ASK_REFUSED_TEXT })
    expect(f.store.activation(activation.id)!.status).toBe('running')
    // Codex's command and Claude Code's Bash need the same permission: one ask, for run commands.
    expect(f.store.openAsks(botId).map((ask) => ask.mode)).toEqual(['ask'])
    // A file outside the bot's folders is nothing it can ask for: refused at both gates, with no ask.
    expect(codexBotFileChange(prepared.authority, { changes: [{ path: join(invoices, 'a.pdf'), kind: 'update' }], cwd: files })).toMatchObject({ decision: 'decline' })
    expect(claudeGate(prepared.authority).canUse('Read', { file_path: join(invoices, 'b.pdf') }, 'tu-1')).toMatchObject({ ok: false })
    expect(f.store.openAsks(botId)).toHaveLength(1)
    // Still allowed afterwards: the run goes on.
    expect(codexBotFileChange(prepared.authority, { changes: [{ path: 'report.md', kind: 'add' }], cwd: files })).toEqual({ decision: 'accept' })
    await finish(f, payload, 'completed', { text: 'Report: I skipped the invoices.' })
    expect(f.store.activation(activation.id)).toMatchObject({ status: 'done' })
  })

  it('what can never be granted is refused, with no ask: Claude Code\'s own tools, a user MCP tool, a change Codex did not describe', async () => {
    const { activation, prepared, payload } = await run('r1')
    expect(claudeGate(prepared.authority).canUse('TodoWrite', { todos: [] }, 'tu-1')).toMatchObject({ ok: false })
    expect(claudeGate(prepared.authority).preToolUse('mcp__github__create_issue', {})).toMatchObject({ ok: false })
    expect(codexBotFileChange(prepared.authority, { changes: [], cwd: prepared.authority.workspace!.files! })).toMatchObject({ decision: 'decline' })
    expect(f.store.openAsks(botId)).toEqual([])
    expect(f.store.activation(activation.id)!.status).toBe('running')
    await finish(f, payload, 'completed', { text: 'Done.' })
  })

  it('a command without "run commands" is declined with an ask; once allowed, Codex\'s commands are accepted by the grant, never outside its sandbox', async () => {
    const first = await run('r1')
    const files = first.prepared.authority.workspace!.files!
    expect(codexBotCommand(first.prepared.authority, { command: 'ls', cwd: files })).toEqual({ decision: 'decline', reason: BOT_ASK_REFUSED_TEXT })
    await finish(f, first.payload, 'completed', { text: 'Report: I could not run commands.' })
    const ask = f.store.openAsks(botId)[0]!
    expect(ask).toMatchObject({ title: 'run commands' })
    await f.bots.service.answer(botId, ask.id, 'allow')
    const second = await run('r2')
    for (const command of ['ls', 'rm -rf build', 'npm test']) expect(codexBotCommand(second.prepared.authority, { command, cwd: files }), command).toEqual({ decision: 'accept' })
    expect(codexBotCommand(second.prepared.authority, { command: 'ls', cwd: files, reason: 'command failed; retry without sandbox?' })).toEqual({ decision: 'decline', reason: CODEX_BOT_UNSANDBOXED_REFUSAL })
    // Claude Code's Bash on the owner's entry goes through the same grant.
    expect(claudeGate(second.prepared.authority).preToolUse('Bash', { command: 'make' })).toEqual({ ok: true })
    expect(f.store.openAsks(botId)).toEqual([])
    await finish(f, second.payload, 'completed', { text: 'Done.' })
  })

  it('with the sandbox turned off, Codex keeps the grant gate: no command tool and a command declined with an ask without "run commands", a change outside the bot\'s folders refused', async () => {
    await f.bots.setSandbox(botId, { sandbox: 'off' })
    const { prepared, payload } = await run('r1')
    const files = prepared.authority.workspace!.files!
    expect(prepared.authority.sandbox.policy.kind).toBe('open')
    expect(codexBotSandboxConfig(codexBotSandbox(prepared.authority, { platform: 'linux' }))).toMatchObject({ 'features.shell_tool': false, 'features.unified_exec': false })
    expect(codexTurnPolicy(undefined, 'ask', codexBotSandbox(prepared.authority, { platform: 'linux' }))).toMatchObject({ sandbox: 'read-only' })
    expect(codexBotCommand(prepared.authority, { command: 'ls', cwd: files })).toEqual({ decision: 'decline', reason: BOT_ASK_REFUSED_TEXT })
    expect(codexBotCommand(prepared.authority, { command: 'ls', cwd: files, reason: 'command failed; retry without sandbox?' })).toMatchObject({ decision: 'decline' })
    expect(codexBotFileChange(prepared.authority, { changes: [{ path: join(invoices, 'a.pdf'), kind: 'update' }], cwd: files })).toMatchObject({ decision: 'decline' })
    expect(codexBotFileChange(prepared.authority, { changes: [{ path: 'report.md', kind: 'add' }], cwd: files })).toEqual({ decision: 'accept' })
    await finish(f, payload, 'completed', { text: 'Done.' })
  })
})

describe('"Run commands" at each runtime\'s own gate (the owner\'s Claude Code and Codex entries)', () => {
  const SWITCHED_OFF = /switched that off/
  const switchCommandsOff = () => f.bots.service.setPermission(botId, f.bots.service.get(botId).permissions.find((item) => item.title === 'run commands')!.id, false)

  /** The owner allows commands. */
  beforeEach(async () => {
    const work = await run('grant')
    work.prepared.authority.escalate!({ permission: { tool: 'shell' }, reason: 'The owner asked.' })
    await finish(f, work.payload, 'completed', { text: 'Asked.' })
    for (const ask of f.store.openAsks(botId)) await f.bots.service.answer(botId, ask.id, 'allow')
    expect(f.store.openAsks(botId)).toEqual([])
  })

  it('Run commands switched off for the bot in a turn already running: the next command is refused by Claude Code\'s gate and Codex\'s approval, with no ask', async () => {
    const { prepared, payload } = await run('r1')
    const files = prepared.authority.workspace!.files!
    expect(claudeGate(prepared.authority).preToolUse('Bash', { command: 'ls' })).toEqual({ ok: true })
    expect(codexBotCommand(prepared.authority, { command: 'ls', cwd: files })).toEqual({ decision: 'accept' })
    switchCommandsOff()
    expect(claudeGate(prepared.authority).preToolUse('Bash', { command: 'ls' })).toMatchObject({ ok: false, reason: expect.stringMatching(SWITCHED_OFF) })
    expect(codexBotCommand(prepared.authority, { command: 'ls', cwd: files })).toMatchObject({ decision: 'decline', reason: expect.stringMatching(SWITCHED_OFF) })
    expect(f.store.openAsks(botId)).toEqual([])
    await finish(f, payload, 'interrupted', { outcome: { interruptedBy: 'bot_wall' } })
  })

  it('with the sandbox turned off, Codex runs commands without one, still through the grant: a retry outside the sandbox is no longer refused, Run commands switched off still is, and a change outside the bot\'s folders still is', async () => {
    await f.bots.setSandbox(botId, { sandbox: 'off' })
    const { prepared, payload } = await run('r1')
    const files = prepared.authority.workspace!.files!
    const codex = codexBotSandbox(prepared.authority, { platform: 'linux' })
    expect(codexTurnPolicy(undefined, 'ask', codex)).toEqual({ approvalPolicy: 'untrusted', sandbox: 'danger-full-access', sandboxPolicy: { type: 'dangerFullAccess' } })
    expect(codexBotSandboxConfig(codex)).not.toHaveProperty('features.shell_tool')
    expect(codexBotCommand(prepared.authority, { command: 'ls', cwd: files, reason: 'command failed; retry without sandbox?' })).toEqual({ decision: 'accept' })
    expect(codexBotFileChange(prepared.authority, { changes: [{ path: join(invoices, 'a.pdf'), kind: 'update' }], cwd: files })).toMatchObject({ decision: 'decline' })
    switchCommandsOff()
    expect(codexBotCommand(prepared.authority, { command: 'ls', cwd: files })).toMatchObject({ decision: 'decline', reason: expect.stringMatching(SWITCHED_OFF) })
    await finish(f, payload, 'interrupted', { outcome: { interruptedBy: 'bot_wall' } })
  })

  it('a sandbox that can\'t start here: Codex has no command tool, and a command that still came is declined with what to tell the owner', async () => {
    f.host.harness.botSandbox = () => codexBotSandboxSupport({ platform: 'aix', program: undefined })
    const { prepared, payload } = await run('r1')
    const policy = prepared.authority.sandbox.policy
    expect(policy).toMatchObject({ kind: 'unavailable', reason: 'unsupported_os' })
    expect(codexBotSandboxConfig(codexBotSandbox(prepared.authority, { platform: 'linux' }))).toMatchObject({ 'features.shell_tool': false, 'features.unified_exec': false })
    expect(codexBotCommand(prepared.authority, { command: 'ls', cwd: prepared.authority.workspace!.files! }))
      .toEqual({ decision: 'decline', reason: botSandboxRefusal(policy as Extract<typeof policy, { kind: 'unavailable' }>, prepared.authority.sandbox.computer) })
    await finish(f, payload, 'completed', { text: 'Done.' })
  })

  it('Run commands switched off for the bot from the start: Claude Code is offered no Bash, and Codex starts with no command tool', async () => {
    switchCommandsOff()
    const { prepared, payload } = await run('r1')
    expect(claudeLockedTools({ authority: prepared.authority, commands: { kind: 'held', network: 'blocked' } }, false).tools).not.toContain('Bash')
    // Nor a tool that opens a file by its path without asking (what else Codex offers: codexBotTools.test.ts).
    expect(codexBotSandboxConfig(codexBotSandbox(prepared.authority))).toMatchObject({ 'features.shell_tool': false, 'features.unified_exec': false, 'features.view_image': false })
    await finish(f, payload, 'completed', { text: 'Done.' })
  })

  it('commands run, in a sandbox that reads only the system\'s programs and the bot\'s own folders', async () => {
    const { prepared, payload } = await run('r1')
    const workspace = prepared.authority.workspace!
    const mine = [workspace.files!, workspace.scratch]
    // Codex on Linux and macOS: Mousse's permission profile, reading `:minimal`, writing only the bot's folders.
    const codex = codexBotSandbox(prepared.authority, { codexPackage: '/opt/codex', platform: 'linux' })
    expect(codexTurnPolicy(undefined, 'ask', codex)).toEqual({ approvalPolicy: 'untrusted', permissions: CODEX_BOT_PROFILE })
    expect(codexBotSandboxConfig(codex)).toMatchObject({
      [`permissions.${CODEX_BOT_PROFILE}`]: { filesystem: { ':minimal': 'read', '/opt/codex': 'read', ...Object.fromEntries(mine.map((root) => [root, 'write'])) }, network: { enabled: true } }
    })
    // On Windows there is no profile (the resolver makes the sandbox unavailable there: `unsandboxed_retry`).
    expect(codexBotSandbox(prepared.authority, { codexPackage: '/opt/codex', platform: 'win32' }).profile).toBeUndefined()
    // Claude Code on Linux: every top folder but the system's own is unreadable (`/run`, with removable drives and the
    // user's runtime folder, included), and the home folder; the bot's folders are not. Claude Code's shared temporary
    // folders, when the turn keeps its own elsewhere, are closed read and write.
    const tops = ['bin', 'boot', 'dev', 'etc', 'home', 'lib', 'lib64', 'media', 'mnt', 'opt', 'proc', 'root', 'run', 'sbin', 'snap', 'srv', 'sys', 'tmp', 'usr', 'var']
    const linux = claudeLockedSandbox({ workspace, temps: ['/nowhere/tmp'], home: '/home/owner', platform: 'linux', tops: () => tops, sharedTemp: ['/tmp/claude-1000'], exists: () => false }).filesystem!
    expect([...linux.denyRead!].sort()).toEqual(['/boot', '/home', '/home/owner', '/media', '/mnt', '/opt', '/root', '/run', '/snap', '/srv', '/tmp/claude-1000', '/var'])
    expect(linux.denyWrite).toEqual(expect.arrayContaining(['/nowhere/tmp', '/tmp/claude-1000']))
    expect(linux.allowRead).toEqual(expect.arrayContaining(mine))
    expect(linux.allowWrite).toEqual(expect.arrayContaining(mine))
    expect(linux.allowRead!.filter((path) => path.startsWith('/run'))).toEqual([])
    // NixOS: its programs (on the PATH) and setuid wrappers live under `/run`; those two stay readable, nothing else there.
    const present = new Set(['/run/current-system/sw/bin', '/run/wrappers', '/run/user/1000', '/run/media'])
    const nixos = claudeLockedSandbox({ workspace, temps: ['/nowhere/tmp'], home: '/home/owner', platform: 'linux', tops: () => [...tops, 'nix'], exists: (path) => present.has(path) }).filesystem!
    expect(nixos.denyRead).toContain('/run')
    expect(nixos.allowRead!.filter((path) => path.startsWith('/run')).sort()).toEqual(['/run/current-system/sw/bin', '/run/wrappers'])
    expect(nixos.denyRead).not.toContain('/nix')
    // `/` can't be listed: no sandbox is built with fewer folders closed; it throws instead (and the gate refuses, below).
    expect(() => claudeLockedSandbox({ workspace, temps: ['/tmp'], home: '/home/owner', platform: 'linux', tops: () => { throw new Error('EACCES') } })).toThrow()
    // On macOS, the home folder only.
    expect(claudeLockedSandbox({ workspace, temps: [], home: '/Users/owner', platform: 'darwin', tops: () => tops }).filesystem!.denyRead).toEqual(['/Users/owner', '/Users/Shared'])
    await finish(f, payload, 'completed', { text: 'Done.' })
  })

  it('Claude Code on Linux when `/` can\'t be listed: every command is refused with a plain reason, and none runs with only the home folder closed', async () => {
    const { prepared, payload } = await run('r1')
    const unlisted = () => { throw new Error('EACCES') }
    const reason = claudeCommandsRefusal(prepared.authority, 'linux', unlisted)
    expect(reason).toBe(CLAUDE_TOPS_UNLISTED)
    const turn: ClaudeLockedTurn = { authority: prepared.authority, ledger, cwd: prepared.authority.workspace!.files!, commands: { kind: 'held', network: 'blocked' }, temps: [], systemPrompt: '', commandsRefused: reason }
    const gate = new ClaudeLockedGate(turn, true)
    expect(gate.preToolUse('Bash', { command: 'ls' })).toEqual({ ok: false, reason: CLAUDE_TOPS_UNLISTED })
    expect(gate.canUse('Bash', { command: 'ls' }, 'tu-1')).toEqual({ ok: false, reason: CLAUDE_TOPS_UNLISTED })
    // The turn is still offered Bash, so the bot hears why; no sandbox is built for it.
    const options = claudeLockedOptions(turn, { env: {}, mousseTools: false })
    expect(options.tools).toContain('Bash')
    expect((options.settings as { sandbox?: unknown }).sandbox).toBeUndefined()
    // Not refused where it doesn't apply: listable, or another platform.
    expect(claudeCommandsRefusal(prepared.authority, 'linux', () => ['usr'])).toBeUndefined()
    expect(claudeCommandsRefusal(prepared.authority, 'darwin', unlisted)).toBeUndefined()
    await finish(f, payload, 'completed', { text: 'Done.' })
  })

  it('Claude Code on Linux keeps a bot\'s own temporary files private only in a runtime folder under /run, which its sandbox closes; elsewhere the turn keeps Claude Code\'s shared one', async () => {
    const { prepared, payload } = await run('r1')
    const cwd = prepared.authority.workspace!.files!
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    // A runtime folder in the shared temporary folder is open to every bot: no private folder there.
    expect(claudeBotTemp(prepared.authority, {}, cwd, 'linux', '/tmp/runtime-1000')).toBeUndefined()
    expect(claudeBotTemp(prepared.authority, {}, cwd, 'linux', '')).toBeUndefined()
    // The service log says once that bots' commands use the shared folder here, with why and nothing of the bot's.
    const said = warn.mock.calls.filter(([text]) => /shared temporary folder/.test(String(text)))
    expect(said).toHaveLength(1)
    expect(String(said[0]![0])).not.toContain(cwd)
    warn.mockRestore()
    // Where it is real (Linux with one), the folder is its own, short enough for Claude Code to give its commands, and
    // the shared folders are the ones the sandbox closes (the real program: claudeMcpCommandLine.test.ts).
    const runtime = process.platform === 'linux' ? process.env.XDG_RUNTIME_DIR : undefined
    if (runtime?.startsWith('/run/')) {
      const temp = claudeBotTemp(prepared.authority, { TMPDIR: '/var/tmp/x' }, cwd, 'linux', runtime)
      if (temp) {
        expect(temp.dir.startsWith(`${runtime}/mb`)).toBe(true)
        expect(Buffer.byteLength(temp.dir)).toBeLessThanOrEqual(30)
        expect(temp.shared).toEqual([`/tmp/claude-${process.getuid!()}`, `/var/tmp/x/claude-${process.getuid!()}`])
        // Removed when the bot is deleted, unless a turn of it still runs (its end empties it).
        const release = holdClaudeBotTemp(temp.dir)
        removeClaudeBotTemp(cwd, runtime)
        expect(existsSync(temp.dir)).toBe(true)
        release()
        removeClaudeBotTemp(cwd, runtime)
        expect(existsSync(temp.dir)).toBe(false)
      }
    }
    await finish(f, payload, 'completed', { text: 'Done.' })
  })

  // macOS: a short folder of the bot's own outside the system's temporary folders, which its sandbox closes to writes;
  // Claude Code's shared folders are closed to its commands. (Windows has no user ids, and no Claude Code sandbox.)
  it.skipIf(process.platform === 'win32')("Claude Code on macOS keeps a bot's own temporary files in a short folder of its own, which its sandbox opens, and closes the shared ones", async () => {
    const { prepared, payload } = await run('r1')
    const cwd = prepared.authority.workspace!.files!
    const root = mkdtempSync(join(tmpdir(), 's-'))
    try {
      const temp = claudeMacBotTemp({ TMPDIR: '/var/folders/xy/T' }, cwd, root)
      if (Buffer.byteLength(join(root, 'mb0123456789')) <= 30) {
        expect(temp!.dir.startsWith(join(root, 'mb'))).toBe(true)
        expect(statSync(temp!.dir).mode & 0o777).toBe(0o700)
        expect(temp!.shared).toEqual(expect.arrayContaining([`/tmp/claude-${process.getuid!()}`, `/private/tmp/claude-${process.getuid!()}`, `/var/folders/xy/T/claude-${process.getuid!()}`]))
        // Opened to its commands, read and write, while the system's temporary folders stay closed.
        const sandbox = claudeLockedSandbox({ workspace: prepared.authority.workspace!, temps: ['/private/tmp'], home: '/Users/o', platform: 'darwin', sharedTemp: temp!.shared, privateTemp: temp!.dir }) as { filesystem: { allowWrite: string[]; allowRead: string[]; denyWrite: string[]; denyRead: string[] } }
        expect(sandbox.filesystem.allowWrite).toContain(temp!.dir)
        expect(sandbox.filesystem.allowRead).toContain(temp!.dir)
        expect(sandbox.filesystem.denyWrite).toEqual(expect.arrayContaining(['/private/tmp', ...temp!.shared]))
        expect(sandbox.filesystem.denyRead).toEqual(expect.arrayContaining(temp!.shared))
        // Every bot's private folder sits beside it: all closed to its reads but its own.
        expect(sandbox.filesystem.denyRead).toContain('/Users/Shared')
      } else expect(temp).toBeUndefined()
      // A folder of that name another account made, or opened to others, is never used as it is.
      chmodSync(temp?.dir ?? root, 0o777)
      if (temp) expect(statSync(claudeMacBotTemp({}, cwd, root)!.dir).mode & 0o777).toBe(0o700)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
    await finish(f, payload, 'completed', { text: 'Done.' })
  })

  it('a bot\'s private temporary folder is emptied when the last of its turns running ends, and kept while another runs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mousse-bot-temp-'))
    try {
      const chatTurn = holdClaudeBotTemp(dir)
      const work = holdClaudeBotTemp(dir)
      mkdirSync(join(dir, 'tasks'))
      writeFileSync(join(dir, 'tasks', 'out.txt'), 'output')
      chatTurn()
      chatTurn()
      expect(readdirSync(dir)).toEqual(['tasks'])
      work()
      expect(existsSync(dir)).toBe(true)
      expect(readdirSync(dir)).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('a turn Codex refuses before it starts does not run, and the bot\'s chat says why in one line', async () => {
    const { payload } = await run('r1')
    // What `CodexProviderService` throws before the thread starts (codexAdapter.test.ts), as the run's error.
    await finish(f, payload, 'failed', { outcome: { error: CODEX_BOT_SETUP_UNREADABLE_TEXT } })
    expect(chatOf(f, botId).at(-1)).toMatchObject({ kind: 'error', error: { text: CODEX_BOT_SETUP_UNREADABLE_TEXT } })
  })

  it('a deleted bot\'s private temporary folder goes with it', async () => {
    const removed = vi.fn()
    f.host.removeRuntimeTemp = removed
    await f.bots.remove(botId)
    expect(removed).toHaveBeenCalledWith(f.bots.filesFolder(botId))
  })
})
