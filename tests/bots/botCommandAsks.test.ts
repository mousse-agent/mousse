/**
 * "Run commands" in auto mode over a real engine and `bots.db`: a new bot's work runs ordinary commands; a destructive
 * one is refused with one card per command and folder, whose Allow once lets that command run (and no other), whose
 * Allow gives Full commands. Bots made before keep what they had, once (`upgradeCommands`).
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { COMMANDS_UPGRADE_FILE } from '../../src/mms/bots/activation/BotEngine'
import { botManifestDigest } from '../../src/mms/bots/grants/compile'
import type { NormalisedCall } from '../../src/shared/bots/personal/authority'
import type { BotManifest } from '../../src/shared/bots/personal/definition'
import { botFixture, chatOf, createBot, finish, start, type BotFixture } from './botFixture'

let f: BotFixture
let botId: string

const command = (text: string, callId?: string): NormalisedCall => ({ kind: 'builtin', tool: 'shell', nativeName: 'bash', args: { command: text }, ...(callId ? { callId } : {}) })
const cards = () => chatOf(f, botId).filter((message) => message.ask)
const outside = (name: string) => `rm -rf ${process.platform === 'win32' ? `C:\\owner\\${name}` : `/owner/${name}`}`

beforeEach(async () => {
  f = botFixture()
  await f.bots.reconcileOnStartup()
  botId = (await createBot(f, { name: 'Pip', reply: 'Hello.' })).botId
})
afterEach(() => f.close())

/** A chat turn hands work off and ends; the work starts. */
async function workStarted(text: string, id: string) {
  await f.bots.service.chatSend({ botId, text, clientRequestId: id })
  const turn = f.store.laneActivations(botId, 'chat', ['running'])[0]!
  const chat = await start(f, turn.id)
  const { workId } = await f.bots.tools.work.start(botId, turn.id, { title: text, brief: text, key: id })
  await finish(f, chat.payload, 'completed', { text: 'On it.' })
  return { workId, ...(await start(f, workId)) }
}

/** Work hits a destructive command: the call is a wall, its turn ends there, and the work waits at the card. */
async function heldAt(text: string, id: string, commandText = outside('project')) {
  const work = await workStarted(text, id)
  expect(work.prepared.authority.check(command(commandText))).toMatchObject({ ok: false, wall: { kind: 'escalated' } })
  await finish(f, work.payload, 'interrupted', { text: "It hasn't run yet: it needs your OK.", outcome: { interruptedBy: 'bot_wall' } })
  expect(f.store.activation(work.workId)!.status).toBe('waiting_grant')
  return work
}

describe('a new bot runs commands in auto mode', () => {
  it('ordinary commands run; a destructive one holds the work at one card', async () => {
    const work = await workStarted('Clean up', 'm1')
    expect(work.prepared.authority.check(command('ls -la'))).toEqual({ ok: true })
    expect(work.prepared.authority.check(command(outside('project')))).toMatchObject({ ok: false, wall: { kind: 'escalated' } })
    await finish(f, work.payload, 'interrupted', { text: 'Waiting for the OK.', outcome: { interruptedBy: 'bot_wall' } })
    expect(f.store.activation(work.workId)!.status).toBe('waiting_grant')
    expect(cards()).toHaveLength(1)
    expect(cards()[0]!.ask).toMatchObject({ once: true, status: 'open', title: `run \`${outside('project')}\`` })
  })

  it('work that hit a destructive command is carried on by Allow once in the same thread, and the command runs once', async () => {
    const work = await heldAt('Clean up', 'm1')
    const digest = f.store.activeGrant(botId)!.digest
    await f.bots.service.answer(botId, f.store.openAsks(botId)[0]!.id, 'allow_once')
    // The grant is as it was: no Full commands.
    expect(f.store.activeGrant(botId)!.digest).toBe(digest)
    expect(f.store.activeGrant(botId)!.manifest.tools).not.toContain('shell_full')
    expect(cards()[0]!.ask).toMatchObject({ status: 'allowed', allowedOnce: true })
    // The answer carries the same work on, in its thread, told what was allowed.
    expect(f.store.activation(work.workId)!.status).toBe('running')
    const continued = await start(f, work.workId, 2)
    expect(continued.payload.threadId).toBe(work.payload.threadId)
    expect(continued.prepared.prompt).toContain(outside('project'))
    expect(continued.prepared.authority.check(command(outside('project'), 'tu_1'))).toEqual({ ok: true })
    // The same call checked again (Claude checks one call in its hook and again before it runs) still passes.
    expect(continued.prepared.authority.check(command(outside('project'), 'tu_1'))).toEqual({ ok: true })
    // Another call of the same command in the same work is a second run: it waits at a new card.
    expect(continued.prepared.authority.check(command(outside('project'), 'tu_2'))).toMatchObject({ ok: false, wall: { kind: 'escalated' } })
    await finish(f, continued.payload, 'interrupted', { text: 'Waiting for the OK.', outcome: { interruptedBy: 'bot_wall' } })
    expect(f.store.activation(work.workId)!.status).toBe('waiting_grant')
    expect(f.store.openAsks(botId)).toHaveLength(1)
  })

  it('Allow once lets the work finish, and run again later the command asks again', async () => {
    const work = await heldAt('Clean up', 'm1')
    await f.bots.service.answer(botId, f.store.openAsks(botId)[0]!.id, 'allow_once')
    const continued = await start(f, work.workId, 2)
    expect(continued.prepared.authority.check(command(outside('project'), 'tu_1'))).toEqual({ ok: true })
    await finish(f, continued.payload, 'completed', { text: 'Deleted it.' })
    expect(f.store.activation(work.workId)!.status).toBe('done')
    f.clock.now += 10_000
    const again = await workStarted('Clean up again', 'm2')
    expect(again.prepared.authority.check(command(outside('project'), 'tu_1'))).toMatchObject({ ok: false })
  })

  it('Allow once is used by the first call that takes it: another piece of work gets no second run', async () => {
    const first = await heldAt('Clean up', 'm1')
    await f.bots.service.answer(botId, f.store.openAsks(botId)[0]!.id, 'allow_once')
    const second = await workStarted('Clean up again', 'm2')
    expect(second.prepared.authority.check(command(outside('project')))).toEqual({ ok: true })
    const continued = await start(f, first.workId, 2)
    expect(continued.prepared.authority.check(command(outside('project')))).toMatchObject({ ok: false })
  })

  it('Allow once lets through the whole command it was asked for, not another that only starts the same way', async () => {
    const long = `${outside('project')} ${'a'.repeat(5000)}`
    const work = await heldAt('Clean up', 'm1', long)
    expect(f.store.openAsks(botId)[0]!.permission).toMatchObject({ command: { command: long.slice(0, 4000) } })
    await f.bots.service.answer(botId, f.store.openAsks(botId)[0]!.id, 'allow_once')
    const continued = await start(f, work.workId, 2)
    expect(continued.prepared.authority.check(command(long))).toEqual({ ok: true })
    expect(continued.prepared.authority.check(command(`${long.slice(0, 4000)} b`))).toMatchObject({ ok: false })
  })

  it('Allow gives Full commands and carries the work on: every command runs', async () => {
    const work = await heldAt('Clean up', 'm1')
    await f.bots.service.answer(botId, f.store.openAsks(botId)[0]!.id, 'allow')
    expect(f.store.activeGrant(botId)!.manifest.tools).toEqual(expect.arrayContaining(['shell', 'shell_full']))
    const continued = await start(f, work.workId, 2)
    expect(continued.prepared.authority.check(command(outside('anything')))).toEqual({ ok: true })
  })

  it('a scheduled or hand-started run never waits: it is refused, asks once, and goes on', async () => {
    const run = await f.bots.activate({ botId, input: 'Tidy up', clientRequestId: 'r1' })
    const turn = await start(f, run.id)
    expect(turn.prepared.authority.check(command(outside('project')))).toMatchObject({ ok: false, refused: { text: expect.stringMatching(/needs your owner's OK/), askId: expect.stringMatching(/^esc_/) } })
    await finish(f, turn.payload, 'completed', { text: 'Skipped it.' })
    expect(f.store.activation(run.id)!.status).toBe('done')
    expect(cards()).toHaveLength(1)
  })

  it('Allow once is refused on any other card', async () => {
    const work = await workStarted('Look it up', 'm1')
    work.prepared.authority.escalate!({ permission: { tool: 'browser' }, reason: 'To read it.' })
    await finish(f, work.payload, 'completed', { text: 'Asked.' })
    await expect(f.bots.service.answer(botId, f.store.openAsks(botId)[0]!.id, 'allow_once')).rejects.toMatchObject({ code: 'invalid_answer' })
  })
})
describe('bots made before keep what they had, once', () => {
  /** The owner publishes `permissions` and approves them, as the definition methods do. */
  function approve(id: string, permissions: (held: BotManifest) => BotManifest) {
    const entry = f.bots.get(id)
    const saved = f.bots.save({ ...entry.draft, permissions: permissions(entry.published!.permissions) }, entry.draftHash)
    f.bots.approve(id, botManifestDigest(f.bots.publish(id, saved.draftHash).permissions))
  }
  const tools = (id: string) => f.store.activeGrant(id)!.manifest.tools
  const file = () => join(f.store.directory, COMMANDS_UPGRADE_FILE)

  it('one that held commands gets Full commands, one without gets Run commands, and a bot made after is left alone', async () => {
    const without = botId
    approve(without, (held) => ({ ...held, tools: held.tools.filter((tool) => tool !== 'shell') }))
    const held = (await createBot(f, { name: 'Old', reply: 'Hi.', clientRequestId: 'old' })).botId
    rmSync(file(), { force: true })
    f.bots.upgradeCommands()
    expect(tools(held)).toEqual(expect.arrayContaining(['shell', 'shell_full']))
    expect(tools(without)).toContain('shell')
    expect(tools(without)).not.toContain('shell_full')
    expect(JSON.parse(readFileSync(file(), 'utf8'))).toEqual({ version: 2 })
    // Made after: its starter Run commands is never taken for an old bot's.
    const fresh = (await createBot(f, { name: 'New', reply: 'Hi.', clientRequestId: 'new' })).botId
    f.bots.upgradeCommands()
    expect(tools(fresh)).not.toContain('shell_full')
    expect(tools(without)).not.toContain('shell_full')
  })

  it('a pass cut short is redone from its plan: a bot it already gave Run commands does not get Full commands', async () => {
    approve(botId, (held) => ({ ...held, tools: held.tools.filter((tool) => tool !== 'shell') }))
    // The plan was written and this bot already moved, then the service stopped.
    writeFileSync(file(), JSON.stringify({ version: 1, plan: { [botId]: 'basic' } }))
    approve(botId, (held) => ({ ...held, tools: [...held.tools, 'shell'] }))
    f.bots.upgradeCommands()
    expect(tools(botId)).toContain('shell')
    expect(tools(botId)).not.toContain('shell_full')
    expect(existsSync(file())).toBe(true)
  })

  it('a thread narrowed to commands keeps every command: its narrow list gets Full commands too', async () => {
    const entry = f.bots.get(botId)
    const saved = f.bots.save({ ...entry.draft, main: { ...entry.draft.main, narrow: { tools: ['read', 'shell'] } } }, entry.draftHash)
    f.bots.approve(botId, botManifestDigest(f.bots.publish(botId, saved.draftHash).permissions))
    rmSync(file(), { force: true })
    f.bots.upgradeCommands()
    expect(tools(botId)).toContain('shell_full')
    expect(f.bots.get(botId).published!.main.narrow?.tools).toEqual(['read', 'shell', 'shell_full'])
  })

  it('a bot that could not be moved is tried again at the next open, and only then is the pass done', async () => {
    const without = botId
    approve(without, (held) => ({ ...held, tools: held.tools.filter((tool) => tool !== 'shell') }))
    rmSync(file(), { force: true })
    const allow = vi.spyOn(f.bots as unknown as { allowForBot: () => void }, 'allowForBot').mockImplementationOnce(() => { throw new Error('disk full') })
    f.bots.upgradeCommands()
    allow.mockRestore()
    expect(tools(without)).not.toContain('shell')
    expect(JSON.parse(readFileSync(file(), 'utf8'))).toMatchObject({ version: 1 })
    f.bots.upgradeCommands()
    expect(tools(without)).toContain('shell')
    expect(JSON.parse(readFileSync(file(), 'utf8'))).toEqual({ version: 2 })
  })

  it('a bot whose commands are switched off keeps them off', async () => {
    const row = f.bots.service.get(botId).permissions.find((item) => /run commands/i.test(item.title))!
    f.bots.service.setPermission(botId, row.id, false)
    rmSync(file(), { force: true })
    f.bots.upgradeCommands()
    expect(tools(botId)).not.toContain('shell')
  })
})
