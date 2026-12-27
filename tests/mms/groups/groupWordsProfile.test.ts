/**
 * A bot's Group turn through the whole service: the real bot engine, orchestrator, thread store, search index and run
 * database. Only the runtime is scripted (`ClaudeSubscriptionProviderService.chat`); that Claude Code and Codex write no
 * session of such a turn is `unwrittenSessions.test.ts`'s. Every file of the profile is searched for the words, byte by
 * byte, also after a restart. A private notice on the same bot is found, which shows that the search finds what is there.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { BotMemoryStore } from '../../../src/mms/bots/memory/BotMemoryStore'
import { botManifestDigest } from '../../../src/mms/bots/grants/compile'
import { engineGroupTurns } from '../../../src/mms/groups/bots/engineTurns'
import { GroupBotBridge } from '../../../src/mms/groups/bots/GroupBotBridge'
import { fileBridgeStore } from '../../../src/mms/groups/bots/savedReplies'
import { CHAT_CAPABILITY } from '../../../src/shared/chats'
import { GROUP_BOT_METHODS } from '../../../src/shared/groups'
import { setSharedShellPath } from '../../../src/mms/harness/shellPath'
import { MousseMainService } from '../../../src/mms/MousseMainService'
import { withBuiltInAgents } from '../../../src/mms/run/testkit/harness'
import { ProviderAuthService } from '../../../src/mms/providers/ProviderAuthService'
import type { ClaudeSubscriptionProviderService } from '../../../src/mms/harness/vendors/claude/ClaudeSubscriptionProviderService'
import { osVault } from '../../fixtures/osVault'

const vault = osVault()
vi.mock('../../../src/mms/providers/secretCodec', async (original) => ({ ...(await original<object>()), createSecretCodec: () => vault }))

const build = vi.hoisted(() => ({ groups: true }))
vi.mock('../../../src/shared/groupsPreview', () => ({ get GROUPS_PREVIEW() { return build.groups } }))

type Chat = ClaudeSubscriptionProviderService['chat']
const hex = (c: string) => c.repeat(32)
let home: string
let main: MousseMainService
let bots: any
let store: any
let seen: Array<Parameters<Chat>[0]>
/** What the scripted runtime says instead, when set. */
let seenAnswer: string | undefined

async function open() {
  main = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'test' })
  withBuiltInAgents(main.providerInstances)
  vi.spyOn(main.harness, 'checkPolicy').mockReturnValue({ ok: true })
  vi.spyOn(main.harness, 'nativeToolNames').mockReturnValue({ ok: true, names: [] } as never)
  // Says a note, thinks, calls a tool with more output than a row holds, and answers with the words it was given.
  vi.spyOn(main.claudeSubscription, 'chat').mockImplementation(async (input) => {
    seen.push(input)
    if (seenAnswer) { input.onText(seenAnswer); return seenAnswer }
    const word = /canary-\w+/.exec(input.prompt)?.[0] ?? 'none'
    input.onThinking?.(`thinking of ${word}`)
    input.onText(`Looking for ${word}.`)
    input.onTool?.({ phase: 'start', callId: 'c1', title: 'web_search', toolName: 'web_search', input: { query: word } } as never)
    input.onTool?.({ phase: 'complete', callId: 'c1', title: 'web_search', toolName: 'web_search', input: { query: word }, response: `${word} `.repeat(20_000) } as never)
    input.onTextSeparator?.(`Looking for ${word}.`.length, '\n\n')
    input.onText(`Looking for ${word}.\n\nFound ${word}`)
    return `Looking for ${word}.\n\nFound ${word}`
  })
  bots = main.personalBots
  bots.host.models = { resolve: async () => ({ selection: { instanceId: 'claude', model: 'opus' } }), markLimited: () => {} }
  store = (main as any).botStore
  await main.start()
}

beforeAll(async () => {
  home = mkdtempSync(join(realpathSync(tmpdir()), 'mousse-group-words-'))
  seen = []
  setSharedShellPath({ entries: [], source: 'login_shell' })
  vi.spyOn(ProviderAuthService.prototype, 'init').mockResolvedValue(undefined)
  await open()
  const definition = { format: 2, id: 'inv', name: 'Inv', description: 't', look: { colour: 'coral', accessory: 'none' }, owner: { kind: 'person', id: 'self' }, placement: { kind: 'this_computer' }, role: 'test', main: { key: 'main', title: 'Main', agent: { instructions: '' }, model: { mode: 'auto' } }, context: [], triggers: { manual: true }, permissions: { tools: [], appTools: [], mcp: [], skills: [], workspace: null, budget: { maxActiveMs: 60_000 }, audience: 'owner' } }
  const draft = bots.save(definition)
  bots.publish('inv', draft.draftHash)
  bots.approve('inv', botManifestDigest(definition.permissions as never))
}, 60_000)

afterAll(async () => {
  await main?.stop()
  setSharedShellPath(undefined)
  vi.restoreAllMocks()
  rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
})

const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => { const path = join(dir, name); return statSync(path).isDirectory() ? files(path) : [path] })
const onDisk = (word: string) => files(home).filter((path) => readFileSync(path).includes(word)).map((path) => relative(home, path).replaceAll('\\', '/'))
const ask = (word: string, n = '1') => engineGroupTurns({ engine: bots, store, timeoutMs: 20_000, replyWaitMs: 200 }).mention({ mousseBotId: 'inv', groupBotId: hex('b'), groupId: hex('a'), channelId: hex('c'), messageId: hex(n), memberId: hex('e'), text: `Where is ${word}?` })
const saved = async () => { await main.threads.flushSearchIndex(); main.threads.finishBackgroundSaves() }

it('answers with nothing of it readable in any file, also after a restart, while a private notice is kept as before', async () => {
  await bots.receiveBotMessage({ botId: 'inv', from: { node: 'node-1', botId: hex('e'), name: 'x', chain: 0 }, message: 'canary-private', messageId: hex('7'), device: { limit: 'ask' }, origin: 'webhook' })
  await vi.waitFor(() => expect(store.lastEndedActivation('inv')?.status).toBe('done'), { timeout: 15_000 })

  expect(await ask('canary-group')).toEqual({ reply: 'Found canary-group' })
  await saved()
  const group = store.groupsThread('inv')
  // The thread it ran on knows that messages were, not what they were.
  const rows = main.threads.loadThreadData(group).messages
  expect(rows.length).toBeGreaterThan(1)
  expect(seen.at(-1)).toMatchObject({ unwritten: true, threadId: group })
  expect(seen[0]!.unwritten).toBeUndefined()
  expect(onDisk('canary-group')).toEqual([])

  await main.stop()
  expect(onDisk('canary-group')).toEqual([])
  await open()
  expect(main.threads.loadThreadData(group).messages.map((m) => m.content).join('')).toBe('')
  expect(await ask('canary-group')).toEqual({ reply: 'Found canary-group' })
  expect(await ask('canary-second', '2')).toEqual({ reply: 'Found canary-second' })
  // It brings nothing of the turn before it.
  expect(JSON.stringify([seen.at(-1)!.prompt, seen.at(-1)!.history])).not.toContain('canary-group')
  await saved()
  expect([onDisk('canary-group'), onDisk('canary-second')]).toEqual([[], []])
  const kept = onDisk('canary-private')
  expect(kept.some((path) => path.endsWith('thread.db') || path.endsWith('thread.db-wal'))).toBe(true)
  expect(kept.some((path) => path.includes('bots.db'))).toBe(true)
}, 60_000)

it('has the Group bridge forget with the bot: a post that waits is not kept with what was forgotten', () => {
  const kept = (main as any).groupBotReplies
  const binding = { groupId: hex('a'), botId: hex('b'), mousseBotId: 'inv', allowed: [] }
  const waits = (opId: string, text: string, mousseBotId = 'inv') => ({ opId, channelId: hex('c'), memberId: hex('e'), mousseBotId, text, dispatched: false })
  kept.save(binding, { handled: [], pending: [waits('one', 'The code is canary-code.'), waits('two', 'Hello.'), waits('three', 'canary-code of another bot', 'other')] })
  store.cutGroupWords('inv', (text: string) => text.replaceAll('canary-code', '[removed]'))
  const { pending } = kept.load(binding)
  expect(pending).toMatchObject([{ opId: 'one', cut: true }, { opId: 'two', text: 'Hello.' }, { opId: 'three', text: 'canary-code of another bot' }])
  expect(pending[0].text ?? pending[0].sealed).toBeUndefined()
})

describe('when the owner has the bot forget a password', () => {
  // As the owner's Forget calls it (`bots.memory.forget`); the entry is one the bot saved before.
  const PASSWORD = 'canary"pass\\word'
  const binding = () => ({ groupId: hex('a'), botId: hex('b'), mousseBotId: 'inv', allowed: [hex('e')] })
  const bridgeStore = () => (main as any).groupBotReplies
  const remember = () => {
    const saved = new BotMemoryStore({ db: store.db }).save('inv', { lane: 'owner_ui', kind: 'owner', text: 'Alarm code', secret: PASSWORD })
    if ('error' in saved) throw new Error(JSON.stringify(saved))
    return saved.id
  }
  /** The bot said it in a Group, and the post of that waits. */
  const waits = async (n: string) => {
    seenAnswer = `The code is ${PASSWORD}.`
    try {
      expect(await ask('canary-asked', n)).toEqual({ reply: seenAnswer })
    } finally {
      seenAnswer = undefined
    }
    bridgeStore().save(binding(), { handled: [], pending: [{ opId: `post-${n}`, channelId: hex('c'), memberId: hex('e'), messageId: hex(n), mousseBotId: 'inv', text: `The code is ${PASSWORD}.`, dispatched: false }] })
  }
  const said = (n: string) => engineGroupTurns({ engine: bots, store }).said!({ groupBotId: hex('b'), groupId: hex('a'), messageId: hex(n), memberId: hex('e') })!.replies

  it('is gone from the bot’s record and from the post that waits, with nobody signed in and no Group read', async () => {
    const id = remember()
    await waits('3')
    expect((main as any).groupBotBridge.running.size).toBe(0)
    bots.host.memory.forget('inv', id)
    expect(said('3')).toEqual(['The code is [removed at your request].'])
    expect(JSON.stringify(bridgeStore().load(binding()))).not.toContain('canary')
    expect(bridgeStore().load(binding()).pending).toMatchObject([{ opId: 'post-3', cut: true }])
  })

  it('is not forgotten by halves: when the post can’t be saved without it, nothing is, and the owner hears so', async () => {
    const id = remember()
    await waits('4')
    const save = vi.spyOn(bridgeStore(), 'save').mockImplementation(() => { throw new Error('disk full') })
    expect(() => bots.host.memory.forget('inv', id)).toThrow()
    save.mockRestore()
    expect(said('4')).toEqual([`The code is ${PASSWORD}.`])
    bots.host.memory.forget('inv', id)
    expect(said('4')).toEqual(['The code is [removed at your request].'])
    expect(JSON.stringify(bridgeStore().load(binding()))).not.toContain('canary')
  })

  it('is not forgotten by halves either when the bot’s own record fails after the post was saved without it', async () => {
    const id = remember()
    await waits('5')
    const before = bridgeStore().load(binding())
    store.db.database.exec("CREATE TRIGGER late BEFORE INSERT ON bot_journal WHEN NEW.kind = 'redaction' BEGIN SELECT RAISE(ABORT, 'late'); END")
    try {
      expect(() => bots.host.memory.forget('inv', id)).toThrow()
    } finally {
      store.db.database.exec('DROP TRIGGER late')
    }
    expect(said('5')).toEqual([`The code is ${PASSWORD}.`])
    expect(bridgeStore().load(binding()).pending).toMatchObject([{ opId: 'post-5', text: before.pending[0].text }])
    expect(bridgeStore().load(binding()).pending[0].cut).toBeUndefined()
    bots.host.memory.forget('inv', id)
    expect(said('5')).toEqual(['The code is [removed at your request].'])
    expect(JSON.stringify(bridgeStore().load(binding()))).not.toContain('canary')
  })

  it('is gone from a post on its way too: the poll that works on it saves it without', async () => {
    const id = remember()
    await waits('a')
    // The poll's next save is of its own copy: that the bot is listed again takes `revoked` off. Then the Group can't be reached.
    bridgeStore().save(binding(), { handled: [], revoked: true, pending: [{ ...bridgeStore().load(binding()).pending[0], dispatched: true }] })
    let reached!: () => void
    let offer!: () => void
    const waiting = new Promise<void>((done) => { reached = done })
    const offered = new Promise<string[]>((done) => { offer = () => done([...GROUP_BOT_METHODS]) })
    const capabilities = vi.spyOn((main as any).groups, 'capabilities').mockImplementation(() => { reached(); return offered })
    const call = vi.spyOn((main as any).groups, 'call').mockImplementation(async (method) => {
      if (method === 'groups.bots.list' || method === 'groups.info') return { bots: [{ botId: hex('b') }], channels: [], members: [] }
      throw Object.assign(new Error('offline'), { code: 'unavailable' })
    })
    try {
      const poll = (main as any).groupBotBridge.poll(binding()).catch(() => undefined)
      await waiting
      bots.host.memory.forget('inv', id)
      offer()
      await poll
    } finally {
      capabilities.mockRestore()
      call.mockRestore()
    }
    const after = bridgeStore().load(binding())
    expect(after.revoked).toBeUndefined()
    expect(after.pending).toMatchObject([{ opId: 'post-a', cut: true }])
    expect(JSON.stringify(after)).not.toContain('canary')
  })

  it('is gone in a build without Groups as well, wholly or not at all, also after restarts, with no bridge there', async () => {
    const id = remember()
    await waits('b')
    const folder = dirname(files(home).find((path) => path.includes('bot-bridge'))!)
    const { sealed: _sealed, ...post } = bridgeStore().load(binding()).pending[0]
    const other = { ...post, opId: 'other-bot', mousseBotId: 'other' }
    bridgeStore().save({ ...binding(), botId: hex('9') }, { handled: [hex('8')], cursor: '7', pending: [other] })
    const bindings = join(dirname(folder), 'bot-bindings.json')
    await main.stop()
    writeFileSync(bindings, JSON.stringify({ v: 1, bindings: [binding()] }))
    // Left by an earlier version, which wrote the words as they are.
    const old = { ...binding(), botId: hex('f') }
    writeFileSync(join(folder, `${hex('a')}-${hex('f')}.json`), JSON.stringify({ handled: [], pending: [{ ...other, opId: 'old', mousseBotId: 'inv' }] }))
    const [kept, untouched] = [readFileSync(bindings, 'utf8'), readFileSync(join(folder, `${hex('a')}-${hex('9')}.json`), 'utf8')]
    const plain = () => readdirSync(folder).filter((file) => readFileSync(join(folder, file), 'utf8').includes('canary'))
    expect(plain()).toEqual([`${hex('a')}-${hex('f')}.json`])
    const posts = () => [binding(), old].map((one) => bridgeStore().load(one).pending[0])
    const restart = async () => { await main.stop(); await open() }
    build.groups = false
    try {
      await open()
      expect((main as any).groupBotBridge).toBeUndefined()
      expect(plain()).toEqual([])
      expect(posts().map((post) => post.text)).toEqual([`The code is ${PASSWORD}.`, `The code is ${PASSWORD}.`])

      store.db.database.exec("CREATE TRIGGER late BEFORE INSERT ON bot_journal WHEN NEW.kind = 'redaction' BEGIN SELECT RAISE(ABORT, 'late'); END")
      expect(() => bots.host.memory.forget('inv', id)).toThrow()
      store.db.database.exec('DROP TRIGGER late')
      await restart()
      expect(said('b')).toEqual([`The code is ${PASSWORD}.`])
      expect(posts().map(({ text, cut }) => [text, cut])).toEqual([[`The code is ${PASSWORD}.`, undefined], [`The code is ${PASSWORD}.`, undefined]])

      bots.host.memory.forget('inv', id)
      await restart()
      expect(said('b')).toEqual(['The code is [removed at your request].'])
      expect(posts().map(({ text, sealed, cut }) => [text, sealed, cut])).toEqual([[undefined, undefined, true], [undefined, undefined, true]])
      // Of another bot, and what is bound: as they were.
      expect(readFileSync(join(folder, `${hex('a')}-${hex('9')}.json`), 'utf8')).toBe(untouched)
      expect(readFileSync(bindings, 'utf8')).toBe(kept)
    } finally {
      build.groups = true
      rmSync(bindings)
      await restart()
    }
  }, 60_000)

  it('binds no Group bot in a build without Groups, where its channels can’t be noted, and still lets its people be taken off', async () => {
    await main.stop()
    build.groups = false
    try {
      await open()
      const call = vi.spyOn((main as any).groups, 'call').mockResolvedValue({ bots: [{ botId: hex('b') }] })
      const { profileId } = main as any
      const window = { connection: { id: 'w', clientType: 'gui', capabilities: new Set([CHAT_CAPABILITY]), binding: { profileId, epoch: 1 } } }
      const set = (allowed: string[]) => (main as any).domains.dispatch(window, 'groups.bots.bindings.set', { ...binding(), allowed })
      const bound = () => (main as any).groupBotBindings.list()
      await expect(set([hex('e')])).rejects.toMatchObject({ code: 'unavailable' })
      expect(bound()).toEqual([])
      ;(main as any).groupBotBindings.set(binding())
      await set([])
      expect(bound()).toEqual([{ ...binding(), allowed: [] }])
      ;(main as any).groupBotBindings.remove(hex('a'), hex('b'))
      call.mockRestore()
    } finally {
      build.groups = true
      await main.stop()
      await open()
    }
  }, 60_000)
})

/** A thread's `meta.json` as a damage leaves it. */
const damages = [
  ['cut short', 'short', (path: string) => writeFileSync(path, '{"id":')],
  ['an empty object', 'object', (path: string) => writeFileSync(path, '{}')],
  ['without its mark', 'unmarked', (path: string) => { const { unwritten: _mark, ...rest } = JSON.parse(readFileSync(path, 'utf8')); writeFileSync(path, JSON.stringify(rest)) }],
  ['missing', 'missing', (path: string) => rmSync(path)]
] as const
/** Damages the Groups thread while Mousse is stopped; its place in the list of threads loses the mark too. Returns what repairs it. */
function damaged(damage: (path: string) => void, metaPath: string, group: string) {
  const good = readFileSync(metaPath)
  damage(metaPath)
  const index = files(home).find((path) => path.endsWith('threads-index.json') && readFileSync(path, 'utf8').includes(group))!
  writeFileSync(index, JSON.stringify(JSON.parse(readFileSync(index, 'utf8')).map(({ unwritten: _mark, ...entry }: { unwritten?: true }) => entry)))
  return () => writeFileSync(metaPath, good)
}
let sent = 0
const mention = (word: string) => engineGroupTurns({ engine: bots, store, timeoutMs: 20_000, replyWaitMs: 200 }).mention({ mousseBotId: 'inv', groupBotId: hex('b'), groupId: hex('a'), channelId: hex('c'), messageId: (++sent).toString(16).padStart(32, 'd'), memberId: hex('e'), text: `Where is ${word}?` })

// The thread's details are made again, with the mark, and the turn runs (`ThreadDataStore.executionMeta`).
it.each(damages)('puts no word of a new Group turn on disk when its thread’s meta.json is %s', async (_how, name, damage) => {
  const group = store.groupsThread('inv')
  const metaPath = join(main.threads.getThreadDir(group), 'meta.json')
  await main.stop()
  const repair = damaged(damage, metaPath, group)
  await open()
  const word = `canary-${name}`
  expect(await mention(word)).toEqual({ reply: `Found ${word}` })
  expect(JSON.parse(readFileSync(metaPath, 'utf8'))).toMatchObject({ id: group, unwritten: true, botOwned: true })
  await saved()
  await main.stop()
  expect(onDisk(word)).toEqual([])
  repair()
  await open()
}, 60_000)

// A turn that was under way skips that check, as it has its thread already.
it.each(damages)('nor of one that goes on after a restart, when it is %s, also once something else rewrote it', async (_how, name, damage) => {
  const group = store.groupsThread('inv')
  const metaPath = join(main.threads.getThreadDir(group), 'meta.json')
  const word = `canary-on${name}`
  vi.mocked(main.claudeSubscription.chat).mockImplementationOnce((input) => new Promise((_resolve, reject) => { seen.push(input); input.signal?.addEventListener('abort', () => reject(new Error('stopped'))) }))
  void mention(word).catch(() => undefined)
  await vi.waitFor(() => expect(seen.at(-1)!.prompt).toContain(word), { timeout: 15_000 })
  await main.stop()
  const repair = damaged(damage, metaPath, group)
  const turns = seen.length
  await open()
  main.threads.setThreadLastReply(group, word)
  main.threads.updateThreadMeta(group, { name: 'Renamed' } as never)
  await vi.waitFor(() => expect(store.laneActivations('inv', 'chat', ['queued', 'running'])).toEqual([]), { timeout: 20_000 })
  await saved()
  main.threads.mutateThreadData(group, (now) => ({ messages: [...now.messages, { id: `late-${name}`, role: 'assistant', content: word, timestamp: new Date().toISOString() }] }) as never)
  await saved()
  await main.stop()
  // It went on, once, and nothing that had ended was asked again.
  expect(seen.slice(turns).map((input) => input.prompt.includes(word))).toEqual([true])
  expect(onDisk(word)).toEqual([])
  repair()
  await open()
}, 60_000)

it('asks the model nothing of a Group turn cut off by a restart into a build without Groups, answers private notices there, and goes on with it once Groups are back', async () => {
  vi.mocked(main.claudeSubscription.chat).mockImplementationOnce((input) => new Promise((_resolve, reject) => { seen.push(input); input.signal?.addEventListener('abort', () => reject(new Error('stopped'))) }))
  void mention('canary-held').catch(() => undefined)
  await vi.waitFor(() => expect(seen.at(-1)!.prompt).toContain('canary-held'), { timeout: 15_000 })
  const held = store.laneActivations('inv', 'chat', ['running'])[0].id
  await main.stop()
  const turns = seen.length
  const askedFor = (word: string) => seen.slice(turns).filter((input) => input.prompt.includes(word)).length
  build.groups = false
  try {
    await open()
    await expect(mention('canary-refused')).rejects.toMatchObject({ code: 'groups_off' })
    // The same side of the chat, so it runs after anything of the Group's that would.
    await bots.receiveBotMessage({ botId: 'inv', from: { node: 'node-1', botId: hex('e'), name: 'x', chain: 0 }, message: 'canary-meanwhile', messageId: hex('6'), device: { limit: 'ask' }, origin: 'webhook' })
    await vi.waitFor(() => expect(store.lastEndedActivation('inv')).toMatchObject({ status: 'done', result: 'Found canary-meanwhile' }), { timeout: 15_000 })
    expect([askedFor('canary-held'), askedFor('canary-refused'), askedFor('canary-meanwhile')]).toEqual([0, 0, 1])
    expect(store.activation(held)).toMatchObject({ status: 'paused', endedAt: null })
    await saved()
    await main.stop()
    expect([onDisk('canary-held'), onDisk('canary-refused')]).toEqual([[], []])
  } finally {
    build.groups = true
  }
  await open()
  await vi.waitFor(() => expect(store.activation(held)?.status).toBe('done'), { timeout: 15_000 })
  expect(askedFor('canary-held')).toBe(1)
}, 60_000)

it('answers its private notices again when their thread’s meta.json is cut short, and keeps what was said there', async () => {
  const say = async (n: string) => {
    await bots.receiveBotMessage({ botId: 'inv', from: { node: 'node-1', botId: hex('e'), name: 'x', chain: 0 }, message: `canary-notice${n}`, messageId: hex(n), device: { limit: 'ask' }, origin: 'webhook' })
    await vi.waitFor(() => expect(store.laneActivations('inv', 'chat', ['queued', 'running'])).toEqual([]), { timeout: 15_000 })
  }
  await say('8')
  const thread = store.noticesThread('inv')
  const metaPath = join(main.threads.getThreadDir(thread), 'meta.json')
  const before = main.threads.loadThreadData(thread).messages.length
  const { id, name, createdAt } = JSON.parse(readFileSync(metaPath, 'utf8'))
  await main.stop()
  writeFileSync(metaPath, '{"id":')
  await open()
  const turns = seen.length
  await say('9')
  expect(seen.slice(turns).map((input) => input.prompt.includes('canary-notice9'))).toEqual([true])
  expect(store.lastEndedActivation('inv')).toMatchObject({ status: 'done' })
  expect(JSON.parse(readFileSync(metaPath, 'utf8'))).toMatchObject({ id, name, createdAt })
  expect(JSON.parse(readFileSync(metaPath, 'utf8')).unwritten).toBeUndefined()
  expect(readFileSync(`${metaPath}.damaged`, 'utf8')).toBe('{"id":')
  expect(main.threads.loadThreadData(thread).messages.length).toBeGreaterThan(before)
  await saved()
  expect(onDisk('canary-notice9').length).toBeGreaterThan(0)
}, 60_000)

// As an earlier version left the profile: the turn that met the damaged file stopped (`reconcile_failed`), the bridge waits
// for it, and nothing was repaired. Over the real bridge and its file, as the app wires them; only the Group is scripted.
it('answers a new mention at once beside a turn that stopped for its owner, and leaves that one as it is', async () => {
  const group = store.groupsThread('inv')
  const metaPath = join(main.threads.getThreadDir(group), 'meta.json')
  const binding = { groupId: hex('a'), botId: hex('b'), mousseBotId: 'inv', allowed: [hex('e')] }
  const mentions: Array<{ cursor: string; channelId: string; messageId: string; memberId: string; sequence: string; text: string }> = []
  const say = (text: string) => mentions.push({ cursor: String(mentions.length + 1), channelId: hex('c'), messageId: (0xfeed00 + mentions.length).toString(16).padStart(32, '0'), memberId: hex('e'), sequence: String(mentions.length + 1), text })
  const posted: string[] = []
  const call = async (method: string, input: Record<string, string>) => {
    if (method === 'groups.bots.mentions') return { mentions: mentions.filter((m) => Number(m.cursor) > Number(input.after ?? 0)) }
    if (method === 'groups.channels.info') return { isGeneral: true, adminsOnly: false, botIds: [], memberIds: [] }
    if (method === 'groups.info') return { bots: [{ botId: hex('b') }], channels: [], members: [] }
    if (method === 'groups.history') return { messages: mentions.filter((m) => Number(m.sequence) < Number(input.before)) }
    if (method === 'groups.bots.reply') { posted.push(input.text!); return {} }
    throw new Error(method)
  }
  const kept = join(home, 'bridge-of-an-earlier-version')
  // The app's own limits, so waiting for the stopped turn would take ten minutes.
  const bridge = () => new GroupBotBridge({ call: call as never, capabilities: async () => [...GROUP_BOT_METHODS, 'groups.channels.info'] }, engineGroupTurns({ engine: bots, store, replyWaitMs: 200 }), fileBridgeStore(kept, {}, () => vault))
  const waiting = () => JSON.parse(readFileSync(join(kept, readdirSync(kept)[0]!), 'utf8')).asking as Array<{ messageId: string }>

  vi.mocked(main.claudeSubscription.chat).mockImplementationOnce((input) => new Promise((_resolve, reject) => { seen.push(input); input.signal?.addEventListener('abort', () => reject(new Error('stopped'))) }))
  // The scripted bot repeats the first canary it is shown, and a later turn is shown this message too.
  say('Where is stalled-word?')
  void bridge().poll(binding).catch(() => undefined)
  await vi.waitFor(() => expect(seen.at(-1)!.prompt).toContain('stalled-word'), { timeout: 15_000 })
  const stuck = store.laneActivations('inv', 'chat', ['running'])[0].id
  await main.stop()
  const db = new DatabaseSync(files(home).find((path) => path.endsWith('bots.db'))!)
  db.prepare("UPDATE bot_activations SET status = 'paused', end_reason = 'reconcile_failed', ended_at = NULL WHERE id = ?").run(stuck)
  db.close()
  writeFileSync(metaPath, '{"id":')
  await open()
  const turns = seen.length
  say('Where is canary-after?')
  const after = bridge()
  const started = Date.now()
  await after.poll(binding).catch(() => undefined)
  expect(posted).toEqual(['Found canary-after'])
  expect(Date.now() - started).toBeLessThan(15_000)
  // Neither asked again, nor taken up, nor given up: its owner still decides.
  for (let n = 0; n < 2; n++) await after.poll(binding).catch(() => undefined)
  expect(seen.slice(turns).map((input) => input.prompt.lastIndexOf('canary-after') > input.prompt.lastIndexOf('stalled-word'))).toEqual([true])
  expect(posted).toEqual(['Found canary-after'])
  expect(store.activation(stuck)).toMatchObject({ status: 'paused', endReason: 'reconcile_failed', endedAt: null })
  expect(waiting().map((one) => one.messageId)).toEqual([mentions[0]!.messageId])
  await saved()
  expect([onDisk('stalled-word'), onDisk('canary-after')]).toEqual([[], []])
}, 90_000)

// Archived with its bot, and its file can't be read or is another thread's: only a thread known as archived is brought back.
it.each([['can’t be read now', (path: string) => { rmSync(path); mkdirSync(path) }, (path: string) => rmSync(path, { recursive: true })], ['is another thread’s', (path: string) => writeFileSync(path, JSON.stringify({ id: 'other', name: 'Other' })), () => {}]] as const)('leaves the details of an archived thread as they are when the file %s', (_how, damage, clear) => {
  const thread = store.noticesThread('inv')
  const metaPath = join(main.threads.getThreadDir(thread), 'meta.json')
  main.threads.setThreadArchived(thread, true)
  const good = readFileSync(metaPath)
  damage(metaPath)
  const found = statSync(metaPath).isDirectory() ? undefined : readFileSync(metaPath, 'utf8')
  const open_ = () => bots.ensureNotices('inv', 'Inv', main.threads.lifecycleStore.get(thread)!.parentTaskId)
  expect(open_).toThrow()
  expect(statSync(metaPath).isDirectory() ? undefined : readFileSync(metaPath, 'utf8')).toBe(found)
  clear(metaPath)
  writeFileSync(metaPath, good)
  // Read again, it comes back as asked.
  expect(open_()).toBe(thread)
  expect(main.threads.getThread(thread)!.archivedAt).toBeUndefined()
})
