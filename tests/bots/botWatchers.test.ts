/**
 * A bot's background commands (`watch_start`), over a real engine, a real `bots.db` and real processes (a small Node
 * script run through the shell, as a bot's command is). Each ends one way and wakes the bot once in its chat with what
 * happened; one stopped, or whose bot is paused, wakes nothing and leaves no process behind; a restart wakes the bot to
 * say it stopped it. Any chat turn of a bot holding "run commands" starts one, whatever started the turn, and so does a
 * run (#1360), detached: the run never waits for it.
 *
 * Ends: exit (code and output), a matching line, the time limit, Stop by the bot, Stop by the owner, the bot paused,
 * a restart. Refusals: no "run commands", a match that could run long, too many at once.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BotMemoryStore } from '../../src/mms/bots/memory/BotMemoryStore'
import { BotWatchers, watcherMatchProblem } from '../../src/mms/bots/watchers'
import { BotChatProjection } from '../../src/mms/bots/chat/projection'
import { registerPersonalBotMethods } from '../../src/mms/bots/registerMethods'
import { DomainHandlerRegistry } from '../../src/mms/protocol/domainRegistry'
import type { HandlerContext } from '../../src/mms/protocol/handlers'
import { remoteBotMethods } from '../../src/mms/bridge/remote/RemoteBots'
import type { RpcContext } from '../../src/mms/net/contracts'
import type { ToolCallContext } from '../../src/mms/run/mcp/appTools/types'
import { botTools } from '../../src/mms/run/mcp/appTools/bots'
import { secretTools } from '../../src/mms/run/mcp/appTools/secrets'
import type { PreparedBotTurn } from '../../src/mms/bots/activation/dispatcher'
import type { BotTurnPayload } from '../../src/mms/run/types'
import { botFixture, chatOf, createBot, finish, flush, start, type BotFixture } from './botFixture'
import { sandboxOn } from './sandboxSupport'
import { botRunnerHeldRefusal, botSandboxRefusal, type BotSandboxCard, type BotSandboxPolicy, type BotSandboxView } from '../../src/shared/bots/personal/sandbox'
import type { WatcherSpec } from '../../src/mms/bots/watchers'
import { findBotRunnerHelper } from '../../src/mms/bots/sandbox/commandRunner'
import { WATCH_REQUEST_HELD, WATCH_REQUEST_OTHER_COMMAND } from '../../src/shared/bots/personal/wakes'

/** Background commands run like the owner's own (the bot's sandbox is off). */
const OPEN_SANDBOX = { kind: 'open', revision: 1 } as const

let f: BotFixture
let botId: string
let dir: string
let script: string

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'mousse-watch-'))
  script = join(dir, 'watch.js')
  // The command a watcher runs: it writes its own pid, then exits, prints a line to match, or runs until stopped.
  writeFileSync(script, `
const [mode, pidFile] = process.argv.slice(2)
require('fs').writeFileSync(pidFile, String(process.pid))
if (mode === 'exit') { console.log('compiling'); console.error('warning: slow disk'); console.log('done'); process.exit(3) }
// Exits once its output is written: process.exit() at once would drop what a full pipe had not taken yet.
if (mode === 'long') process.stdout.write(['FATAL: config file missing', ...Array.from({ length: 400 }, (_, i) => 'step ' + (i + 1) + ' of 400')].join('\\n') + '\\n', () => process.exit(2))
if (mode === 'match') { console.log('step 1'); setTimeout(() => console.log('build passed in 12s'), 50) }
if (mode === 'gate') setInterval(() => { if (require('fs').existsSync(pidFile + '.go')) { console.log('built'); process.exit(0) } }, 25)
setInterval(() => {}, 1000)
`)
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

beforeEach(async () => {
  f = botFixture()
  await f.bots.reconcileOnStartup()
  botId = (await createBot(f, { name: 'Pip', reply: 'Hello.', commands: false })).botId
  sandboxOn(f.store, botId)
})

afterEach(() => f.close())

/** The owner writes; the chat turn that answers it starts. */
async function chat(text: string, id: string) {
  await f.bots.service.chatSend({ botId, text, clientRequestId: id })
  const activation = f.store.laneActivations(botId, 'chat', ['running'])[0]!
  return { activation, ...(await start(f, activation.id)) }
}

/** The owner allows "run commands", as they would on the bot's ask. */
async function allowCommands() {
  const activation = await f.bots.activate({ botId, input: 'Run', clientRequestId: 'grant-commands' })
  const turn = await start(f, activation.id)
  turn.prepared.authority.escalate!({ permission: { tool: 'shell' }, reason: 'To watch builds.' })
  await finish(f, turn.payload, 'completed', { text: 'Asked.' })
  for (const ask of f.store.openAsks(botId)) await f.bots.service.answer(botId, ask.id, 'allow')
  await flush()
  expect(f.store.activeGrant(botId)!.manifest.tools).toContain('shell')
}

const command = (mode: string, pidFile: string) => `"${process.execPath}" "${script}" ${mode} "${pidFile}"`
const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
async function until(check: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out')
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}
const pidOf = async (file: string) => { await until(() => existsSync(file) && readFileSync(file, 'utf8').length > 0); return Number(readFileSync(file, 'utf8')) }
const wakeTurn = (id: string) => f.store.listActivations(botId).find((row) => row.idempotencyKey === `wake:${id}`)

/** A chat turn starts a watcher; its reply is posted. */
async function watch(mode: string, extra: { match?: string; minutes?: number } = {}, request = `Watch the ${mode} build`) {
  const pidFile = join(dir, `${mode}-${Math.random().toString(16).slice(2)}.pid`)
  const turn = await chat(request, `m-${pidFile}`)
  const started = f.bots.tools.watchers!.start(botId, turn.activation.id, { sandbox: OPEN_SANDBOX, command: command(mode, pidFile), brief: 'Tell them how the build went.', title: 'Nightly build', ...extra })
  await finish(f, turn.payload, 'completed', { text: "I'll tell you when the build is done." })
  return { ...started, pidFile, turn }
}

/** Stop on a command's line, or `/stop`, from this computer's window: `bots.work.stop` with the watcher's id. */
async function windowStop(bot: string, workId: string): Promise<unknown> {
  const domains = new DomainHandlerRegistry()
  registerPersonalBotMethods(domains, () => f.bots.service)
  const gui = { connection: { id: 'c', binding: { profileId: 'p1', epoch: 1 }, capabilities: new Set<string>(), clientType: 'gui' } } as unknown as HandlerContext
  return domains.dispatch(gui, 'bots.work.stop', { botId: bot, workId })
}

/** The same from another of the owner's devices: the remote row, as the dispatcher runs a new call. */
async function remoteStop(bot: string, workId: string): Promise<unknown> {
  const method = remoteBotMethods({ bots: () => f.bots.service }).find((entry) => entry.method === 'bots.work.stop')!
  const device = { caller: { node: 'n', user: 'u' } } as unknown as RpcContext
  const params = method.validate!({ botId: bot, workId })
  method.authorize?.(params, device)
  await method.authorizeNew?.(params, device)
  return method.handle(params, device)
}

/** The wake a watcher fired, delivered: its chat turn's input. */
async function woken(watcherId: string): Promise<string> {
  await until(() => f.store.reminder(watcherId)?.fired !== null)
  await f.bots.deliverDueReminders()
  const row = wakeTurn(watcherId)!
  return (await start(f, row.id)).prepared.prompt
}

describe('a watcher ends and wakes the bot once', () => {
  beforeEach(allowCommands)

  it('when its command exits: its wake reads the output as data', async () => {
    const { watcherId, turn } = await watch('exit')
    const reply = chatOf(f, botId).filter((message) => message.activationId === turn.activation.id && message.author === 'bot').at(-1)!
    expect(reply.cards).toEqual([{ type: 'watcher', watcherId, title: 'Nightly build', command: expect.stringContaining('watch.js'), started: true }])
    const prompt = await woken(watcherId)
    expect(prompt).toContain('Your background command, started at')
    expect(prompt).toContain('exited with code 3')
    // Its title and command are the bot's own text, each quoted on its own.
    expect(prompt).toContain('<quoted from="command title">\nNightly build\n</quoted>')
    expect(prompt).toMatch(/<quoted from="command">\n[^<]*watch\.js" exit/)
    // stdout and stderr can arrive in either order; all lines stay inside the quoted output.
    const output = /<quoted from="the end of its output">\n([\s\S]*?)\n<\/quoted>/.exec(prompt)?.[1]
    expect(output).toContain('warning: slow disk')
    expect(output).toMatch(/compiling[\s\S]*done/)
    expect(prompt).toContain('Tell them how the build went.')
    expect(chatOf(f, botId).find((message) => message.id === `bm_wake_${watcherId}`)).toBeUndefined()
    expect(f.bots.tools.watchers!.list(botId)).toEqual([])
  })

  it('puts finished commands from one turn on its next visible watcher reply', async () => {
    const launch = await chat('Check the disk and the build.', 'check-both')
    const { watchers } = f.bots.tools
    const diskFile = join(dir, `disk-${launch.activation.id}.pid`)
    const buildFile = join(dir, `build-${launch.activation.id}.pid`)
    const disk = watchers!.start(botId, launch.activation.id, { sandbox: OPEN_SANDBOX, command: command('gate', diskFile), brief: 'Report disk space when both checks finish.', title: 'Check disk' })
    const build = watchers!.start(botId, launch.activation.id, { sandbox: OPEN_SANDBOX, command: command('gate', buildFile), brief: 'Report both checks.', title: 'Check build' })
    await finish(f, launch.payload, 'completed', { text: '[SILENT]' })
    const transcript = chatOf(f, botId)
    const prompt = transcript.find((message) => message.author === 'owner' && message.text === 'Check the disk and the build.')!
    expect(transcript.find((message) => message.cards?.some((card) => card.type === 'watcher' && card.started))?.replyTo).toBeUndefined()

    writeFileSync(diskFile + '.go', '')
    await until(() => f.store.reminder(disk.watcherId)?.fired !== null)
    await f.bots.deliverDueReminders()
    const first = await start(f, wakeTurn(disk.watcherId)!.id)
    await finish(f, first.payload, 'completed', { text: '[SILENT]' })
    const other = await chat('What time is it?', 'other-question')
    await finish(f, other.payload, 'completed', { text: 'It is noon.' })
    expect(chatOf(f, botId).find((message) => message.text === 'It is noon.')?.cards).toBeUndefined()

    writeFileSync(buildFile + '.go', '')
    await until(() => f.store.reminder(build.watcherId)?.fired !== null)
    await f.bots.deliverDueReminders()
    const second = await start(f, wakeTurn(build.watcherId)!.id)
    await finish(f, second.payload, 'completed', { text: 'Both checks finished.' })
    const reply = chatOf(f, botId).find((message) => message.text.startsWith('Both checks finished.'))!
    expect(reply.replyTo?.id).toBe(prompt.id)
    expect(reply.cards).toEqual([
      expect.objectContaining({ watcherId: disk.watcherId, title: 'Check disk', result: { status: 'Done', tail: expect.stringContaining('built') } }),
      expect.objectContaining({ watcherId: build.watcherId, title: 'Check build', result: { status: 'Done', tail: expect.stringContaining('built') } })
    ])
  })

  it('redacts a paused wake’s own report even when another reply already has its result', async () => {
    const launch = await chat('Watch both stages.', 'watch-stages')
    const left = join(dir, `left-${launch.activation.id}.pid`)
    const right = join(dir, `right-${launch.activation.id}.pid`)
    const first = f.bots.tools.watchers!.start(botId, launch.activation.id, { sandbox: OPEN_SANDBOX, command: command('gate', left), brief: 'Recap the first stage.' })
    const second = f.bots.tools.watchers!.start(botId, launch.activation.id, { sandbox: OPEN_SANDBOX, command: command('gate', right), brief: 'Recap the private second stage.' })
    await finish(f, launch.payload, 'completed', { text: '[SILENT]' })
    const origin = chatOf(f, botId).find((message) => message.author === 'owner' && message.text === 'Watch both stages.')!
    writeFileSync(left + '.go', '')
    await until(() => f.store.reminder(first.watcherId)?.fired !== null)
    await f.bots.deliverDueReminders()
    const followUp = await start(f, wakeTurn(first.watcherId)!.id)
    writeFileSync(right + '.go', '')
    await until(() => f.store.reminder(second.watcherId)?.fired !== null)
    await finish(f, followUp.payload, 'completed', { text: 'Both stages passed.' })
    const reply = chatOf(f, botId).find((message) => message.text.startsWith('Both stages passed.'))!
    expect(reply.cards).toHaveLength(2)
    // At a usage limit the wake is said as a line (the owner's Pause holds it instead).
    f.store.setPaused(botId, 'usage_limit', new Date(f.clock.now + 60 * 60_000).toISOString())
    await f.bots.deliverDueReminders()
    const reportId = `bm_${second.watcherId}`
    expect(chatOf(f, botId).find((message) => message.id === reportId)?.text).toContain('Recap the private second stage.')
    expect(f.store.reminder(second.watcherId)?.messageId).toBe(reportId)

    const memory = new BotMemoryStore({ db: f.store.db, clock: () => f.clock.now, timeZone: () => 'UTC' })
    memory.append({ botId, kind: 'owner_msg', lane: 'chat', who: 'owner', text: origin.text, sourceKey: `bm:${origin.id}` })
    const seq = f.store.get('SELECT seq FROM bot_journal WHERE source_key = ?', `bm:${origin.id}`)!.seq
    expect(memory.forget(botId, { id: `j${seq}`, by: 'owner_ui' })).not.toHaveProperty('error')
    expect(chatOf(f, botId).find((message) => message.id === reportId)?.text).toMatch(/^\[removed at your request/)
    expect(chatOf(f, botId).find((message) => message.id === reply.id)).toMatchObject({ text: 'Both stages passed.' })
  })
})

/**
 * One end, one answer: a command that ends while the owner's turn that started it still runs. In the first report of this,
 * that turn read the result and answered, and the wake's own turn, started beside it, answered again.
 *
 * Inputs: the turn reads the result or not (`watch_list`, the real tool); it ends done, failed, stopped, cut by a restart,
 * or with its last words still on their way; one command or several; another turn of the owner's reads it instead; the
 * owner writes on meanwhile; the turn waits for its owner (a permission card, a secret); its reply can't be written; a
 * wake-up at a time, which no tool could have read, and a thread's end read with `thread_wait` (botNoticeQueue).
 * After every one: no result is answered twice, and none is lost.
 */
describe('a command that ends while the turn that started it still runs', () => {
  beforeEach(allowCommands)

  const tools = new Map(botTools(() => ({ host: f.bots.tools })).map((tool) => [tool.name, tool]))
  /** The turn reads command `watcherId` with watch_list, as its model calls it. */
  async function reads(turn: { payload: BotTurnPayload; prepared: PreparedBotTurn }, watcherId: string): Promise<Record<string, unknown>> {
    const { threadId } = turn.payload
    const answer = await tools.get('watch_list')!.handler({ watcherId }, {
      caller: { threadId, runId: turn.payload.runId, provider: 'pi', accessLevel: 'lineage' },
      turn: { threadId, bot: turn.prepared.authority },
      toolCallId: `read-${Math.random()}`,
      signal: new AbortController().signal,
      transport: 'mcp'
    } as unknown as ToolCallContext)
    return JSON.parse(answer.text) as Record<string, unknown>
  }
  /** The owner asks, and the turn starts `count` commands; they end when `end` is called. */
  async function busy(count = 1) {
    const turn = await chat('Try the outside web', `busy-${Math.random()}`)
    const commands = Array.from({ length: count }, (_, i) => {
      const file = join(dir, `busy-${Math.random().toString(16).slice(2)}.pid`)
      return { file, id: f.bots.tools.watchers!.start(botId, turn.activation.id, { sandbox: OPEN_SANDBOX, command: command('gate', file), brief: 'Say how it went.', title: `Command ${i + 1}` }).watcherId }
    })
    const end = async (n = 0) => {
      f.clock.now += 1_000
      writeFileSync(`${commands[n]!.file}.go`, '')
      await until(() => f.store.reminder(commands[n]!.id)?.fired !== null)
      await f.bots.deliverDueReminders()
    }
    return { turn, ids: commands.map((entry) => entry.id), files: commands.map((entry) => entry.file), end }
  }
  const said = () => chatOf(f, botId).filter((message) => message.author === 'bot').map((message) => message.text.split('\n\nBackground:')[0])
  /** Every later look: nothing more comes of it. */
  const settle = async () => {
    f.clock.now += 1_000
    await f.bots.maintain(new Date(f.clock.now))
    await flush()
  }

  it('read by that turn: its reply is the only answer, with the result on it, and no second turn ever starts', async () => {
    const { turn, ids: [id], end } = await busy()
    await end()
    expect(wakeTurn(id!)?.status).not.toBe('running')
    expect(await reads(turn, id!)).toMatchObject({ ended: { kind: 'exit', code: 0 } })
    await finish(f, turn.payload, 'completed', { text: 'The outside web is blocked.' })
    await settle()
    expect(f.store.laneActivations(botId, 'chat', ['running', 'queued'])).toEqual([])
    expect(wakeTurn(id!)).toMatchObject({ status: 'cancelled', endReason: 'merged' })
    expect(said().slice(-1)).toEqual(['The outside web is blocked.'])
    const reply = chatOf(f, botId).find((message) => message.text.startsWith('The outside web is blocked.'))!
    expect(reply.cards).toEqual([expect.objectContaining({ watcherId: id, result: expect.objectContaining({ status: 'Done' }) })])
  })

  it('read before its wake is delivered: still answered once', async () => {
    const { turn, ids: [id], files: [file] } = await busy()
    vi.spyOn(f.bots, 'deliverDueReminders').mockResolvedValue()
    writeFileSync(`${file}.go`, '')
    await until(() => f.store.reminder(id!)?.fired !== null)
    await reads(turn, id!)
    expect(wakeTurn(id!)).toBeUndefined()
    await finish(f, turn.payload, 'completed', { text: 'Blocked.' })
    vi.restoreAllMocks()
    await f.bots.deliverDueReminders()
    await settle()
    expect(wakeTurn(id!)).toMatchObject({ status: 'cancelled', endReason: 'merged' })
    expect(f.store.laneActivations(botId, 'chat', ['running', 'queued'])).toEqual([])
  })

  it('not read by it: the wake waits for its reply, even one still on its way, then runs once', async () => {
    const { turn, ids: [id], end } = await busy()
    await end()
    expect(wakeTurn(id!)?.status).toBe('queued')
    // The run ended; its last words come a moment later.
    f.runs.markTerminal(turn.payload.runId, 'completed')
    f.bots.settle(turn.payload, { runOnly: true })
    await flush()
    expect(f.store.activation(turn.activation.id)?.status).toBe('running')
    expect(wakeTurn(id!)?.status).toBe('queued')
    f.bots.settle(turn.payload, { text: 'I started it.' })
    await flush()
    expect(f.store.activation(turn.activation.id)?.status).toBe('done')
    expect(said().at(-1)).toBe('I started it.')
    expect(wakeTurn(id!)?.status).toBe('running')
    const wake = await start(f, wakeTurn(id!)!.id)
    expect(wake.prepared.prompt).toContain('exited with code 0')
    await finish(f, wake.payload, 'completed', { text: 'It went through.' })
    await settle()
    expect(f.store.listActivations(botId).filter((row) => row.idempotencyKey === `wake:${id}`)).toHaveLength(1)
    expect(said().slice(-2)).toEqual(['I started it.', 'It went through.'])
  })

  it.each(['failed', 'stopped', 'restart'] as const)('read by a turn that then %s: the result is not lost, its wake runs after it', async (how) => {
    const { turn, ids: [id], end } = await busy()
    await end()
    await reads(turn, id!)
    if (how === 'failed') await finish(f, turn.payload, 'failed', { outcome: { error: 'overloaded' } })
    else if (how === 'stopped') {
      await f.bots.service.chatStop(botId, turn.activation.id, 'local')
      await finish(f, turn.payload, 'interrupted')
    } else await f.restart()
    // A turn a restart cut goes on itself where it can; the wake still never runs beside it.
    for (let i = 0; i < 3 && f.store.activation(turn.activation.id)?.status === 'running'; i += 1) {
      expect(wakeTurn(id!)?.status).toBe('queued')
      await finish(f, (await start(f, turn.activation.id, f.store.lastMainDispatch(turn.activation.id)!.n)).payload, 'failed', { outcome: { error: 'overloaded' } })
    }
    await settle()
    expect(f.store.activation(turn.activation.id)?.status).not.toBe('done')
    expect(wakeTurn(id!)?.status).toBe('running')
    expect((await start(f, wakeTurn(id!)!.id)).prepared.prompt).toContain('exited with code 0')
  })

  it('several commands: the one it read is answered, the ones it did not read wake it together, once', async () => {
    const { turn, ids, end } = await busy(3)
    for (const n of [0, 1, 2]) await end(n)
    await reads(turn, ids[0]!)
    await finish(f, turn.payload, 'completed', { text: 'The first one worked.' })
    const running = f.store.laneActivations(botId, 'chat', ['running'])
    expect(running.map((row) => row.idempotencyKey)).toEqual([`wake:${ids[1]}`])
    const wake = await start(f, running[0]!.id)
    expect(wake.prepared.prompt).toContain('Command 2')
    expect(wake.prepared.prompt).toContain('Command 3')
    expect(wake.prepared.prompt).not.toContain('Command 1')
    await finish(f, wake.payload, 'completed', { text: 'The other two worked too.' })
    await settle()
    expect(f.store.laneActivations(botId, 'chat', ['running', 'queued'])).toEqual([])
  })

  it('another message of the owner is being answered when it ends, and that turn reads it: one answer; one written later holds nothing back', async () => {
    const { turn, ids: [first, second], end } = await busy(2)
    await finish(f, turn.payload, 'completed', { text: 'I started it.' })
    f.clock.now += 1_000
    const asks = await chat('Is it done?', 'is-it-done')
    await end(0)
    await reads(asks, first!)
    await finish(f, asks.payload, 'completed', { text: 'Yes, it went through.' })
    expect(wakeTurn(first!)).toMatchObject({ status: 'cancelled', endReason: 'merged' })
    await end(1)
    expect(wakeTurn(second!)?.status).toBe('running')
  })

  it('the turn stops at a permission card: the wake runs at once, not once the owner answers', async () => {
    const { turn, ids: [id], end } = await busy()
    await end()
    expect(wakeTurn(id!)?.status).toBe('queued')
    turn.prepared.authority.escalate!({ permission: { tool: 'shell_full' }, reason: 'To clean up.' })
    await finish(f, turn.payload, 'completed', { text: 'May I clean up?' })
    expect(f.store.activation(turn.activation.id)?.status).toBe('waiting_grant')
    expect(wakeTurn(id!)?.status).toBe('running')
    expect(said().at(-1)).toBe('May I clean up?')
  })

  it('a call of the turn waits for the owner (`secret_request`): the wake runs at once; one after the answer waits for the reply', async () => {
    const { turn, ids: [first, second], end } = await busy(2)
    await end(0)
    expect(wakeTurn(first!)?.status).toBe('queued')
    let answer!: (outcome: unknown) => void
    const secret = secretTools({ secrets: () => ({ request: () => new Promise((resolve) => { answer = resolve }) }) } as never).find((tool) => tool.name === 'secret_request')!
    const asked = secret.handler({ label: 'Key', reason: 'To sign in' }, {
      caller: { threadId: turn.payload.threadId, runId: turn.payload.runId, provider: 'pi', accessLevel: 'lineage' },
      turn: { threadId: turn.payload.threadId, runId: turn.payload.runId, bot: turn.prepared.authority },
      toolCallId: 'secret', signal: new AbortController().signal, transport: 'mcp'
    } as unknown as ToolCallContext)
    await flush()
    expect(wakeTurn(first!)?.status).toBe('running')
    await finish(f, (await start(f, wakeTurn(first!)!.id)).payload, 'completed', { text: 'The first went through.' })
    answer({ kind: 'declined' })
    await asked
    await end(1)
    expect(wakeTurn(second!)?.status).toBe('queued')
    await finish(f, turn.payload, 'completed', { text: 'No key, then.' })
    expect(wakeTurn(second!)?.status).toBe('running')
  })

  it('its reply can\'t be written: the wake still runs', async () => {
    const { turn, ids: [id], end } = await busy()
    await end()
    f.runs.markTerminal(turn.payload.runId, 'completed')
    f.bots.settle(turn.payload, { runOnly: true })
    await flush()
    vi.spyOn(BotChatProjection.prototype, 'post').mockImplementationOnce(() => { throw new Error('disk full') })
    f.bots.settle(turn.payload, { text: 'I started it.' })
    await flush()
    expect(wakeTurn(id!)?.status).toBe('running')
  })

  it('a wake-up at a time, due while that turn runs, starts at once: no tool could have told the turn', async () => {
    const turn = await chat('Check in a minute', 'timed')
    const { wakeId } = await f.bots.tools.wakes!.add(botId, turn.activation.id, { brief: 'Check it.', dueAt: new Date(f.clock.now + 60_000).toISOString() })
    f.clock.now += 61_000
    await f.bots.deliverDueReminders()
    expect(f.store.activation(turn.activation.id)?.status).toBe('running')
    expect(wakeTurn(wakeId)?.status).toBe('running')
  })
})

describe('a watcher stopped wakes nothing and leaves no process', () => {
  beforeEach(allowCommands)

  it.each([
    ['by the bot (watch_stop)', () => (id: string) => f.bots.tools.watchers!.stop(botId, id)],
    ['by the owner (Stop in the chat)', () => (id: string) => void f.bots.stopWork(botId, id, 'local')],
    ['by the owner from this computer’s window (bots.work.stop)', () => (id: string) => void windowStop(botId, id)],
    ['by the owner from another device (`/stop` on a bot of another computer)', () => (id: string) => void remoteStop(botId, id)],
    ['with what else waits for whoever asked for it (`revokeDevice`)', () => () => f.bots.cancelRemindersOf((starter) => starter === 'local')],
    ['by pausing the bot', () => () => f.bots.pauseBot(botId)]
  ])('%s', async (_name, how) => {
    const { watcherId, pidFile } = await watch('sleep')
    const pid = await pidOf(pidFile)
    expect(f.bots.service.list().bots.find((bot) => bot.id === botId)?.watchers).toEqual([expect.objectContaining({ id: watcherId, title: 'Nightly build' })])
    how()(watcherId)
    await until(() => !alive(pid))
    await f.bots.maintain(new Date(f.clock.now + 10 * 60_000))
    expect(f.store.reminder(watcherId)).toMatchObject({ status: 'cancelled' })
    expect(wakeTurn(watcherId)).toBeUndefined()
    expect(f.bots.service.list().bots.find((bot) => bot.id === botId)?.watchers).toBeUndefined()
  })

  it('a Stop that names another bot stops nothing, from this computer’s window or another device', async () => {
    const { watcherId, pidFile } = await watch('sleep')
    const pid = await pidOf(pidFile)
    const other = (await createBot(f, { name: 'Other', reply: 'Hi.' })).botId
    sandboxOn(f.store, other)
    expect(await remoteStop(other, watcherId)).toEqual({ stopped: false })
    await expect(windowStop(other, watcherId)).rejects.toMatchObject({ code: 'work_not_found' })
    expect(alive(pid)).toBe(true)
    expect(f.store.reminder(watcherId)?.status).not.toBe('cancelled')
    await f.bots.stopWork(botId, watcherId, 'local')
    await until(() => !alive(pid))
  })
})

describe('who may start one', () => {
  // The owner's message is covered by the real-command cases above. Every other chat start may start one too, with
  // the same tools as the owner's own turn (#1360).
  it.each(['wake:w1', 'create:c1', 'question:q1:default', 'answer:a1', 'botmsg:other:m1'])(
    '%s can start a background command', async (idempotencyKey) => {
      await allowCommands()
      const owner = await chat('Watch the build', 'owner')
      await finish(f, owner.payload, 'completed', { text: 'OK.' })
      const ownerTools = [...owner.prepared.policy.tools!.allow!].sort()
      if (idempotencyKey.startsWith('wake:')) f.store.insertReminder({ starter: 'local', id: 'w1', botId, dueAt: f.store.now(), text: 'Follow up.', work: null, replyTo: null, createdAt: f.store.now(), wake: true, chain: 1 })
      // The id names the activation's scratch folder: no `:` in it, which Windows refuses in a folder name.
      const id = `test-${idempotencyKey.replaceAll(':', '-')}`
      f.store.insertActivation({ ...owner.activation, id, idempotencyKey, status: 'queued' }, {})
      await f.bots.pump(botId)
      const turn = await start(f, id)
      const spawn = vi.spyOn(BotWatchers.prototype, 'start').mockImplementation(() => {})
      try {
        expect(f.bots.tools.watchers!.start(botId, id, { sandbox: OPEN_SANDBOX, command: 'make test', brief: 'Report results.' })).toMatchObject({ watcherId: expect.any(String) })
        expect(spawn).toHaveBeenCalledOnce()
        expect([...turn.prepared.policy.tools!.allow!].sort()).toEqual(ownerTools)
      } finally {
        spawn.mockRestore()
      }
    }
  )

  /** The owner allows Full commands (on top of Run commands), as on the bot's ask. */
  async function allowFullCommands() {
    const activation = await f.bots.activate({ botId, input: 'Run', clientRequestId: 'grant-full' })
    const turn = await start(f, activation.id)
    turn.prepared.authority.escalate!({ permission: { tool: 'shell_full' }, reason: 'To clean up.' })
    await finish(f, turn.payload, 'completed', { text: 'Asked.' })
    for (const ask of f.store.openAsks(botId)) await f.bots.service.answer(botId, ask.id, 'allow')
    await flush()
    expect(f.store.activeGrant(botId)!.manifest.tools).toContain('shell_full')
  }
  // A destructive command that is harmless here: it overwrites a file outside the bot's folders, in the test's own folder.
  const destructive = (pidFile: string) => `${command('sleep', pidFile)} > "${join(dir, 'out.txt')}"`

  it('a destructive command from the chat runs only under the bot\'s Full commands, read from its grant', async () => {
    await allowCommands()
    const turn = await chat('Watch the build', 'm1')
    expect(() => f.bots.tools.watchers!.start(botId, turn.activation.id, { sandbox: OPEN_SANDBOX, command: destructive(join(dir, 'never.pid')), brief: 'x' })).toThrow("owner's OK")
    // Allowed while the chat turn runs: the same turn may start it now, as the grant gives it now.
    await allowFullCommands()
    const pidFile = join(dir, `full-${Math.random().toString(16).slice(2)}.pid`)
    expect(f.bots.tools.watchers!.start(botId, turn.activation.id, { sandbox: OPEN_SANDBOX, command: destructive(pidFile), brief: 'x' })).toMatchObject({ watcherId: expect.any(String) })
    await finish(f, turn.payload, 'completed', { text: 'Watching.' })
    const pid = await pidOf(pidFile)
    // Full commands switched off: the destructive command it started on them stops; an ordinary one runs on.
    const ordinary = await watch('sleep')
    const ordinaryPid = await pidOf(ordinary.pidFile)
    const row = f.bots.service.get(botId).permissions.find((item) => item.title === 'run full commands')!
    f.bots.service.setPermission(botId, row.id, false)
    await until(() => !alive(pid))
    expect(alive(ordinaryPid)).toBe(true)
    expect(f.bots.tools.watchers!.list(botId).map((view) => view.id)).toEqual([ordinary.watcherId])
    f.bots.tools.watchers!.stop(botId, ordinary.watcherId)
    await until(() => !alive(ordinaryPid))
  })

  // The bot holds Full commands, but its main thread is narrowed: a chat turn holds Full commands only when the narrow keeps them.
  it.each([
    ['narrowed to Run commands', ['read', 'shell'], false],
    ['narrowed to Full commands', ['read', 'shell', 'shell_full'], true]
  ])('a chat turn %s starts a destructive command only when its turn holds Full commands', async (_name, tools, starts) => {
    await allowCommands()
    await allowFullCommands()
    const definitions = f.host.definitions
    const current = definitions.revision(botId, f.store.registry(botId)!.revision!)!
    f.store.setPublished(botId, definitions.publishRevision({ ...current, main: { ...current.main, narrow: { tools } } }).revision!)
    const turn = await chat('Clean up', 'm1')
    const spawn = vi.spyOn(BotWatchers.prototype, 'start').mockImplementation(() => {})
    try {
      const call = () => f.bots.tools.watchers!.start(botId, turn.activation.id, { sandbox: OPEN_SANDBOX, command: destructive(join(dir, 'never.pid')), brief: 'x' })
      if (starts) expect(call()).toMatchObject({ watcherId: expect.any(String) })
      else expect(call).toThrow("owner's OK")
      expect(spawn).toHaveBeenCalledTimes(starts ? 1 : 0)
    } finally {
      spawn.mockRestore()
    }
  })

  it('work starts one detached (#1360): the run ends with its report, the chat runs while the command does, and the chat wakes when it ends', async () => {
    await allowCommands()
    const turn = await chat('Research and watch', 'm1')
    const { workId } = await f.bots.tools.work.start(botId, turn.activation.id, { title: 'Research', brief: 'Look it up.', key: 'k1' })
    await finish(f, turn.payload, 'completed', { text: 'On it.' })
    const work = await start(f, workId)
    // A command that runs until the test lets it end.
    const pidFile = join(dir, `work-${Date.now()}.pid`)
    const { watcherId } = f.bots.tools.watchers!.start(botId, workId, { sandbox: OPEN_SANDBOX, command: command('gate', pidFile), brief: 'Tell them how the build went.', title: 'Nightly build' })
    await finish(f, work.payload, 'completed', { text: 'I started the build.' })
    const pid = await pidOf(pidFile)
    // The run never waits for it: it ended with its report, while the command still runs.
    expect(f.store.activation(workId)).toMatchObject({ status: 'done' })
    expect(alive(pid)).toBe(true)
    // Nor does the command hold the chat: the owner's next message is answered while it runs.
    const next = await chat('Anything else?', 'm2')
    expect(next.activation.idempotencyKey).toBe('chat:m2')
    await finish(f, next.payload, 'completed', { text: 'Not yet.' })
    expect(f.store.activation(next.activation.id)).toMatchObject({ status: 'done' })
    expect(alive(pid)).toBe(true)
    expect(f.store.reminder(watcherId)?.fired).toBeNull()
    // It ends: its end wakes the chat, never the run.
    writeFileSync(`${pidFile}.go`, '')
    await until(() => f.store.reminder(watcherId)?.fired !== null)
    await f.bots.deliverDueReminders()
    const wake = wakeTurn(watcherId)!
    const followUp = await start(f, wake.id)
    expect(followUp.prepared.prompt).toContain('exited with code 0')
    expect(wake.lane).toBe('chat')
    await finish(f, followUp.payload, 'completed', { text: 'The build finished.' })
    const messages = chatOf(f, botId)
    const reply = messages.find((message) => message.text.startsWith('The build finished.'))!
    expect(reply.replyTo?.id).toBe(messages.find((message) => message.activationId === turn.activation.id && message.author === 'owner')!.id)
    expect(reply.cards).toEqual([expect.objectContaining({ watcherId, result: expect.objectContaining({ status: 'Done' }) })])
    expect(f.store.activation(workId)).toMatchObject({ status: 'done' })
    expect(f.store.dispatches(workId).filter((dispatch) => dispatch.kind === 'start' || dispatch.kind === 'continue')).toHaveLength(1)
  })

  // A bot holding "run commands" whose main thread is narrowed: its run holds only what the narrow keeps, so a narrow
  // without commands starts no background command either, though the bot-wide grant holds it.
  it.each([
    ['narrowed to reading', ['read'], false],
    ['narrowed to reading and commands', ['read', 'shell'], true]
  ])('a run %s: may start one only when its turn holds commands', async (_name, tools, starts) => {
    await allowCommands()
    const definitions = f.host.definitions
    const current = definitions.revision(botId, f.store.registry(botId)!.revision!)!
    f.store.setPublished(botId, definitions.publishRevision({ ...current, main: { ...current.main, narrow: { tools } } }).revision!)
    const turn = await chat('Research and watch', 'm1')
    const { workId } = await f.bots.tools.work.start(botId, turn.activation.id, { title: 'Research', brief: 'Look it up.', key: 'k1' })
    await finish(f, turn.payload, 'completed', { text: 'On it.' })
    const work = await start(f, workId)
    expect(work.prepared.authority.appTools.has('watch_start')).toBe(true)
    const spawn = vi.spyOn(BotWatchers.prototype, 'start').mockImplementation(() => {})
    try {
      const call = () => f.bots.tools.watchers!.start(botId, workId, { sandbox: OPEN_SANDBOX, command: 'make test', brief: 'Report results.' })
      if (starts) expect(call()).toMatchObject({ watcherId: expect.any(String) })
      else expect(call).toThrow("This turn doesn't run commands")
      expect(spawn).toHaveBeenCalledTimes(starts ? 1 : 0)
      expect(f.store.waitingReminders(botId)).toHaveLength(starts ? 1 : 0)
    } finally {
      spawn.mockRestore()
    }
  })
})

/**
 * What the bot's sandbox for Mousse's runner says, as the turn read it (`BotCommandSandbox.runner('watcher')`): open
 * runs the command in a shell like the owner's own (every row above), held runs it in the sandbox with only its files
 * folder and its own scratch writable, and unavailable runs nothing (below, the runner keeps it for the owner's card).
 */
describe("a background command runs as the bot's sandbox says", () => {
  /** The spec the engine starts, without starting it. */
  async function started(sandbox: BotSandboxPolicy) {
    await allowCommands()
    const turn = await chat('Watch the build', `m-${sandbox.kind}`)
    const specs: WatcherSpec[] = []
    vi.spyOn(BotWatchers.prototype, 'start').mockImplementation((spec) => { specs.push(spec) })
    return { call: () => f.bots.tools.watchers!.start(botId, turn.activation.id, { sandbox, command: 'make test', brief: 'Report results.' }), specs }
  }
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

  it('open: a shell, as the owner\'s own commands run (on Windows, inside the runner\'s Job object)', async () => {
    const { call, specs } = await started(OPEN_SANDBOX)
    call()
    expect(specs).toHaveLength(1)
    const helper = findBotRunnerHelper()
    if (process.platform === 'win32' && helper) expect(specs[0]!.program).toEqual({ file: helper, args: [expect.stringMatching(/cmd\.exe"? \/d \/s \/c "make test"$/)] })
    else expect(specs[0]!.program).toBeUndefined()
  })

  it.each([['blocked', true], ['open', false]] as const)('held, network %s: in the sandbox, with only its files folder and its own scratch writable', async (network, unshared) => {
    f.close()
    f = botFixture({ platform: 'linux' })
    await f.bots.reconcileOnStartup()
    botId = (await createBot(f, { name: 'Pip', reply: 'Hello.', commands: false })).botId
    sandboxOn(f.store, botId)
    const { call, specs } = await started({ kind: 'held', revision: 1, network: { kind: network } })
    const { watcherId } = call()
    const program = specs[0]!.program!
    expect(program.file).toMatch(/bwrap$/)
    const binds = program.args.flatMap((arg, index) => (arg === '--bind' ? [program.args[index + 1]!] : []))
    expect(binds).toEqual([specs[0]!.cwd, expect.stringContaining(`watch-${watcherId}`)])
    expect(program.args.includes('--unshare-net')).toBe(unshared)
    expect(program.args.slice(-3)).toEqual(['/bin/sh', '-c', 'make test'])
    // What the bot and its owner see is still the command.
    expect(specs[0]!.command).toBe('make test')
  })
})

describe('what a match may be', () => {
  it.each([
    ['build (passed|failed)', undefined],
    ['^PASS\\b', undefined],
    ['(a+)+$', undefined],
    ['(\\d{2,})*', undefined],
    ['(x)\\1', /not a regular expression supported by RE2/],
    ['x(?=y)', /not a regular expression supported by RE2/],
    ['([', /not a regular expression/],
    ['a'.repeat(201), /200 characters/]
  ])('%s', (pattern, problem) => {
    const found = watcherMatchProblem(pattern)
    if (problem) expect(found).toMatch(problem)
    else expect(found).toBeUndefined()
  })
})

/**
 * Mousse's command runner (docs/plans/bot-command-runner.md) keeps a background command the sandbox can't start, for the
 * owner's card, and checks the setting at the moment it starts one. Real engine, real `bots.db`, real processes, and the
 * window's own `bots.sandbox.launch` handler for the card's buttons.
 *
 * The inputs (test-the-claim §4):
 * - the sandbox when the command is asked for: can't start (kept), started under an older setting (fenced);
 * - the owner's answer: Allow once, Keep allowing, under the card's revision or an older one, twice;
 * - what happens before the answer: the setting changes, the bot is paused;
 * - while it runs: the owner makes the sandbox stricter (revoked).
 */
describe("a background command the sandbox can't start waits on the owner's card", () => {
  const UNAVAILABLE = { kind: 'unavailable', revision: 1, reason: 'unsupported_os', provider: 'Mousse', os: 'Windows', repair: 'none' } as const
  beforeEach(allowCommands)

  /** The bot asks for a background command while the sandbox can't start: kept, with its card. */
  async function kept(mode = 'exit') {
    const pidFile = join(dir, `kept-${Math.random().toString(16).slice(2)}.pid`)
    const turn = await chat('Watch the build', `m-${pidFile}`)
    let refusal = ''
    try {
      f.bots.tools.watchers!.start(botId, turn.activation.id, { sandbox: UNAVAILABLE, command: command(mode, pidFile), brief: 'Tell them how the build went.', title: 'Nightly build' })
    } catch (error) {
      refusal = (error as Error).message
    }
    await finish(f, turn.payload, 'completed', { text: 'It is waiting on your card.' })
    const card = chatOf(f, botId).flatMap((message) => message.cards ?? []).find((entry) => entry.type === 'sandbox' && entry.launch) as BotSandboxCard
    return { refusal, card, launch: card.launch!, pidFile }
  }

  /** The card's Allow once or Keep allowing, from this computer's window. */
  async function answer(launchId: string, choice: 'allow_once' | 'keep_allowing', expectedRevision = 1): Promise<unknown> {
    const domains = new DomainHandlerRegistry()
    registerPersonalBotMethods(domains, () => f.bots.service)
    const gui = { connection: { id: 'c', binding: { profileId: 'p1', epoch: 1 }, capabilities: new Set<string>(), clientType: 'gui' } } as unknown as HandlerContext
    return domains.dispatch(gui, 'bots.sandbox.launch', { botId, launchId, answer: choice, expectedRevision })
  }

  it('it never starts: the bot is told it is kept, the card names it, About lists it, and its wake waits', async () => {
    const { refusal, card, launch, pidFile } = await kept()
    expect(refusal).toBe(botRunnerHeldRefusal(UNAVAILABLE, 'this computer'))
    expect(card).toMatchObject({ type: 'sandbox', reason: 'unsupported_os', launch: { id: expect.stringMatching(/^rem_/), revision: 1, command: expect.stringContaining('watch.js') } })
    expect((await f.bots.service.sandboxGet(botId)).launches).toEqual([launch.id])
    expect(f.store.reminder(launch.id)).toMatchObject({ status: 'waiting', event: { kind: 'watcher', held: true } })
    expect(existsSync(pidFile)).toBe(false)
    expect(f.bots.tools.watchers!.list(botId)).toEqual([])
  })

  it('Allow once starts that exact command once, outside the sandbox; its end wakes the bot saying so; a second answer starts nothing', async () => {
    const { launch, pidFile } = await kept()
    const view = await answer(launch.id, 'allow_once') as BotSandboxView
    expect(view.launches).toBeUndefined()
    // Only this once: the setting is untouched.
    expect(view.setting.sandbox).toBe('on')
    await pidOf(pidFile)
    const prompt = await woken(launch.id)
    expect(prompt).toContain('exited with code 3')
    expect(prompt).toContain('Your owner chose "Allow once" to let this command run outside your command sandbox, this one time.')
    await expect(answer(launch.id, 'allow_once')).rejects.toMatchObject({ code: 'launch_gone' })
  })

  // Windows has no sandbox to start it held in.
  it.skipIf(process.platform === 'win32')("a network the runner can't give is kept allowing as Direct only: the command starts held, with this computer's network", async () => {
    const network = { kind: 'unavailable', revision: 1, reason: 'network_mode', provider: 'Mousse', network: 'public', repair: 'none' } as const
    const turn = await chat('Watch the build', 'm-network')
    expect(() => f.bots.tools.watchers!.start(botId, turn.activation.id, { sandbox: network, command: 'make test', brief: 'Report.' })).toThrow()
    await finish(f, turn.payload, 'completed', { text: 'Waiting on your card.' })
    const card = chatOf(f, botId).flatMap((message) => message.cards ?? []).find((entry) => entry.type === 'sandbox' && entry.launch) as BotSandboxCard
    const specs: WatcherSpec[] = []
    vi.spyOn(BotWatchers.prototype, 'start').mockImplementation((spec) => { specs.push(spec) })
    const view = await answer(card.launch!.id, 'keep_allowing') as BotSandboxView
    vi.restoreAllMocks()
    expect(view.setting.allowances).toEqual([expect.objectContaining({ access: 'direct', reason: 'network_mode', network: 'public' })])
    expect(specs).toHaveLength(1)
    // Held, not open: only the network is wider.
    expect(specs[0]).toMatchObject({ held: true })
  })

  it("Keep allowing that the owner overrides before it starts (another change) starts nothing; the newer choice stands", async () => {
    const { launch, pidFile } = await kept()
    // The answer saves the allowance; the owner's change lands while that answer is still finishing.
    const answered = f.bots.service.sandboxLaunch(botId, launch.id, 'keep_allowing', 1).then(() => 'started', (error: unknown) => error)
    await f.bots.service.sandboxSet(botId, { network: { kind: 'blocked' } })
    expect(await answered).toMatchObject({ code: 'stale' })
    expect(f.store.sandboxSetting(botId)).toMatchObject({ sandbox: 'on', network: { kind: 'blocked' }, revision: 3 })
    expect(f.bots.tools.watchers!.list(botId)).toEqual([])
    expect(existsSync(pidFile)).toBe(false)
  })

  it('a stricter setting stops a running command, and its wake says why so the bot checks before running it again', async () => {
    const { watcherId, pidFile } = await watch('sleep')
    const pid = await pidOf(pidFile)
    await f.bots.service.sandboxSet(botId, { network: { kind: 'blocked' } })
    await until(() => !alive(pid))
    const prompt = await woken(watcherId)
    expect(prompt).toContain('was stopped by a sandbox change')
    expect(prompt).toContain('Your command sandbox setting got stricter while it ran, so Mousse stopped it.')
  })
})

/**
 * A retry of `watch_start` under the same key (the call's clientRequestId) never starts the command twice. The inputs:
 * the first call started it, or Mousse kept it for the owner's card; the retry names the same command or another one.
 */
describe('watch_start retried under the same key', () => {
  beforeEach(allowCommands)

  it("starts nothing: it answers with the first call's command, which runs once", async () => {
    const pidFile = join(dir, `retry-${Math.random().toString(16).slice(2)}.pid`)
    const turn = await chat('Watch the build', `m-${pidFile}`)
    const input = { sandbox: OPEN_SANDBOX, command: command('exit', pidFile), brief: 'Report.', requestKey: 'mcp:retry-1' }
    const first = f.bots.tools.watchers!.start(botId, turn.activation.id, input)
    const second = f.bots.tools.watchers!.start(botId, turn.activation.id, input)
    expect(second).toEqual({ ...first, replayed: true })
    expect(f.bots.tools.watchers!.list(botId).map((row) => row.id)).toEqual([first.watcherId])
    expect(() => f.bots.tools.watchers!.start(botId, turn.activation.id, { ...input, command: 'echo other' })).toThrow(WATCH_REQUEST_OTHER_COMMAND)
    // A fresh request for the identical pending command is refused too.
    expect(() => f.bots.tools.watchers!.start(botId, turn.activation.id, { ...input, requestKey: 'mcp:retry-2' })).toThrow('already pending')
    await finish(f, turn.payload, 'completed', { text: 'Watching.' })
    await until(() => f.bots.tools.watchers!.list(botId).length === 0)
  })

  it("one kept for the owner's card is not kept twice", async () => {
    const unavailable = { kind: 'unavailable', revision: 1, reason: 'unsupported_os', provider: 'Mousse', os: 'Windows', repair: 'none' } as const
    const turn = await chat('Watch the build', 'm-retry-held')
    const input = { sandbox: unavailable, command: 'make test', brief: 'Report.', requestKey: 'mcp:retry-held' }
    expect(() => f.bots.tools.watchers!.start(botId, turn.activation.id, input)).toThrow()
    expect(() => f.bots.tools.watchers!.start(botId, turn.activation.id, input)).toThrow(WATCH_REQUEST_HELD)
    await finish(f, turn.payload, 'completed', { text: 'Waiting on your card.' })
    expect((await f.bots.service.sandboxGet(botId)).launches).toHaveLength(1)
    // Once the card no longer keeps it, a retry says what became of it by its id, never that it still waits.
    await f.bots.service.sandboxSet(botId, { network: { kind: 'blocked' } })
    expect(f.bots.tools.watchers!.start(botId, turn.activation.id, input)).toMatchObject({ replayed: true })
  })

  it("one whose card couldn't be posted isn't kept: a retry is refused as the first call was, never answered as replayed", async () => {
    const unavailable = { kind: 'unavailable', revision: 1, reason: 'unsupported_os', provider: 'Mousse', os: 'Windows', repair: 'none' } as const
    const turn = await chat('Watch the build', 'm-no-card')
    const input = { sandbox: unavailable, command: 'make test', brief: 'Report.', requestKey: 'mcp:no-card' }
    const post = vi.spyOn(BotChatProjection.prototype, 'post').mockImplementationOnce(() => { throw new Error('disk full') })
    expect(() => f.bots.tools.watchers!.start(botId, turn.activation.id, input)).toThrow(botSandboxRefusal(unavailable, 'this computer'))
    post.mockRestore()
    let retry: unknown
    try { retry = f.bots.tools.watchers!.start(botId, turn.activation.id, input) } catch (error) { retry = error }
    expect(retry).toMatchObject({ code: 'sandbox_unavailable', message: botRunnerHeldRefusal(unavailable, 'this computer') })
    await finish(f, turn.payload, 'completed', { text: 'Waiting on your card.' })
  })
})
