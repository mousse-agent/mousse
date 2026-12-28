/**
 * "Run commands" in auto mode over a real engine and `bots.db`: a new bot's work runs ordinary commands; a destructive
 * one is refused with one card per command and folder, whose Allow once lets that command run (and no other), whose
 * Allow gives Full commands.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { NormalisedCall } from '../../src/shared/bots/personal/authority'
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
    // The work waits on the owner at its card: no live bubble stands for it, and Needs me counts the bot.
    const { presence } = f.bots.service.get(botId).summary
    expect(presence).toMatchObject({ state: 'needs_you', line: `Wants to run \`${outside('project')}\``, more: 0, needsYou: true })
    expect(presence?.lead).toBeUndefined()
  })

  it('work that hit a destructive command is carried on by Allow once in the same thread, and the command runs once', async () => {
    const work = await heldAt('Clean up', 'm1')
    const other = await workStarted('Check dates', 'm2')
    const states = () => f.bots.service.get(botId).summary.work
    expect(states()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: work.workId, status: 'paused', waitsFor: 'answer' }),
      expect.objectContaining({ id: other.workId, status: 'running' })
    ]))
    expect(f.bots.tools.work.list(botId).now.find(row => row.workId === work.workId)).toMatchObject({ status: 'paused', waitsFor: 'answer' })
    const digest = f.store.activeGrant(botId)!.digest
    await f.bots.service.answer(botId, f.store.openAsks(botId)[0]!.id, 'allow_once')
    // The grant is as it was: no Full commands.
    expect(f.store.activeGrant(botId)!.digest).toBe(digest)
    expect(f.store.activeGrant(botId)!.manifest.tools).not.toContain('shell_full')
    expect(cards()[0]!.ask).toMatchObject({ status: 'allowed', allowedOnce: true })
    // The answer carries the same work on, in its thread, told what was allowed.
    expect(f.store.activation(work.workId)!.status).toBe('running')
    expect(states()?.find(row => row.id === work.workId)).toMatchObject({ status: 'running' })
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

  it('Allow once is used by the first call that takes it: another piece of work gets no second run', async () => {
    const first = await heldAt('Clean up', 'm1')
    await f.bots.service.answer(botId, f.store.openAsks(botId)[0]!.id, 'allow_once')
    const second = await workStarted('Clean up again', 'm2')
    expect(second.prepared.authority.check(command(outside('project')))).toEqual({ ok: true })
    const continued = await start(f, first.workId, 2)
    expect(continued.prepared.authority.check(command(outside('project')))).toMatchObject({ ok: false })
  })

  it.each(['revoke', 'commands off', 'unrelated change'])('Allow once expires only when command access ends (%s)', async (change) => {
    await heldAt('Clean up', 'm1')
    const { digest } = f.store.activeGrant(botId)!
    await f.bots.service.answer(botId, f.store.openAsks(botId)[0]!.id, 'allow_once')
    if (change === 'revoke') {
      f.bots.revoke(botId)
      f.bots.approve(botId, digest)
    } else if (change === 'commands off') {
      const id = f.bots.service.get(botId).permissions.find(item => item.title === 'run commands')!.id
      f.bots.service.setPermission(botId, id, false)
      f.bots.service.setPermission(botId, id, true)
    } else {
      f.bots.narrowGrant(botId, manifest => ({ ...manifest, tools: manifest.tools.filter(tool => tool !== 'write') }))
      expect(f.store.activeGrant(botId)?.digest).not.toBe(digest)
    }
    const next = await workStarted('Clean up again', 'm2')
    const result = next.prepared.authority.check(command(outside('project')))
    if (change === 'unrelated change') expect(result).toEqual({ ok: true })
    else expect(result).toMatchObject({ ok: false, wall: { kind: 'escalated' } })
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

  it('revoking after a run ends retires its unanswered command card across re-approval', async () => {
    const run = await f.bots.activate({ botId, input: 'Tidy up', clientRequestId: 'run' })
    const turn = await start(f, run.id)
    expect(turn.prepared.authority.check(command(outside('project'))).ok).toBe(false)
    await finish(f, turn.payload, 'completed', { text: 'Skipped it.' })
    const id = f.store.openAsks(botId)[0]!.id
    const { digest } = f.store.activeGrant(botId)!
    f.bots.revoke(botId)
    expect(cards()[0]?.ask).toMatchObject({ askId: id, status: 'withdrawn' })
    f.bots.approve(botId, digest)
    await expect(f.bots.service.answer(botId, id, 'allow_once')).rejects.toMatchObject({ code: 'ask_answered' })
    expect(f.store.activeGrant(botId)?.digest).toBe(digest)
  })
})
