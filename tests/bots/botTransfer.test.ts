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
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { newId, type NodeId } from '../../src/shared/net'
import type { RpcContext, RpcMethod } from '../../src/mms/net/contracts'
import { BotMemoryStore } from '../../src/mms/bots/memory/BotMemoryStore'
import { evidenceFor } from '../../src/mms/bots/memory/itemEvidence'
import { decideReview, pendingReviews, relatedItems } from '../../src/mms/bots/memory/itemReviews'
import { botItem, saveBotItem } from '../../src/mms/bots/memory/items'
import { BotPrivacyStore } from '../../src/mms/bots/definitions/BotSwitchStore'
import { BotMarksStore } from '../../src/mms/bots/marks/BotMarksStore'
import { OwnerAsks } from '../../src/mms/bots/ownerAsks'
import { BotRouter } from '../../src/mms/bridge/routed/BotRouter'
import { ROUTED_INLINE_MAX_BYTES } from '../../src/mms/bridge/routed/RoutedClient'
import { remoteBotMethods, type RemoteBotMethod } from '../../src/mms/bridge/remote/RemoteBots'
import { BOT_FULL_TRUST_PERMISSION } from '../../src/shared/bots/personal/manifest'
import type { BotModelOption } from '../../src/shared/bots/personal/methods'
import { BOT_TRANSFER_CHUNK_BYTES, BOT_TRANSFER_TTL_MS, botTransferParts, type BotTransferImportResult, type BotTransferPart } from '../../src/shared/bots/personal/transfer'
import type { HandlerContext } from '../../src/mms/protocol/handlers'
import { DomainRpcError } from '../../src/mms/protocol/domainRegistry'
import { qualifyId } from '../../src/shared/threadRef'
import { replyPictureFiles } from '../../src/mms/webPictures/replyWebImage'
import { NO_ANSWER_REPLY } from '../../src/mms/bots/activation/BotEngine'
import { botFixture, chatOf, createBot, finish, flush, runDispatch, start, type BotFixture } from './botFixture'

const cleanups: Array<() => void> = []

/**
 * The fixture's threads as the app's thread store keeps them (`ThreadDataStore.ensureExecutionThread`): an archived
 * thread is not taken again under its key until it is brought back from Archived.
 */
function archivedThreadsStay(f: BotFixture): void {
  const ensure = f.host.threads.ensureExecutionThread
  f.host.threads.ensureExecutionThread = (key, ...rest) => {
    if (f.archived.includes(`thread:${key}`)) throw Object.assign(new Error('Execution thread identity or state changed'), { code: 'execution_thread_archived' })
    return ensure(key, ...rest)
  }
  f.host.threads.restoreArchived = (key) => {
    const at = f.archived.indexOf(`thread:${key}`)
    if (at < 0) return false
    f.archived.splice(at, 1)
    return true
  }
}

function makeProfile(options: { modelOptions?: BotModelOption[]; extensionAccounts?: Record<string, string[]> } = {}) {
  const accessDir = mkdtempSync(join(tmpdir(), 'bot-transfer-access-'))
  const privacy = new BotPrivacyStore(accessDir)
  const extensionAccounts = options.extensionAccounts ?? {}
  const fixture = botFixture({
    privacy,
    extensionAccounts: { read: async () => ({ ...extensionAccounts }), write: async (_botId, accounts) => { Object.assign(extensionAccounts, accounts) } },
    realPurge: true,
    ...(options.modelOptions ? { modelOptions: async () => options.modelOptions! } : {})
  })
  const memory = new BotMemoryStore({ db: fixture.store.db })
  archivedThreadsStay(fixture)
  cleanups.push(() => {
    fixture.close()
    rmSync(accessDir, { recursive: true, force: true })
  })
  return { fixture, privacy, memory, extensionAccounts }
}

async function transferDirect(source: BotFixture, target: BotFixture, botId: string, transferId: string, options: { rewrite?: (bundle: Record<string, unknown>) => Record<string, unknown> } = {}) {
  const prepared = await stageTo(source, target, botId, transferId, options.rewrite)
  const committed = await target.bots.service.transferImportCommit(transferId, {
    bundleSize: prepared.bundleSize,
    bundleSha256: prepared.bundleSha256,
    fileCount: prepared.files.length,
    ...(prepared.private ? { private: true as const } : {}),
  })
  const finalized = await source.bots.service.transferFinalize(botId, transferId, 'commit', 'local')
  return { prepared, committed: importedOf(committed), finalized }
}

/**
 * Prepares `botId` on the source and streams its bundle and files to the target's staging, in chunks. `rewrite`: the
 * bundle as another build would have written it (staged whole, with its own size and hash).
 */
async function stageTo(source: BotFixture, target: BotFixture, botId: string, transferId: string, rewrite?: (bundle: Record<string, unknown>) => Record<string, unknown>) {
  let prepared = await source.bots.service.transferPrepare(botId, transferId, 'local')
  const read = (part: { kind: 'bundle' | 'file'; path?: string; offset: number }) => source.bots.service.transferRead(botId, transferId, part.kind, part.path, part.offset).dataB64
  let bundle: Buffer | undefined
  if (rewrite) {
    const parts = [...botTransferParts(prepared)].filter((part) => part.kind === 'bundle')
    const written = Buffer.concat(parts.map((part) => Buffer.from(read(part), 'base64'))).toString('utf8')
    bundle = Buffer.from(JSON.stringify(rewrite(JSON.parse(written) as Record<string, unknown>)), 'utf8')
    prepared = { ...prepared, bundleSize: bundle.length, bundleSha256: createHash('sha256').update(bundle).digest('hex') }
  }
  for (const part of botTransferParts(prepared)) {
    const dataB64 = bundle && part.kind === 'bundle' ? bundle.subarray(part.offset, part.offset + BOT_TRANSFER_CHUNK_BYTES).toString('base64') : read(part)
    target.bots.service.transferImportStage(transferId, { ...part, dataB64 })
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

  it('what it asked of its own accord still waits on the list there, not in the chat', async () => {
    const src = makeProfile()
    const dst = makeProfile()
    const { botId } = await createBot(src.fixture, { name: 'Asks', reply: 'Hello.' })
    await src.fixture.bots.threadMessage(botId, 'thread-1', { message: 'The build is green.', title: 'Build', requestKey: 'k' })
    await flush()
    const { payload } = await start(src.fixture, src.fixture.store.activationByKey('threadmsg:thread-1:k')!.id)
    src.fixture.bots.tools.questions!.ask(botId, payload.activationId, [{ spec: { question: 'Ship it?', choices: [{ label: 'Yes' }, { label: 'No' }], other: true } }])
    await finish(src.fixture, payload, 'completed', { text: 'It is ready.' })
    await transferDirect(src.fixture, dst.fixture, botId, 'trf_waitingquestion')
    expect(dst.fixture.bots.service.openMessages(botId)).toMatchObject([{ waiting: true, question: { words: 'Ship it?' } }])
    expect(chatOf(dst.fixture, botId).map((message) => message.text)).toEqual(['Hello.'])
  })

  it('offers Retry there for a message a usage limit held here, and none for one the owner wrote past', async () => {
    const src = makeProfile()
    const dst = makeProfile()
    const { botId } = await createBot(src.fixture, { name: 'Limited', reply: 'Hello.' })
    const ask = async (text: string, outcome: Record<string, unknown>) => {
      src.fixture.clock.now += 1_000
      const { message } = await src.fixture.bots.service.chatSend({ botId, text, clientRequestId: text })
      await flush()
      for (let n = 1; src.fixture.store.activation(message.activationId!)!.status === 'running'; n += 1) await runDispatch(src.fixture, message.activationId!, n, { status: 'failed', outcome })
    }
    await ask('An old one', { error: 'boom' })
    const limit = { error: 'provider_usage_limit', usageLimitUntil: new Date(src.fixture.clock.now + 60 * 60_000).toISOString() }
    await ask('What is on today?', limit)
    // Tried again meanwhile, and at the limit again.
    src.fixture.limited.clear()
    await src.fixture.bots.service.resume(botId)
    await flush()
    const again = src.fixture.store.laneActivations(botId, 'chat', ['running'])[0]!.id
    for (let n = 1; src.fixture.store.activation(again)!.status === 'running'; n += 1) await runDispatch(src.fixture, again, n, { status: 'failed', outcome: limit })
    await transferDirect(src.fixture, dst.fixture, botId, 'trf_unansweredhere')
    const there = dst.fixture
    expect(there.bots.chat.summary(there.bots.published(botId)).retry).toEqual({})
    await there.bots.service.chatRetry(botId)
    await flush()
    const [turn] = there.store.laneActivations(botId, 'chat', ['running'])
    expect(turn?.trigger).toMatchObject({ input: 'What is on today?' })
    expect(there.bots.chat.summary(there.bots.published(botId)).retry).toBeUndefined()
  })

  it('offers Retry there for a message whose answer the move stopped, also one Retry had asked for again', async () => {
    const src = makeProfile()
    const dst = makeProfile()
    const { botId } = await createBot(src.fixture, { name: 'Moved', reply: 'Hello.' })
    src.fixture.clock.now += 1_000
    const { message } = await src.fixture.bots.service.chatSend({ botId, text: 'Plan the trip', clientRequestId: 'plan' })
    await flush()
    await runDispatch(src.fixture, message.activationId!, 1, { status: 'failed', outcome: { error: 'boom' } })
    await src.fixture.bots.service.chatRetry(botId)
    await flush()
    await transferDirect(src.fixture, dst.fixture, botId, 'trf_retriedmoved1')
    const there = dst.fixture
    const line = chatOf(there, botId).at(-1)!
    expect(line.error?.text).toBe('I stopped to move to another computer before I could answer.')
    expect(there.bots.chat.summary(there.bots.published(botId)).retry).toEqual({ messageId: line.id })
    await there.bots.service.chatRetry(botId)
    await flush()
    const [again] = there.store.laneActivations(botId, 'chat', ['running'])
    expect(again?.trigger).toMatchObject({ input: 'Plan the trip' })
    await runDispatch(there, again!.id, 1, { text: '' })
    expect(chatOf(there, botId).at(-1)?.text).toBe(NO_ANSWER_REPLY)
  })

  it('shows the pictures of its messages there once their files are gone', async () => {
    const src = makeProfile()
    const dst = makeProfile()
    const { botId, firstActivation } = await createBot(src.fixture, { name: 'Pictures' })
    const chart = join(src.fixture.bots.filesFolder(botId), 'chart.png')
    const bytes = Buffer.from('89504e470d0a1a0a63686172740a', 'hex')
    mkdirSync(src.fixture.bots.filesFolder(botId), { recursive: true })
    writeFileSync(chart, bytes)
    const { payload } = await start(src.fixture, firstActivation)
    await finish(src.fixture, payload, 'completed', { text: `![Chart](${chart})` })
    const shown = (f: BotFixture) => chatOf(f, botId).flatMap((message) => replyPictureFiles(message.text))
    await vi.waitFor(() => expect(shown(src.fixture)).not.toContain(chart))
    rmSync(chart)
    await transferDirect(src.fixture, dst.fixture, botId, 'trf_shownpictures1')
    expect(shown(dst.fixture)).toHaveLength(1)
    expect(shown(dst.fixture)[0]).toContain(dst.fixture.bots.filesFolder(botId))
    expect(readFileSync(shown(dst.fixture)[0]!)).toEqual(bytes)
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
      talk: { instanceId: 'claude', model: 'claude-sonnet-4-6' },
      work: { instanceId: 'claude', model: 'claude-sonnet-4-6' }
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
    // Settings of Mousse it changed there, with how Undo puts them back there.
    src.fixture.store.insertMessage({
      id: 'bm_settings_1', botId, at: '2026-11-07T09:06:10.000Z', author: 'bot', kind: 'notice', text: '', chips: [], askId: null, error: null, activationId: null, attachments: null, clientRequestId: null, replyTo: null,
      cards: [{ type: 'settings', changes: [{ name: 'Animation speed', from: 'normal', to: 'fast' }], kept: { 'appearance.animationSpeed': { from: 'normal', to: 'fast' } } }]
    })
    expect(src.fixture.bots.chat.toMessage(src.fixture.store.message('bm_settings_1')!).cards).toEqual([expect.objectContaining({ undo: true })])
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
      secret: 'sunshine rain',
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
      starter: 'local',
      id: reminderId,
      botId,
      dueAt: '2026-11-08T09:00:00.000Z',
      text: 'Remind me about the conference deadline',
      work: null,
      replyTo: null,
      createdAt: '2026-11-07T09:07:00.000Z',
      ownerBegan: true
    })

    // The notices thread, made at the bot's first notice turn: archived with the source copy, taken again when it comes back.
    const notices = (f: BotFixture) => (f.bots as unknown as { ensureNotices(botId: string, name: string, home: string): string }).ensureNotices(botId, 'Notices', f.store.registry(botId)!.homeThreadId!)
    notices(src.fixture)

    // 7. Execute transfer Source -> Target
    let lineSent: { cards: Array<Record<string, unknown>> } | undefined
    const { committed, finalized } = await transferDirect(src.fixture, dst.fixture, botId, 'trf_fullroundtrip01', { rewrite: (bundle) => {
      const line = (bundle.messages as Array<{ id: string; cards: Array<Record<string, unknown>> }>).find((message) => message.id === 'bm_settings_1')!
      lineSent = structuredClone(line)
      // One that names them all the same is not believed.
      line.cards[0]!.kept = { 'appearance.animationSpeed': { from: 'normal', to: 'fast' } }
      return bundle
    } })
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
    // The line stays; that computer's old settings never leave it, and Undo does not write them here.
    expect(lineSent!.cards).toEqual([{ type: 'settings', changes: [{ name: 'Animation speed', from: 'normal', to: 'fast' }] }])
    expect(dstChat.find((m) => m.id === 'bm_settings_1')?.cards).toEqual([{ type: 'settings', changes: [{ name: 'Animation speed', from: 'normal', to: 'fast' }] }])
    expect(dst.fixture.store.registry(botId)?.readSeq).toBe(transferredBot?.seq)

    // Files copied, empty file preserved, symlink NOT copied
    expect(readFileSync(join(dstFiles, 'notes', 'reading-list.md'), 'utf8')).toContain('Attention Is All You Need')
    expect(existsSync(join(dstFiles, 'empty.txt'))).toBe(true)
    expect(readFileSync(join(dstFiles, 'empty.txt'), 'utf8')).toBe('')
    expect(existsSync(join(dstFiles, 'linked-secret.txt'))).toBe(false)

    // Memory entries + FTS5 search + open items + chat summary preserved
    const dstMemEntries = dst.memory.active(botId)
    expect(dstMemEntries.map((e) => e.id).sort()).toEqual([mem1Id, mem2Id].sort())
    // A password kept with an entry moves with it.
    expect(dst.memory.versions(botId, mem1Id).at(-1)!.secret).toBe('sunshine rain')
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
    // … and who began each: only then may it read a password memory keeps.
    expect(dst.fixture.jobStore.listJobs().map((job) => job.bot?.ownerBegan)).toEqual([true, true])
    expect(dst.fixture.store.waitingReminders(botId).find((r) => r.id === reminderId)).toMatchObject({ ownerBegan: true })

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

  /**
   * Row numbers change with the move, and here every old number names some other row where the bot lands: the destination
   * has rows already, and another bot's rows sit between the bot's own. Inputs: a ref whose row moved, is redacted or is
   * gone, on a claim (source, itemSource, supersedes), a review (open, given, settled) and the chat's own records.
   */
  describe('row numbers that change with the move', () => {
    async function scenario() {
      const [src, dst] = [makeProfile(), makeProfile()]
      const { botId } = await createBot(src.fixture, { name: 'Example', reply: 'Hello.' })
      let count = 0
      const add = (text: string) => src.memory.append({ botId, kind: 'tool_result', who: 'tool', external: true, sourceKey: `r${++count}`, text })!
      const other = (memory: BotMemoryStore) => memory.append({ botId: 'other', kind: 'tool_result', who: 'tool', sourceKey: `o${++count}`, text: 'Row of another bot' })!
      for (let index = 0; index < 4; index++) other(dst.memory)
      for (let index = 0; index < 6; index++) add(`Filler ${index}`)
      const ask = (text: string) => {
        const id = `m${++count}`
        src.memory.append({ botId, kind: 'owner_msg', lane: 'chat', who: 'owner', sourceKey: `bm:${id}`, text: `${text}, please` })
        return new OwnerAsks(src.fixture.store).save(botId, id, `chat-${id}`, [text], src.memory)[0]!
      }
      const claim = (on: { ask: string; item: string }, op: 'found' | 'reliesOn', text: string, source: number, supersedes?: number) => {
        other(src.memory)
        const saved = saveBotItem(src.memory, botId, { lane: 'run', activationId: 'work', id: on.item, evidence: { ask: on.ask, outside: false, [op]: { claim: text, source: `j${source}`, ...(supersedes ? { supersedes: `j${supersedes}` } : {}) } } })
        if ('error' in saved) throw new Error(saved.reason)
        return Number(saved.evidence![op]!.slice(1))
      }
      const version = (memory: BotMemoryStore, id: string) => `${id}@${botItem(memory, botId, id)!.rev}`
      const rowOf = (memory: BotMemoryStore, text: string) => {
        const rows = memory.journal(botId).filter((row) => row.text === text)
        expect(rows).toHaveLength(1)
        return rows[0]!
      }
      const reviews = (memory: BotMemoryStore) => memory.db.statement("SELECT key, value FROM bot_memory_state WHERE bot_id = ? AND key GLOB 'review:*' ORDER BY key").all(botId)
        .map((row) => [String(row.key), JSON.parse(String(row.value))] as const)
      return { src, dst, botId, add, ask, claim, version, rowOf, reviews }
    }

    it('claims and their reviews name the same rows there, and can be settled, forgotten and moved back', async () => {
      const { src, dst, botId, add, ask, claim, version, rowOf, reviews } = await scenario()
      const [research, pricing, copy] = [ask('Research rivals'), ask('Decide prices'), ask('Write the signup page')]
      const settled = claim(research, 'found', 'One rival has a free plan.', add('Page about the free plan'))
      const target = version(src.memory, pricing.item)
      decideReview(src.memory, botId, research.item, research.ask, { finding: `j${settled}`, items: [target] })
      const wrong = claim(copy, 'found', 'Signup takes two steps.', add('First signup test'))
      claim(copy, 'found', 'Signup takes three steps.', add('Second signup test'), wrong)
      claim(pricing, 'reliesOn', 'A free plan is normal here.', settled)

      const check = (memory: BotMemoryStore) => {
        const at = (text: string) => rowOf(memory, text)
        const [first, open, old, reliance] = ['One rival has a free plan.', 'Signup takes three steps.', 'Signup takes two steps.', 'A free plan is normal here.'].map(at)
        expect(first!.json).toMatchObject({ v: 1, source: at('Page about the free plan').seq, itemSource: at('Research rivals, please').seq, item: research.item, ask: research.ask })
        expect(old!.json).toMatchObject({ source: at('First signup test').seq })
        expect(open!.json).toMatchObject({ source: at('Second signup test').seq, supersedes: old!.seq, itemSource: at('Write the signup page, please').seq })
        expect(reliance!.json).toMatchObject({ source: first!.seq })
        expect(new Map(reviews(memory))).toEqual(new Map<string, unknown>([
          [`review:${first!.seq}:${research.item}`, { v: 1, rev: first!.json!.rev, status: 'consumed', targets: [target] }],
          [`review:${first!.seq}:${pricing.item}`, { v: 1, rev: Number(target.split('@')[1]), status: 'pending' }],
          [`review:${open!.seq}:${copy.item}`, { v: 1, rev: open!.json!.rev, status: 'pending' }]
        ]))
        expect(relatedItems(memory, botId, pricing.item).items.find((entry) => entry.item.startsWith(`${research.item}@`))!.why).toEqual([`your j${reliance!.seq} cites its j${first!.seq}`])
        return { first: first!, open: open! }
      }
      const before = check(src.memory)
      await transferDirect(src.fixture, dst.fixture, botId, 'trf_evidencethere1')
      const after = check(dst.memory)
      // The old numbers do name other rows of this bot here, so a ref kept as it was would have been wrong unseen.
      for (const seq of [before.first.seq, before.open.seq, Number(before.first.json!.source), Number(before.open.json!.supersedes)]) expect(dst.memory.journalRow(botId, seq)).toBeDefined()
      expect(after.first.seq).not.toBe(before.first.seq)

      await transferDirect(dst.fixture, src.fixture, botId, 'trf_evidenceback02')
      const back = check(src.memory)
      expect(decideReview(src.memory, botId, copy.item, copy.ask, { finding: `j${back.open.seq}`, items: [] })).not.toHaveProperty('error')
      // Forgetting the page takes the finding, what relied on it and its reviews, and nothing else.
      const kept = src.memory.journal(botId).filter((row) => !row.redactedAt).map((row) => row.text)
      src.memory.forget(botId, { refs: [`j${rowOf(src.memory, 'Page about the free plan').seq}`], by: 'chat' })
      const left = src.memory.journal(botId).filter((row) => !row.redactedAt && row.kind !== 'redaction').map((row) => row.text)
      expect(kept.filter((text) => !left.includes(text)).sort()).toEqual(['A free plan is normal here.', 'One rival has a free plan.', 'Page about the free plan'])
      expect(reviews(src.memory).map(([key]) => key)).toEqual([`review:${back.open.seq}:${copy.item}`])
    })

    it('a ref whose row is gone names no row there, and Forget there never reaches another one through it', async () => {
      const { src, dst, botId, add, ask, claim, rowOf, reviews } = await scenario()
      const [research, pricing, slides] = [ask('Research rivals'), ask('Decide prices'), ask('Prepare slides')]
      const [lost, alsoLost] = [add('Reply that was dropped'), add('Another that was dropped')]
      claim(research, 'found', 'One rival has a free plan.', lost)
      claim(pricing, 'found', 'Prices end in nine.', alsoLost)
      claim(slides, 'reliesOn', 'The deck has ten pages.', alsoLost)
      const replaced = claim(research, 'reliesOn', 'Plans are monthly.', add('Page about plans'))
      claim(research, 'reliesOn', 'Plans are yearly.', add('Newer page about plans'), replaced)
      const removed = add('Row that was removed')
      src.memory.forget(botId, { refs: [`j${removed}`], by: 'chat' })
      const neighbour = add('Neighbouring row')
      const gone = [lost, alsoLost, replaced, Number(rowOf(src.memory, 'Decide prices, please').seq)]
      for (const seq of gone) src.memory.db.statement('DELETE FROM bot_journal WHERE seq = ?').run(seq)
      const missing = add('Last row, dropped')
      src.memory.db.statement('DELETE FROM bot_journal WHERE seq = ?').run(missing)
      // Reviews of a finding that is gone, that was removed, or that is no finding.
      for (const seq of [missing, removed, neighbour]) src.memory.setState(botId, `review:${seq}:${pricing.item}`, { v: 1, rev: 1, status: 'pending' })
      src.memory.setState(botId, 'progress:nightly', { text: 'Read up to page 9', seq: missing })
      src.memory.setState(botId, 'chat_summary', { v: 1, throughSeq: missing, lines: ['kept', 'lost'], sources: [neighbour, missing],
        text: `Digest of 7 Nov (j${neighbour}–j${neighbour}; not read whole: j${neighbour})`, digests: [{ id: 'd1', fromSeq: neighbour, throughSeq: missing, seq: missing, unread: `j${missing}, j${neighbour}, j${neighbour}–j${missing}`, fingerprint: 'x', headline: 'Rivals', text: `Digest (j${neighbour}, j${missing})`, firstAt: '2026-11-07T09:00:00.000Z', lastAt: '2026-11-07T09:00:00.000Z' }] })
      await transferDirect(src.fixture, dst.fixture, botId, 'trf_missingrefs001')

      const [first, second, newer] = ['One rival has a free plan.', 'Prices end in nine.', 'Plans are yearly.'].map((text) => rowOf(dst.memory, text))
      for (const row of [first!, second!]) expect(dst.memory.journalRow(botId, Number(row.json!.source))).toBeUndefined()
      expect(newer!.json).toMatchObject({ v: 1, source: rowOf(dst.memory, 'Newer page about plans').seq })
      expect(newer!.json).not.toHaveProperty('supersedes')
      expect(second!.json).not.toHaveProperty('itemSource')
      expect(botItem(dst.memory, botId, pricing.item)!.source).toBeUndefined()
      const refs = evidenceFor(dst.memory, botId, botItem(dst.memory, botId, pricing.item)!)
      expect(refs).toMatchObject([{ ref: `j${second!.seq}`, unverified: true }])
      expect(refs[0]).not.toHaveProperty('source')
      // A finding without its source still lets the ask finish; an assumption without one is looked at again first.
      const finished = (item: string) => saveBotItem(dst.memory, botId, { id: item, state: 'done', lane: 'chat' })
      expect(finished(slides.item)).toMatchObject({ error: 'refused' })
      expect(finished(pricing.item)).toMatchObject({ item: { state: 'done' } })
      // Two lost sources are not one shared source.
      expect(relatedItems(dst.memory, botId, research.item).items.map((entry) => entry.why)).toEqual([['recent, no recorded link'], ['recent, no recorded link']])
      // The findings themselves are here, still to settle.
      expect(reviews(dst.memory).map(([key]) => key).sort()).toEqual([`review:${first!.seq}:${research.item}`, `review:${second!.seq}:${pricing.item}`].sort())
      expect(pendingReviews(dst.memory, botId, { id: pricing.item, state: 'todo' })).toEqual({ match: [`j${second!.seq}`], recheck: [] })
      const last = rowOf(dst.memory, 'Neighbouring row')
      expect(dst.memory.getState(botId, 'progress:nightly')).toEqual({ text: 'Read up to page 9' })
      const summary = dst.memory.getState<{ throughSeq: number; sources: number[]; digests: Array<Record<string, unknown>> }>(botId, 'chat_summary')!
      expect(summary).toMatchObject({ throughSeq: last.seq, sources: [last.seq, 0], text: `Digest of 7 Nov (j${last.seq}–j${last.seq}; not read whole: j${last.seq})` })
      expect(summary.digests[0]).toMatchObject({ fromSeq: last.seq, throughSeq: last.seq, unread: `j${last.seq}, j${last.seq}–j${last.seq}`, text: `Digest (j${last.seq}, j0)` })
      expect(summary.digests[0]).not.toHaveProperty('seq')
      dst.memory.forget(botId, { refs: [`j${first!.seq}`], by: 'chat' })
      expect(rowOf(dst.memory, 'Neighbouring row').redactedAt).toBeFalsy()
      expect(rowOf(dst.memory, 'Prices end in nine.').redactedAt).toBeFalsy()
      expect(reviews(dst.memory).map(([key]) => key)).toEqual([`review:${second!.seq}:${pricing.item}`])
    })
  })

  it('its digests cite the same messages there, so a Forget there reaches the rules they carried on', async () => {
    const [source, target] = [makeProfile(), makeProfile()]
    // Rows of another bot there: the numbers of this one's change.
    const other = await createBot(target.fixture, { name: 'Other' })
    for (let n = 0; n < 5; n++) target.memory.append({ botId: other.botId, kind: 'notice', who: 'bot', sourceKey: `other${n}`, text: `Other ${n}` })
    const { botId } = await createBot(source.fixture)
    const add = (sourceKey: string, text: string, json?: Record<string, unknown>) => source.memory.append({ botId, kind: 'notice', lane: 'chat', who: 'bot', sourceKey, text, ...(json ? { json } : {}) })!
    const [rule, kept] = [add('m1', 'Please phone me after twelve only'), add('m2', 'Please sign as Ada')]
    const chatted = add('m3', 'The locker is green')
    const text = `Standing constraints:\n- Ring in the afternoon (j${rule}).\n- Sign as Ada (j${kept}).\nDecisions:\n- none\nOpen threads:\n- none\nFinished work:\n- none\nKey facts:\n- The locker is green, see j${chatted}.pdf (j${kept}, i4 and j${chatted}).`
    add('digest:d2:x', `My digest of the chat, j${chatted}–j${chatted}.\nHeadline: Lockers\n${text}`, { op: 'digest', id: 'd2', fromSeq: chatted, throughSeq: chatted })
    await transferDirect(source.fixture, target.fixture, botId, 'trf_digestrefs0001')
    const row = (words: string) => target.memory.journal(botId).find((entry) => entry.text.includes(words))!
    const [there, digest] = [row('Please phone me'), row('My digest')]
    expect(there.seq).not.toBe(rule)
    const locker = row('The locker is green').seq
    expect(digest.text).toContain(`Ring in the afternoon (j${there.seq}).`)
    expect(digest.text).toContain(`My digest of the chat, j${locker}–j${locker}.`)
    expect(digest.text).toContain(`see j${chatted}.pdf (j${row('sign as Ada').seq}, i4 and j${locker}).`)
    expect(digest.json).toMatchObject({ fromSeq: locker, throughSeq: locker })
    target.memory.forget(botId, { refs: [`j${there.seq}`], by: 'chat' })
    expect(target.memory.search(botId, { query: 'afternoon' })).toEqual([])
    expect(target.memory.search(botId, { query: 'sign Ada' }).map((hit) => hit.kind)).toContain('chat digest')
  })

  it("its conversations stay behind: none is bound where it goes, and one it left can't be gone on in when it comes back", async () => {
    const [source, target] = [makeProfile(), makeProfile()]
    const { botId } = await createBot(source.fixture)
    const { id } = await source.fixture.bots.activate({ botId, input: 'Compare the ferries', clientRequestId: 'job' })
    const turn = await start(source.fixture, id)
    await finish(source.fixture, turn.payload, 'completed', { text: 'The noon one.' })
    const { threadId } = turn.payload
    const before = source.fixture.store.sessionStamp(botId)
    expect(source.fixture.store.workerSession(botId, threadId)).toBeDefined()
    await transferDirect(source.fixture, target.fixture, botId, 'trf_sessionsthere01')
    expect(target.fixture.store.all("SELECT key FROM bot_memory_state WHERE bot_id = ? AND key LIKE 'worker_session:%'", botId)).toEqual([])
    expect(target.fixture.store.sessionEnded(botId, before, 'history')).toBe(true)
    await transferDirect(target.fixture, source.fixture, botId, 'trf_sessionsback002')
    expect(source.fixture.store.workerSession(botId, threadId)).toBeUndefined()
    expect(source.fixture.store.runSessionEnded(botId, turn.payload.runId)).toBe(true)
  })

  it('a private bot is private on the computer it moves to, before anybody lists it there; any other isn\'t', async () => {
    const [source, target] = [makeProfile(), makeProfile()]
    const [hidden, shown] = [(await createBot(source.fixture, { name: 'Diary', reply: 'Hi.' })).botId, (await createBot(source.fixture, { name: 'Notes', reply: 'Hi.' })).botId]
    source.privacy.set(hidden, true)
    const listed: boolean[] = []
    target.fixture.bots.events.on('changed', () => { if (target.fixture.bots.botIds().includes(hidden)) listed.push(target.privacy.private(hidden)) })
    await transferDirect(source.fixture, target.fixture, hidden, 'trf_private1')
    await transferDirect(source.fixture, target.fixture, shown, 'trf_private2')
    expect([target.privacy.private(hidden), target.privacy.private(shown)]).toEqual([true, false])
    // One kept from some device is private there too, whose devices are others.
    for (const [index, choice] of [{ mode: 'chosen' as const, nodes: ['cmp_phone'] }, { mode: 'all' as const, except: ['cmp_phone'] }].entries()) {
      const { botId } = await createBot(source.fixture, { name: `Some ${index}`, reply: 'Hi.' })
      source.privacy.setDeviceChoice(botId, choice)
      await transferDirect(source.fixture, target.fixture, botId, `trf_private${index + 3}`)
      expect(target.privacy.private(botId)).toBe(true)
    }
    expect(listed.length && listed.every(Boolean)).toBe(true)
    // Nothing of it stays behind.
    expect(source.privacy.none()).toBe(true)
  })

  it("a bot limited to some of an extension's accounts stays limited on the computer it moves to", async () => {
    const [source, target] = [makeProfile({ extensionAccounts: { 'acme.mail': ['orders@tinyteashop.example'], 'acme.notes': [] } }), makeProfile()]
    const { botId } = await createBot(source.fixture, { name: 'Mira', reply: 'Hi.' })
    await expect(transferDirect(source.fixture, target.fixture, botId, 'trf_accounts1', { rewrite: (bundle) => ({ ...bundle, extensionAccounts: { 'acme.mail': 'all' } }) })).rejects.toMatchObject({ code: 'transfer_invalid' })
    await source.fixture.bots.service.transferFinalize(botId, 'trf_accounts1', 'abort', 'local')
    expect(target.extensionAccounts).toEqual({})
    await transferDirect(source.fixture, target.fixture, botId, 'trf_accounts2')
    expect(target.extensionAccounts).toEqual({ 'acme.mail': ['orders@tinyteashop.example'], 'acme.notes': [] })
  })

  it('rolls back cleanly on corrupt checksum, preserving source pause state', async () => {
    const src = makeProfile()
    const dst = makeProfile()
    const { botId } = await createBot(src.fixture, { name: 'Guard Bot', reply: 'Ready' })
    src.fixture.bots.service.setPermission(botId, BOT_FULL_TRUST_PERMISSION, true)
    src.fixture.bots.service.pause(botId)
    expect(src.fixture.store.registry(botId)?.pausedReason).toBe('owner')

    // A corrupt bundle checksum fails target commit and aborts cleanly
    const t1 = 'trf_corruptsha01'
    const prep1 = await src.fixture.bots.service.transferPrepare(botId, t1, 'local')
    const chunk1 = src.fixture.bots.service.transferRead(botId, t1, 'bundle', undefined, 0)
    dst.fixture.bots.service.transferImportStage(t1, { kind: 'bundle', size: prep1.bundleSize, filesBytes: 0, offset: 0, dataB64: chunk1.dataB64 })
    await expect(
      dst.fixture.bots.service.transferImportCommit(t1, {
        bundleSize: prep1.bundleSize,
        bundleSha256: '0'.repeat(64),
        fileCount: 0
      })
    ).rejects.toMatchObject({ code: 'transfer_corrupt' })
    dst.fixture.bots.service.transferImportAbort(t1)
    const abort1 = await src.fixture.bots.service.transferFinalize(botId, t1, 'abort', 'local')
    expect(abort1.retired).toBe(false)
    // Target has no partial bot; source is intact and still paused by owner
    expect(dst.fixture.bots.service.list().bots).toHaveLength(0)
    expect(src.fixture.store.registry(botId)?.pausedReason).toBe('owner')
  })

  it('keeps a transfer alive while it is read, and leaves the source paused when it is never finalized', async () => {
    const src = makeProfile()
    const { botId } = await createBot(src.fixture, { name: 'Orphan Bot', reply: 'Hi' })
    expect(src.fixture.store.registry(botId)?.pausedReason).toBeFalsy()
    const tId = 'trf_orphaned01'
    await src.fixture.bots.service.transferPrepare(botId, tId, 'local')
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
    await expect(src.fixture.bots.service.transferPrepare(botId, 'trf_orphanedretry02', 'local')).resolves.toMatchObject({ botId })
  })

  it('takes a file larger than 50 MB, its chunks a little out of order and some twice, and keeps nothing staged', async () => {
    const [src, dst] = [makeProfile(), makeProfile()]
    const { botId } = await createBot(src.fixture, { name: 'Film Bot', reply: 'Hi' })
    mkdirSync(src.fixture.bots.filesFolder(botId), { recursive: true })
    const film = randomBytes(51 * 1024 * 1024 + 5)
    writeFileSync(join(src.fixture.bots.filesFolder(botId), 'film.mp4'), film)
    const id = 'trf_largefile01'
    const prepared = await src.fixture.bots.service.transferPrepare(botId, id, 'local')
    const take = (part: Omit<BotTransferPart, 'dataB64'>) =>
      dst.fixture.bots.service.transferImportStage(id, { ...part, dataB64: src.fixture.bots.service.transferRead(botId, id, part.kind, part.path, part.offset).dataB64 })
    const parts = [...botTransferParts(prepared)]
    const bundle = parts.filter((part) => part.kind === 'bundle')
    const file = parts.filter((part) => part.path === 'film.mp4')
    for (const part of bundle) take(part)
    // One far ahead of the rest is refused: a caller can't make the disk here hold a file of holes.
    expect(() => take(file.at(-1)!)).toThrow('out of order')
    for (let at = 0; at < file.length; at += 4) for (const part of file.slice(at, at + 4).reverse()) take(part)
    take(file[7]!)
    for (const part of parts.filter((other) => other.kind === 'file' && other.path !== 'film.mp4')) take(part)
    await dst.fixture.bots.service.transferImportCommit(id, { bundleSize: prepared.bundleSize, bundleSha256: prepared.bundleSha256, fileCount: prepared.files.length })
    expect(readFileSync(join(dst.fixture.bots.filesFolder(botId), 'film.mp4')).equals(film)).toBe(true)
    expect(readdirSync(join(dst.fixture.profile, 'bots', 'transfer-staging'))).toEqual([])
  })

  it('a computer without room for the files refuses the move before they are sent, counting the other moves under way', async () => {
    const [src, dst] = [makeProfile(), makeProfile()]
    const { botId } = await createBot(src.fixture, { name: 'Film Bot', reply: 'Hi' })
    const GB = 1024 ** 3
    ;(dst.fixture.bots.transfer as unknown as { freeBytes: () => number }).freeBytes = () => 10 * GB
    const { bundleSize } = await src.fixture.bots.service.transferPrepare(botId, 'trf_noroom0001', 'local')
    const { dataB64 } = src.fixture.bots.service.transferRead(botId, 'trf_noroom0001', 'bundle', undefined, 0)
    const open = (id: string, filesBytes: number) => dst.fixture.bots.service.transferImportStage(id, { kind: 'bundle', size: bundleSize, offset: 0, dataB64, filesBytes })
    expect(() => open('trf_noroom0002', 9 * GB)).toThrow("The computer has 10 GB free, which isn't enough for this. Free up some space there and try again.")
    open('trf_noroom0003', 5 * GB)
    expect(() => open('trf_noroom0004', 5 * GB)).toThrow('10 GB free')
    // It can't send more than it said.
    expect(() => dst.fixture.bots.service.transferImportStage('trf_noroom0003', { kind: 'file', path: 'a.bin', size: 6 * GB, offset: 0, dataB64: Buffer.alloc(BOT_TRANSFER_CHUNK_BYTES).toString('base64') })).toThrow('exceeds')
    expect(readdirSync(join(dst.fixture.profile, 'bots', 'transfer-staging'))).toEqual(['trf_noroom0003'])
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
    await expect(src.fixture.bots.service.transferPrepare(botId, 'trf_longpath01', 'local')).rejects.toMatchObject({ code: 'transfer_invalid' })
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
    await expect(src.fixture.bots.service.transferPrepare(botId, 'trf_linkroot02', 'local')).rejects.toMatchObject({ code: 'transfer_invalid' })
    expect(src.fixture.store.registry(botId)?.pausedReason).toBeFalsy()
    expect(readFileSync(join(outside, 'private.txt'), 'utf8')).toBe('not the bot\'s')
  })
})

describe('BotRouter.transfer orchestration', () => {
  const SELF = newId('node')
  const NODE_B = newId('node')
  const NODE_C = newId('node')
  const guiCtx = { connection: { id: 'win-1', clientType: 'gui' } } as unknown as HandlerContext
  const rpcCtxFor = (caller: NodeId) => ({ caller: { node: caller, user: 'usr_1' }, signal: new AbortController().signal }) as unknown as RpcContext

  function makePeerRpc(profile: ReturnType<typeof makeProfile>) {
    const methods = remoteBotMethods({
      bots: () => profile.fixture.bots.service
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
          if (failNextImportOn === node && method === 'bots.transfer.part') {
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
          { node: NODE_B, name: 'Laptop', reached: true },
          { node: NODE_C, name: 'Studio', reached: true }
        ],
        reaches: (node) => node === NODE_B || node === NODE_C,
        chats: { open: () => ({ close: () => {} }), live: () => true, writing: () => [], messages: () => [] }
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
    expect(toB.bot.lives).toEqual({ node: NODE_B, name: 'Laptop' })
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

  it('moves a private bot with a file over 50 MB to another computer, a few chunks at a time and none kept as a request', async () => {
    const [local, peerB] = [makeProfile(), makeProfile()]
    const rpcB = makePeerRpc(peerB)
    const calls: Array<{ method: string; write: boolean }> = []
    let [flying, most] = [0, 0]
    const router = new BotRouter({
      client: {
        callBot: async (_node: NodeId, method: string, params: Record<string, unknown>, { write }: { write: boolean }) => {
          calls.push({ method, write })
          most = Math.max(most, ++flying)
          await new Promise((resolve) => setImmediate(resolve))
          try {
            return await rpcB(method, params, SELF)
          } finally {
            flying -= 1
          }
        }
      },
      registry: { row: () => undefined, rows: () => [], onChange: () => () => {}, computers: () => [], reaches: () => true, chats: { open: () => ({ close: () => {} }), live: () => true, writing: () => [], messages: () => [] } },
      localBots: () => local.fixture.bots.service,
      online: () => true, name: () => 'Laptop', self: () => SELF, enabled: () => true, emit: () => {}
    } as unknown as ConstructorParameters<typeof BotRouter>[0])
    const { botId } = await createBot(local.fixture, { name: 'Film Bot', reply: 'Hi' })
    local.privacy.set(botId, true)
    mkdirSync(local.fixture.bots.filesFolder(botId), { recursive: true })
    const film = randomBytes(51 * 1024 * 1024)
    writeFileSync(join(local.fixture.bots.filesFolder(botId), 'film.mp4'), film)

    await router.transfer(guiCtx, botId, NODE_B)
    expect(readFileSync(join(peerB.fixture.bots.filesFolder(botId), 'film.mp4')).equals(film)).toBe(true)
    expect(peerB.privacy.private(botId)).toBe(true)
    expect(most).toBe(4)
    expect(calls.filter(({ write }) => write).map(({ method }) => method)).toEqual(['bots.transfer.import'])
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
        computers: () => [{ node: NODE_B, name: 'Laptop', reached: true }, { node: NODE_C, name: 'Studio', offline: true }],
        reaches: (node) => node === NODE_B,
        chats: { open: () => ({ close: () => {} }), live: () => true, writing: () => [], messages: () => [] }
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
      { id: NODE_C, name: 'Studio', unavailable: 'Needs Full on Studio.' }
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
