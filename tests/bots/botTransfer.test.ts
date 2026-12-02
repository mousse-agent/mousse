/**
 * End-to-end tests for transferring a personal bot between computers:
 * - Full BotTransferService export/import across two independent profiles (definition, prompt, look,
 *   permissions + disabled flags, chat history + reactions + readSeq + attachments + files + symlinks skipped,
 *   memory entries + FTS5 search, journal + seq remapping, open items, schedules + paused state, reminders,
 *   active turn quiescing, model slot matching/modelsNeedPick, source retirement, round-trip transfer back).
 * - Failure & rollback safety (corrupt SHA-256, thread ceiling refusal for fullTrust, idempotent import retry).
 * - BotRouter orchestration across local->remote, remote->local, remote->remote, mid-transfer offline rollback,
 *   marks migration, and allComputers() visibility states.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { newId, type NodeId } from '../../src/shared/net'
import type { RpcContext, RpcMethod } from '../../src/mms/net/contracts'
import { BotMemoryStore } from '../../src/mms/bots/memory/BotMemoryStore'
import { BotDeviceAccessStore } from '../../src/mms/bots/definitions/BotDeviceAccessStore'
import { BotMarksStore } from '../../src/mms/bots/marks/BotMarksStore'
import { OwnerAsks } from '../../src/mms/bots/ownerAsks'
import { BotRouter } from '../../src/mms/bridge/routed/BotRouter'
import { ROUTED_INLINE_MAX_BYTES } from '../../src/mms/bridge/routed/RoutedClient'
import { remoteBotMethods, type RemoteBotMethod } from '../../src/mms/bridge/remote/RemoteBots'
import { BOT_FULL_TRUST_PERMISSION } from '../../src/shared/bots/personal/manifest'
import type { BotModelOption } from '../../src/shared/bots/personal/methods'
import { BOT_TRANSFER_FORMAT_WITH_ASKS, BOT_TRANSFER_TTL_MS, type BotTransferImportResult } from '../../src/shared/bots/personal/transfer'
import type { HandlerContext } from '../../src/mms/protocol/handlers'
import { DomainRpcError } from '../../src/mms/protocol/domainRegistry'
import { qualifyId } from '../../src/shared/threadRef'
import { botFixture, createBot, finish, start, type BotFixture } from './botFixture'

const cleanups: Array<() => void> = []

/**
 * The fixture's threads as the app's thread store keeps them (`ThreadDataStore.ensureExecutionThread`): an archived
 * thread is not taken again under its key until it is brought back from Archived.
 */
function archivedThreadsStay(f: BotFixture): void {
  const ensure = f.host.threads.ensureExecutionThread
  f.host.threads.ensureExecutionThread = (key, ...rest) => {
    if (f.archived.includes(`thread:${key}`)) throw new Error('Execution thread identity or state changed')
    return ensure(key, ...rest)
  }
  f.host.threads.restoreArchived = (key) => {
    const at = f.archived.indexOf(`thread:${key}`)
    if (at < 0) return false
    f.archived.splice(at, 1)
    return true
  }
}

function makeProfile(options: { modelOptions?: BotModelOption[] } = {}) {
  const accessDir = mkdtempSync(join(tmpdir(), 'bot-transfer-access-'))
  const access = new BotDeviceAccessStore(accessDir)
  access.snapshot([], [])
  const fixture = botFixture({
    deviceAccess: access,
    realPurge: true,
    ...(options.modelOptions ? { modelOptions: async () => options.modelOptions! } : {})
  })
  const memory = new BotMemoryStore({ db: fixture.store.db })
  archivedThreadsStay(fixture)
  cleanups.push(() => {
    fixture.close()
    rmSync(accessDir, { recursive: true, force: true })
  })
  return { fixture, access, memory }
}

async function transferDirect(source: BotFixture, target: BotFixture, botId: string, transferId: string, options: { callerLimit?: 'full' | 'auto' | 'ask'; rewrite?: (bundle: Record<string, unknown>) => Record<string, unknown> } = {}) {
  const prepared = await stageTo(source, target, botId, transferId, options.rewrite)
  const committed = await target.bots.service.transferImportCommit(transferId, {
    bundleSize: prepared.bundleSize,
    bundleSha256: prepared.bundleSha256,
    fileCount: prepared.files.length,
    ...(options.callerLimit ? { callerLimit: options.callerLimit } : {})
  })
  const finalized = await source.bots.service.transferFinalize(botId, transferId, 'commit')
  return { prepared, committed: importedOf(committed), finalized }
}

/**
 * Prepares `botId` on the source and streams its bundle and files to the target's staging, in chunks. `rewrite`: the
 * bundle as another build would have written it (staged whole, with its own size and hash).
 */
async function stageTo(source: BotFixture, target: BotFixture, botId: string, transferId: string, rewrite?: (bundle: Record<string, unknown>) => Record<string, unknown>) {
  let prepared = await source.bots.service.transferPrepare(botId, transferId)
  // Stream bundle in chunks
  let offset = 0
  const parts: Buffer[] = []
  for (;;) {
    const chunk = source.bots.service.transferRead(botId, transferId, 'bundle', undefined, offset)
    if (rewrite) parts.push(Buffer.from(chunk.dataB64, 'base64'))
    else target.bots.service.transferImportStage(transferId, {
      kind: 'bundle',
      size: prepared.bundleSize,
      offset: chunk.offset,
      dataB64: chunk.dataB64
    })
    if (chunk.done) break
    offset = chunk.offset + Buffer.from(chunk.dataB64, 'base64').length
  }
  if (rewrite) {
    const bytes = Buffer.from(JSON.stringify(rewrite(JSON.parse(Buffer.concat(parts).toString('utf8')) as Record<string, unknown>)), 'utf8')
    target.bots.service.transferImportStage(transferId, { kind: 'bundle', size: bytes.length, offset: 0, dataB64: bytes.toString('base64') })
    prepared = { ...prepared, bundleSize: bytes.length, bundleSha256: createHash('sha256').update(bytes).digest('hex') }
  }
  // Stream every file in chunks
  for (const file of prepared.files) {
    let fileOffset = 0
    for (;;) {
      const chunk = source.bots.service.transferRead(botId, transferId, 'file', file.path, fileOffset)
      target.bots.service.transferImportStage(transferId, {
        kind: 'file',
        path: file.path,
        size: file.size,
        offset: chunk.offset,
        dataB64: chunk.dataB64
      })
      if (chunk.done) break
      fileOffset = chunk.offset + Buffer.from(chunk.dataB64, 'base64').length
    }
  }
  return prepared
}

/** The committed import; fails the test when the commit staged or aborted instead. */
function importedOf(result: BotTransferImportResult): Extract<BotTransferImportResult, { imported: true }> {
  if (!('imported' in result)) throw new Error(`expected an imported result, got ${JSON.stringify(result)}`)
  return result
}

afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})

describe('personal bot transfer engine', () => {
  it('keeps proof that a saved ask’s work ended so the owner can retry it on the destination', async () => {
    const src = makeProfile()
    const dst = makeProfile()
    const f = src.fixture
    const { botId } = await createBot(f, { name: 'Example', reply: 'Hello.' })
    const post = await f.bots.service.chatSend({ botId, text: 'Check the notes.', clientRequestId: 'work-to-move' })
    const owner = f.store.laneActivations(botId, 'chat', ['running'])[0]!
    const chat = await start(f, owner.id)
    src.memory.append({ botId, kind: 'owner_msg', lane: 'chat', who: 'owner', activationId: owner.id, sourceKey: `bm:${post.message.id}`, text: post.message.text })
    const source = f.bots.tools.ownerAsks!
    const [saved] = source.save(botId, owner.id, ['Check the notes'], src.memory)
    const input = { ask: saved!.ask, kind: 'work' as const, destination: 'bot', payload: { title: 'Check notes', brief: 'Look through the notes.' } }
    const launch = source.reserve(botId, owner.id, chat.payload.threadId, input)!
    const work = await f.bots.tools.work.start(botId, owner.id, { ...launch.payload, key: launch.key })
    source.settle(botId, owner.id, launch, { workId: work.workId })
    const run = await start(f, work.workId)
    await finish(f, run.payload, 'completed', { text: 'Checked.' })
    await finish(f, chat.payload, 'completed', { text: 'Done.' })
    await transferDirect(f, dst.fixture, botId, 'trf_savedaskwork01')
    expect(dst.fixture.store.activation(work.workId)).toBeUndefined()
    await dst.fixture.bots.service.chatSend({ botId, text: 'Retry that check.', clientRequestId: 'retry-after-move' })
    const retry = dst.fixture.store.laneActivations(botId, 'chat', ['running']).find((row) => row.idempotencyKey === 'chat:retry-after-move')!
    const next = dst.fixture.bots.tools.ownerAsks!.reserve(botId, retry.id, retry.threadId!, { ...input, retryFrom: launch.key })
    expect(next).toMatchObject({ ask: saved!.ask, payload: input.payload })
    expect(next?.key).not.toBe(launch.key)
  })

  it('moves a saved ask’s continuation as one, so its launch stays the attempt a retry names on the destination', async () => {
    const src = makeProfile()
    const dst = makeProfile()
    const f = src.fixture
    const { botId } = await createBot(f, { name: 'Example', reply: 'Hello.' })
    const post = await f.bots.service.chatSend({ botId, text: 'Fix the login page.', clientRequestId: 'thread-to-move' })
    const owner = f.store.laneActivations(botId, 'chat', ['running'])[0]!
    const chat = await start(f, owner.id)
    src.memory.append({ botId, kind: 'owner_msg', lane: 'chat', who: 'owner', activationId: owner.id, sourceKey: `bm:${post.message.id}`, text: post.message.text })
    const source = f.bots.tools.ownerAsks!
    const [saved] = source.save(botId, owner.id, ['Fix the login page'], src.memory)
    const launch = source.reserve(botId, owner.id, chat.payload.threadId, { ask: saved!.ask, kind: 'thread', destination: 'project', payload: { title: 'Login' } })!
    source.settle(botId, owner.id, launch, { threadId: 'login-thread', runId: 'run-1', sent: 'Fix it.', title: 'Login' })
    const more = source.reserve(botId, owner.id, chat.payload.threadId, { ask: saved!.ask, kind: 'send', destination: 'login-thread', payload: { content: 'Also signup.' }, target: {} })!
    expect(more).toMatchObject({ operation: 'continue' })
    source.settle(botId, owner.id, more, { threadId: 'login-thread', runId: 'run-2', sent: 'Also signup.' })
    expect(source.attempt(botId, saved!.ask)).toBe(launch.key)
    await finish(f, chat.payload, 'completed', { text: 'Done.' })
    await transferDirect(f, dst.fixture, botId, 'trf_askcontinues01')
    expect(dst.fixture.bots.tools.ownerAsks!.attempt(botId, saved!.ask)).toBe(launch.key)
  })

  it('moves a refused continuation as a fence, so a build that reads it as a launch never starts the ask again there', async () => {
    const src = makeProfile()
    const dst = makeProfile()
    const f = src.fixture
    const { botId } = await createBot(f, { name: 'Example', reply: 'Hello.' })
    const post = await f.bots.service.chatSend({ botId, text: 'Fix the login page.', clientRequestId: 'fence-to-move' })
    const owner = f.store.laneActivations(botId, 'chat', ['running'])[0]!
    const chat = await start(f, owner.id)
    src.memory.append({ botId, kind: 'owner_msg', lane: 'chat', who: 'owner', activationId: owner.id, sourceKey: `bm:${post.message.id}`, text: post.message.text })
    const source = f.bots.tools.ownerAsks!
    const [saved] = source.save(botId, owner.id, ['Fix the login page'], src.memory)
    const launch = source.reserve(botId, owner.id, chat.payload.threadId, { ask: saved!.ask, kind: 'thread', destination: 'project', payload: { title: 'Login' } })!
    source.settle(botId, owner.id, launch, { threadId: 'login-thread', runId: 'run-1', sent: 'Fix it.', title: 'Login' })
    // More work for the ask, which its thread refused: the newest row is a refused continuation.
    const more = source.reserve(botId, owner.id, chat.payload.threadId, { ask: saved!.ask, kind: 'send', destination: 'login-thread', payload: { content: 'Also signup.' }, target: {} })!
    source.settle(botId, owner.id, more, { failure: 'refused' })
    await finish(f, chat.payload, 'completed', { text: 'Done.' })
    // The bundle as an older build decodes it: no `operation`, so every row reads as a launch.
    let sent: Array<Record<string, unknown>> = []
    await transferDirect(f, dst.fixture, botId, 'trf_askfence00001', {
      rewrite: (bundle) => {
        sent = bundle.ownerLaunches as Array<Record<string, unknown>>
        return { ...bundle, ownerLaunches: sent.map(({ operation: _operation, ...row }) => row) }
      }
    })
    expect(sent.map((row) => [row.attempt, row.state])).toEqual([[1, 'launched'], [2, 'transferred']])
    // There, the ask's newest row fences it: no new attempt starts on that computer.
    expect(() => new OwnerAsks(dst.fixture.store).reserve({
      botId, ask: saved!.ask, from: 'act-dst', caller: 'caller', kind: 'thread', destination: 'project', payload: { title: 'Login' }, mayStart: true, workEnded: () => true
    })).toThrow(/computer that started it/)
  })

  it.each(['known', 'unknown'] as const)('on a current build, a continuation whose outcome is %s moves so a retry after the move starts or waits as it would have', async (outcome) => {
    const src = makeProfile()
    const dst = makeProfile()
    const f = src.fixture
    const { botId } = await createBot(f, { name: 'Example', reply: 'Hello.' })
    const post = await f.bots.service.chatSend({ botId, text: 'Fix the login page.', clientRequestId: `retry-${outcome}` })
    const owner = f.store.laneActivations(botId, 'chat', ['running'])[0]!
    const chat = await start(f, owner.id)
    src.memory.append({ botId, kind: 'owner_msg', lane: 'chat', who: 'owner', activationId: owner.id, sourceKey: `bm:${post.message.id}`, text: post.message.text })
    const source = f.bots.tools.ownerAsks!
    const [saved] = source.save(botId, owner.id, ['Fix the login page'], src.memory)
    const launch = source.reserve(botId, owner.id, chat.payload.threadId, { ask: saved!.ask, kind: 'thread', destination: 'project', payload: { title: 'Login' } })!
    source.settle(botId, owner.id, launch, { threadId: 'login-thread', runId: 'run-1', sent: 'Fix it.', title: 'Login' })
    const more = source.reserve(botId, owner.id, chat.payload.threadId, { ask: saved!.ask, kind: 'send', destination: 'login-thread', payload: { content: 'Also signup.' }, target: {} })!
    source.settle(botId, owner.id, more, outcome === 'known' ? { threadId: 'login-thread', runId: 'run-2', sent: 'Also signup.' } : { uncertain: true })
    // The ask's job ended before the move.
    const [job] = f.store.jobsOfOwnerAsk(botId, saved!.ask)
    expect(f.store.moveJob(job!.id, job!.state, 'done', {})).toBe(true)
    await finish(f, chat.payload, 'completed', { text: 'Done.' })
    let sent: Array<Record<string, unknown>> = []
    await transferDirect(f, dst.fixture, botId, `trf_retry_${outcome}0001`, { rewrite: (bundle) => { sent = bundle.ownerLaunches as Array<Record<string, unknown>>; return bundle } })
    // What an older build reads stays the conservative fence; a current build reads the known outcome beside it.
    expect(sent[1]).toMatchObject({ state: 'transferred', operation: 'continue', ...(outcome === 'known' ? { operationState: 'launched' } : {}) })
    if (outcome === 'unknown') expect(sent[1]!.operationState).toBeUndefined()
    const retry = () => new OwnerAsks(dst.fixture.store).reserve({
      botId, ask: saved!.ask, from: 'act-dst', caller: 'caller', kind: 'thread', destination: 'project', payload: { title: 'Login, again' }, mayStart: true, retryFrom: launch.key, workEnded: () => true
    })
    if (outcome === 'known') expect(retry()).toMatchObject({ key: expect.not.stringMatching(launch.key), fresh: true })
    else expect(retry).toThrow(/computer that started it/)
  })

  it("carries the owner's command sandbox setting; it starts again at revision 1 on the destination", async () => {
    const src = makeProfile()
    const dst = makeProfile()
    const { botId } = await createBot(src.fixture, { name: 'Sandboxed', reply: 'Hello.' })
    // A new bot starts off, with the network open for when it is on; the owner turns it on, blocks the network and lets it ask to open its servers.
    expect(src.fixture.store.sandboxSetting(botId)).toEqual({ sandbox: 'off', network: { kind: 'open' }, servers: 'inside', revision: 1 })
    await src.fixture.bots.service.sandboxSet(botId, { sandbox: 'on', network: { kind: 'blocked' }, servers: 'ask' })
    await transferDirect(src.fixture, dst.fixture, botId, 'trf_sandboxmoves01')
    expect(dst.fixture.store.sandboxSetting(botId)).toEqual({ sandbox: 'on', network: { kind: 'blocked' }, servers: 'ask', revision: 1 })
    expect((await dst.fixture.bots.service.sandboxGet(botId)).setting).toEqual({ sandbox: 'on', network: { kind: 'blocked' }, servers: 'ask', revision: 1 })
  })

  it('a bot from an older build, whose bundle carries no sandbox setting, arrives with the sandbox off, as every first setting is', async () => {
    const src = makeProfile()
    const dst = makeProfile()
    const { botId } = await createBot(src.fixture, { name: 'Older', reply: 'Hello.' })
    // Its source turned the sandbox on, but an older build's bundle (format 2) has no setting to carry.
    await src.fixture.bots.service.sandboxSet(botId, { sandbox: 'on', network: { kind: 'blocked' } })
    await transferDirect(src.fixture, dst.fixture, botId, 'trf_oldbundle0001', { rewrite: ({ sandbox: _sandbox, ...bundle }) => ({ ...bundle, ownerAsks: bundle.ownerAsks ?? [], ownerLaunches: bundle.ownerLaunches ?? [], format: BOT_TRANSFER_FORMAT_WITH_ASKS }) })
    expect(dst.fixture.store.sandboxSetting(botId)).toEqual({ sandbox: 'off', network: { kind: 'open' }, servers: 'inside', revision: 1 })
    // The next start finds its row and leaves it.
    await dst.fixture.bots.reconcileOnStartup()
    expect(dst.fixture.store.sandboxSetting(botId)).toEqual({ sandbox: 'off', network: { kind: 'open' }, servers: 'inside', revision: 1 })
  })

  it('moves completed command results linked from chat even after the recent reminder window', async () => {
    const src = makeProfile().fixture
    const dst = makeProfile().fixture
    const { botId } = await createBot(src, { name: 'Pip', reply: 'Hello.' })
    const watcherId = 'rem_old_build'
    const at = src.store.now()
    src.store.insertReminder({
      id: watcherId, botId, dueAt: at, text: 'Report the build.', work: null, replyTo: null,
      createdAt: at, wake: true, event: { kind: 'watcher', title: 'Build', command: 'npm run build', minutes: 60 }
    })
    src.store.fireWake(watcherId, { kind: 'watcher', title: 'Build', how: 'exit', exitCode: 0, tail: 'Build passed' }, at)
    src.store.settleReminder(watcherId, 'delivered')
    const replyId = 'bm_old_build'
    src.store.attachWatcherResult(watcherId, replyId)
    src.bots.chat.post({ id: replyId, botId, author: 'bot', kind: 'text', text: 'The build passed.', cards: [{ type: 'watcher_result', watcherId }] })
    src.clock.now += 2 * 24 * 60 * 60_000

    await transferDirect(src, dst, botId, 'trf_watcher_result01')
    const reply = dst.bots.service.chatList(botId, { limit: 50 }).messages.find((message) => message.id === replyId)
    expect(reply?.cards).toEqual([{ type: 'watcher', watcherId, title: 'Build', command: 'npm run build', result: { status: 'Done', tail: 'Build passed' } }])
  })

  it('moves config, permissions, chat, memory, open items, files, schedules, and reminders cleanly and retires the source copy', async () => {
    const sharedModel: BotModelOption = {
      instanceId: 'claude',
      entry: 'Claude Code',
      model: 'claude-sonnet-4-6',
      label: 'Sonnet',
      efforts: [],
      credential: 'subscription',
      account: 'acct-1'
    }
    const src = makeProfile({ modelOptions: [sharedModel] })
    const dst = makeProfile({
      modelOptions: [
        { ...sharedModel, account: 'acct-target' }
      ]
    })

    // 1. Create bot on source with custom name, look, prompt, and model pick
    const created = await createBot(src.fixture, {
      name: 'Research Buddy',
      description: 'Tracks papers and summarizes daily findings.',
      look: { colour: 'purple', accessory: 'glasses' },
      reply: 'Happy to help track papers!'
    })
    const botId = created.botId
    await src.fixture.bots.service.modelSlotsSet(botId, {
      slots: {
        talk: { instanceId: 'claude', model: 'claude-sonnet-4-6' },
        light: { instanceId: 'claude', model: 'claude-sonnet-4-6' },
        medium: { instanceId: 'claude', model: 'claude-sonnet-4-6' },
        hard: { instanceId: 'claude', model: 'claude-sonnet-4-6' }
      }
    })

    // 2. Permissions: turn on Allow everything + disable a specific permission (`run commands`)
    src.fixture.bots.service.setPermission(botId, BOT_FULL_TRUST_PERMISSION, true)
    const detailBefore = src.fixture.bots.service.get(botId)
    const shellPerm = detailBefore.permissions.find((p) => p.title.toLowerCase().includes('command'))
    expect(shellPerm).toBeTruthy()
    src.fixture.bots.service.setPermission(botId, shellPerm!.id, false)

    // 3. Files in bot's files folder (including nested file, empty file, and a symlink that must NOT be exported)
    const srcFiles = src.fixture.bots.filesFolder(botId)
    mkdirSync(join(srcFiles, 'notes'), { recursive: true })
    writeFileSync(join(srcFiles, 'notes', 'reading-list.md'), '# Papers\n- Attention Is All You Need\n', 'utf8')
    writeFileSync(join(srcFiles, 'empty.txt'), '', 'utf8')
    const outsideFile = join(src.fixture.base, 'outside-secret.txt')
    writeFileSync(outsideFile, 'do not copy', 'utf8')
    try {
      symlinkSync(outsideFile, join(srcFiles, 'linked-secret.txt'))
    } catch {
      // Windows without Developer Mode may refuse symlink creation; skip symlink check if OS rejects.
    }

    // 4. Chat message with attachment pointing into bot's files folder, reaction, and readSeq
    const attachPath = join(srcFiles, 'notes', 'reading-list.md')
    src.fixture.store.insertMessage({
      id: 'msg-owner-1',
      botId,
      at: '2026-11-07T09:05:00.000Z',
      author: 'owner',
      kind: 'text',
      text: 'Please summarize this list.',
      chips: [],
      askId: null,
      error: null,
      activationId: null,
      attachments: [{ name: 'reading-list.md', path: attachPath }],
      clientRequestId: null,
      replyTo: null
    })
    src.fixture.store.insertMessage({
      id: 'msg-bot-1',
      botId,
      at: '2026-11-07T09:06:00.000Z',
      author: 'bot',
      kind: 'text',
      text: 'Summarized the papers for you.',
      chips: [],
      askId: null,
      error: null,
      activationId: null,
      attachments: null,
      clientRequestId: null,
      replyTo: null
    })
    src.fixture.store.setOwnerReaction('msg-bot-1', '🔥', '2026-11-07T09:06:30.000Z')
    const botMsgRow = src.fixture.store.message('msg-bot-1')!
    src.fixture.bots.service.markRead(botId, botMsgRow.seq)

    // 5. Journal + Memory entries + Open item + Chat summary
    const j1Seq = src.memory.append({
      botId,
      kind: 'owner_msg',
      sourceKey: 'chat:1',
      who: 'owner',
      text: 'Always write concise bullet points.'
    })!
    const mem1 = src.memory.save(botId, {
      kind: 'owner',
      text: 'Always write concise bullet points.',
      lane: 'chat'
    })
    const mem2 = src.memory.save(botId, {
      kind: 'note',
      text: 'Focus on distributed systems and LLM papers.',
      lane: 'run'
    })
    expect('id' in mem1 && 'id' in mem2).toBe(true)
    const mem1Id = (mem1 as { id: string }).id
    const mem2Id = (mem2 as { id: string }).id
    src.memory.setState(botId, 'item:review-paper-42', { seq: j1Seq, summary: 'Follow up on paper #42 benchmark results' })
    src.memory.setState(botId, 'chat_summary', { text: 'Discussed paper list', upToSeq: j1Seq, at: '2026-11-07T09:10:00.000Z' })
    // How far replies were read for promises: a row number, renumbered with the journal.
    src.memory.setState(botId, 'promises_read', j1Seq + 1000)

    // 6. Schedules (one active, one paused) + waiting reminder
    const sched1 = src.fixture.bots.addSchedule(botId, { when: { kind: 'interval', minutes: 60 }, prompt: 'Check arXiv' }, 'owner')
    const sched2 = src.fixture.bots.addSchedule(botId, { when: { kind: 'cron', expr: '0 9 * * 1-5' }, prompt: 'Morning digest' }, 'owner')
    src.fixture.scheduler.pauseJob(sched2.jobId)
    const reminderId = 'rem_00000000-0000-0000-0000-000000000042'
    src.fixture.store.insertReminder({
      id: reminderId,
      botId,
      dueAt: '2026-11-08T09:00:00.000Z',
      text: 'Remind me about the conference deadline',
      work: null,
      replyTo: null,
      createdAt: '2026-11-07T09:07:00.000Z'
    })

    // The notices thread, made at the bot's first notice turn: archived with the source copy, taken again when it comes back.
    const notices = (f: BotFixture) => (f.bots as unknown as { ensureNotices(botId: string, name: string, home: string): string }).ensureNotices(botId, 'Notices', f.store.registry(botId)!.homeThreadId!)
    notices(src.fixture)

    // 7. Execute transfer Source -> Target
    const { committed, finalized } = await transferDirect(src.fixture, dst.fixture, botId, 'trf_fullroundtrip01')
    expect(committed.imported).toBe(true)
    expect(committed.modelsNeedPick).toBeUndefined()
    expect(finalized.retired).toBe(true)

    // 8. Verify SOURCE is completely retired (no duplicate active bot)
    expect(src.fixture.bots.service.list().bots.some((b) => b.id === botId)).toBe(false)
    expect(src.fixture.store.registry(botId)).toBeUndefined()
    expect(src.fixture.book.list(botId)).toEqual([])
    expect(existsSync(srcFiles)).toBe(false)

    // 9. Verify TARGET has all transferred state intact
    const dstBots = dst.fixture.bots.service.list().bots
    expect(dstBots.map((b) => b.id)).toContain(botId)
    const dstDetail = dst.fixture.bots.service.get(botId)
    expect(dstDetail.summary.name).toBe('Research Buddy')
    expect(dstDetail.summary.description).toBe('Tracks papers and summarizes daily findings.')
    expect(dstDetail.summary.look).toEqual({ colour: 'purple', accessory: 'glasses' })

    // Permissions + disabled flag preserved
    const dstShellPerm = dstDetail.permissions.find((p) => p.id === shellPerm!.id)
    expect(dstShellPerm?.enabled).toBe(false)

    // Chat history, reaction, readSeq, and rewritten attachment path preserved
    const dstChat = dst.fixture.bots.service.chatList(botId, { limit: 50 }).messages
    const transferredOwner = dstChat.find((m) => m.id === 'msg-owner-1')
    const transferredBot = dstChat.find((m) => m.id === 'msg-bot-1')
    expect(transferredOwner?.text).toBe('Please summarize this list.')
    const dstFiles = dst.fixture.bots.filesFolder(botId)
    expect(transferredOwner?.attachments?.[0]?.path).toBe(join(dstFiles, 'notes', 'reading-list.md'))
    expect(transferredBot?.reaction).toBe('🔥')
    expect(dst.fixture.store.registry(botId)?.readSeq).toBe(transferredBot?.seq)

    // Files copied, empty file preserved, symlink NOT copied
    expect(readFileSync(join(dstFiles, 'notes', 'reading-list.md'), 'utf8')).toContain('Attention Is All You Need')
    expect(existsSync(join(dstFiles, 'empty.txt'))).toBe(true)
    expect(readFileSync(join(dstFiles, 'empty.txt'), 'utf8')).toBe('')
    expect(existsSync(join(dstFiles, 'linked-secret.txt'))).toBe(false)

    // Memory entries + FTS5 search + open items + chat summary preserved
    const dstMemEntries = dst.memory.active(botId)
    expect(dstMemEntries.map((e) => e.id).sort()).toEqual([mem1Id, mem2Id].sort())
    const ftsHits = dst.memory.search(botId, { query: 'distributed systems' })
    expect(ftsHits.some((hit) => hit.ref.startsWith(mem2Id))).toBe(true)
    const openItemRow = dst.fixture.store.get(
      'SELECT value FROM bot_memory_state WHERE bot_id = ? AND key = ?',
      botId,
      'item:review-paper-42'
    ) as { value?: string } | undefined
    expect(openItemRow?.value).toContain('paper #42')
    const summaryRow = dst.fixture.store.get(
      'SELECT value FROM bot_memory_state WHERE bot_id = ? AND key = ?',
      botId,
      'chat_summary'
    ) as { value?: string } | undefined
    expect(summaryRow?.value).toContain('Discussed paper list')
    const read = dst.fixture.store.get('SELECT value FROM bot_memory_state WHERE bot_id = ? AND key = ?', botId, 'promises_read') as { value?: string } | undefined
    const newest = dst.fixture.store.get('SELECT MAX(seq) AS seq FROM bot_journal WHERE bot_id = ?', botId) as { seq: number }
    expect(Number(read?.value)).toBe(newest.seq)

    // Schedules (with paused state) & reminders preserved
    const dstSchedules = dst.fixture.book.list(botId)
    expect(dstSchedules).toHaveLength(2)
    expect(dstSchedules.find((s) => s.scheduleId === sched1.scheduleId)?.paused).toBeFalsy()
    expect(dstSchedules.find((s) => s.scheduleId === sched2.scheduleId)?.paused).toBe(true)
    expect(dst.fixture.store.waitingReminders(botId).some((r) => r.id === reminderId)).toBe(true)

    // Model pick re-stamped to target's auth identity
    const dstSlots = dst.fixture.bots.ownerSlots(botId)
    expect(dstSlots.talk?.account).toBe('acct-target')

    // 10. Round-trip: transfer the SAME bot BACK to original source without ID or tombstone collision
    const back = await transferDirect(dst.fixture, src.fixture, botId, 'trf_roundtripback02')
    expect(back.committed.imported).toBe(true)
    expect(back.finalized.retired).toBe(true)
    expect(dst.fixture.bots.service.list().bots.some((b) => b.id === botId)).toBe(false)
    expect(src.fixture.bots.service.list().bots.some((b) => b.id === botId)).toBe(true)
    expect(readFileSync(join(src.fixture.bots.filesFolder(botId), 'notes', 'reading-list.md'), 'utf8')).toContain('Attention Is All You Need')
    expect(() => notices(src.fixture)).not.toThrow()
  })

  it('flags modelsNeedPick when the destination lacks the source model entry', async () => {
    const src = makeProfile({
      modelOptions: [{ instanceId: 'claude', entry: 'Claude', model: 'opus', label: 'Opus', efforts: [], credential: 'subscription', account: 'a1' }]
    })
    const dst = makeProfile({
      modelOptions: [{ instanceId: 'codex', entry: 'Codex', model: 'gpt-5', label: 'GPT-5', efforts: [], credential: 'subscription', account: 'c1' }]
    })
    const { botId } = await createBot(src.fixture, { name: 'Model Test', reply: 'Hi' })
    await src.fixture.bots.service.modelSlotsSet(botId, {
      slots: {
        talk: { instanceId: 'claude', model: 'opus' },
        light: { instanceId: 'claude', model: 'opus' },
        medium: { instanceId: 'claude', model: 'opus' },
        hard: { instanceId: 'claude', model: 'opus' }
      }
    })
    const { committed } = await transferDirect(src.fixture, dst.fixture, botId, 'trf_modelsmiss01')
    expect(committed.modelsNeedPick).toBe(true)
    // Bot still imports cleanly so the user can pick models on target
    expect(dst.fixture.bots.service.list().bots.some((b) => b.id === botId)).toBe(true)
  })

  it('rolls back cleanly on corrupt checksum or fullTrust thread-ceiling refusal, preserving source pause state', async () => {
    const src = makeProfile()
    const dst = makeProfile()
    const { botId } = await createBot(src.fixture, { name: 'Guard Bot', reply: 'Ready' })
    src.fixture.bots.service.setPermission(botId, BOT_FULL_TRUST_PERMISSION, true)
    src.fixture.bots.service.pause(botId)
    expect(src.fixture.store.registry(botId)?.pausedReason).toBe('owner')

    // Case A: corrupt bundle checksum fails target commit and aborts cleanly
    const t1 = 'trf_corruptsha01'
    const prep1 = await src.fixture.bots.service.transferPrepare(botId, t1)
    const chunk1 = src.fixture.bots.service.transferRead(botId, t1, 'bundle', undefined, 0)
    dst.fixture.bots.service.transferImportStage(t1, { kind: 'bundle', size: prep1.bundleSize, offset: 0, dataB64: chunk1.dataB64 })
    await expect(
      dst.fixture.bots.service.transferImportCommit(t1, {
        bundleSize: prep1.bundleSize,
        bundleSha256: '0'.repeat(64),
        fileCount: 0
      })
    ).rejects.toMatchObject({ code: 'transfer_corrupt' })
    dst.fixture.bots.service.transferImportAbort(t1)
    const abort1 = await src.fixture.bots.service.transferFinalize(botId, t1, 'abort')
    expect(abort1.retired).toBe(false)
    // Target has no partial bot; source is intact and still paused by owner
    expect(dst.fixture.bots.service.list().bots).toHaveLength(0)
    expect(src.fixture.store.registry(botId)?.pausedReason).toBe('owner')

    // Case B: callerLimit 'auto' refuses importing a fullTrust bot
    const t2 = 'trf_ceilingrefuse02'
    const prep2 = await src.fixture.bots.service.transferPrepare(botId, t2)
    let offset = 0
    for (;;) {
      const ch = src.fixture.bots.service.transferRead(botId, t2, 'bundle', undefined, offset)
      dst.fixture.bots.service.transferImportStage(t2, { kind: 'bundle', size: prep2.bundleSize, offset: ch.offset, dataB64: ch.dataB64 })
      if (ch.done) break
      offset = ch.offset + Buffer.from(ch.dataB64, 'base64').length
    }
    await expect(
      dst.fixture.bots.service.transferImportCommit(t2, {
        bundleSize: prep2.bundleSize,
        bundleSha256: prep2.bundleSha256,
        fileCount: prep2.files.length,
        callerLimit: 'auto'
      })
    ).rejects.toMatchObject({ code: 'forbidden' })
    dst.fixture.bots.service.transferImportAbort(t2)
    await src.fixture.bots.service.transferFinalize(botId, t2, 'abort')
    expect(dst.fixture.bots.service.list().bots).toHaveLength(0)
    expect(src.fixture.bots.service.list().bots.some((b) => b.id === botId)).toBe(true)
  })

  it('checks every live grant against the caller\'s ceiling, not only the first', async () => {
    const src = makeProfile()
    const dst = makeProfile()
    const { botId } = await createBot(src.fixture, { name: 'Two Grants', reply: 'Ready' })
    src.fixture.bots.service.setPermission(botId, BOT_FULL_TRUST_PERMISSION, true)
    const tId = 'trf_twogrants01'
    const prep = await src.fixture.bots.service.transferPrepare(botId, tId)
    const parts: Buffer[] = []
    let offset = 0
    for (;;) {
      const ch = src.fixture.bots.service.transferRead(botId, tId, 'bundle', undefined, offset)
      parts.push(Buffer.from(ch.dataB64, 'base64'))
      if (ch.done) break
      offset = ch.offset + Buffer.from(ch.dataB64, 'base64').length
    }
    // A bundle with a safe live grant first and the Allow everything one after it: the store takes the newest.
    const bundle = JSON.parse(Buffer.concat(parts).toString('utf8')) as { grants: Array<{ digest: string; revokedAt: string | null; manifest: Record<string, unknown> }> }
    const full = bundle.grants.find((g) => g.revokedAt === null && g.manifest.fullTrust === true)
    expect(full).toBeDefined()
    const { fullTrust: _fullTrust, ...safeManifest } = full!.manifest
    const safe = { ...full!, digest: `${full!.digest}-safe`, manifest: safeManifest }
    bundle.grants = [safe, ...bundle.grants]
    const bytes = Buffer.from(JSON.stringify(bundle), 'utf8')
    dst.fixture.bots.service.transferImportStage(tId, { kind: 'bundle', size: bytes.length, offset: 0, dataB64: bytes.toString('base64') })
    await expect(
      dst.fixture.bots.service.transferImportCommit(tId, {
        bundleSize: bytes.length,
        bundleSha256: createHash('sha256').update(bytes).digest('hex'),
        fileCount: prep.files.length,
        callerLimit: 'auto'
      })
    ).rejects.toMatchObject({ code: 'forbidden' })
    dst.fixture.bots.service.transferImportAbort(tId)
    await src.fixture.bots.service.transferFinalize(botId, tId, 'abort')
    expect(dst.fixture.bots.service.list().bots).toHaveLength(0)
  })

  it('treats retrying importCommit with the same transferId as idempotent', async () => {
    const src = makeProfile()
    const dst = makeProfile()
    const { botId } = await createBot(src.fixture, { name: 'Idem Bot', reply: 'Hi' })
    const tId = 'trf_idempotent01'
    const prep = await src.fixture.bots.service.transferPrepare(botId, tId)
    let offset = 0
    for (;;) {
      const ch = src.fixture.bots.service.transferRead(botId, tId, 'bundle', undefined, offset)
      dst.fixture.bots.service.transferImportStage(tId, { kind: 'bundle', size: prep.bundleSize, offset: ch.offset, dataB64: ch.dataB64 })
      if (ch.done) break
      offset = ch.offset + Buffer.from(ch.dataB64, 'base64').length
    }
    const first = importedOf(await dst.fixture.bots.service.transferImportCommit(tId, {
      bundleSize: prep.bundleSize,
      bundleSha256: prep.bundleSha256,
      fileCount: prep.files.length
    }))
    const second = importedOf(await dst.fixture.bots.service.transferImportCommit(tId, {
      bundleSize: prep.bundleSize,
      bundleSha256: prep.bundleSha256,
      fileCount: prep.files.length
    }))
    expect(first.imported).toBe(true)
    expect(second.imported).toBe(true)
    expect(second.bot.id).toBe(botId)
    expect(dst.fixture.bots.service.list().bots.filter((b) => b.id === botId)).toHaveLength(1)
  })

  it('keeps a transfer alive while it is read, and leaves the source paused when it is never finalized', async () => {
    const src = makeProfile()
    const { botId } = await createBot(src.fixture, { name: 'Orphan Bot', reply: 'Hi' })
    expect(src.fixture.store.registry(botId)?.pausedReason).toBeFalsy()
    const tId = 'trf_orphaned01'
    await src.fixture.bots.service.transferPrepare(botId, tId)
    expect(src.fixture.store.registry(botId)?.pausedReason).toBe('owner')

    // A read inside the time limit restarts it: a long transfer that keeps streaming does not expire.
    src.fixture.clock.now += BOT_TRANSFER_TTL_MS - 1_000
    src.fixture.bots.service.transferRead(botId, tId, 'bundle', undefined, 0)
    src.fixture.clock.now += BOT_TRANSFER_TTL_MS - 1_000
    expect(() => src.fixture.bots.service.transferRead(botId, tId, 'bundle', undefined, 0)).not.toThrow()

    // The orchestrator goes away (the target may have committed): the lock expires, but the bot is not resumed here.
    src.fixture.clock.now += BOT_TRANSFER_TTL_MS + 1_000
    expect(() => src.fixture.bots.service.transferRead(botId, tId, 'bundle', undefined, 0)).toThrow()
    expect(src.fixture.store.registry(botId)?.pausedReason).toBe('owner')
    expect(src.fixture.bots.service.list().bots.some((b) => b.id === botId)).toBe(true)
    // The lock is released, so the owner can move it again.
    await expect(src.fixture.bots.service.transferPrepare(botId, 'trf_orphanedretry02')).resolves.toMatchObject({ botId })
  })

  it('refuses the owner\'s messages while the bot is being moved, and takes them again after', async () => {
    const src = makeProfile()
    const { botId } = await createBot(src.fixture, { name: 'Busy Bot', reply: 'Hi' })
    await src.fixture.bots.service.transferPrepare(botId, 'trf_busybot01')
    await expect(src.fixture.bots.service.chatSend({ botId, text: 'Are you there?', clientRequestId: 'during-move' }))
      .rejects.toMatchObject({ code: 'transfer_in_progress' })
    expect(src.fixture.store.messageByRequest('during-move')).toBeUndefined()
    await src.fixture.bots.service.transferFinalize(botId, 'trf_busybot01', 'abort')
    await expect(src.fixture.bots.service.chatSend({ botId, text: 'Are you there?', clientRequestId: 'after-move' })).resolves.toBeTruthy()
  })

  it('refuses to move a files folder that is a link, or a file whose path is too long, and leaves the bot as it was', async () => {
    const src = makeProfile()
    const { botId } = await createBot(src.fixture, { name: 'Linked Bot', reply: 'Hi' })
    const folder = src.fixture.bots.filesFolder(botId)
    mkdirSync(folder, { recursive: true })

    // A path the target can't take would be skipped, then lost when the source folder is removed: refused instead.
    const deep = join(folder, ...Array.from({ length: 6 }, () => 'd'.repeat(90)))
    mkdirSync(deep, { recursive: true })
    writeFileSync(join(deep, 'notes.txt'), 'keep me', 'utf8')
    await expect(src.fixture.bots.service.transferPrepare(botId, 'trf_longpath01')).rejects.toMatchObject({ code: 'transfer_invalid' })
    expect(src.fixture.store.registry(botId)?.pausedReason).toBeFalsy()
    expect(readFileSync(join(deep, 'notes.txt'), 'utf8')).toBe('keep me')
    rmSync(join(folder, 'd'.repeat(90)), { recursive: true, force: true })

    // The files folder itself a link (a junction on Windows): its target is never read.
    const outside = mkdtempSync(join(tmpdir(), 'bot-transfer-outside-'))
    cleanups.push(() => rmSync(outside, { recursive: true, force: true }))
    writeFileSync(join(outside, 'private.txt'), 'not the bot\'s', 'utf8')
    rmSync(folder, { recursive: true, force: true })
    symlinkSync(outside, folder, 'junction')
    cleanups.push(() => rmSync(folder, { force: true, recursive: true }))
    await expect(src.fixture.bots.service.transferPrepare(botId, 'trf_linkroot02')).rejects.toMatchObject({ code: 'transfer_invalid' })
    expect(src.fixture.store.registry(botId)?.pausedReason).toBeFalsy()
    expect(readFileSync(join(outside, 'private.txt'), 'utf8')).toBe('not the bot\'s')
  })

  it('removes a committed import whose setup failed, so a later move imports it cleanly', async () => {
    const src = makeProfile()
    const dst = makeProfile()
    const { botId } = await createBot(src.fixture, { name: 'Setup Bot', reply: 'Hi' })
    src.fixture.bots.addSchedule(botId, { when: { kind: 'interval', minutes: 60 }, prompt: 'Check in' }, 'owner')

    // The home thread can't be made on the target, after the bot's rows committed.
    const ensure = dst.fixture.host.threads.ensureExecutionThread
    dst.fixture.host.threads.ensureExecutionThread = () => { throw new Error('The thread store is unavailable.') }
    const prepared = await stageTo(src.fixture, dst.fixture, botId, 'trf_setupfail01')
    await expect(dst.fixture.bots.service.transferImportCommit('trf_setupfail01', {
      bundleSize: prepared.bundleSize,
      bundleSha256: prepared.bundleSha256,
      fileCount: prepared.files.length
    })).rejects.toThrow('The thread store is unavailable.')
    expect(dst.fixture.store.registry(botId)).toBeUndefined()
    expect(dst.fixture.book.list(botId)).toEqual([])
    expect(dst.fixture.bots.service.list().bots).toHaveLength(0)
    await src.fixture.bots.service.transferFinalize(botId, 'trf_setupfail01', 'abort')

    dst.fixture.host.threads.ensureExecutionThread = ensure
    const { committed } = await transferDirect(src.fixture, dst.fixture, botId, 'trf_setupretry02')
    expect(committed.imported).toBe(true)
    expect(dst.fixture.book.list(botId)).toHaveLength(1)
  })

  it('keeps a schedule\'s timed pause when it moves', async () => {
    const src = makeProfile()
    const dst = makeProfile()
    const { botId } = await createBot(src.fixture, { name: 'Timed Bot', reply: 'Hi' })
    const schedule = src.fixture.bots.addSchedule(botId, { when: { kind: 'interval', minutes: 60 }, prompt: 'Check in' }, 'owner')
    const resumeAt = new Date(src.fixture.clock.now + 86_400_000).toISOString()
    src.fixture.scheduler.pauseJob(schedule.jobId, 'owner', resumeAt)
    await transferDirect(src.fixture, dst.fixture, botId, 'trf_timedpause01')
    const moved = dst.fixture.scheduler.getJob(schedule.jobId)
    expect(moved?.state).toBe('paused')
    expect(moved?.resumeAt).toBe(resumeAt)
  })
})

describe('BotRouter.transfer orchestration', () => {
  const SELF = newId('node')
  const NODE_B = newId('node')
  const NODE_C = newId('node')
  const guiCtx = { connection: { id: 'win-1', clientType: 'gui' } } as unknown as HandlerContext
  const rpcCtxFor = (caller: NodeId) => ({ caller: { node: caller, user: 'usr_1' }, signal: new AbortController().signal }) as unknown as RpcContext

  function makePeerRpc(profile: ReturnType<typeof makeProfile>, callerLimit: 'full' | 'auto' = 'full') {
    const methods = remoteBotMethods({
      bots: () => profile.fixture.bots.service,
      deviceLimit: () => callerLimit
    })
    const byName = new Map<string, RpcMethod>(methods.map((m) => [m.method, m]))
    return async (method: string, params: Record<string, unknown>, caller: NodeId) => {
      const handler = byName.get(method as RemoteBotMethod)
      if (!handler) throw new DomainRpcError('method_not_found', `No method ${method}`)
      const ctx = rpcCtxFor(caller)
      const valid = handler.validate ? handler.validate(params) : params
      handler.authorize?.(valid, ctx)
      handler.authorizeNew?.(valid, ctx)
      return handler.handle(valid, ctx)
    }
  }

  it('moves bots local->remote, remote->remote, and remote->local while migrating marks and handling mid-transfer failures', async () => {
    const local = makeProfile()
    const peerB = makeProfile()
    const peerC = makeProfile()
    const marksDir = mkdtempSync(join(tmpdir(), 'bot-transfer-marks-'))
    const marks = new BotMarksStore(marksDir)
    cleanups.push(() => rmSync(marksDir, { recursive: true, force: true }))

    const rpcB = makePeerRpc(peerB)
    const rpcC = makePeerRpc(peerC)
    const onlineNodes = new Set<NodeId>([NODE_B, NODE_C])
    let failNextImportOn: NodeId | null = null
    const emitted: Array<{ type: string; data: Record<string, unknown> }> = []
    const onTransferred = vi.fn()

    const router = new BotRouter({
      client: {
        callBot: async (node, method, params) => {
          // As `RoutedClient.callBot`: a request over one routed message is refused before it leaves.
          if (Buffer.byteLength(JSON.stringify(params)) > ROUTED_INLINE_MAX_BYTES) throw new DomainRpcError('too_large', `${method} is too large to send.`)
          if (!onlineNodes.has(node)) throw new DomainRpcError('computer_offline', 'Computer is offline.')
          // The source's removal reaches this computer's feed before finalize answers: the feed drops the old ref's marks.
          if (method === 'bots.transfer.finalize' && params.action === 'commit') marks.dropBots(node, [params.botId as string])
          if (failNextImportOn === node && method === 'bots.transfer.import' && params.op === 'stage') {
            failNextImportOn = null
            throw new DomainRpcError('computer_offline', 'Connection dropped mid-transfer.')
          }
          if (node === NODE_B) return rpcB(method, params, SELF)
          if (node === NODE_C) return rpcC(method, params, SELF)
          throw new DomainRpcError('computer_offline', 'Unknown peer.')
        }
      },
      registry: {
        row: () => undefined,
        rows: () => [],
        onChange: () => () => {},
        computers: () => [
          { node: NODE_B, name: 'Laptop', level: 'full' },
          { node: NODE_C, name: 'Studio', level: 'full' }
        ],
        levelOn: (node) => (node === NODE_B || node === NODE_C ? 'full' : undefined),
        chats: { open: async () => ({ close: () => {} }), messages: () => [] }
      },
      localBots: () => local.fixture.bots.service,
      marks,
      onTransferred,
      online: (node) => onlineNodes.has(node),
      name: (node) => (node === NODE_B ? 'Laptop' : node === NODE_C ? 'Studio' : 'Other'),
      self: () => SELF,
      enabled: () => true,
      emit: (type, data) => emitted.push({ type, data })
    })

    // Check allComputers() lists all paired computers with live state
    expect(router.allComputers(guiCtx)).toEqual([
      { id: NODE_B, name: 'Laptop' },
      { id: NODE_C, name: 'Studio' }
    ])

    // Create local bot with a file and a local pin mark
    const { botId } = await createBot(local.fixture, { name: 'Nomad', reply: 'Ready to travel!' })
    mkdirSync(local.fixture.bots.filesFolder(botId), { recursive: true })
    writeFileSync(join(local.fixture.bots.filesFolder(botId), 'hello.txt'), 'world', 'utf8')
    // Larger than one chunk, so full chunks cross as routed requests.
    const big = Buffer.alloc(100_000, 7)
    writeFileSync(join(local.fixture.bots.filesFolder(botId), 'big.bin'), big)
    marks.set(botId, 'pinned', true)

    // 1. Mid-transfer failure rolls back target & source cleanly
    failNextImportOn = NODE_B
    await expect(router.transfer(guiCtx, botId, NODE_B)).rejects.toMatchObject({ code: 'computer_offline' })
    expect(local.fixture.bots.service.list().bots.some((b) => b.id === botId)).toBe(true)
    expect(peerB.fixture.bots.service.list().bots).toHaveLength(0)

    // 2. Local -> Remote (NODE_B)
    const toB = await router.transfer(guiCtx, botId, NODE_B)
    expect(toB.bot.id).toBe(qualifyId(NODE_B, botId))
    expect(toB.bot.lives).toEqual({ node: NODE_B, name: 'Laptop', level: 'full' })
    expect(toB.previousBotId).toBe(botId)
    expect(local.fixture.bots.service.list().bots.some((b) => b.id === botId)).toBe(false)
    expect(peerB.fixture.bots.service.list().bots.some((b) => b.id === botId)).toBe(true)
    expect(readFileSync(join(peerB.fixture.bots.filesFolder(botId), 'hello.txt'), 'utf8')).toBe('world')
    expect(readFileSync(join(peerB.fixture.bots.filesFolder(botId), 'big.bin')).equals(big)).toBe(true)
    expect(marks.get(botId).pinnedAt).toBeUndefined()
    expect(marks.get(toB.bot.id).pinnedAt).toBeTruthy()
    expect(onTransferred).toHaveBeenCalledTimes(1)
    expect(emitted.at(-1)).toEqual({ type: 'bots.changed', data: { botId: toB.bot.id, remote: true } })

    // 3. Remote (NODE_B) -> Remote (NODE_C)
    const toC = await router.transfer(guiCtx, toB.bot.id, NODE_C)
    expect(toC.bot.id).toBe(qualifyId(NODE_C, botId))
    expect(peerB.fixture.bots.service.list().bots.some((b) => b.id === botId)).toBe(false)
    expect(peerC.fixture.bots.service.list().bots.some((b) => b.id === botId)).toBe(true)
    expect(local.fixture.bots.service.list().bots.some((b) => b.id === botId)).toBe(false)
    // The pin moved before Laptop's removal reached the feed and dropped Laptop's ref.
    expect(marks.get(toC.bot.id).pinnedAt).toBeTruthy()

    // 4. Remote (NODE_C) -> Local ('this_computer')
    const backHome = await router.transfer(guiCtx, toC.bot.id, 'this_computer')
    expect(backHome.bot.id).toBe(botId)
    expect(backHome.bot.lives).toBeUndefined()
    expect(peerC.fixture.bots.service.list().bots.some((b) => b.id === botId)).toBe(false)
    expect(local.fixture.bots.service.list().bots.some((b) => b.id === botId)).toBe(true)
    expect(readFileSync(join(local.fixture.bots.filesFolder(botId), 'hello.txt'), 'utf8')).toBe('world')
    expect(marks.get(botId).pinnedAt).toBeTruthy()

    // 5. Refuses moving to offline target or same computer
    onlineNodes.delete(NODE_B)
    expect(router.allComputers(guiCtx).find((c) => c.id === NODE_B)).toEqual({
      id: NODE_B,
      name: 'Laptop',
      offline: true,
      unavailable: 'Laptop is offline.'
    })
    await expect(router.transfer(guiCtx, botId, NODE_B)).rejects.toMatchObject({ code: 'computer_offline' })
    await expect(router.transfer(guiCtx, botId, 'this_computer')).rejects.toMatchObject({ code: 'invalid_params' })
    router.close()
  })

  it('asks the target again when its commit reply is lost, and never resumes the source while the commit is unknown', async () => {
    const local = makeProfile()
    const peerB = makeProfile()
    const rpcB = makePeerRpc(peerB)
    let lostReplies = 0
    const router = new BotRouter({
      client: {
        callBot: async (node, method, params) => {
          if (method === 'bots.transfer.import' && params.op === 'commit' && lostReplies > 0) {
            lostReplies -= 1
            // Laptop commits; its answer never arrives.
            await rpcB(method, params, SELF).catch(() => undefined)
            throw new DomainRpcError('outcome_uncertain', 'Laptop did not confirm this.')
          }
          return rpcB(method, params, SELF)
        }
      },
      registry: {
        row: () => undefined,
        rows: () => [],
        onChange: () => () => {},
        // Studio is online but turned bot access off: no bot feed (`offline` in the registry) and no level.
        computers: () => [{ node: NODE_B, name: 'Laptop', level: 'full' }, { node: NODE_C, name: 'Studio', offline: true }],
        levelOn: (node) => (node === NODE_B ? 'full' : undefined),
        chats: { open: async () => ({ close: () => {} }), messages: () => [] }
      },
      localBots: () => local.fixture.bots.service,
      online: () => true,
      name: (node) => (node === NODE_B ? 'Laptop' : 'Studio'),
      self: () => SELF,
      enabled: () => true,
      emit: () => {}
    })
    expect(router.allComputers(guiCtx)).toEqual([
      { id: NODE_B, name: 'Laptop' },
      { id: NODE_C, name: 'Studio', unavailable: 'Needs Full bot access on Studio.' }
    ])

    // One lost reply: asking again finds the committed bot, and the move finishes with one copy.
    const first = await createBot(local.fixture, { name: 'Echo', reply: 'Hi' })
    lostReplies = 1
    const moved = await router.transfer(guiCtx, first.botId, NODE_B)
    expect(moved.bot.id).toBe(qualifyId(NODE_B, first.botId))
    expect(peerB.fixture.bots.service.list().bots.filter((b) => b.id === first.botId)).toHaveLength(1)
    expect(local.fixture.bots.service.list().bots.some((b) => b.id === first.botId)).toBe(false)

    // Every reply lost: the target holds the bot, so the source is neither resumed nor removed; it stays paused.
    const second = await createBot(local.fixture, { name: 'Ghost', reply: 'Hi' })
    lostReplies = 2
    await expect(router.transfer(guiCtx, second.botId, NODE_B)).rejects.toMatchObject({ code: 'outcome_uncertain' })
    expect(peerB.fixture.bots.service.list().bots.some((b) => b.id === second.botId)).toBe(true)
    expect(local.fixture.store.registry(second.botId)?.pausedReason).toBe('owner')
    local.fixture.clock.now += BOT_TRANSFER_TTL_MS + 1_000
    expect(local.fixture.bots.service.list().bots.some((b) => b.id === second.botId)).toBe(true)
    expect(local.fixture.store.registry(second.botId)?.pausedReason).toBe('owner')
    router.close()
  })
})
