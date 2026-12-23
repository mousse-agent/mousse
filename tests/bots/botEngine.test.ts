/**
 * PR 6 §4 unit 6c-1: the bot engine. A bot asks up front for what its role needs, the owner
 * approves once, and it runs inside that grant without asking; a revision that asks for more
 * waits for the owner again. Manual activations run one dispatch each, written to `bots.db`
 * first and then atomically to the run database with an inert payload.
 */
import { STARTING_SANDBOX } from './sandboxSupport'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { crc32 } from 'node:zlib'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BotEngine, type BotEngineHost } from '../../src/mms/bots/activation/BotEngine'
import { BotDefinitionStore } from '../../src/mms/bots/definitions/BotDefinitionStore'
import { botFilesFolder, botManifestDigest } from '../../src/mms/bots/grants/compile'
import { BotStore } from '../../src/mms/bots/store/BotStore'
import { PI_NATIVE_TOOLS } from '../../src/mms/harness/pi/nativeTools'
import { ProfileDatabase } from '../../src/mms/run/db/ProfileDatabase'
import { EffectOutbox } from '../../src/mms/run/EffectOutbox'
import { RunEngine } from '../../src/mms/run/RunEngine'
import { RunStore } from '../../src/mms/run/RunStore'
import { ToolInvocations } from '../../src/mms/run/ToolInvocations'
import { isBotTurnPayload, type BotTurnPayload } from '../../src/mms/run/types'
import type { BotDefinition, BotManifest } from '../../src/shared/bots/personal/definition'
import { BOT_TURN_WINDOW_MS } from '../../src/shared/bots/personal/definition'
import type { Enforceability, RunPolicy } from '../../src/shared/harness/types'
import { BotFacePictures } from '../../src/mms/bots/facePicture'
import { faceLookKey } from '../../src/shared/bots/personal/look'
import { canCreateSymlinks } from '../support/symlinks'
import { BOT_ITEM_TOOLS } from '../../src/shared/bots/personal/items'
import { BOT_MEMORY_TOOLS } from '../../src/shared/bots/personal/memory'
import { BOT_AUTOMATION_APP_TOOLS, BOT_FILE_TOOLS, BOT_PROFILER_TOOLS, BOT_QUICK_ACTION_TOOLS, BOT_SCHEDULE_ACT_TOOLS, BOT_SCHEDULE_READ_TOOLS, BOT_SETTINGS_TOOLS, BOT_SUBAGENT_TOOLS, BOT_THEME_TOOLS, BOT_VOICE_TOOLS } from '../../src/shared/bots/personal/manifest'

/** What every bot's work has with no grant: the automation tools, its owner's skills, the profiler, Mousse's look, scheduled jobs, secrets and quick actions. */
const EVERY_BOT_WORK = [...BOT_AUTOMATION_APP_TOOLS, 'skill_list', 'skill_load', ...BOT_PROFILER_TOOLS, ...BOT_THEME_TOOLS, ...BOT_VOICE_TOOLS, ...BOT_SETTINGS_TOOLS, ...BOT_SCHEDULE_READ_TOOLS, ...BOT_SCHEDULE_ACT_TOOLS, 'secret_fetch', 'secret_request', ...BOT_QUICK_ACTION_TOOLS]
const SYMLINKS = canCreateSymlinks()

let base: string
let profile: string
let root: string
let clock: number
let store: BotStore
let runDb: ProfileDatabase
let runs: RunEngine
let outbox: EffectOutbox
let bots: BotEngine
let check: (instanceId: string, policy: RunPolicy) => Enforceability
let checked: RunPolicy[]
let stopped: string[]
let timers: Array<{ fn: () => void; ms: number }>
let engineHost: BotEngineHost

const T0 = Date.parse('2026-10-27T09:00:00.000Z')

const manifest = (patch: Partial<BotManifest> = {}): BotManifest => ({
  tools: ['read', 'search'],
  appTools: [],
  mcp: [],
  skills: [],
  workspace: null,
  budget: { maxTurns: 30 },
  audience: 'owner',
  ...patch
})

const definition = (patch: Partial<BotManifest> = {}): BotDefinition => ({
  format: 2,
  id: 'site-editor',
  name: 'Site editor',
  description: 'Keeps the site tidy.',
  look: { colour: 'teal', accessory: 'cap' },
  owner: { kind: 'person', id: 'self' },
  placement: { kind: 'this_computer' },
  role: 'You keep the site tidy.',
  main: { key: 'main', title: 'Main', agent: { instructions: 'Answer briefly.' }, model: { mode: 'auto' } },
  context: [],
  permissions: manifest(patch),
  triggers: { manual: true }
})

const publish = (patch: Partial<BotManifest> = {}) => {
  const saved = bots.save(definition(patch), bots.list().find((bot) => bot.id === 'site-editor')?.draftHash)
  return bots.publish('site-editor', saved.draftHash)
}

const approve = () => bots.approve('site-editor', botManifestDigest(bots.get('site-editor').published!.permissions))

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-bot-engine-')))
  profile = join(base, 'profile')
  // The bot's files folder: the one folder its file tools reach, beside its scratch.
  root = botFilesFolder(profile, 'site-editor')
  mkdirSync(profile, { recursive: true })
  mkdirSync(root, { recursive: true })
  clock = T0
  store = new BotStore({ profileHome: profile, clock: () => clock })
  runDb = new ProfileDatabase({ profileHome: profile, clock: () => clock })
  const runStore = new RunStore(runDb)
  const now = () => new Date(clock).toISOString()
  outbox = new EffectOutbox(runStore, { now })
  runs = new RunEngine({ store: runStore, outbox, tools: new ToolInvocations(runStore), now, pid: 1 })
  checked = []
  stopped = []
  timers = []
  check = () => ({ ok: true })
  const host: BotEngineHost = {
    profileHome: profile,
    store,
    definitions: new BotDefinitionStore(store.directory, (botId) => store.registry(botId)?.revision ?? null),
    threads: { ensureExecutionThread: (key) => ({ id: `thread:${key}` }) },
    runs: () => runs,
    harness: {
      checkPolicy: (instanceId, policy) => {
        checked.push(policy)
        return check(instanceId, policy)
      },
      nativeToolNames: (_instanceId, tools) => ({ ok: true, names: tools.flatMap((tool) => [...(PI_NATIVE_TOOLS[tool] ?? [])]) }),
      botSandbox: () => STARTING_SANDBOX
    },
    notifyEffects: () => {},
    // The hidden model (WP3): every activation resolves to this Pi model.
    models: { resolve: async () => ({ selection: { instanceId: 'pi:openrouter', model: 'some/model' } }), markLimited: () => {} },
    stopThread: (threadId) => { stopped.push(threadId) },
    clock: () => clock,
    monotonic: () => clock,
    setTimer: (fn, ms) => {
      timers.push({ fn, ms })
      return { clear: () => {} }
    }
  }
  engineHost = host
  bots = new BotEngine(host)
})

afterEach(() => {
  bots.close()
  store.close()
  runDb.close()
  rmSync(base, { recursive: true, force: true })
})

const turnStart = (runId: string): BotTurnPayload => {
  const effect = outbox.listForRun(runId).find((entry) => entry.kind === 'turn.start')!
  if (!isBotTurnPayload(effect.payload)) throw new Error('not a bot payload')
  return effect.payload
}

const finish = (runId: string, status: 'completed' | 'failed' | 'interrupted' = 'completed') => {
  runs.markStarting(runId)
  runs.markRunning(runId)
  runs.markTerminal(runId, status)
}

describe('approval', () => {
  it('nothing runs before the owner approves, and an approval names the exact permissions', async () => {
    publish()
    await expect(bots.activate({ botId: 'site-editor', input: 'Fix the footer', clientRequestId: 'c1' })).rejects.toMatchObject({ code: 'bot_approval_required' })
    expect(() => bots.approve('site-editor', '0'.repeat(64))).toThrow(expect.objectContaining({ code: 'bot_grant_changed' }))
    expect(bots.approval('site-editor').added.map((line) => line.text)).toEqual([
      'Read files in its files folder',
      'Search files in its files folder',
      'Up to 30 model requests (retries included) per run'
    ])
    expect(approve()).toMatchObject({ digest: botManifestDigest(manifest()) })
    expect(bots.list()[0]).toMatchObject({ grant: { digest: botManifestDigest(manifest()) }, needsApproval: [] })
  })

  it('approval checks what every runtime needs; which runtime holds the bot is decided at each dispatch (Bot Phase 1 §5.6)', async () => {
    publish()
    check = () => ({ ok: false, error: { code: 'policy_unenforceable', message: 'no', missing: ['toolControl'], reason: 'Codex can\'t limit tools to this list.' } })
    // The model is hidden and chosen per activation: approval names no runtime.
    expect(bots.approval('site-editor').threads).toEqual([{ key: 'main', instanceId: '', model: '', ok: true }])
    approve()
    const activation = await bots.activate({ botId: 'site-editor', input: 'go', clientRequestId: 'c1' })
    expect(bots.prepare(turnStart(store.dispatch(activation.id, 1)!.runId!))).toMatchObject({ code: 'policy_unenforceable', refused: 'Codex can\'t limit tools to this list.' })
    // Nobody waits on a run: it ends failed (and counts toward the failure pause).
    expect(bots.getActivation(activation.id)).toMatchObject({ status: 'failed', endReason: 'policy_unenforceable' })
    // Its error says the runtime's own reason, not only that it can't run here.
    expect(store.registry('site-editor')?.error?.error.text).toBe('I can\'t run on the providers set up here: Codex can\'t limit tools to this list.')
  })

  it('a narrower revision runs without asking; a wider one waits for the owner', async () => {
    publish()
    approve()
    publish({ tools: ['read'], budget: { maxTurns: 10 } })
    await expect(bots.activate({ botId: 'site-editor', input: 'a', clientRequestId: 'narrow' })).resolves.toMatchObject({ status: 'running' })
    publish({ tools: ['read', 'search', 'edit'] })
    await expect(bots.activate({ botId: 'site-editor', input: 'b', clientRequestId: 'wide' })).rejects.toMatchObject({
      code: 'bot_approval_required',
      details: { added: [{ kind: 'tool', text: 'Edit files in its files folder' }] }
    })
  })
})

describe('activation and dispatch', () => {
  beforeEach(() => {
    publish()
    approve()
  })

  it('revoking the grant stops every running dispatch, and its authority refuses the next call', async () => {
    const activation = await bots.activate({ botId: 'site-editor', input: 'go', clientRequestId: 'c1' })
    // A second run of the bot runs beside it.
    const beside = await bots.activate({ botId: 'site-editor', input: 'later', clientRequestId: 'c2' })
    const prepared = bots.prepare(turnStart(store.dispatch(activation.id, 1)!.runId!))
    if ('refused' in prepared) throw new Error(prepared.refused)
    const call = { kind: 'builtin' as const, tool: 'read' as const, nativeName: 'read', args: { path: join(root, 'a.md') } }
    expect(prepared.authority.check(call)).toEqual({ ok: true })
    bots.revoke('site-editor')
    expect(prepared.authority.check(call)).toEqual({ ok: false, wall: { kind: 'revoked' } })
    expect(prepared.authority.time.signal.aborted).toBe(true)
    await new Promise((resolve) => setImmediate(resolve))
    expect([...stopped].sort()).toEqual([activation.threadId, beside.threadId].sort())
    expect(bots.getActivation(activation.id)).toMatchObject({ status: 'cancelled', endReason: 'grant_revoked' })
    expect(bots.getActivation(beside.id)).toMatchObject({ status: 'cancelled', endReason: 'grant_revoked' })
  })

  it('a narrower published revision is what runs: tools and limits', async () => {
    publish({ tools: ['read'], budget: { maxTurns: 5 } })
    const activation = await bots.activate({ botId: 'site-editor', input: 'go', clientRequestId: 'narrow' })
    expect(store.counters(activation.id).limits).toEqual({ maxTurns: 5 })
    const prepared = bots.prepare(turnStart(store.dispatch(activation.id, 1)!.runId!))
    if ('refused' in prepared) throw new Error(prepared.refused)
    // The memory tools and the listing of the owner's MCP servers are every bot's, beside its grant (Bot Phase 1 §5.10);
    // a run also splits its job among subagents, on models from model_list, and reads the rest of its tools from its catalogue.
    expect(prepared.policy).toMatchObject({ tools: { allow: ['permission_ask', ...BOT_MEMORY_TOOLS, ...BOT_ITEM_TOOLS, ...BOT_FILE_TOOLS, 'mcp_servers', 'get_profile', 'files_attach', 'make_image', 'preview_applet', 'publish_applet', 'read', 'read_applet', 'report_bug', 'running_list', 'show_card', ...BOT_SUBAGENT_TOOLS, 'tool_catalogue', 'model_list', 'remind', 'watch_start', ...EVERY_BOT_WORK].sort() }, budget: { maxTurns: 5, maxWallMs: BOT_TURN_WINDOW_MS } })
    expect(store.counters(activation.id).activeMs).toBe(BOT_TURN_WINDOW_MS)
    // An ungranted tool in a run is refused and asked for once (Bot Phase 1 §5.4); the run goes on.
    expect(prepared.authority.check({ kind: 'builtin', tool: 'search', nativeName: 'grep', args: { path: root } })).toMatchObject({ ok: false, refused: { askId: expect.stringMatching(/^esc_/) } })
    // The tool the revision keeps still works in its files folder.
    expect(prepared.authority.check({ kind: 'builtin', tool: 'read', nativeName: 'read', args: { path: join(root, 'a.md') } })).toEqual({ ok: true })
    expect(bots.getActivation(activation.id).status).toBe('running')
  })

  it('the run\'s terminal event settles the dispatch on any path; the final message lands afterwards', async () => {
    const activation = await bots.activate({ botId: 'site-editor', input: 'go', clientRequestId: 'c1' })
    const payload = turnStart(store.dispatch(activation.id, 1)!.runId!)
    bots.prepare(payload)
    clock += 5_000
    finish(payload.runId)
    bots.settleRun(payload.runId)
    expect(bots.getActivation(activation.id)).toMatchObject({ status: 'done', result: '', counters: { activeMs: 5_000 } })
    bots.settle(payload, { text: 'Done.' })
    expect(bots.getActivation(activation.id).result).toBe('Done.')
    // Settlement is not evidence that the processes are gone.
    expect(store.get('SELECT exit_at FROM bot_dispatches WHERE activation_id = ?', activation.id)).toEqual({ exit_at: null })
  })

  it('runs of a bot run at once, with no count; one ending leaves the others running', async () => {
    const first = await bots.activate({ botId: 'site-editor', input: 'one', clientRequestId: 'c1' })
    const others = []
    for (const id of ['c2', 'c3', 'c4', 'c5']) others.push(await bots.activate({ botId: 'site-editor', input: id, clientRequestId: id }))
    for (const other of others) expect(other).toMatchObject({ status: 'running', threadId: expect.any(String) })
    const payload = turnStart(store.dispatch(first.id, 1)!.runId!)
    bots.prepare(payload)
    finish(payload.runId, 'failed')
    bots.settle(payload, {})
    expect(bots.getActivation(first.id)).toMatchObject({ status: 'failed', endReason: 'failed' })
    for (const other of others) expect(bots.getActivation(other.id).status).toBe('running')
  })

  it('a tool call cut off without an outcome pauses the activation until the owner checks it', async () => {
    const activation = await bots.activate({ botId: 'site-editor', input: 'go', clientRequestId: 'c1' })
    const payload = turnStart(store.dispatch(activation.id, 1)!.runId!)
    bots.prepare(payload)
    runs.markStarting(payload.runId)
    runs.markRunning(payload.runId)
    const attemptId = runs.getRun(payload.runId)!.activeAttemptId!
    const now = new Date(clock).toISOString()
    runs.tools.start({ invocationId: 'inv-edit', runId: payload.runId, attemptId, tool: 'edit', argsDigest: 'd', now })
    runs.tools.start({ invocationId: 'inv-read', runId: payload.runId, attemptId, tool: 'read_file', argsDigest: 'd', now })
    runs.markTerminal(payload.runId, 'interrupted')
    bots.settle(payload, {})
    expect(bots.getActivation(activation.id)).toMatchObject({
      status: 'paused',
      endReason: 'unknown_calls',
      unknownCalls: [{ runId: payload.runId, invocationId: 'inv-edit', tool: 'edit', role: 'main', acknowledged: false }]
    })
  })

  it('when bots.db cannot be read, a known bot thread stays read-only and other threads are left alone', async () => {
    const activation = await bots.activate({ botId: 'site-editor', input: 'go', clientRequestId: 'c1' })
    const reader = new BotEngine(engineHost)
    store.close()
    // The name is in bots.db too; the id still names the bot in the refusal.
    expect(reader.ownerOf(activation.threadId!)).toBe('site-editor')
    expect(reader.roleOf(activation.threadId!)).toBe('activation')
    expect(reader.ownerOf('person-thread')).toBeUndefined()
    expect(reader.roleOf('person-thread')).toBeUndefined()
    store = new BotStore({ profileHome: profile, clock: () => clock })
  })
})

describe('activation requests', () => {
  it('two deliveries of one request at the same time give one activation, and no error', async () => {
    publish()
    approve()
    const input = { botId: 'site-editor', input: 'Fix it', clientRequestId: 'c2' }
    // The second delivery reads no activation yet, then finds the first one's at its insert.
    const byKey = store.activationByKey.bind(store)
    let reads = 0
    vi.spyOn(store, 'activationByKey').mockImplementation((key) => (++reads === 1 ? undefined : byKey(key)))
    const [a, b] = await Promise.all([bots.activate(input), bots.activate(input)])
    expect(a.id).toBe(b.id)
    expect(store.listActivations('site-editor')).toHaveLength(1)
  })
})

describe('its look and face picture (self-profile)', () => {
  /** A real 1 px PNG. */
  const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')
  /** A PNG's chunks, each checked against its CRC, so the saved file is one a program can open. */
  const chunks = (png: Buffer) => {
    const found: Array<{ type: string; data: string }> = []
    for (let at = 8; at < png.length;) {
      const length = png.readUInt32BE(at)
      const typed = png.subarray(at + 4, at + 8 + length)
      expect(png.readUInt32BE(at + 8 + length)).toBe(crc32(typed))
      found.push({ type: typed.toString('latin1', 0, 4), data: typed.subarray(4).toString('hex') })
      at += 12 + length
    }
    return found
  }
  /** The key the app draws a look's picture from: its look, then the view, size and art version. */
  const keyOf = (look: Parameters<typeof faceLookKey>[0]) => `${faceLookKey(look)}full|512|art1`

  /**
   * The bot writes in its files folder, and the service that saves the picture is not sandboxed: a link it plants at
   * the temporary path or at face.png must never be written (or read) through. A file symlink needs Developer Mode on
   * Windows, and no other link there can point at a file, so without it the test is skipped and its name says why.
   */
  it.skipIf(!SYMLINKS)(`a link planted at the temporary file or at face.png is never followed${SYMLINKS ? '' : ' (skipped: this computer cannot create symlinks without a privilege)'}`, () => {
    publish()
    const outside = join(base, 'authorized_keys')
    writeFileSync(outside, 'ssh-ed25519 KEEP')
    const pictures = new BotFacePictures(() => root, () => 'fixed')
    // At the temporary file's name: the save refuses, and leaves the link and its target as they were.
    symlinkSync(outside, join(root, '.face.png.fixed.tmp'))
    expect(() => pictures.save('site-editor', 'v1', PNG)).toThrow()
    expect(readFileSync(outside, 'utf8')).toBe('ssh-ed25519 KEEP')
    expect(lstatSync(join(root, '.face.png.fixed.tmp')).isSymbolicLink()).toBe(true)
    rmSync(join(root, '.face.png.fixed.tmp'))
    // At a name a bot could guess (the process id): the engine's own save leaves it alone.
    symlinkSync(outside, join(root, `face.png.${process.pid}.tmp`))
    bots.saveFacePicture('site-editor', 'v1', PNG)
    expect(readFileSync(outside, 'utf8')).toBe('ssh-ed25519 KEEP')
    rmSync(join(root, 'face.png'))
    // At face.png: it is no picture, and the save replaces the link itself.
    symlinkSync(outside, join(root, 'face.png'))
    expect(pictures.current('site-editor')).toBeUndefined()
    pictures.save('site-editor', 'v1', PNG)
    expect(readFileSync(outside, 'utf8')).toBe('ssh-ed25519 KEEP')
    expect(lstatSync(join(root, 'face.png')).isFile()).toBe(true)
    expect(pictures.current('site-editor')?.key).toBe('v1')
  })

  it('its profile names its secrets and devices from the host, and its grant once approved', async () => {
    publish()
    const home = bots.ensureHome('site-editor', 'Site editor')
    // Only the secrets its home thread may use, by name: the vault's own filter, as the profile service wires it.
    engineHost.secretsHeld = (threadId) => (threadId === home ? [{ name: 'GITHUB_TOKEN', label: 'GitHub' }] : [])
    expect(bots.tools.profile!('site-editor')).toMatchObject({ name: 'Site editor', look: { colour: 'teal', accessory: 'cap' }, secrets: [{ name: 'GITHUB_TOKEN', label: 'GitHub' }], filesFolder: root })
    expect(bots.tools.profile!('site-editor').allowed).toBeUndefined()
    approve()
    expect(bots.tools.profile!('site-editor').allowed).toBeDefined()
  })
})
