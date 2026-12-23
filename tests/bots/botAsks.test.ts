/**
 * Bot Phase 1 §5.4: asks. In a run a missing permission is refused as a tool error, one ask waits
 * for the owner per permission, and the run carries on; in the chat (the owner is there) it is a
 * wall whose answer continues the turn. Asks never expire. Allow widens the grant without approving
 * the rest again, Remove narrows it, Not now on a run's ask holds off a new one for 24 hours, and
 * several `escalate` calls in one chat turn show their cards together.
 */
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BOT_ASK_NOT_NOW_TEXT, BOT_ASK_REFUSED_TEXT, BOT_WORK_HAS_TEXT } from '../../src/mms/bots/activation/BotEngine'
import { askFingerprintOf } from '../../src/mms/bots/chat/projection'
import type { NormalisedCall } from '../../src/shared/bots/personal/authority'
import { botFixture, chatOf, createBot, finish, runDispatch, start, type BotFixture } from './botFixture'

let f: BotFixture
let botId: string
let invoices: string

/** A command: a gate refusal asks for "run commands", once. */
const command = (text: string): NormalisedCall => ({ kind: 'builtin', tool: 'shell', nativeName: 'bash', args: { command: text } })
/** A call of a thread tool: a gate refusal asks for "use your threads", which the chat uses itself. */
const app = (tool: string): NormalisedCall => ({ kind: 'app', tool, args: {} })
const shellFingerprint = askFingerprintOf({ tool: 'shell' })

beforeEach(async () => {
  f = botFixture()
  invoices = join(f.base, 'Invoices')
  mkdirSync(invoices)
  botId = (await createBot(f, { name: 'Penny', reply: 'Hello.', commands: false })).botId
})

afterEach(() => f.close())

/** A manual run, started. */
async function run(id: string) {
  const activation = await f.bots.activate({ botId, input: 'Sort the invoices', clientRequestId: id })
  return { activation, ...(await start(f, activation.id)) }
}

/** A chat message, its turn started. */
async function chat(text: string, id: string) {
  await f.bots.service.chatSend({ botId, text, clientRequestId: id })
  const activation = f.store.laneActivations(botId, 'chat', ['running'])[0]!
  return { activation, ...(await start(f, activation.id)) }
}

describe('asks in the chat', () => {
  it('both asks of one turn allowed: the turn carries on with the owner\'s request, on its own history, with the threads', async () => {
    const { activation, payload, prepared } = await chat('List my repos', 'm1')
    prepared.authority.escalate!({ permission: { tool: 'threads' }, reason: 'To find your repo threads.' })
    f.clock.now += 1
    prepared.authority.escalate!({ permission: { tool: 'shell' }, reason: 'To run git.' })
    await finish(f, payload, 'completed', { text: 'I need two things.' })
    const asks = chatOf(f, botId).filter((row) => row.activationId === activation.id && row.ask).map((row) => row.ask!)
    expect(asks.map((ask) => ask.title)).toEqual(['use your threads', 'run commands'])
    for (const ask of asks) await f.bots.service.answer(botId, ask.askId, 'allow')
    const next = await start(f, activation.id, 2)
    // The same activation goes on: the owner's request is in the thread's own history, not asked again.
    expect(next.prepared).toMatchObject({ history: 'thread', lane: 'chat' })
    expect(next.prepared.prompt).toContain('The owner allowed: use your threads.')
    expect(next.prepared.prompt).toContain('The owner allowed: run commands. Your work has it now: hand the job to your work (thread_create, kind "subagent").')
    expect(next.prepared.authority.check(app('thread_create'))).toEqual({ ok: true })
    await finish(f, next.payload, 'completed', { text: 'Here are your repos.' })
    expect(f.store.activation(activation.id)!.status).toBe('done')
    expect(chatOf(f, botId).at(-1)).toMatchObject({ kind: 'text', text: 'Here are your repos.' })
  })
})

describe('asks across lanes and timing (review)', () => {
  it('a chat card is answered only once its message is there; until then the bot is not "needs you"', async () => {
    const { activation, payload, prepared } = await chat('ask me for my threads', 'm-early')
    prepared.authority.escalate!({ permission: { tool: 'threads' }, reason: 'To sort them.' })
    const ask = f.store.openAsks(botId)[0]!
    expect(f.bots.service.get(botId).summary.state).toBe('working')
    await expect(f.bots.service.answer(botId, ask.id, 'allow')).rejects.toMatchObject({ code: 'ask_not_ready' })
    await finish(f, payload, 'completed', { text: 'May I use your threads?' })
    expect(f.store.activation(activation.id)!.status).toBe('waiting_grant')
    expect(f.bots.service.get(botId).summary).toMatchObject({ state: 'needs_you', stateText: 'Wants to use your threads' })
  })
})

describe('asks: limits and grant moves (review round 2)', () => {
  /** An ask an older build made (a skill, before skills were on by default), in this run or another. */
  const olderAsk = (n: number, activationId: string) => f.store.insertEscalation({
    id: `esc_old_${n}`, botId, activationId, dispatchN: 1, toolCallId: null, kind: 'escalate', permission: { skill: `skill-${n}` }, reason: 'r',
    createdAt: f.store.now(), expiresAt: null, mode: 'ask', fingerprint: askFingerprintOf({ skill: `skill-${n}` }), title: `use the skill-${n} skill`, note: '', messageId: null
  })

  it('Allow during another activation\'s start moves its unstarted dispatch to the wider grant', async () => {
    const turn = await chat('Count my invoices', 'm-wall')
    turn.prepared.authority.check(command('ls'))
    await finish(f, turn.payload, 'interrupted', { text: 'May I?', outcome: { interruptedBy: 'bot_wall' } })
    // A run whose first dispatch is written but not yet prepared.
    const queued = await f.bots.activate({ botId, input: 'Report', clientRequestId: 'r-pending' })
    expect(f.store.dispatch(queued.id, 1)!.startedAt).toBeNull()
    await f.bots.service.answer(botId, chatOf(f, botId).at(-1)!.ask!.askId, 'allow')
    const digest = f.store.activeGrant(botId)!.digest
    expect(f.store.dispatch(queued.id, 1)).toMatchObject({ policyDigest: digest })
    await runDispatch(f, queued.id, 1, { text: 'Report.' })
    expect(f.store.activation(queued.id)).toMatchObject({ status: 'done' })
  })
})

describe('"run commands": one permission, asked for once and remembered', () => {
  it('in the chat a command is a wall with one card; Allow puts it in the grant, and every later command runs in work with no new ask', async () => {
    const { activation, payload, prepared } = await chat('Count the lines in my notes', 'm1')
    expect(prepared.authority.check(command('wc -l *.md'))).toMatchObject({ ok: false, wall: { kind: 'escalated', permission: 'run commands' } })
    await finish(f, payload, 'interrupted', { text: 'I need to run a command for that.', outcome: { interruptedBy: 'bot_wall' } })
    const reply = chatOf(f, botId).at(-1)!
    expect(reply.ask).toMatchObject({ status: 'open', title: 'run commands' })
    expect(f.store.openAsks(botId)).toMatchObject([{ fingerprint: shellFingerprint }])
    await f.bots.service.answer(botId, reply.ask!.askId, 'allow')
    expect(f.store.activeGrant(botId)!.manifest.tools).toContain('shell')
    expect(f.host.definitions.get(botId)!.published!.permissions.tools).toContain('shell')
    const continued = await start(f, activation.id, 2)
    // The chat is the front desk: commands are its work's now, and no new card is made for them.
    expect(continued.prepared.authority.check(command('wc -l *.md'))).toEqual({ ok: false, refused: { text: BOT_WORK_HAS_TEXT, askId: '' } })
    await finish(f, continued.payload, 'completed', { text: 'On it.' })
    const later = await chat('And again', 'm2')
    expect(later.prepared.authority.check(command('ls'))).toEqual({ ok: false, refused: { text: BOT_WORK_HAS_TEXT, askId: '' } })
    await finish(f, later.payload, 'completed', { text: 'On it.' })
    // Work runs any command, wherever it says it runs: no per-command ask.
    const runLater = await run('r1')
    for (const text of ['wc -l *.md', 'rm -rf build', 'git status']) expect(runLater.prepared.authority.check(command(text)), text).toEqual({ ok: true })
    expect(runLater.prepared.authority.check({ kind: 'builtin', tool: 'shell', nativeName: 'shell', args: { command: 'ls', cwd: invoices } })).toEqual({ ok: true })
    await finish(f, runLater.payload, 'completed', { text: 'Report.' })
    expect(f.store.openAsks(botId)).toEqual([])
    expect(chatOf(f, botId).filter((row) => row.ask)).toHaveLength(1)
  })

  it('a run asks once, is refused, and carries on; Not now grants nothing', async () => {
    const { activation, payload, prepared } = await run('r1')
    expect(prepared.authority.check(command('ls'))).toMatchObject({ ok: false, refused: { text: BOT_ASK_REFUSED_TEXT } })
    expect(prepared.authority.check(command('pwd'))).toMatchObject({ ok: false, refused: { askId: f.store.openAsks(botId)[0]!.id } })
    expect(f.store.activation(activation.id)!.status).toBe('running')
    await finish(f, payload, 'completed', { text: 'Report: I could not run commands.' })
    expect(f.store.openAsks(botId)).toMatchObject([{ mode: 'ask', fingerprint: shellFingerprint, title: 'run commands' }])
    const { message } = await f.bots.service.answer(botId, f.store.openAsks(botId)[0]!.id, 'not_now')
    expect(message.ask).toMatchObject({ status: 'not_now' })
    expect(f.store.activeGrant(botId)!.manifest.tools).not.toContain('shell')
    const next = await run('r2')
    expect(next.prepared.authority.check(command('ls'))).toEqual({ ok: false, refused: { text: BOT_ASK_NOT_NOW_TEXT, askId: '' } })
    // Not now holds for every kind of permission, and escalate says the same, never "Asked the owner".
    expect(next.prepared.authority.escalate!({ permission: { tool: 'shell' }, reason: 'Again.' })).toBe(BOT_ASK_NOT_NOW_TEXT)
    await finish(f, next.payload, 'completed', { text: 'Skipped.' })
    expect(f.store.openAsks(botId)).toEqual([])
  })
})

it('an unknown saved special ask is a plain permission card and Allow grants nothing', async () => {
  const before = f.store.activeGrant(botId)!.digest
  await f.bots.service.chatSend({ botId, text: 'Ask', clientRequestId: 'future' })
  const activation = f.store.laneActivations(botId, 'chat', ['running'])[0]!
  const { payload, prepared } = await start(f, activation.id)
  prepared.authority.escalate!({ permission: { ask: 'export_memory' }, reason: 'Ask' })
  await finish(f, payload, 'completed', { text: 'Allow?' })
  const ask = f.store.openAsks(botId)[0]!
  f.store.run('UPDATE bot_escalations SET permission_json = ?, title = NULL WHERE id = ?', JSON.stringify({ ask: 'future_ask' }), ask.id)
  expect(f.bots.chat.card(f.store.escalation(ask.id)!)).toMatchObject({ kind: 'permission' })
  await f.bots.service.answer(botId, ask.id, 'allow')
  expect(f.store.activeGrant(botId)!.digest).toBe(before)
  expect(f.store.all("SELECT key FROM bot_memory_state WHERE key GLOB 'alone:*'")).toEqual([])
})
