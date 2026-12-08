/**
 * A bot's terminal on another computer (`pty.bot.*`): the computer it runs on decides everything. It opens one only for
 * a device whose terminal switch is on there, only in the bot's files folder there (which it makes), whatever the caller
 * sends, and the terminal is no thread's: a thread's calls and lists never reach it, nor its calls a thread's terminal.
 * Over a real session, as another computer calls it (`routedOwner`), and from a window through the router (`linked`).
 */
import { existsSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { dispatchMethod } from '../../../../src/mms/protocol/handlers'
import { PROJECT_SHELL_AGENT_ID } from '../../../../src/shared/types'
import { botTerminalOwner } from '../../../../src/shared/bots/personal/terminal'
import { cleanup, resources } from '../hub/fixture'
import { fakeShells, type Spawned } from './terminalFixture'
import { routedOwner } from './routedFixture'
import { cleanups, cleanupAll, linked } from './routerFixture'

const agentId = `${PROJECT_SHELL_AGENT_ID}:bot-pip`
const eventually = (check: () => void) => vi.waitFor(check, { timeout: 15_000 })

describe('on the computer the terminal runs on', () => {
  afterEach(async () => {
    vi.restoreAllMocks()
    await cleanup()
  })

  it('opens it in the bot’s files folder there, which it makes, and refuses anything else the caller names', async () => {
    const o = await routedOwner()
    const spawned = fakeShells(o.f.mms.ptyManager, resources)
    o.policy.set(o.f.callerNode, { terminal: true })
    const folder = o.f.mms.botFilesFolder('pip')
    // A folder, a command, shell arguments, variables or a thread: none is the caller's to choose.
    for (const extra of [{ cwd: '/' }, { command: 'curl evil' }, { shellArgs: ['-c', 'x'] }, { env: { A: '1' } }, { threadId: 'th_1' }])
      await expect(o.call('pty.bot.create', { botId: 'pip', agentId, ...extra }), JSON.stringify(extra)).rejects.toMatchObject({ code: 'bad_request' })
    // A bot's id is a name, never a path.
    for (const botId of ['../evil', '..', 'a/b', 'a\\b', 'C:', '', 'Pip', 7])
      await expect(o.call('pty.bot.create', { botId, agentId }), String(botId)).rejects.toMatchObject({ code: 'bad_request' })
    await expect(o.call('pty.bot.create', { botId: 'pip', agentId: 'agent-7' })).rejects.toMatchObject({ code: 'bad_request' })
    expect(spawned).toHaveLength(0)
    expect(existsSync(folder)).toBe(false)

    const created = await o.ok('pty.bot.create', { botId: 'pip', agentId })
    expect(spawned).toHaveLength(1)
    expect(realpathSync(spawned[0]!.options.cwd)).toBe(realpathSync(folder))
    expect(resolve(created.folder)).toBe(resolve(folder))
    await o.ok('pty.bot.kill', { botId: 'pip', ptyId: created.ptyId })
  }, 180_000)

  it('is no thread’s: a thread’s calls and lists never reach it, and a bot’s calls reach only that bot’s', async () => {
    const o = await routedOwner()
    fakeShells(o.f.mms.ptyManager, resources)
    o.policy.set(o.f.callerNode, { terminal: true })
    const thread = o.thread('A thread')
    const bots = (await o.ok('pty.bot.create', { botId: 'pip', agentId })).ptyId as string
    const threads = (await o.ok('pty.create', { threadId: thread.id, agentId: `${PROJECT_SHELL_AGENT_ID}:tab-1` })).ptyId as string
    const refusal = async (method: string, params: Record<string, unknown>) => {
      const reply = await o.call(method, params)
      return reply.ok ? 'ok' : reply.error.code
    }
    // A thread's list, or the owner's own window listing every terminal, never shows the bot's.
    expect(((await o.ok('pty.list', { threadId: thread.id })).ptys as Array<{ ptyId: string }>).map((entry) => entry.ptyId)).toEqual([threads])
    const window = await dispatchMethod(
      { mms: o.f.mms, globalSequence: () => 0, connection: { id: 'owner-window', clientType: 'gui', capabilities: new Set(), binding: { profileId: o.f.mms.getProfileId(), epoch: 1 } } },
      'pty.list',
      {}
    ) as { ptys: Array<{ ptyId: string }> }
    expect(window.ptys.map((entry) => entry.ptyId)).toEqual([threads])
    // Named through a thread, or through another bot, the bot's terminal is not found; nor is a thread's through a bot.
    expect(await refusal('pty.kill', { threadId: thread.id, ptyId: bots })).toBe('pty_not_found')
    expect(await refusal('pty.isAlive', { threadId: thread.id, ptyId: bots })).toBe('pty_not_found')
    expect(await refusal('pty.bot.kill', { botId: 'other', ptyId: bots })).toBe('pty_not_found')
    expect(await refusal('pty.bot.kill', { botId: 'pip', ptyId: threads })).toBe('pty_not_found')
    expect(await refusal('pty.bot.write', { botId: 'pip', ptyId: threads, seq: 1, data: 'x' })).toBe('pty_not_found')
    expect((await o.ok('pty.bot.isAlive', { botId: 'pip', ptyId: bots })).alive).toBe(true)
    await o.ok('pty.bot.kill', { botId: 'pip', ptyId: bots })
    await o.ok('pty.kill', { threadId: thread.id, ptyId: threads })
  }, 180_000)

  it('is the computer’s that opened it: one a person here opened for a bot of the same id is not found from there', async () => {
    const o = await routedOwner()
    fakeShells(o.f.mms.ptyManager, resources)
    o.policy.set(o.f.callerNode, { terminal: true })
    const here = o.f.mms.ptyManager.create(agentId, o.f.mms.botFilesFolder('pip'), undefined, { threadId: botTerminalOwner('pip') })
    for (const [method, params] of [
      ['pty.bot.isAlive', {}],
      ['pty.bot.outputSince', { afterSequence: 0 }],
      ['pty.bot.write', { seq: 1, data: 'x' }],
      ['pty.bot.kill', {}]
    ] as const) {
      const reply = await o.call(method, { botId: 'pip', ptyId: here, ...params })
      expect(reply.ok ? 'ok' : reply.error.code, method).toBe('pty_not_found')
    }
    expect(o.f.mms.ptyManager.isAlive(here)).toBe(true)
    o.f.mms.ptyManager.kill(here)
  }, 180_000)
})

describe('from a window of another computer', () => {
  let t: Awaited<ReturnType<typeof linked>>
  let shells: Spawned[]
  beforeAll(async () => {
    t = await linked()
    shells = fakeShells(t.owner.ptyManager, cleanups)
  }, 120_000)
  afterAll(cleanupAll)

  const output = (ptyId: string) =>
    t.events.filter((event) => event.type === 'pty.data' && event.data.ptyId === ptyId).map((event) => event.data.data as string).join('')

  it('opens, reads, types into and closes a bot’s terminal there, behind that computer’s terminal switch', async () => {
    const open = () => t.dispatch('pty.bot.create', { botId: 'pip', node: t.node, agentId })
    expect(await t.refused(open())).toMatchObject({ code: 'computer_forbidden', details: { reason: 'terminal_off' } })
    expect(shells).toHaveLength(0)

    await t.owner.net.request('bridge.policy', { node: t.callerNode, terminal: true })
    const created = await open()
    const shell = shells[0]!
    expect(realpathSync(shell.options.cwd)).toBe(realpathSync(t.owner.botFilesFolder('pip')))
    expect(created.folder).toBe(t.owner.botFilesFolder('pip'))
    // Its output reaches the windows by the terminal's id; it names no thread.
    shell.pty.say('% ')
    await t.dispatch('pty.bot.resize', { botId: 'pip', node: t.node, ptyId: created.ptyId, cols: 100, rows: 30 })
    await eventually(() => expect(output(created.ptyId)).toBe('% '))
    const event = t.events.find((entry) => entry.type === 'pty.data' && entry.data.ptyId === created.ptyId)!
    expect(event.threadId).toBeUndefined()
    await t.dispatch('pty.bot.write', { botId: 'pip', node: t.node, ptyId: created.ptyId, data: 'ls\r' })
    expect(shell.pty.written.join('')).toBe('ls\r')
    // A window names no folder there, and never the number of its input.
    expect(await t.refused(t.dispatch('pty.bot.create', { botId: 'pip', node: t.node, agentId, cwd: '/' }))).toMatchObject({ code: 'invalid_params' })
    expect(await t.refused(t.dispatch('pty.bot.write', { botId: 'pip', node: t.node, ptyId: created.ptyId, data: 'x', seq: 9 }))).toMatchObject({ code: 'invalid_params' })
    // A shell that ends by itself is told to the windows.
    shell.pty.exit(0)
    await eventually(() => expect(t.events.some((entry) => entry.type === 'pty.exit' && entry.data.ptyId === created.ptyId)).toBe(true))
    // Closing its tab stops it there.
    const second = await open()
    expect((await t.dispatch('pty.bot.isAlive', { botId: 'pip', node: t.node, ptyId: second.ptyId })).alive).toBe(true)
    await t.dispatch('pty.bot.kill', { botId: 'pip', node: t.node, ptyId: second.ptyId })
    expect(t.owner.ptyManager.isAlive(second.ptyId)).toBe(false)
  }, 180_000)
})
