/**
 * PR 6 §5 and §5a, unit 6c-2, with Bot Phase 1 §5.4: in the chat lane (the owner is there) walls
 * end the dispatch and ask the owner, and answers continue it behind the unknown-call gate; asks
 * never expire; consults run one at a time per context thread; the startup pass settles what a crash
 * left; trashing a bot's thread ends its activation; a deleted bot is archived, then purged.
 */
import { STARTING_SANDBOX } from './sandboxSupport'
import { BOT_AUTOMATION_APP_TOOLS, BOT_FILE_TOOLS, BOT_PROFILE_TOOL } from '../../src/shared/bots/personal/manifest'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BOT_ASK_DEFERRED_TEXT, BOT_ASK_DUPLICATE_TEXT, BOT_CHAT_WEB_TEXT, BOT_OFFLINE_WATCH_MS, BOT_WORK_HAS_TEXT, BotEngine, type BotEngineHost, botAskedText } from '../../src/mms/bots/activation/BotEngine'
import { isBotWallAbort } from '../../src/mms/bots/activation/dispatcher'
import { BotDefinitionStore } from '../../src/mms/bots/definitions/BotDefinitionStore'
import { botManifestDigest } from '../../src/mms/bots/grants/compile'
import { BOTS_MIGRATIONS, BotStore } from '../../src/mms/bots/store/BotStore'
import { PI_NATIVE_TOOLS } from '../../src/mms/harness/pi/nativeTools'
import { ProfileDatabase } from '../../src/mms/run/db/ProfileDatabase'
import { EffectOutbox } from '../../src/mms/run/EffectOutbox'
import { RunEngine } from '../../src/mms/run/RunEngine'
import { RunStore } from '../../src/mms/run/RunStore'
import { ToolInvocations } from '../../src/mms/run/ToolInvocations'
import { isIdempotentTool } from '../../src/mms/run/tools/idempotency'
import { isBotTurnPayload, type BotTurnPayload, type RunOutcome } from '../../src/mms/run/types'
import type { BotDefinition, BotManifest } from '../../src/shared/bots/personal/definition'
import { type BotEscalationSummary, type BotPermissionRequest } from '../../src/shared/bots/personal/escalation'
import type { BotAuthority } from '../../src/shared/bots/personal/authority'
import { askText } from '../../src/shared/bots/personal/askText'
import { BOT_ITEM_TOOLS } from '../../src/shared/bots/personal/items'
import { BOT_MEMORY_TOOLS } from '../../src/shared/bots/personal/memory'
import { BOT_TURN_WINDOW_MS } from '../../src/shared/bots/personal/definition'

let base: string
let profile: string
let root: string
let other: string
let clock: number
let store: BotStore
let runDb: ProfileDatabase
let runs: RunEngine
let outbox: EffectOutbox
let bots: BotEngine
let stopped: string[]
let trashed: string[]
let archived: string[]
let cleared: string[]
let threadStates: Map<string, 'active' | 'trashed' | 'missing'>
let timers: Array<{ fn: () => void; ms: number; cleared: boolean }>
let host: BotEngineHost
let escalations: BotEscalationSummary[]

const T0 = Date.parse('2026-10-27T09:00:00.000Z')
const tick = () => new Promise((resolve) => setImmediate(resolve))

const manifest = (patch: Partial<BotManifest> = {}): BotManifest => ({
  tools: ['read', 'edit'],
  appTools: [],
  mcp: [],
  skills: [],
  workspace: null,
  budget: { maxTurns: 3 },
  audience: 'owner',
  ...patch
})

const definition = (patch: Partial<BotDefinition> = {}): BotDefinition => ({
  format: 2,
  id: 'site-editor',
  name: 'Site editor',
  description: 'Keeps the site tidy.',
  look: { colour: 'teal', accessory: 'cap' },
  owner: { kind: 'person', id: 'self' },
  placement: { kind: 'this_computer' },
  role: 'You keep the site tidy.',
  main: { key: 'main', title: 'Main', agent: { instructions: 'Answer briefly.' }, model: { mode: 'auto', depth: 'normal' } },
  context: [{ key: 'docs', title: 'Docs expert', agent: { instructions: 'You know the docs.' }, model: { mode: 'auto', depth: 'normal' }, narrow: { tools: ['read'] } }],
  permissions: manifest(),
  triggers: { manual: true },
  ...patch
})

function makeEngine(): BotEngine {
  const engine = new BotEngine(host)
  engine.events.on('escalation', (summary: BotEscalationSummary) => escalations.push(summary))
  return engine
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-bot-walls-')))
  profile = join(base, 'profile')
  root = join(base, 'site')
  other = join(base, 'other')
  for (const dir of [profile, root, other]) mkdirSync(dir, { recursive: true })
  clock = T0
  store = new BotStore({ profileHome: profile, clock: () => clock })
  runDb = new ProfileDatabase({ profileHome: profile, clock: () => clock })
  const runStore = new RunStore(runDb)
  const now = () => new Date(clock).toISOString()
  outbox = new EffectOutbox(runStore, { now })
  runs = new RunEngine({ store: runStore, outbox, tools: new ToolInvocations(runStore), now, pid: 1 })
  stopped = []
  trashed = []
  archived = []
  cleared = []
  timers = []
  escalations = []
  threadStates = new Map()
  host = {
    profileHome: profile,
    store,
    definitions: new BotDefinitionStore(store.directory, (botId) => store.registry(botId)?.revision ?? null),
    threads: {
      ensureExecutionThread: (key) => ({ id: `thread:${key}` }),
      threadState: (threadId) => threadStates.get(threadId) ?? 'active'
    },
    trashThread: async (threadId) => {
      trashed.push(threadId)
      threadStates.set(threadId, 'trashed')
    },
    archiveThread: (threadId) => { archived.push(threadId) },
    clearContext: (threadId) => { cleared.push(threadId) },
    // The hidden model (WP3): every activation resolves to this Pi model.
    models: { resolve: async () => ({ selection: { instanceId: 'pi:openrouter', model: 'some/model' } }), markLimited: () => {} },
    runs: () => runs,
    harness: {
      checkPolicy: () => ({ ok: true }),
      nativeToolNames: (_instanceId, tools) => ({ ok: true, names: tools.flatMap((tool) => [...(PI_NATIVE_TOOLS[tool] ?? [])]) }),
      botSandbox: () => STARTING_SANDBOX
    },
    notifyEffects: () => {},
    stopThread: (threadId) => { stopped.push(threadId) },
    clock: () => clock,
    monotonic: () => clock,
    setTimer: (fn, ms) => {
      const timer = { fn, ms, cleared: false }
      timers.push(timer)
      return { clear: () => { timer.cleared = true } }
    }
  }
  bots = makeEngine()
  const saved = bots.save(definition())
  bots.publish('site-editor', saved.draftHash)
  bots.approve('site-editor', botManifestDigest(bots.get('site-editor').published!.permissions))
})

afterEach(() => {
  bots.close()
  store.close()
  runDb.close()
  rmSync(base, { recursive: true, force: true })
})

const payloadOf = (runId: string): BotTurnPayload => {
  const effect = outbox.listForRun(runId).filter((entry) => entry.kind === 'turn.start').at(-1)!
  if (!isBotTurnPayload(effect.payload)) throw new Error('not a bot payload')
  return effect.payload
}

const start = (runId: string) => {
  runs.markStarting(runId)
  runs.markRunning(runId)
  return runs.getRun(runId)!.activeAttemptId!
}

const end = (runId: string, status: 'completed' | 'failed' | 'interrupted' | 'uncertain', outcome?: RunOutcome) => runs.markTerminal(runId, status, outcome)

const HOME = 'thread:bot:site-editor'
const DAY = 24 * 60 * 60_000

/**
 * A working activation, prepared and started. Walls exist where the owner is there, so by default
 * it is a chat activation (on the home thread); `run` makes a run on its own thread.
 */
async function running(input = 'Fix the footer', id = 'c1', lane: 'chat' | 'run' = 'chat') {
  const activation = lane === 'chat'
    ? await bots.enqueueChat('site-editor', `chat:${id}`, input)
    : await bots.activate({ botId: 'site-editor', input, clientRequestId: id })
  const payload = payloadOf(store.dispatch(activation.id, 1)!.runId!)
  const prepared = bots.prepare(payload)
  if ('refused' in prepared) throw new Error(prepared.refused)
  start(payload.runId)
  return { activation, payload, prepared }
}

/** The dispatch uses up its 3 model requests: the 4th is over the limit, a budget wall. */
const exhaust = (prepared: { authority: BotAuthority }) => {
  for (let i = 0; i < 4; i += 1) prepared.authority.counters.charge('request')
}

/** The walled run ends as the executor ends it, and is settled. */
async function endAtWall(payload: BotTurnPayload) {
  end(payload.runId, 'interrupted', { interruptedBy: 'bot_wall' })
  bots.settle(payload, {})
  await tick()
}

/** A call of a thread tool: the chat uses "use your threads" itself, so the grant lacking it is a wall asking for it. */
const threadCall = { kind: 'app' as const, tool: 'thread_create', args: {} }

/** A gate refusal of a permission outside the grant: in the chat lane, a wall at once. */
const gateWall = (prepared: { authority: BotAuthority }) => prepared.authority.check(threadCall)

/** `escalate` in a chat turn: recorded now; the turn finishes and then waits with its card. */
async function askAndFinish(prepared: { authority: { escalate?: (request: { permission: unknown; reason: string }) => string } }, payload: BotTurnPayload, permission: BotPermissionRequest = { tool: 'web_fetch' }) {
  expect(prepared.authority.escalate!({ permission, reason: 'docs' })).toBe(botAskedText(askText(permission).title, BOT_ASK_DEFERRED_TEXT))
  end(payload.runId, 'completed')
  bots.settle(payload, { text: 'I need to read the changelog.' })
  await tick()
}

/** A wall the activation hit earlier, already answered. */
function pastWall(activationId: string, index: number, answered = true) {
  store.insertEscalation({ id: `esc_${index}`, botId: 'site-editor', activationId, dispatchN: 1, toolCallId: null, kind: 'gate', permission: { tool: 'write' }, reason: 'r', createdAt: 'x', expiresAt: null, mode: 'wall', fingerprint: `old-${index}`, title: null, note: null, messageId: null })
  if (answered) store.answerEscalation(`esc_${index}`, 'denied')
}

const titleOf = (activationId: string) => bots.listEscalations(activationId)[0].title!

describe('walls', () => {
  it('a gate refusal in the chat is a wall: the owner is asked, the dispatch ends, and nothing more runs', async () => {
    const { activation, prepared } = await running()
    // The chat's first dispatch starts from a cleared home context.
    expect(prepared.history).toBe('cleared')
    expect(cleared).toEqual([HOME])
    const wall = prepared.authority.check(threadCall)
    expect(wall).toEqual({ ok: false, wall: { kind: 'escalated', permission: 'use your threads' } })
    expect(isBotWallAbort(prepared.authority.time.signal.reason)).toBe(true)
    expect(bots.getActivation(activation.id)).toMatchObject({ status: 'waiting_grant', openEscalation: { kind: 'gate', status: 'open', mode: 'wall', expiresAt: null, permission: { tool: 'threads' } } })
    expect(escalations).toHaveLength(1)
    // Every later call waits, and asks nobody again.
    expect(prepared.authority.check({ kind: 'builtin', tool: 'read', nativeName: 'read', args: { path: join(root, 'a.md') } })).toEqual({ ok: false, wall: { kind: 'waiting' } })
    expect(store.escalations({ activationId: activation.id })).toHaveLength(1)
    // Asks never expire: no expiry is armed (the only timers are the dispatch's deadline and its look).
    expect(timers.map((timer) => timer.ms)).toEqual([BOT_TURN_WINDOW_MS, BOT_OFFLINE_WATCH_MS])
  })

  it('escalate asks for a structured permission; a malformed one is refused, and a chat turn finishes before it waits', async () => {
    const { activation, prepared, payload } = await running()
    expect(prepared.authority.escalate!({ permission: { shell: true }, reason: 'x' })).toContain('not one a bot can ask for')
    expect(bots.getActivation(activation.id).status).toBe('running')
    expect(prepared.authority.escalate!({ permission: { tool: 'web_fetch' }, reason: 'I need the changelog.', toolCallId: 'call-1' })).toBe(botAskedText('read web pages', BOT_ASK_DEFERRED_TEXT))
    expect(store.escalations({ activationId: activation.id })[0]).toMatchObject({ kind: 'escalate', mode: 'wall', toolCallId: 'call-1', reason: 'I need the changelog.', status: 'open' })
    // The turn goes on: it is not aborted, and the activation waits only once its text is complete.
    expect(prepared.authority.time.signal.aborted).toBe(false)
    expect(bots.getActivation(activation.id).status).toBe('running')
    end(payload.runId, 'completed')
    bots.settle(payload, { text: 'I asked to read the changelog.' })
    await tick()
    expect(bots.getActivation(activation.id)).toMatchObject({ status: 'waiting_grant', openEscalation: { kind: 'escalate' } })
  })

  it('walls are not counted: an activation that hit many still asks', async () => {
    const { activation } = await running()
    for (let index = 0; index < 8; index += 1) pastWall(activation.id, index)
    expect(bots.raiseWall(activation.id, { dispatchN: 1, kind: 'gate', permission: { tool: 'write' }, reason: 'again' })).toEqual({ kind: 'escalated', permission: expect.any(String) })
    expect(bots.getActivation(activation.id).status).toBe('waiting_grant')
  })

  describe('a repeated ask (issue #1363)', () => {
    /** The chat asks for the owner's threads, the owner says Not now, and the chat's continuation is prepared. */
    async function deniedThreads() {
      const { activation, prepared, payload } = await running()
      await askAndFinish(prepared, payload, { tool: 'threads' })
      await bots.respond({ escalationId: bots.listEscalations(activation.id)[0].id, answer: 'deny' })
      clock += 1000
      const next = bots.prepare(payloadOf(store.dispatch(activation.id, 2)!.runId!))
      if ('refused' in next) throw new Error(next.refused)
      start(store.dispatch(activation.id, 2)!.runId!)
      return { activation, next }
    }

    it('reworded, or reached through another of its tools, it is refused as duplicate_ask with no new card', async () => {
      const { activation, next } = await deniedThreads()
      // Another tool of the same permission, with other words: the same ask.
      expect(next.authority.escalate!({ permission: { tool: 'thread_create' }, reason: 'I really do need to start a thread for this.' })).toBe(BOT_ASK_DUPLICATE_TEXT)
      // A call that needs it is refused the same way, instead of walling again.
      expect(next.authority.check(threadCall)).toEqual({ ok: false, refused: { text: BOT_ASK_DUPLICATE_TEXT, askId: '' } })
      expect(bots.getActivation(activation.id).status).toBe('running')
      expect(store.escalations({ activationId: activation.id })).toHaveLength(1)
      // Another permission is not a repeat.
      expect(next.authority.escalate!({ permission: { tool: 'shell' }, reason: 'Commands.' })).toBe(botAskedText('run commands', BOT_ASK_DEFERRED_TEXT))
    })

    it('may be asked again once the owner writes', async () => {
      const { activation, next } = await deniedThreads()
      bots.chat.post({ botId: 'site-editor', author: 'owner', kind: 'text', text: 'ok, you can ask again', activationId: activation.id, lane: 'chat' })
      expect(next.authority.escalate!({ permission: { tool: 'threads' }, reason: 'Now?' })).toBe(botAskedText('use your threads', BOT_ASK_DEFERRED_TEXT))
    })

    it('may be asked again once the grant changes', async () => {
      await deniedThreads()
      const entry = bots.get('site-editor')
      const saved = bots.save({ ...entry.draft, permissions: manifest({ tools: ['read', 'edit', 'write'] }) }, entry.draftHash)
      bots.publish('site-editor', saved.draftHash)
      bots.approve('site-editor', botManifestDigest(bots.get('site-editor').published!.permissions))
      // The owner has not written, but the grant is another one now: the bot's work may ask.
      const later = await running('Another job', 'r2', 'run')
      expect(later.prepared.authority.escalate!({ permission: { tool: 'threads' }, reason: 'Again.' })).toMatch(/^Asked the owner/)
    })

    /** The owner publishes and approves `tools` as the bot's permissions. */
    function approveTools(tools: string[]) {
      const entry = bots.get('site-editor')
      const saved = bots.save({ ...entry.draft, permissions: manifest({ tools: tools as never }) }, entry.draftHash)
      bots.publish('site-editor', saved.draftHash)
      bots.approve('site-editor', botManifestDigest(bots.get('site-editor').published!.permissions))
    }

    it('may be asked again after a grant change in the same millisecond as the Not now', async () => {
      await deniedThreads()
      clock -= 1000
      approveTools(['read', 'edit', 'write'])
      const later = await running('Another job', 'r2', 'run')
      expect(later.prepared.authority.escalate!({ permission: { tool: 'threads' }, reason: 'Again.' })).toMatch(/^Asked the owner/)
    })

    it('is a repeat again once the grant is changed back to the one it was refused under', async () => {
      const held = [...bots.get('site-editor').published!.permissions.tools]
      await deniedThreads()
      approveTools(['read', 'edit', 'write'])
      clock += 1000
      approveTools(held)
      const later = await running('Another job', 'r2', 'run')
      expect(later.prepared.authority.escalate!({ permission: { tool: 'threads' }, reason: 'Again.' })).toBe(BOT_ASK_DUPLICATE_TEXT)
    })
  })

  it('an unanswered ask never expires: the chat waits, and the answer still continues it days later', async () => {
    const { activation, prepared, payload } = await running()
    await askAndFinish(prepared, payload)
    clock += 3 * DAY
    for (const timer of timers.filter((entry) => !entry.cleared)) timer.fn()
    await tick()
    const [escalation] = bots.listEscalations(activation.id)
    expect(escalation).toMatchObject({ status: 'open', expiresAt: null })
    expect(bots.getActivation(activation.id).status).toBe('waiting_grant')
    await bots.respond({ escalationId: escalation.id, answer: 'allow_once' })
    expect(store.dispatches(activation.id)).toHaveLength(2)
  })
})

describe('answers and continuations', () => {
  it('"Allow this time" continues the walled run with the permission for this activation only', async () => {
    const { activation, prepared, payload } = await running()
    gateWall(prepared)
    await endAtWall(payload)
    expect(runs.getRun(payload.runId)!.outcome).toMatchObject({ interruptedBy: 'bot_wall' })
    const [escalation] = bots.listEscalations(activation.id)
    const answered = await bots.respond({ escalationId: escalation.id, answer: 'allow_once' })
    expect(answered).toMatchObject({ escalation: { status: 'allowed_once' }, activation: { status: 'running' } })
    const next = store.dispatch(activation.id, 2)!
    expect(next).toMatchObject({ kind: 'continue', clientRequestId: `${activation.id}:d2` })
    expect(next.prompt.text).toBe('[Mousse] The owner allowed: use your threads. Continue.')
    expect(runs.getRun(next.runId!)!.outcome?.continuationOf).toBe(payload.runId)
    const again = bots.prepare(payloadOf(next.runId!))
    if ('refused' in again) throw new Error(again.refused)
    expect(again.history).toBe('thread')
    expect(again.authority.check(threadCall)).toEqual({ ok: true })
    // The grant itself is unchanged: a later activation does not get it.
    expect(store.activeGrant('site-editor')!.manifest.appTools).not.toContain('threads')
  })

  it('"Allow for this bot" publishes and approves a wider revision in one action', async () => {
    const { activation, prepared, payload } = await running()
    await askAndFinish(prepared, payload)
    await bots.respond({ escalationId: bots.listEscalations(activation.id)[0].id, answer: 'allow_bot' })
    const grant = store.activeGrant('site-editor')!
    expect(grant.manifest.tools).toContain('web_fetch')
    expect(bots.get('site-editor').published!.permissions.tools).toContain('web_fetch')
    expect(store.activation(activation.id)!.grantDigest).toBe(grant.digest)
    const next = bots.prepare(payloadOf(store.dispatch(activation.id, 2)!.runId!))
    if ('refused' in next) throw new Error(next.refused)
    // The chat's web is Mousse's own web tools, with no new card: never the runtime's.
    expect(next.authority.check({ kind: 'builtin', tool: 'web_fetch', nativeName: 'web_fetch', args: {} })).toEqual({ ok: false, refused: { text: BOT_CHAT_WEB_TEXT, askId: '' } })
    expect(next.authority.check({ kind: 'app', tool: 'web_fetch', args: {} })).toEqual({ ok: true })
    const run = await running('Fetch the footer page', 'r-web', 'run')
    expect(run.prepared.authority.check({ kind: 'builtin', tool: 'web_fetch', nativeName: 'web_fetch', args: {} })).toEqual({ ok: true })
  })

  it('"Deny" is recorded and the bot continues without it', async () => {
    const { activation, prepared, payload } = await running()
    await askAndFinish(prepared, payload)
    await bots.respond({ escalationId: bots.listEscalations(activation.id)[0].id, answer: 'deny' })
    expect(store.dispatch(activation.id, 2)!.prompt.text).toBe(`[Mousse] The owner said not now: ${titleOf(activation.id)}. Carry on without it and say what you couldn't do. Continue.`)
    expect(store.overlays(activation.id)).toEqual([])
  })

  it('a budget wall is answered with more room for this activation', async () => {
    const { activation, payload, prepared } = await running()
    exhaust(prepared)
    await endAtWall(payload)
    expect(bots.listEscalations(activation.id)[0]).toMatchObject({ kind: 'budget', permission: { budget: { key: 'maxTurns', amount: 3 } } })
    await bots.respond({ escalationId: bots.listEscalations(activation.id)[0].id, answer: 'allow_more', amount: 9 })
    const next = bots.prepare(payloadOf(store.dispatch(activation.id, 2)!.runId!))
    if ('refused' in next) throw new Error(next.refused)
    // The 9 more come on top of the 3 it had.
    expect(next.policy.budget).toMatchObject({ maxTurns: 12 })
  })

  it('an answer waits for the walled run to end before anything is sent', async () => {
    const { activation, prepared, payload } = await running()
    gateWall(prepared)
    await bots.respond({ escalationId: bots.listEscalations(activation.id)[0].id, answer: 'allow_once' })
    expect(store.dispatches(activation.id)).toHaveLength(1)
    await endAtWall(payload)
    expect(store.dispatches(activation.id)).toHaveLength(2)
  })

  it('a consult\'s Edit cut off by the wall pauses the activation; only the acknowledged Continue sends, and it lists the call', async () => {
    const { activation, prepared, payload } = await running()
    const asked = prepared.authority.consult!({ context: 'docs', question: 'What changed?' })
    await tick()
    const consult = store.dispatches(activation.id).find((dispatch) => dispatch.kind === 'consult')!
    expect(consult).toMatchObject({ mainN: 1, clientRequestId: `${activation.id}:c${consult.n}` })
    const attempt = start(consult.runId!)
    runs.tools.start({ invocationId: 'consult-edit', runId: consult.runId!, attemptId: attempt, tool: 'edit', argsDigest: 'd', now: 'n', idempotent: false })
    gateWall(prepared)
    expect(await asked).toContain('Paused: waiting for the owner')
    // Ending the main dispatch stops its consult.
    await endAtWall(payload)
    expect(stopped).toContain(consult.threadId)
    end(consult.runId!, 'interrupted', { interruptedBy: 'user' })
    bots.settleRun(consult.runId!)
    await tick()
    // Allow this time leaves it paused with the call, and sends nothing.
    await bots.respond({ escalationId: bots.listEscalations(activation.id)[0].id, answer: 'allow_once' })
    expect(bots.getActivation(activation.id)).toMatchObject({ status: 'paused', endReason: 'unknown_calls', unknownCalls: [{ invocationId: 'consult-edit', role: 'consult', acknowledged: false }] })
    expect(store.dispatches(activation.id).filter((dispatch) => dispatch.kind === 'continue')).toEqual([])
    await expect(bots.continueActivation(activation.id)).rejects.toMatchObject({ code: 'unknown_calls_not_acknowledged' })
    // Only the exact set shown is acknowledged: a different set is refused and nothing is sent.
    await expect(bots.continueActivation(activation.id, { acknowledge: { calls: ['something-else'] } })).rejects.toMatchObject({ code: 'unknown_calls_changed' })
    expect(store.unknownCalls(activation.id)[0].acknowledged).toBe(false)
    await bots.continueActivation(activation.id, { acknowledge: { calls: ['consult-edit'] } })
    const next = store.dispatches(activation.id).find((dispatch) => dispatch.kind === 'continue')!
    expect(next.prompt.text).toContain('The owner allowed: use your threads.')
    expect(next.prompt.text).toContain('edit (consult run')
    expect(bots.getActivation(activation.id).status).toBe('running')
  })

  it('an uncertain main run pauses; Continue without the acknowledgement is refused, with it a continuation starts', async () => {
    const { activation, payload } = await running()
    end(payload.runId, 'uncertain', { uncertainReason: 'non_idempotent_tool_in_flight' })
    bots.settle(payload, {})
    await tick()
    expect(bots.getActivation(activation.id)).toMatchObject({ status: 'paused', endReason: 'uncertain', uncertain: true, uncertainRunId: payload.runId, canContinue: true })
    await expect(bots.continueActivation(activation.id)).rejects.toMatchObject({ code: 'uncertain_not_acknowledged' })
    await expect(bots.continueActivation(activation.id, { acknowledge: { calls: [] } })).rejects.toMatchObject({ code: 'unknown_calls_changed' })
    await bots.continueActivation(activation.id, { acknowledge: { calls: [], uncertainRunId: payload.runId } })
    const next = store.dispatch(activation.id, 2)!
    expect(runs.getRun(next.runId!)).toMatchObject({ status: 'queued' })
  })

  it('"Mark done" keeps the draft result of a completed run once its calls are checked', async () => {
    const { activation, payload } = await running()
    runs.tools.start({ invocationId: 'inv-edit', runId: payload.runId, attemptId: runs.getRun(payload.runId)!.activeAttemptId!, tool: 'edit', argsDigest: 'd', now: 'n', idempotent: false })
    end(payload.runId, 'completed')
    bots.settle(payload, { text: 'Footer fixed.' })
    await tick()
    expect(bots.getActivation(activation.id)).toMatchObject({ status: 'paused', result: 'Footer fixed.', canMarkDone: true })
    expect(() => bots.markDone(activation.id)).toThrow(expect.objectContaining({ code: 'unknown_calls_not_acknowledged' }))
    expect(bots.markDone(activation.id, { acknowledge: { calls: ['inv-edit'] } })).toMatchObject({ status: 'done', result: 'Footer fixed.' })
  })
})

describe('consults', () => {
  it('a consult runs on the context thread under the main dispatch\'s scopes and returns its answer', async () => {
    const { activation, prepared } = await running()
    expect(prepared.policy.tools?.allow).toEqual(expect.arrayContaining(['consult', 'permission_ask']))
    const asked = prepared.authority.consult!({ context: 'docs', question: 'What changed?' })
    await tick()
    const consult = store.dispatches(activation.id).find((dispatch) => dispatch.kind === 'consult')!
    expect(consult.threadId).toBe('thread:bot:site-editor:ctx:docs:1')
    expect(bots.roleOf(consult.threadId)).toBe('context')
    const payload = payloadOf(consult.runId!)
    const context = bots.prepare(payload)
    if ('refused' in context) throw new Error(context.refused)
    expect(context).toMatchObject({ history: 'thread', authority: { role: 'context' } })
    // Depth is 1: no consult from a context thread; it narrows to read.
    expect(context.authority.consult).toBeUndefined()
    // What every bot has by default reaches it too: the automation tools and every skill, and its own profile, as
    // `mcp_servers` (#2065).
    expect(context.policy.tools?.allow).toEqual(['permission_ask', ...BOT_MEMORY_TOOLS, ...BOT_ITEM_TOOLS, ...BOT_AUTOMATION_APP_TOOLS, 'skill_list', 'skill_load', 'mcp_servers', BOT_PROFILE_TOOL, ...BOT_FILE_TOOLS, 'read', 'running_list'].sort())
    expect(context.authority.counters).toBe(prepared.authority.counters)
    expect(context.authority.time.signal).toBe(prepared.authority.time.signal)
    start(payload.runId)
    end(payload.runId, 'completed')
    bots.settleRun(payload.runId)
    bots.settle(payload, { text: 'Only the footer.' })
    await expect(asked).resolves.toBe('Only the footer.')
    // A consult charges no time of its own.
    expect(store.dispatch(activation.id, consult.n)).toMatchObject({ deadlineMs: null, prepaidMs: null })
  })

  it('two consults of one context thread run one after the other; a waiting one sends nothing when the dispatch ends', async () => {
    const { activation, prepared, payload } = await running()
    const first = prepared.authority.consult!({ context: 'docs', question: 'one' })
    const second = prepared.authority.consult!({ context: 'docs', question: 'two' })
    await tick()
    await tick()
    const consults = () => store.dispatches(activation.id).filter((dispatch) => dispatch.kind === 'consult')
    expect(consults()).toHaveLength(1)
    const firstPayload = payloadOf(consults()[0].runId!)
    bots.prepare(firstPayload)
    start(firstPayload.runId)
    end(firstPayload.runId, 'completed')
    bots.settle(firstPayload, { text: 'A1' })
    await expect(first).resolves.toBe('A1')
    await tick()
    await tick()
    expect(consults()).toHaveLength(2)
    // A third waits behind the second; the main dispatch ends meanwhile.
    const third = prepared.authority.consult!({ context: 'docs', question: 'three' })
    end(payload.runId, 'completed')
    bots.settle(payload, { text: 'done' })
    await expect(third).resolves.toContain('ended')
    await second
    expect(consults()).toHaveLength(2)
  })

  it('a new consult is refused while earlier tool calls need checking', async () => {
    const { activation, prepared } = await running()
    const asked = prepared.authority.consult!({ context: 'docs', question: 'one' })
    await tick()
    const consult = store.dispatches(activation.id).find((dispatch) => dispatch.kind === 'consult')!
    const consultPayload = payloadOf(consult.runId!)
    bots.prepare(consultPayload)
    const attempt = start(consult.runId!)
    runs.tools.start({ invocationId: 'c-edit', runId: consult.runId!, attemptId: attempt, tool: 'edit', argsDigest: 'd', now: 'n', idempotent: false })
    end(consult.runId!, 'failed')
    bots.settle(consultPayload, {})
    await asked
    expect(await prepared.authority.consult!({ context: 'docs', question: 'two' })).toContain('earlier tool calls need checking')
    expect(bots.getActivation(activation.id)).toMatchObject({ status: 'paused', endReason: 'unknown_calls' })
  })

  it('consult and escalate are idempotent ledger names', () => {
    expect(isIdempotentTool('consult')).toBe(true)
    expect(isIdempotentTool('escalate')).toBe(true)
  })
})

describe('startup pass', () => {
  /** A crash: the process is gone without closing (nothing of the old engine runs again), then the next start. */
  async function crash() {
    bots = makeEngine()
    await bots.reconcileOnStartup()
  }

  /** A call the dispatch makes `after` ms into its run: its last recorded call. */
  const callAt = (prepared: { authority: BotAuthority }, at: number) => {
    clock = at
    expect(prepared.authority.check({ kind: 'app', tool: 'memory_list', args: {} })).toEqual({ ok: true })
  }

  it('settles an open main dispatch up to its last recorded call, keeps open reservations charged, and carries it on', async () => {
    const { activation, payload, prepared } = await running()
    store.run("INSERT INTO bot_spend_reservations(id, activation_id, run_id, input_bound, wire_cap, usd_micros, cost_limited, created_at) VALUES('r1', ?, ?, 100, 50, 7, 0, 'x')", activation.id, payload.runId)
    callAt(prepared, T0 + 20_000)
    // It went on past that call for a while, then Mousse crashed and stayed down for an hour.
    clock = T0 + 30_000
    end(payload.runId, 'interrupted', { interruptedBy: 'daemon_restart' })
    clock += 60 * 60_000
    await crash()
    expect(store.dispatch(activation.id, 1)).toMatchObject({ settledBy: 'startup', usedMs: 20_000 })
    expect(store.counters(activation.id).activeMs).toBe(20_000)
    expect(store.get('SELECT committed_input, committed_output FROM bot_spend WHERE activation_id = ?', activation.id)).toEqual({ committed_input: 100, committed_output: 50 })
    // Row 11: it carries on once by itself, in a fresh window.
    const next = store.dispatch(activation.id, 2)!
    expect(next.prompt.text).toContain('Mousse restarted')
    const again = bots.prepare(payloadOf(next.runId!))
    if ('refused' in again) throw new Error(again.refused)
    expect(again.authority.time.deadline() - clock).toBe(BOT_TURN_WINDOW_MS)
  })

  /** The live dispatch's look (`BOT_OFFLINE_WATCH_MS`) at `at`: it finds the dispatch working and records the moment. */
  const lookAt = async (at: number) => {
    clock = at
    timers.filter((timer) => timer.ms === BOT_OFFLINE_WATCH_MS && !timer.cleared).at(-1)!.fn()
    await tick()
  }

  it('a dispatch that made no call is charged up to its last look, and carries on with the rest of its time', async () => {
    const { activation, payload } = await running()
    await lookAt(T0 + 20_000)
    clock = T0 + 30_000
    end(payload.runId, 'interrupted', { interruptedBy: 'daemon_restart' })
    await crash()
    expect(store.dispatch(activation.id, 1)).toMatchObject({ settledBy: 'startup', usedMs: 20_000 })
    expect(store.dispatch(activation.id, 2)!.prompt.text).toContain('Mousse restarted')
  })

  it('a long call in flight when Mousse crashed is charged up to the last look, not only to when it was checked', async () => {
    const { activation, payload, prepared } = await running()
    // A 40-minute command is checked at 20 s; the dispatch is looked at every 20 s while it runs (no internet check
    // runs without `connectivity`: it counts as working).
    callAt(prepared, T0 + 20_000)
    for (let at = T0 + 40_000; at <= T0 + 8 * 60_000; at += 20_000) await lookAt(at)
    clock = T0 + 8 * 60_000 + 15_000
    end(payload.runId, 'interrupted', { interruptedBy: 'daemon_restart' })
    await crash()
    expect(store.dispatch(activation.id, 1)).toMatchObject({ settledBy: 'startup', usedMs: 8 * 60_000 })
  })

  it('a call that finishes records the moment too', async () => {
    const { activation, payload, prepared } = await running()
    callAt(prepared, T0 + 20_000)
    const attempt = runs.getRun(payload.runId)!.activeAttemptId!
    runs.tools.start({ invocationId: 'long', runId: payload.runId, attemptId: attempt, tool: 'shell', argsDigest: 'd', now: 'n', idempotent: false })
    clock = T0 + 50_000
    runs.tools.commit('long', 'n2')
    bots.toolCallEnded(payload.runId)
    clock = T0 + 55_000
    end(payload.runId, 'interrupted', { interruptedBy: 'daemon_restart' })
    await crash()
    expect(store.dispatch(activation.id, 1)).toMatchObject({ settledBy: 'startup', usedMs: 50_000 })
  })

  it('a clean quit charges a running dispatch up to the shutdown and never fails it; the next start carries it on', async () => {
    const { activation, payload, prepared } = await running()
    callAt(prepared, T0 + 20_000)
    clock = T0 + 30_000
    // The profile closes: its turn is cut by the shutdown and settled in this process, then the engine closes.
    end(payload.runId, 'interrupted', { interruptedBy: 'daemon_restart' })
    bots.settle(payload, { text: 'Half way.' })
    await tick()
    expect(store.dispatch(activation.id, 1)).toMatchObject({ settledBy: 'run', usedMs: 30_000 })
    expect(bots.getActivation(activation.id)).toMatchObject({ status: 'running' })
    bots.close()
    bots = makeEngine()
    await bots.reconcileOnStartup()
    expect(store.counters(activation.id).activeMs).toBe(30_000)
    expect(store.dispatch(activation.id, 2)!.prompt.text).toContain('Mousse restarted')
  })

  it('a run the boot ended is left to the startup pass, even when its terminal event comes first', async () => {
    const { activation, payload, prepared } = await running()
    callAt(prepared, T0 + 20_000)
    end(payload.runId, 'interrupted', { interruptedBy: 'daemon_restart' })
    bots = makeEngine()
    bots.settleRun(payload.runId)
    expect(store.dispatch(activation.id, 1)).toMatchObject({ settledBy: null, endedAt: null })
    expect(bots.getActivation(activation.id).status).toBe('running')
    await bots.reconcileOnStartup()
    expect(store.dispatch(activation.id, 1)).toMatchObject({ settledBy: 'startup', usedMs: 20_000 })
    expect(store.dispatch(activation.id, 2)!.prompt.text).toContain('Mousse restarted')
  })

  it('a close that comes before the turn has let go settles it up to the close, once', async () => {
    const { activation, payload, prepared } = await running()
    callAt(prepared, T0 + 20_000)
    clock = T0 + 30_000
    bots.close()
    expect(store.dispatch(activation.id, 1)).toMatchObject({ settledBy: 'run', usedMs: 30_000 })
    // The turn's end, after the close, charges nothing more.
    end(payload.runId, 'interrupted', { interruptedBy: 'daemon_restart' })
    bots.settle(payload, {})
    bots = makeEngine()
    await bots.reconcileOnStartup()
    expect(store.counters(activation.id).activeMs).toBe(30_000)
    expect(bots.getActivation(activation.id).status).toBe('running')
  })

  it('an interrupted run with time left continues once automatically; a second crash pauses it', async () => {
    const { activation, payload, prepared } = await running()
    callAt(prepared, T0 + 30_000)
    end(payload.runId, 'interrupted', { interruptedBy: 'daemon_restart' })
    await crash()
    expect(store.counters(activation.id).activeMs).toBe(30_000)
    const next = store.dispatch(activation.id, 2)!
    expect(next.prompt.text).toContain('Mousse restarted')
    expect(store.activation(activation.id)!.autoRestarts).toBe(1)
    const again = payloadOf(next.runId!)
    bots.prepare(again)
    start(again.runId)
    clock += 30_000
    end(again.runId, 'interrupted', { interruptedBy: 'daemon_restart' })
    await crash()
    expect(bots.getActivation(activation.id)).toMatchObject({ status: 'paused', endReason: 'restarted_twice' })
  })

  it('a wall cut by a crash before the run interrupt keeps waiting and is never continued', async () => {
    const { activation, prepared, payload } = await running()
    gateWall(prepared)
    end(payload.runId, 'interrupted', { interruptedBy: 'daemon_restart' })
    await crash()
    expect(bots.getActivation(activation.id).status).toBe('waiting_grant')
    expect(store.dispatches(activation.id)).toHaveLength(1)
  })

  it('a crashed Edit is collected before and after reconciler rule 6, with the same pause', async () => {
    for (const ruleSix of [false, true]) {
      const { activation, payload } = await running('go', `c-${ruleSix}`)
      runs.tools.start({ invocationId: `edit-${ruleSix}`, runId: payload.runId, attemptId: runs.getRun(payload.runId)!.activeAttemptId!, tool: 'edit', argsDigest: 'd', now: 'n', idempotent: false })
      end(payload.runId, 'uncertain', { uncertainReason: 'non_idempotent_tool_in_flight' })
      if (ruleSix) runDb.statement("UPDATE tool_invocations SET status = 'outcome_unknown' WHERE invocation_id = ?").run(`edit-${ruleSix}`)
      await crash()
      expect(bots.getActivation(activation.id)).toMatchObject({ status: 'paused', endReason: 'unknown_calls', unknownCalls: [{ invocationId: `edit-${ruleSix}` }] })
      await bots.stop(activation.id)
    }
  })

  it('a dispatch whose run was never written is sent again with the same request id', async () => {
    const { activation, payload } = await running()
    end(payload.runId, 'completed')
    bots.settle(payload, { text: 'ok' })
    await tick()
    // A second activation whose dispatch intent was written, then the process died.
    const second = await bots.activate({ botId: 'site-editor', input: 'two', clientRequestId: 'c2' })
    expect(second.status).toBe('running')
    const dispatch = store.dispatch(second.id, 1)!
    runDb.statement('DELETE FROM effects WHERE run_id = ?').run(dispatch.runId!)
    runDb.statement('DELETE FROM receipts WHERE client_request_id = ?').run(dispatch.clientRequestId)
    runDb.statement('DELETE FROM runs WHERE run_id = ?').run(dispatch.runId!)
    store.run('UPDATE bot_dispatches SET run_id = NULL WHERE activation_id = ?', second.id)
    await crash()
    const resent = store.dispatch(second.id, 1)!
    expect(resent.runId).not.toBeNull()
    expect(runs.getRun(resent.runId!)).toMatchObject({ status: 'queued' })
    expect(activation.id).not.toBe(second.id)
  })

  it('a deleted bot left half-deleted is finished: its activations end and its threads are archived, not deleted', async () => {
    const { activation } = await running()
    store.markDeleted('site-editor')
    await crash()
    expect(bots.getActivation(activation.id)).toMatchObject({ status: 'cancelled', endReason: 'bot_deleted' })
    expect(archived).toContain(HOME)
    expect(trashed).toEqual([])
  })

  it('a trashed context thread is forgotten; the next consult starts a new generation, and the activation still waits', async () => {
    const { activation, prepared, payload } = await running()
    const asked = prepared.authority.consult!({ context: 'docs', question: 'one' })
    await tick()
    const consult = store.dispatches(activation.id).find((dispatch) => dispatch.kind === 'consult')!
    gateWall(prepared)
    await asked
    end(payload.runId, 'interrupted', { interruptedBy: 'bot_wall' })
    end(consult.runId!, 'cancelled')
    threadStates.set(consult.threadId, 'trashed')
    await crash()
    expect(bots.roleOf(consult.threadId)).toBeUndefined()
    expect(store.contextGen('site-editor', 'docs')).toBe(2)
    expect(bots.getActivation(activation.id).status).toBe('waiting_grant')
  })
})

describe('trash and profile hooks', () => {
  it('trashing the activation thread while running or waiting ends it cancelled, with nothing sent later', async () => {
    const { activation, payload: first, prepared } = await running()
    bots.beforeTrash([activation.threadId!])
    expect(bots.getActivation(activation.id)).toMatchObject({ status: 'cancelled', endReason: 'thread_trashed' })
    expect(stopped).toEqual([activation.threadId])
    expect(prepared.authority.check({ kind: 'builtin', tool: 'read', nativeName: 'read', args: { path: root } })).toEqual({ ok: false, wall: { kind: 'ended' } })

    // The next chat message waits until the stopped turn has let go of the home thread.
    const second = await bots.enqueueChat('site-editor', 'chat:c2', 'two')
    expect(bots.getActivation(second.id).status).toBe('queued')
    end(first.runId, 'interrupted', { interruptedBy: 'user' })
    bots.settle(first, {})
    await tick()
    expect(bots.getActivation(second.id).status).toBe('running')
    const payload = payloadOf(store.dispatch(second.id, 1)!.runId!)
    const p2 = bots.prepare(payload)
    if ('refused' in p2) throw new Error(p2.refused)
    gateWall(p2)
    bots.afterTrash([HOME, second.threadId!])
    expect(bots.getActivation(second.id)).toMatchObject({ status: 'cancelled', endReason: 'thread_trashed' })
    expect(bots.listEscalations(second.id)[0].status).toBe('cancelled')
    await expect(bots.respond({ escalationId: bots.listEscalations(second.id)[0].id, answer: 'allow_once' })).rejects.toMatchObject({ code: 'escalation_answered' })
  })

  it('a bot whose home thread is in the trash cannot be activated', async () => {
    await running()
    threadStates.set('thread:bot:site-editor', 'trashed')
    await expect(bots.activate({ botId: 'site-editor', input: 'x', clientRequestId: 'c9' })).rejects.toMatchObject({ code: 'bot_home_trashed' })
  })

  it('profile removal lists the unfinished activations', async () => {
    await running()
    await bots.activate({ botId: 'site-editor', input: 'two', clientRequestId: 'c2' })
    expect(bots.ownedActivity()).toBe(2)
  })
})

describe('native names', () => {
  it('a native name that stands for several tools walls only when all are refused, and once', async () => {
    const { activation, prepared } = await running()
    const files = bots.filesFolder('site-editor')
    const call = (tool: 'write' | 'read', path: string) => ({ kind: 'builtin' as const, tool, nativeName: 'Glob', args: { path: join(path, 'a.md') } })
    // `write` is not granted, `read` in its files folder passes: allowed, nobody asked.
    expect(prepared.authority.checkAny!([call('write', files), call('read', files)])).toEqual({ ok: true })
    expect(store.escalations({ activationId: activation.id })).toEqual([])
    expect(prepared.authority.checkAny!([call('write', other), call('read', other)])).toMatchObject({ ok: false, wall: { kind: 'escalated' } })
    expect(store.escalations({ activationId: activation.id })).toHaveLength(1)
  })

})

describe('round 1: startup recovery', () => {
  /** A crash: the process is gone without closing, then the next start. */
  async function crash() {
    bots = makeEngine()
    await bots.reconcileOnStartup()
  }

  /** The run DB lost what `sendWithStart` wrote for a dispatch (a crash before the send). */
  function unsend(activationId: string, n: number) {
    const dispatch = store.dispatch(activationId, n)!
    runDb.statement('DELETE FROM effects WHERE run_id = ?').run(dispatch.runId!)
    runDb.statement('DELETE FROM receipts WHERE client_request_id = ?').run(dispatch.clientRequestId)
    runDb.statement('DELETE FROM runs WHERE run_id = ?').run(dispatch.runId!)
    store.run('UPDATE bot_dispatches SET run_id = NULL WHERE activation_id = ? AND n = ?', activationId, n)
  }

  it('an answer given before a crash is applied at startup, once', async () => {
    const { activation, prepared, payload } = await running()
    gateWall(prepared)
    await bots.respond({ escalationId: bots.listEscalations(activation.id)[0].id, answer: 'allow_once' })
    // The walled run never reported its end: boot ended it, and charged it up to its last call.
    end(payload.runId, 'interrupted', { interruptedBy: 'daemon_restart' })
    await crash()
    expect(store.dispatches(activation.id).map((dispatch) => dispatch.kind)).toEqual(['start', 'continue'])
    expect(store.dispatch(activation.id, 2)!.prompt.text).toContain('The owner allowed: use your threads.')
    expect(bots.getActivation(activation.id).status).toBe('running')
    await crash()
    expect(store.dispatches(activation.id)).toHaveLength(2)
  })

  it('a wait with neither an open wall nor an answer is handed to the owner', async () => {
    const { activation, prepared, payload } = await running()
    gateWall(prepared)
    store.run("UPDATE bot_escalations SET status = 'cancelled' WHERE activation_id = ?", activation.id)
    end(payload.runId, 'interrupted', { interruptedBy: 'daemon_restart' })
    await crash()
    expect(bots.getActivation(activation.id)).toMatchObject({ status: 'paused', endReason: 'wall_lost', canContinue: true })
  })

  it('an activation claimed from the queue before its first dispatch was written starts at startup', async () => {
    const first = await bots.activate({ botId: 'site-editor', input: 'one', clientRequestId: 'c1' })
    const second = await bots.activate({ botId: 'site-editor', input: 'two', clientRequestId: 'c2' })
    // The first ended; the pump claimed the second, then the process died.
    store.moveActivation(first.id, ['running'], 'cancelled', { endReason: 'stopped' })
    store.moveActivation(second.id, ['queued'], 'running')
    await crash()
    const dispatch = store.dispatch(second.id, 1)!
    expect(dispatch).toMatchObject({ kind: 'start', clientRequestId: `${second.id}:d1` })
    expect(runs.getRun(dispatch.runId!)).toMatchObject({ status: 'queued' })
  })

  it('a continuation the owner acknowledged is resent with that acknowledgement', async () => {
    const { activation, payload } = await running()
    end(payload.runId, 'uncertain', { uncertainReason: 'non_idempotent_tool_in_flight' })
    bots.settle(payload, {})
    await tick()
    await bots.continueActivation(activation.id, { acknowledge: { calls: [], uncertainRunId: payload.runId } })
    expect(store.dispatch(activation.id, 2)!.send).toEqual({ continuationOfRunId: payload.runId, acknowledgeUncertain: true })
    unsend(activation.id, 2)
    await crash()
    const resent = store.dispatch(activation.id, 2)!
    expect(runs.getRun(resent.runId!)).toMatchObject({ status: 'queued', outcome: { continuationOf: payload.runId } })
    expect(bots.getActivation(activation.id).status).toBe('running')
  })

  it('a restarted dispatch: the new intent comes first, and a crash before the old run is cancelled only resends it', async () => {
    const { activation, payload } = await running()
    // The old dispatch's time was settled; its run never left `queued`; the new intent was written; then the crash.
    runDb.statement("UPDATE runs SET status = 'queued', active_attempt_id = NULL WHERE run_id = ?").run(payload.runId)
    store.run("UPDATE bot_dispatches SET settled_by = 'startup' WHERE activation_id = ? AND n = 1", activation.id)
    store.insertDispatch({ activationId: activation.id, n: 2, kind: 'continue', clientRequestId: `${activation.id}:d2`, threadId: activation.threadId!, prompt: { text: 'Fix the footer' }, policyDigest: store.activation(activation.id)!.grantDigest })
    await crash()
    expect(runs.getRun(payload.runId)).toMatchObject({ status: 'cancelled' })
    expect(runs.getRun(store.dispatch(activation.id, 2)!.runId!)).toMatchObject({ status: 'queued' })
    expect(store.dispatches(activation.id)).toHaveLength(2)
  })

  it('a context thread trashed while the daemon runs is retired at once; the next consult starts a new one', async () => {
    // Two runs, each on its own thread (the first one's run is never ended here).
    const { activation, prepared } = await running('Fix the footer', 'c1', 'run')
    const asked = prepared.authority.consult!({ context: 'docs', question: 'one' })
    await tick()
    const consult = store.dispatches(activation.id).find((dispatch) => dispatch.kind === 'consult')!
    const consultPayload = payloadOf(consult.runId!)
    bots.prepare(consultPayload)
    start(consult.runId!)
    end(consult.runId!, 'completed')
    bots.settle(consultPayload, { text: 'A' })
    await asked
    bots.beforeTrash([consult.threadId])
    expect(store.contextGen('site-editor', 'docs')).toBe(2)
    expect(bots.roleOf(consult.threadId)).toBeUndefined()
    // Trashing a context thread ends the activation that uses it (plan §4).
    expect(bots.getActivation(activation.id)).toMatchObject({ status: 'cancelled', endReason: 'thread_trashed' })
    const next = await running('two', 'c2', 'run')
    void next.prepared.authority.consult!({ context: 'docs', question: 'two' })
    for (let index = 0; index < 5; index += 1) await tick()
    expect(store.dispatches(next.activation.id).find((dispatch) => dispatch.kind === 'consult')!.threadId).toBe('thread:bot:site-editor:ctx:docs:2')
  })

  it('an open spend reservation of an activation ended by the trash stays charged', async () => {
    const { activation, payload } = await running()
    store.run("INSERT INTO bot_spend_reservations(id, activation_id, run_id, input_bound, wire_cap, usd_micros, cost_limited, created_at) VALUES('r9', ?, ?, 40, 10, 3, 0, 'x')", activation.id, payload.runId)
    bots.beforeTrash([activation.threadId!])
    end(payload.runId, 'interrupted', { interruptedBy: 'user' })
    await crash()
    expect(bots.getActivation(activation.id).status).toBe('cancelled')
    expect(store.get('SELECT committed_input, committed_output FROM bot_spend WHERE activation_id = ?', activation.id)).toEqual({ committed_input: 40, committed_output: 10 })
  })
})

describe('round 1: trash and delete of a working bot', () => {
  it('before the trash, a running activation ends and its run has stopped', async () => {
    const { activation, payload } = await running()
    host.stopThread = (threadId) => {
      stopped.push(threadId)
      end(payload.runId, 'interrupted', { interruptedBy: 'user' })
    }
    await bots.quiesceForTrash([activation.threadId!])
    expect(bots.getActivation(activation.id)).toMatchObject({ status: 'cancelled', endReason: 'thread_trashed' })
    expect(runs.getRun(payload.runId)!.status).toBe('interrupted')
  })

  it('an ordinary thread\'s trash never reads bots.db, so an unreadable bots.db cannot block it', () => {
    store.close()
    expect(bots.beforeTrash(['person-thread'])).toEqual([])
    store = new BotStore({ profileHome: profile, clock: () => clock })
  })

  it('deleting a bot stops its runs and archives its threads; after 30 days the purge deletes them, and a refused delete is retried', async () => {
    const { activation, payload } = await running()
    host.stopThread = (threadId) => {
      stopped.push(threadId)
      end(payload.runId, 'interrupted', { interruptedBy: 'user' })
    }
    const statusAtTrash: string[] = []
    const { purgeAt } = await bots.remove('site-editor')
    expect(Date.parse(purgeAt)).toBe(clock + 30 * DAY)
    expect(bots.getActivation(activation.id)).toMatchObject({ status: 'cancelled', endReason: 'bot_deleted' })
    expect(archived).toContain(HOME)
    expect(trashed).toEqual([])
    // Nothing is purged before its 30 days.
    expect(await bots.sweepDeleted()).toEqual([])
    clock += 30 * DAY + 1
    host.trashThread = async () => { throw new Error('busy') }
    expect(await bots.sweepDeleted()).toEqual([])
    host.trashThread = async (threadId) => {
      statusAtTrash.push(runs.getRun(payload.runId)!.status)
      trashed.push(threadId)
      threadStates.set(threadId, 'trashed')
    }
    expect(await bots.sweepDeleted()).toEqual(['site-editor'])
    expect(trashed).toEqual([HOME])
    expect(statusAtTrash).toEqual(['interrupted'])
    await bots.finishDeletions()
    expect(trashed).toHaveLength(1)
  })
})

describe('round 1: every way out of a wait starts the next activation', () => {
  it('a stop', async () => {
    const { activation, prepared, payload } = await running()
    const next = await bots.enqueueChat('site-editor', 'chat:c2', 'two')
    gateWall(prepared)
    await endAtWall(payload)
    expect(bots.getActivation(next.id).status).toBe('queued')
    await bots.stop(activation.id)
    await tick()
    expect(bots.getActivation(next.id).status).toBe('running')
  })

})

describe('round 1: smaller fixes', () => {
  it('a consult that cannot be sent fails alone: the main run goes on and the lane opens', async () => {
    const { activation, prepared } = await running()
    const send = runs.sendWithStart.bind(runs)
    let refuse = true
    runs.sendWithStart = async (command, payload) => {
      if (refuse && command.clientRequestId.includes(':c')) {
        refuse = false
        return { status: 'rejected', reason: 'test_refusal' } as never
      }
      return send(command, payload)
    }
    expect(await prepared.authority.consult!({ context: 'docs', question: 'one' })).toContain('could not be sent')
    expect(bots.getActivation(activation.id).status).toBe('running')
    expect(store.activation(activation.id)!.scratch).not.toBeNull()
    void prepared.authority.consult!({ context: 'docs', question: 'two' })
    await tick()
    await tick()
    expect(store.dispatches(activation.id).filter((dispatch) => dispatch.kind === 'consult' && dispatch.runId)).toHaveLength(1)
  })

  it('a chat wall for work time an older build left open is allowed this time when the profile opens, and the chat carries on', async () => {
    const { activation, payload } = await running()
    const raised = store.db.transaction(() => (bots as any).wallInTransaction(activation.id, ['running'], { dispatchN: 1, kind: 'budget', permission: { budget: { key: 'maxActiveMs', amount: 10 * 60_000 } }, reason: 'This bot used up its work time.' }))
    await endAtWall(payload)
    expect(bots.getActivation(activation.id).status).toBe('waiting_grant')
    bots.close()
    bots = makeEngine()
    bots.releaseWorkTimeAsks()
    await bots.reconcileOnStartup()
    await tick()
    expect(store.escalation(raised.escalation.id)).toMatchObject({ status: 'allowed_once' })
    expect(bots.getActivation(activation.id).status).toBe('running')
    expect(store.dispatch(activation.id, 2)!.prompt.text).toContain('The owner allowed')
  })

  it('denying a limit ends the activation blocked instead of asking again', async () => {
    const { activation, payload, prepared } = await running()
    exhaust(prepared)
    await endAtWall(payload)
    await bots.respond({ escalationId: bots.listEscalations(activation.id)[0].id, answer: 'deny' })
    expect(bots.getActivation(activation.id)).toMatchObject({ status: 'blocked', endReason: 'budget_denied' })
    expect(store.escalations({ activationId: activation.id })).toHaveLength(1)
  })

  it('"Allow for this bot" keeps the owner\'s unpublished edits in the draft', async () => {
    const entry = bots.get('site-editor')
    bots.save({ ...entry.draft, name: 'Site editor (renamed)' }, entry.draftHash)
    const { activation, prepared, payload } = await running()
    await askAndFinish(prepared, payload)
    await bots.respond({ escalationId: bots.listEscalations(activation.id)[0].id, answer: 'allow_bot' })
    const after = bots.get('site-editor')
    expect(after.draft.name).toBe('Site editor (renamed)')
    expect(after.draft.permissions.tools).toContain('web_fetch')
    expect(after.published!.name).toBe('Site editor')
    expect(after.published!.permissions.tools).toContain('web_fetch')
  })

  it('approval lists every context thread; a runtime that cannot hold a context thread refuses its consult at prepare', async () => {
    expect(bots.approval('site-editor').threads.map((thread) => [thread.key, thread.ok])).toEqual([['main', true], ['docs', true]])
    // The context thread's narrowed policy (no consult tool) is the one this runtime cannot hold.
    host.harness.checkPolicy = (_instanceId, policy) => policy.tools?.allow?.includes('consult')
      ? { ok: true }
      : { ok: false, error: { code: 'policy_unenforceable', message: 'no', missing: ['toolControl'], reason: 'This runtime can\'t limit tools to this list.' } }
    const { activation, prepared } = await running()
    void prepared.authority.consult!({ context: 'docs', question: 'one' })
    await tick()
    const consult = store.dispatches(activation.id).find((dispatch) => dispatch.kind === 'consult')!
    expect(bots.prepare(payloadOf(consult.runId!))).toMatchObject({ code: 'policy_unenforceable' })
  })

  it('a completed main run with an unknown consult call pauses instead of finishing', async () => {
    const { activation, prepared, payload } = await running()
    const asked = prepared.authority.consult!({ context: 'docs', question: 'one' })
    await tick()
    const consult = store.dispatches(activation.id).find((dispatch) => dispatch.kind === 'consult')!
    const consultPayload = payloadOf(consult.runId!)
    bots.prepare(consultPayload)
    const attempt = start(consult.runId!)
    runs.tools.start({ invocationId: 'c-write', runId: consult.runId!, attemptId: attempt, tool: 'write', argsDigest: 'd', now: 'n', idempotent: false })
    end(consult.runId!, 'interrupted', { interruptedBy: 'user' })
    bots.settle(consultPayload, {})
    await asked
    end(payload.runId, 'completed')
    bots.settle(payload, { text: 'All done.' })
    await tick()
    expect(bots.getActivation(activation.id)).toMatchObject({ status: 'paused', endReason: 'unknown_calls', result: 'All done.', unknownCalls: [{ invocationId: 'c-write', role: 'consult' }] })
  })

  it('a newly collected call is announced, so the list shown is the list acknowledged', async () => {
    const { activation, payload } = await running()
    const seen: string[] = []
    bots.events.on('changed', (event: { activationId?: string }) => { if (event.activationId) seen.push(event.activationId) })
    runs.tools.start({ invocationId: 'late-edit', runId: payload.runId, attemptId: runs.getRun(payload.runId)!.activeAttemptId!, tool: 'edit', argsDigest: 'd', now: 'n', idempotent: false })
    end(payload.runId, 'interrupted', { interruptedBy: 'provider' })
    bots.settle(payload, {})
    await tick()
    expect(seen).toContain(activation.id)
    expect(bots.getActivation(activation.id).unknownCalls.map((call) => call.invocationId)).toEqual(['late-edit'])
  })
})

describe('round 2', () => {
  it('a stored grant and draft are in the one canonical form', () => {
    const entry = bots.get('site-editor')
    const saved = bots.save({ ...entry.draft, permissions: { ...entry.draft.permissions, workspace: { roots: [root, other], access: 'write', rootAccess: { [root]: 'read' } } } }, entry.draftHash)
    expect(saved.draft.permissions.workspace).toEqual({ roots: [root, other].sort(), access: 'read', rootAccess: { [other]: 'write' } })
  })

  it('a deleted bot\'s purge is done once: a home thread restored afterwards is left alone', async () => {
    const { payload } = await running()
    host.stopThread = () => { end(payload.runId, 'interrupted', { interruptedBy: 'user' }) }
    await bots.remove('site-editor')
    clock += 31 * DAY
    await bots.sweepDeleted()
    expect(trashed).toEqual([HOME])
    // The owner restores the home thread; the next sweep leaves it.
    threadStates.set(HOME, 'active')
    await bots.sweepDeleted(clock + DAY)
    expect(trashed).toEqual([HOME])
  })
})

describe('round 3', () => {
  it('upgrading keeps the threads of bots deleted before this version: their cleanup counts as done', () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-bots-v1-')))
    try {
      const v1 = new ProfileDatabase({ profileHome: home, name: 'bots' })
      v1.migrate(BOTS_MIGRATIONS.slice(0, 1))
      v1.statement("INSERT INTO bot_registry(bot_id, home_thread_id, created_at, deleted_at) VALUES('old-bot', 'thread:home', 'x', '2026-10-01T00:00:00.000Z')").run()
      v1.close()
      const upgraded = new BotStore({ profileHome: home })
      expect(upgraded.deletedRegistry()).toEqual([])
      upgraded.close()
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('a trash of a context thread retires it only once it has moved', async () => {
    const { activation, prepared } = await running()
    const asked = prepared.authority.consult!({ context: 'docs', question: 'one' })
    await tick()
    const consult = store.dispatches(activation.id).find((dispatch) => dispatch.kind === 'consult')!
    const consultPayload = payloadOf(consult.runId!)
    bots.prepare(consultPayload)
    start(consult.runId!)
    end(consult.runId!, 'completed')
    bots.settle(consultPayload, { text: 'A' })
    await asked
    host.quiesceTimeoutMs = 50
    await bots.quiesceForTrash([consult.threadId])
    // The drain ended the activation; the context thread is only retired after the move.
    expect(store.contextGen('site-editor', 'docs')).toBe(1)
    expect(bots.roleOf(consult.threadId)).toBe('context')
    bots.afterTrash([consult.threadId])
    expect(store.contextGen('site-editor', 'docs')).toBe(2)
  })

  it('a deleted bot\'s scratch folder stays while its run is still stopping', async () => {
    const { activation } = await running()
    host.quiesceTimeoutMs = 100
    const scratch = store.activation(activation.id)!.scratch!
    expect(existsSync(scratch)).toBe(true)
    await bots.remove('site-editor')
    expect(existsSync(scratch)).toBe(true)
  })
})
