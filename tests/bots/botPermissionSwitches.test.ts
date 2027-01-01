/**
 * A bot's own permission switches (About → Can use): the only gate on what a bot may do. A permission switched off
 * gives the bot none of it: on the next call of a turn already running and on every later turn, in the chat, in work,
 * in a consult, a scheduled run, a reminder's work and a turn resumed after a restart. An ask for it makes no card and
 * the bot is told it is switched off; switching it on gives it back with no new ask. "Run commands" switched off also
 * stops a turn that started with it, and the work goes on in a new turn without it; so does taking commands away any
 * other way (Remove, Allow everything off).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BotBrowserHost } from '../../src/mms/bots/activation/dispatcher'
import { BotEngine } from '../../src/mms/bots/activation/BotEngine'
import { botManifestDigest } from '../../src/mms/bots/grants/compile'
import { botInstructions } from '../../src/mms/bots/instructions'
import type { NormalisedCall } from '../../src/shared/bots/personal/authority'
import { BOT_FULL_TRUST_PERMISSION } from '../../src/shared/bots/personal/manifest'
import { botFixture, chatOf, createBot, finish, flush, payloadOf, start, type BotFixture } from './botFixture'

const SWITCHED_OFF = /switched.*off/
const command = (text: string): NormalisedCall => ({ kind: 'builtin', tool: 'shell', nativeName: 'bash', args: { command: text } })
const app = (tool: string): NormalisedCall => ({ kind: 'app', tool, args: {} })

describe('a bot\'s permission switches', () => {
  let f: BotFixture
  let botId: string
  const cards = () => chatOf(f, botId).filter((message) => message.ask)
  const line = (text: string | undefined, what: string) => text!.slice(text!.indexOf('What your owner allows now')).split('\n').find((row) => row.startsWith(`- ${what}`))
  const permissionId = (title: string) => f.bots.service.get(botId).permissions.find((item) => item.title === title)!.id
  const switchAllOff = () => { for (const item of f.bots.service.get(botId).permissions) f.bots.service.setPermission(botId, item.id, false) }

  beforeEach(async () => {
    f = botFixture()
    f.host.instructions = (bot) => botInstructions(bot)
    const browser: BotBrowserHost = {
      turn: () => ({ binding: { mode: 'structured' } as never, runtime: { resolveTarget: () => ({ backend: 'managed-chromium' }), dispatch: async () => ({}) } }),
      activationEnded: () => {}
    }
    f.host.browser = browser
    await f.bots.reconcileOnStartup()
    botId = (await createBot(f, { name: 'Pip', description: 'Look things up for me.', reply: 'Hello.', commands: false })).botId
  })
  afterEach(() => f.close())

  async function chat(text: string, id: string) {
    await f.bots.service.chatSend({ botId, text, clientRequestId: id })
    const activation = f.store.laneActivations(botId, 'chat', ['running'])[0]!
    return { activation, ...(await start(f, activation.id)) }
  }

  /** A run of the bot's work lane, started by hand. */
  async function run(id: string) {
    const activation = await f.bots.activate({ botId, input: 'Check it.', clientRequestId: id })
    return { id: activation.id, ...(await start(f, activation.id)) }
  }

  /** The owner allows commands and the browser from work's cards. */
  async function allowAll() {
    const work = await run('grant')
    for (const permission of [{ tool: 'shell' }, { tool: 'browser' }])
      work.prepared.authority.escalate!({ permission, reason: 'The owner asked.' })
    await finish(f, work.payload, 'completed', { text: 'Asked.' })
    for (const ask of f.store.openAsks(botId)) await f.bots.service.answer(botId, ask.id, 'allow')
    expect(f.bots.service.get(botId).permissions.filter((item) => !item.builtIn).map((item) => item.title).sort()).toEqual(['run commands', 'use the browser'])
  }

  it('a bot browser switch refuses an already running call and ask without stopping unrelated work', async () => {
    await allowAll()
    const id = permissionId('use the browser')
    const work = await run('browser-switch')
    expect(work.prepared.authority.check(app('browser_open')).ok).toBe(true)
    const before = cards().length
    f.bots.service.setPermission(botId, id, false)
    expect(work.prepared.authority.time.signal.aborted).toBe(false)
    expect(work.prepared.authority.check(app('browser_open')).ok).toBe(false)
    expect(work.prepared.authority.escalate!({ permission: { tool: 'browser' }, reason: 'Open it' })).toMatch(SWITCHED_OFF)
    expect(cards()).toHaveLength(before)
    expect(work.prepared.authority.check(command('ls')).ok).toBe(true)
    f.bots.service.setPermission(botId, id, true)
    expect(work.prepared.authority.check(app('browser_open')).ok).toBe(false)
    f.bots.service.setPermission(botId, id, false)
    f.bots.service.revokePermission(botId, id)
    expect(work.prepared.authority.check(app('browser_open')).ok).toBe(false)
    await finish(f, work.payload, 'completed', { text: 'Skipped the browser.' })
  })

  it('a disabled permission survives reopening the service and refuses an old Allow card', async () => {
    await allowAll()
    const id = permissionId('run commands')
    f.bots.service.setPermission(botId, id, false)
    f.bots.close()
    f.bots = new BotEngine(f.host)
    await f.bots.reconcileOnStartup()
    expect(f.bots.service.get(botId).permissions.find((item) => item.id === id)?.enabled).toBe(false)
    const work = await run('after-switch-restart')
    expect(work.prepared.policy.tools!.allow).not.toContain('bash')
    expect(work.prepared.authority.check(command('ls')).ok).toBe(false)
    expect(work.prepared.authority.escalate!({ permission: { tool: 'shell' }, reason: 'Run' })).toMatch(SWITCHED_OFF)
    await finish(f, work.payload, 'completed', { text: 'No command.' })
  })

  it('an old ask and Allow this time cannot restore a disabled permission', async () => {
    const work = await run('old-card')
    work.prepared.authority.escalate!({ permission: { tool: 'shell' }, reason: 'Run it.' })
    await finish(f, work.payload, 'completed', { text: 'Asked.' })
    const ask = f.store.openAsks(botId)[0]!
    // A card left by an older build, whose grant was widened without settling that card.
    const definition = f.bots.definitionOf(botId)
    const manifest = { ...definition.permissions, tools: [...definition.permissions.tools, 'shell' as const] }
    const revision = f.host.definitions.publishRevision({ ...definition, permissions: manifest })
    f.store.setPublished(botId, revision.revision!)
    f.store.approve(botId, botManifestDigest(manifest), manifest)
    const id = permissionId('run commands')
    f.bots.service.setPermission(botId, id, false)
    await expect(f.bots.service.answer(botId, ask.id, 'allow')).rejects.toMatchObject({ code: 'permission_off' })
    f.store.run("UPDATE bot_activations SET status = 'waiting_grant' WHERE id = ?", work.id)
    await expect(f.bots.respond({ escalationId: ask.id, answer: 'allow_once' })).rejects.toMatchObject({ code: 'permission_off' })
    f.store.run("UPDATE bot_activations SET status = 'done' WHERE id = ?", work.id)
    const later = await f.bots.activate({ botId, input: 'Run', clientRequestId: 'old-overlay' })
    f.store.putOverlay(later.id, 'old-overlay', { tool: 'shell' })
    const turn = await start(f, later.id)
    expect(turn.prepared.policy.tools!.allow).not.toContain('bash')
    expect(turn.prepared.authority.check(command('ls')).ok).toBe(false)
    await finish(f, turn.payload, 'completed', { text: 'Skipped.' })
  })

  it.each(['web_search', 'web_fetch'] as const)('the %s row restores both the native and app tool with no ask', async (tool) => {
    const initial = await run('web-grant')
    initial.prepared.authority.escalate!({ permission: { tool }, reason: 'Use the web.' })
    await finish(f, initial.payload, 'completed', { text: 'Asked.' })
    // Older grants can hold the same web tool in both lists. Keep both when restoring it.
    const definition = f.bots.definitionOf(botId)
    const manifest = { ...definition.permissions, tools: [...definition.permissions.tools, tool] }
    const revision = f.host.definitions.publishRevision({ ...definition, permissions: manifest })
    f.store.setPublished(botId, revision.revision!)
    f.store.approve(botId, botManifestDigest(manifest), manifest)
    const item = f.bots.service.get(botId).permissions.find((item) => item.id.includes(tool))!
    f.bots.service.setPermission(botId, item.id, false)
    const off = await run('web-off')
    expect(off.prepared.authority.check(app(tool)).ok).toBe(false)
    expect(off.prepared.authority.check({ kind: 'builtin', tool, nativeName: tool, args: {} }).ok).toBe(false)
    await finish(f, off.payload, 'completed', { text: 'Skipped.' })
    const before = cards().length
    f.bots.service.setPermission(botId, item.id, true)
    const on = await run('web-on')
    expect(on.prepared.authority.check(app(tool)).ok).toBe(true)
    expect(on.prepared.authority.check({ kind: 'builtin', tool, nativeName: tool, args: {} }).ok).toBe(true)
    expect(cards()).toHaveLength(before)
    await finish(f, on.payload, 'completed', { text: 'Read it.' })
  })

  it('a consult is held to the switches too', async () => {
    await allowAll()
    const definitions = f.host.definitions
    const current = definitions.revision(botId, f.store.registry(botId)!.revision!)!
    const published = definitions.publishRevision({ ...current, context: [{ key: 'docs', title: 'Docs expert', agent: { instructions: 'You know the docs.' }, model: { mode: 'auto' } }] })
    f.store.setPublished(botId, published.revision!)
    switchAllOff()
    const turn = await chat('What does the doc say?', 'm1')
    const asked = turn.prepared.authority.consult!({ context: 'docs', question: 'What does it say?' })
    await flush()
    const consultN = f.store.dispatches(turn.activation.id).find((dispatch) => dispatch.kind === 'consult')!.n
    const consult = f.bots.prepare(payloadOf(f, turn.activation.id, consultN))
    if ('refused' in consult) throw new Error(consult.refused)
    expect(consult.authority.check(command('ls'))).toMatchObject({ ok: false })
    expect(consult.authority.escalate!({ permission: { tool: 'shell' }, reason: 'To run it.' })).toMatch(SWITCHED_OFF)
    expect(consult.instructions).not.toContain('"run commands" (tool shell)')
    void asked.catch(() => undefined)
  })

  /** What a turn that holds everything was prepared with, while the owner has everything switched off. */
  function heldToNothing(prepared: Awaited<ReturnType<typeof start>>['prepared']) {
    expect(prepared.policy.tools!.allow).not.toContain('bash')
    expect(prepared.policy.tools!.allow!.filter((name) => name.startsWith('browser_'))).toEqual([])
    expect(prepared.browser).toBeUndefined()
    expect(prepared.authority.check(command('ls')).ok).toBe(false)
  }

  it('a scheduled run and a reminder\'s work start held to the switches, with no card', async () => {
    await allowAll()
    const before = cards().length
    switchAllOff()
    const scheduled = f.bots.runScheduledOccurrence({ botId, scheduleId: 'sched-1', prompt: 'Tidy the notes.', occurrenceAt: new Date(f.clock.now).toISOString() })
    if (scheduled.kind !== 'started') throw new Error(`not started: ${scheduled.kind}`)
    await flush()
    const run = await start(f, scheduled.activationId)
    heldToNothing(run.prepared)
    expect(run.prepared.authority.escalate!({ permission: { tool: 'shell' }, reason: 'To tidy.' })).toMatch(SWITCHED_OFF)
    await finish(f, run.payload, 'completed', { text: 'Tidied what I could.' })

    const turn = await chat('Remind me in a minute and check the weather then', 'm1')
    f.bots.tools.reminders.add(botId, turn.activation.id, { dueAt: new Date(f.clock.now + 60_000).toISOString(), text: 'Checking.', work: { title: 'Weather', brief: 'Check the weather.' } })
    await finish(f, turn.payload, 'completed', { text: 'I will.' })
    f.clock.now += 2 * 60_000
    await f.bots.deliverDueReminders()
    const reminderWork = f.store.laneActivations(botId, 'run', ['running']).find((row) => row.idempotencyKey.startsWith('reminder:'))!
    const reminded = await start(f, reminderWork.id)
    heldToNothing(reminded.prepared)
    await finish(f, reminded.payload, 'completed', { text: 'Checked.' })
    expect(cards()).toHaveLength(before)
  })

  it('commands switched off: a turn that started with them stops at once, and the work goes on in a new turn without it', async () => {
    await allowAll()
    const work = await run('w1')
    const chatTurn = await chat('Hello', 'm1')
    const stopped = () => work.prepared.authority.time.signal.aborted
    // A command is running when the switch goes off: the stop cuts it off, its effect unknown.
    f.runs.tools.start({ invocationId: 'inv-bash', runId: work.payload.runId, attemptId: f.runs.getRun(work.payload.runId)!.activeAttemptId!, tool: 'bash', argsDigest: 'd', now: 'n', idempotent: false })
    // Commands off: the work started with them, so it stops now; the chat turn never holds commands and goes on.
    f.bots.service.setPermission(botId, permissionId('run commands'), false)
    expect(stopped()).toBe(true)
    expect(chatTurn.prepared.authority.time.signal.aborted).toBe(false)
    expect(chatOf(f, botId).at(-1)).toMatchObject({ systemLine: true, text: 'I stopped: "run commands" was switched off for now.' })
    // The runtime ends the turn as it does at a wall; the work goes on in its next turn, without commands. The command
    // the switch cut off holds nothing up: the next turn is told it was interrupted.
    await finish(f, work.payload, 'interrupted', { outcome: { interruptedBy: 'bot_wall' } })
    expect(f.store.activation(work.id)!.status).toBe('running')
    const next = await start(f, work.id, 2)
    expect(next.prepared.prompt).toMatch(/^\[Mousse\] Your owner took a permission away while you worked\. .*Continue where you left off, without it\. Interrupted tool calls .*bash/s)
    expect(next.prepared.policy.tools!.allow).not.toContain('bash')
    await finish(f, next.payload, 'completed', { text: 'Done without them.' })
    expect(f.store.activation(work.id)!.status).toBe('done')
    await finish(f, chatTurn.payload, 'completed', { text: 'Hi.' })
  })

  /** The owner gives "full commands" by name, as a card's Allow does. */
  async function allowFull() {
    const work = await run('grant-full')
    work.prepared.authority.escalate!({ permission: { tool: 'shell_full' }, reason: 'The owner asked.' })
    await finish(f, work.payload, 'completed', { text: 'Asked.' })
    for (const ask of f.store.openAsks(botId)) await f.bots.service.answer(botId, ask.id, 'allow')
  }
  const everything = (on: boolean) => f.bots.service.setPermission(botId, BOT_FULL_TRUST_PERMISSION, on)

  // A runtime may keep a command running after its turn (Codex does): cutting the turn is not enough, and neither is it
  // for what an earlier turn left running.
  const ways: Array<[name: string, commandsAfter: boolean, before: () => unknown, take: () => unknown]> = [
    ['switching off run commands', false, () => undefined, () => f.bots.service.setPermission(botId, permissionId('run commands'), false)],
    ['switching off full commands', true, () => everything(true), () => f.bots.service.setPermission(botId, permissionId('run full commands'), false)],
    ['removing run commands', false, () => undefined, () => f.bots.service.revokePermission(botId, permissionId('run commands'))],
    ['removing full commands', true, () => allowFull(), () => f.bots.service.revokePermission(botId, permissionId('run full commands'))],
    ['turning off Allow everything', true, () => everything(true), () => everything(false)],
    ['tightening the sandbox', true, () => f.bots.setSandbox(botId, { sandbox: 'off' }), () => f.bots.setSandbox(botId, { sandbox: 'on' })],
    ['pausing', true, () => undefined, () => f.bots.pauseBot(botId)]
  ]
  it.each(ways)('%s ends what the cut turn and earlier ones still run, before the work goes on; other turns and other bots are left alone', async (name, commandsAfter, before, take) => {
    await allowAll()
    await before()
    const other = (await createBot(f, { name: 'Pop', description: 'Look.', reply: 'Hello.', commands: true })).botId
    const others = await f.bots.activate({ botId: other, input: 'Check it.', clientRequestId: 'other' })
    const theirs = await start(f, others.id)
    const earlier = await run('earlier')
    await finish(f, earlier.payload, 'completed', { text: 'Left a server running.' })
    const work = await run('w1')
    const chatTurn = await chat('Hello', 'm1')
    const ended: string[] = []
    let release = (): void => undefined
    const gate = new Promise<void>((done) => { release = done })
    f.host.endCommands = (threadId) => { ended.push(threadId); return gate }
    await take()
    expect(work.prepared.authority.time.signal.aborted).toBe(true)
    expect(theirs.prepared.authority.time.signal.aborted).toBe(false)
    expect(chatTurn.prepared.authority.time.signal.aborted).toBe(name === 'pausing')
    const threadOf = (id: string) => f.store.activation(id)!.threadId!
    expect(ended).toEqual(expect.arrayContaining([threadOf(work.id), threadOf(earlier.id)]))
    expect(ended).not.toContain(threadOf(others.id))
    expect(ended).not.toContain(f.store.registry(botId)!.homeThreadId)
    // The work's next turn waits for them, and holds what the bot still has.
    await finish(f, work.payload, 'interrupted', { outcome: { interruptedBy: 'bot_wall' } })
    const resumed = name === 'pausing' ? f.bots.resumeBot(botId) : undefined
    await flush()
    expect(f.store.dispatch(work.id, 2)).toBeUndefined()
    release()
    await resumed
    await vi.waitFor(() => expect(f.store.dispatch(work.id, 2)).toBeDefined())
    const next = await start(f, work.id, 2)
    expect(next.prepared.policy.tools!.allow.includes('bash')).toBe(commandsAfter)
    await finish(f, next.payload, 'completed', { text: 'Done.' })
    expect(f.store.activation(work.id)!.status).toBe('done')
  })

  it('commands still held another way, or another permission removed: no turn is cut and nothing is ended', async () => {
    await allowAll()
    await allowFull()
    everything(true)
    const work = await run('w1')
    const ended: string[] = []
    f.host.endCommands = async (threadId) => { ended.push(threadId) }
    everything(false)
    f.bots.service.revokePermission(botId, permissionId('use the browser'))
    expect(work.prepared.authority.time.signal.aborted).toBe(false)
    expect(work.prepared.authority.check(command('ls'))).toMatchObject({ ok: true })
    expect(ended).toEqual([])
  })

  /** The bot's published definition gains a context thread, so its turns can consult it. */
  function withDocsContext() {
    const definitions = f.host.definitions
    const current = definitions.revision(botId, f.store.registry(botId)!.revision!)!
    const published = definitions.publishRevision({ ...current, context: [{ key: 'docs', title: 'Docs expert', agent: { instructions: 'You know the docs.' }, model: { mode: 'auto' } }] })
    f.store.setPublished(botId, published.revision!)
  }
})
