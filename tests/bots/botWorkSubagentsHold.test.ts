/**
 * A bot's subagents on the owner's other entries are never held less tightly than their work (docs/bots.md, "Subagents
 * of work"), and end, count and are checked with it: on a real `bots.db` and run database, through the engine.
 *
 * The inputs (test-the-claim §4):
 * - entries: the work's own; another on the same runtime; one whose runtime holds commands less tightly; one that
 *   searches the web whatever the bot holds;
 * - what the work's turn holds: commands, the web; an Allow given while the turn runs;
 * - endings: the report with a subagent mid-command, mid-file-change or idle; the owner's Stop; the end of its window; the bot
 *   deleted; Run commands switched off (a cut-off call under the subagent's own entry's names);
 * - counts: the bot's day;
 * - a follow-up (`subagent_send`) after the model's entry reached its usage limit, or the work moved model.
 */
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { botInstructions } from '../../src/mms/bots/instructions'
import { toolArgsDigest } from '../../src/mms/run/tools/argsDigest'
import { PI_NATIVE_TOOLS } from '../../src/mms/harness/pi/nativeTools'
import type { NormalisedCall } from '../../src/shared/bots/personal/authority'
import { BOT_TURN_WINDOW_MS } from '../../src/shared/bots/personal/definition'
import type { BotModelOption } from '../../src/shared/bots/personal/methods'
import type { BotCommandHold } from '../../src/shared/bots/personal/subagentHold'
import type { BotSandboxSupport } from '../../src/mms/bots/sandbox/BotSandboxResolver'
import { botFixture, createBot, finish, flush, PI, start, startSubagent, subagentRuns, type BotFixture } from './botFixture'
import { sandboxOn } from './sandboxSupport'

const command: NormalisedCall = { kind: 'builtin', tool: 'shell', nativeName: 'bash', args: { command: 'ls' } }
const write = (path: string): NormalisedCall => ({ kind: 'builtin', tool: 'write', nativeName: 'write', args: { path } })

describe('a subagent on another entry is never held less tightly than its work', () => {
  let f: BotFixture
  let botId: string
  /** The work's own entry runs Claude Code in its sandbox here (Linux); "Second Claude" too; "Cheap Router" is Pi. */
  const PIONLY = { instanceId: 'pi:cheap', model: 'cheap/model' }
  const SECOND = { instanceId: 'claude:second', model: 'second/model' }
  const choices: BotModelOption[] = [
    { instanceId: PI.instanceId, entry: 'OpenRouter', model: PI.model, label: 'Some Model', efforts: [] },
    { instanceId: PIONLY.instanceId, entry: 'Cheap Router', model: PIONLY.model, label: 'Cheap Model', efforts: ['low'] },
    { instanceId: SECOND.instanceId, entry: 'Second Claude', model: SECOND.model, label: 'Second Model', efforts: [] }
  ]
  const cheap = { pick: { ...PIONLY }, name: { name: 'Cheap Model', entry: 'Cheap Router' } }
  const second = { pick: { ...SECOND }, name: { name: 'Second Model', entry: 'Second Claude' } }
  const own = { pick: { ...PI }, name: { name: 'Some Model', entry: 'OpenRouter' } }
  /** How each entry sandboxes the bot's commands here: its runtime and how far a held command reaches. */
  const support = (runtime: BotSandboxSupport['runtime'], reach: Omit<BotCommandHold, 'network'>, hostedSearch?: BotSandboxSupport['hostedSearch']): BotSandboxSupport =>
    ({ runtime, key: runtime, networks: { gives: ['blocked', 'public', 'direct'], open: 'direct' }, probe: async () => undefined, reach: (network) => ({ ...reach, network: network.kind !== 'blocked' }), ...(hostedSearch ? { hostedSearch } : {}) })
  /** Claude Code's sandbox on Linux: the system's folders and the bot's; and an entry whose commands read everything. */
  const TIGHT = support('claude', { reads: 0, writes: 0, sharedTemp: true })
  const LOOSE = support('pi', { reads: 3, writes: 0 })
  let holds: Record<string, BotSandboxSupport>

  beforeEach(async () => {
    f = botFixture()
    holds = { [PI.instanceId]: TIGHT, [SECOND.instanceId]: TIGHT, [PIONLY.instanceId]: LOOSE }
    f.host.platform = 'linux'
    f.host.instructions = (bot) => botInstructions(bot)
    f.host.modelOptions = async () => choices
    f.host.harness.botSandbox = (instanceId) => holds[instanceId]
    // Each entry names its built-ins its own way, so a turn shows which runtime it was compiled for.
    const prefix: Record<string, string> = { [PIONLY.instanceId]: 'cheap_', [SECOND.instanceId]: 'second_' }
    f.host.harness.nativeToolNames = (instanceId, tools) => ({ ok: true, names: tools.flatMap((tool) => [...(PI_NATIVE_TOOLS[tool] ?? [tool])].map((name) => `${prefix[instanceId] ?? ''}${name}`)) })
    await f.bots.reconcileOnStartup()
    botId = (await createBot(f, { name: 'Pip', description: 'Look things up for me.', reply: 'Hello.', commands: false })).botId
    sandboxOn(f.store, botId)
  })
  afterEach(() => f.close())

  /** A piece of work on its first turn; `shell`: allowed for this work ("Allow this time"). */
  async function work(id: string, options: { shell?: boolean } = {}) {
    const activation = await f.bots.activate({ botId, input: 'Compare three vacuum cleaners.', clientRequestId: id })
    if (options.shell) f.store.putOverlay(activation.id, `once-shell-${id}`, { tool: 'shell' })
    return { id: activation.id, ...(await start(f, activation.id)) }
  }
  const subagentNs = (activationId: string) => subagentRuns(f, activationId)
  const attemptOf = (runId: string) => f.runs.getRun(runId)!.activeAttemptId!

  it('a subagent\'s own subagent is held against its parent\'s entry, not the work\'s: never less tightly than its parent', async () => {
    // The work runs on an entry that holds commands loosely; Second Claude holds them in its sandbox.
    holds[PI.instanceId] = LOOSE
    const job = await work('w1', { shell: true })
    await job.prepared.authority.subagents!.start({ title: 'Reviews', brief: 'Find reviews.', model: second })
    const reviews = await startSubagent(f, subagentNs(job.id)[0])
    expect(reviews.prepared.policy.tools!.allow).toContain('second_bash')
    // With no model named, its own runs on its entry, not the work's, with its commands.
    await reviews.prepared.authority.subagents!.start({ title: 'Deep', brief: 'List the folder.' })
    const deep = await startSubagent(f, subagentNs(job.id)[1])
    expect(deep.prepared.selection).toMatchObject(SECOND)
    expect(deep.prepared.policy.tools!.allow).toContain('second_bash')
    // Named on the work's own entry, which holds commands less tightly than Reviews' does: it runs without them.
    expect(reviews.prepared.authority.subagents!.holdOn!([PI.instanceId, SECOND.instanceId])).toEqual({ [PI.instanceId]: { lacks: ['run commands'] } })
    expect(await reviews.prepared.authority.subagents!.start({ title: 'Loose', brief: 'List the folder.', model: own })).toMatchObject({ lacks: ['run commands'] })
    const loose = await startSubagent(f, subagentNs(job.id)[2])
    expect(loose.prepared.selection).toMatchObject(PI)
    expect(loose.prepared.policy.tools!.allow).not.toContain('bash')
    expect(loose.prepared.authority.check(command)).toMatchObject({ ok: false })
  })

  it('Allow everything never gets past the hold: on an entry that holds commands less tightly, its subagent still runs without them', async () => {
    f.bots.setFullTrust(botId, true)
    const job = await work('w1')
    expect(job.prepared.authority.check(command)).toEqual({ ok: true })
    const started = await job.prepared.authority.subagents!.start({ title: 'Reviews', brief: 'Find reviews.', model: cheap })
    expect(started).toMatchObject({ lacks: ['run commands'] })
    const child = await startSubagent(f, subagentNs(job.id)[0])
    expect(child.prepared.authority.check(command)).toMatchObject({ ok: false })
  })

  it('it holds what the work\'s turn holds: an Allow given while the turn runs is not its', async () => {
    const job = await work('w1')
    // Allowed for this work while its first turn runs: the turn gets it at its next turn, and so does a subagent.
    f.store.putOverlay(job.id, 'later', { tool: 'shell' })
    await job.prepared.authority.subagents!.start({ title: 'Look', brief: 'List the folder.' })
    const child = await startSubagent(f, subagentNs(job.id)[0])
    expect(child.prepared.policy.tools!.allow).not.toContain('bash')
    expect(child.prepared.authority.check(command)).toMatchObject({ ok: false })
  })

  // Run commands switched off for the bot stops the work and its subagent on another entry; the call the subagent had in
  // flight is matched by that entry's names, and only what the switch took away is cleared.
  it.each([
    ['a command', 'second_bash', false],
    ['a file change (another power: it holds)', 'second_write', true]
  ] as const)('Run commands switched off: %s', async (_name, tool, holdsWork) => {
    // The owner allows commands from a card, so About has their switch.
    const asking = await work('permission')
    asking.prepared.authority.escalate!({ permission: { tool: 'shell' }, reason: 'Run commands.' })
    await finish(f, asking.payload, 'completed', { text: 'Asked.' })
    for (const ask of f.store.openAsks(botId)) await f.bots.service.answer(botId, ask.id, 'allow')
    const job = await work('w1')
    await job.prepared.authority.subagents!.start({ title: 'Builder', brief: 'Build it.', model: second })
    const builder = await startSubagent(f, subagentNs(job.id)[0])
    const own = join(builder.prepared.authority.workspace!.files!, 'notes.md')
    expect(builder.prepared.authority.check(write(own))).toEqual({ ok: true })
    f.runs.tools.start({ invocationId: 'inv-sub', runId: builder.payload.runId, attemptId: attemptOf(builder.payload.runId), tool, argsDigest: toolArgsDigest(tool === 'second_bash' ? { command: 'make' } : { path: own }), now: 'n', idempotent: false })
    f.bots.service.setPermission(botId, f.bots.service.get(botId).permissions.find((item) => item.title === 'run commands')!.id, false)
    expect(job.prepared.authority.time.signal.aborted).toBe(true)
    expect(builder.prepared.authority.time.signal.aborted).toBe(true)
    await finish(f, builder.payload, 'interrupted', { outcome: { interruptedBy: 'bot_wall' } })
    await finish(f, job.payload, 'interrupted', { outcome: { interruptedBy: 'bot_wall' } })
    if (holdsWork) expect(f.store.activation(job.id)).toMatchObject({ status: 'paused', endReason: 'unknown_calls' })
    else {
      expect(f.store.activation(job.id)!.status).toBe('running')
      const next = await start(f, job.id, f.store.lastMainDispatch(job.id)!.n)
      expect(next.prepared.prompt).toMatch(new RegExp(`Interrupted tool calls .*${tool} \\(subagent run`, 's'))
    }
  })

  it.each(['the owner\'s Stop', 'the end of its window', 'the bot deleted'] as const)('%s with a subagent running ends it with the work', async (how) => {
    f.host.quiesceTimeoutMs = 200
    const job = await work('w1')
    await job.prepared.authority.subagents!.start({ title: 'Slow', brief: 'Take your time.' })
    const slow = await startSubagent(f, subagentNs(job.id)[0])
    let removing: Promise<unknown> | undefined
    if (how === 'the owner\'s Stop') await f.bots.stop(job.id, 'local')
    else if (how === 'the end of its window') {
      f.timers.filter((timer) => timer.ms === BOT_TURN_WINDOW_MS).at(-1)!.fn()
      await flush()
    }
    else {
      removing = f.bots.remove(botId, 'local').catch((error: unknown) => error)
      await flush()
    }
    // It shares the work's stop: its turn ends at once, and the work's settle stops its run.
    expect(slow.prepared.authority.time.signal.aborted).toBe(true)
    await finish(f, job.payload, 'interrupted', { outcome: { interruptedBy: how === 'the end of its window' ? 'bot_wall' : 'user' } })
    expect(f.stopped).toContain(slow.payload.threadId)
    await finish(f, slow.payload, 'interrupted', { outcome: { interruptedBy: 'user' } })
    await removing
    expect(f.runs.delegations.listForRootActivation(job.id)[0]!.status).not.toBe('running')
    // The work itself ends, except at the end of its window: then it goes on in a fresh turn, without the subagent.
    if (how === 'the end of its window') expect(f.store.lastMainDispatch(job.id)!.prompt.text).toMatch(/ran as long as one turn may/)
    else expect(f.store.activation(job.id)!.status).not.toBe('running')
  })
})
