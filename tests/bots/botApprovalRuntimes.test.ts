/**
 * Bots on the owner's own Claude Code and Codex entries: every approval those runtimes raise in a
 * bot turn is answered by the bot's authority, the one `BotEngine` builds for Pi too. Allowed calls
 * run; in the chat lane a missing permission is a wall the owner answers; in a run it is refused
 * with an ask, and the run carries on; anything that can't be asked for is just refused. Nobody is
 * shown a normal approval prompt.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BotEngine } from '../../src/mms/bots/activation/BotEngine'
import { ClaudeLockedGate, claudeOwnStorage, claudeProjectName, holdClaudeBotTemp, type ClaudeLockedTurn } from '../../src/mms/harness/claude/locked'
import { codexBotCommand } from '../../src/mms/harness/vendors/codex/botApprovals'
import { codexBotSandboxSupport } from '../../src/mms/harness/vendors/codex/botSandbox'
import type { BotAuthority } from '../../src/shared/bots/personal/authority'
import type { ToolLedger } from '../../src/mms/run/mcp/appTools/types'
import { botFixture, createBot, finish, start, type BotFixture } from './botFixture'
import { sandboxOn } from './sandboxSupport'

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
})

describe('approvals on the owner\'s entries are answered by the bot\'s authority', () => {
  it('in the chat lane a missing permission is a wall: the call is declined and the activation waits for the owner', async () => {
    const codex = await chat('Sort my invoices', 'm1')
    const declined = codexBotCommand(codex.prepared.authority, { command: 'ls', cwd: codex.prepared.authority.workspace!.files! })
    expect(declined).toMatchObject({ decision: 'decline', reason: expect.stringContaining('Paused: waiting for the owner') })
    expect(f.store.activation(codex.activation.id)!.status).toBe('waiting_grant')
    expect(f.store.openAsks(botId)).toMatchObject([{ mode: 'wall' }])
    await finish(f, codex.payload, 'interrupted', { text: 'I need your invoices.', outcome: { interruptedBy: 'bot_wall' } })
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
})
