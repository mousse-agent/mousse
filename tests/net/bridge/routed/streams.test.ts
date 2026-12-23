/**
 * Each computer that works on this computer's threads reads through streams of its own: a thread
 * stream, a lists stream, a channel stream and a stream per terminal. No one else reads them.
 */
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MmsRemoteBackend } from '../../../../src/mms/bridge/remote/MmsBackend'
import { MmsThreadSource } from '../../../../src/mms/bridge/remote/MmsThreadSource'
import { type ThreadSourceEvent } from '../../../../src/mms/bridge/remote/ThreadStreamAdapter'
import { liveFileWatchers } from '../../../../src/mms/diagnostics/liveCounts'
import { FOLDER_WATCH } from '../../../../src/mms/files/folderWatch'
import { ownedTemp } from '../../../support/tmp'
import type { RoutedStreamOpened } from '../../../../src/shared/bridge/routed'
import { cleanup } from '../hub/fixture'
import { readStream, routedOwner } from './routedFixture'

// The service asks the internet for model lists; idle connections of Node 26 then end in errors nothing catches (#3201).
vi.stubGlobal('fetch', async () => { throw new Error('Offline') })

afterEach(async () => {
  vi.restoreAllMocks()
  await cleanup()
})

const message = (index: number, content: string) => ({
  id: `m-${index}`,
  role: index % 2 ? ('assistant' as const) : ('user' as const),
  content,
  timestamp: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString()
})
const approval = (threadId: string, requestId: string, extra: Record<string, unknown> = {}) => ({
  requestId,
  threadId,
  instanceId: 'i',
  provider: 'claude',
  action: 'command' as const,
  permissionKey: 'claude:command',
  fingerprint: requestId.padEnd(64, 'f'),
  permissionMode: 'full' as const,
  questions: [
    {
      id: 'permission',
      prompt: 'Run it?',
      options: [
        { id: 'allow', label: 'Allow once', decision: 'allow' as const, scope: 'once' as const },
        {
          id: 'allow_always',
          label: 'Always',
          decision: 'allow' as const,
          scope: 'always' as const
        },
        { id: 'reject', label: 'Reject', decision: 'reject' as const }
      ]
    }
  ],
  ...extra
})

describe('opening a private stream', () => {
  it('tells a snapshot where the stream was before it read the thread, so no record is marked applied that it lacks', async () => {
    const { ok, thread, f } = await routedOwner({ streams: true })
    const t = thread()
    f.mms.orchestrator.getOrCreateSession(t.id).messages = [message(0, 'before')] as never
    const opened = (await ok('stream.open', {
      kind: 'thread',
      threadId: t.id
    })) as RoutedStreamOpened
    const stream = (opened.descriptor as { id: never }).id
    const at = f.targetStore.head(stream)
    // A record lands on the stream while the snapshot is being read.
    const read = f.mms.orchestrator.getMessages.bind(f.mms.orchestrator)
    vi.spyOn(f.mms.orchestrator, 'getMessages').mockImplementation((threadId?: string) => {
      const messages = read(threadId)
      f.mms.orchestrator.emit('thread-messages', { threadId: t.id, messages })
      return messages
    })
    const snapshot = await ok('thread.snapshot', { threadId: t.id })
    const now = f.targetStore.head(stream)
    expect(now.seq).toBeGreaterThan(at.seq)
    expect(snapshot.streamHead).toEqual({ stream, epoch: at.epoch, seq: at.seq })
  }, 60_000)
})

describe('what a private stream carries', () => {
  it('offers "Always for this thread" on a card where the device may make the rule, and a phone never sees it', async () => {
    const { f, thread } = await routedOwner()
    const t = thread()
    f.mms.runEngine.approvals.create(approval(t.id, 'r-1') as never)
    f.mms.runEngine.approvals.create(
      approval(t.id, 'r-reserved', {
        fingerprint: 'e'.repeat(64),
        reason: 'Claude Code keeps this for a person'
      }) as never
    )
    const optionIds = (
      pending: Array<{ requestId: string; questions: Array<{ options?: Array<{ id: string }> }> }>
    ) =>
      Object.fromEntries(
        pending.map((entry) => [entry.requestId, entry.questions[0].options!.map((o) => o.id)])
      )

    const questions = f.mms.questions
    const pending = (source: MmsThreadSource) => {
      const seen: ThreadSourceEvent[] = []
      const stop = source.onThread(t.id, (event) => seen.push(event))
      questions.emit('pending', { requestId: 'r-1', threadId: t.id, questions: [] })
      stop()
      const delta = seen.find((event) => 'type' in event && event.type === 'questions.updated') as {
        data: { pending: Parameters<typeof optionIds>[0] }
      }
      return optionIds(delta.data.pending)
    }
    const allOptions = ['allow', 'allow_always', 'reject']
    const withoutAlways = ['allow', 'reject']
    // A phone has no "Always": it cannot list or revoke rules.
    expect(pending(new MmsThreadSource(f.mms))).toEqual({
      'r-1': withoutAlways,
      'r-reserved': withoutAlways
    })
    // A computer whose limit lets a command run without asking is offered it, except where the provider keeps the request for a person.
    expect(
      pending(new MmsThreadSource(f.mms, undefined, { private: { limit: () => 'full' } }))
    ).toEqual({
      'r-1': allOptions,
      'r-reserved': withoutAlways
    })
    // A computer limited to Auto-accept edits would be asked before a command, so it cannot make a rule for one.
    expect(
      pending(new MmsThreadSource(f.mms, undefined, { private: { limit: () => 'accept_edits' } }))
    ).toEqual({ 'r-1': withoutAlways, 'r-reserved': withoutAlways })
  }, 60_000)
})

describe("what changed in a thread's folder", () => {
  it('reaches the computer that reads the thread, every kind of it, and is watched for only while it reads', async () => {
    const project = ownedTemp('mousse-stream-files-')
    execFileSync('git', ['init', '-q'], { cwd: project.path })
    const { pollMs } = FOLDER_WATCH
    FOLDER_WATCH.pollMs = 100
    let read = true
    const heard: string[] = []
    const kinds = () => [...new Set(heard)].sort()
    try {
      const { ok, f } = await routedOwner({
        streams: {
          isRead: () => read,
          onDelta: (_stream, note) => {
            const { type, data } = note as { type: string; data: { changed: string[] } }
            if (type === 'files.changed') heard.push(...data.changed)
          }
        }
      })
      const { id } = f.mms.projects.openProject(project.path)
      const thread = f.mms.threads.createThread('Followed', id, project.path, { worktreeEnabled: false })
      const unwatched = liveFileWatchers()
      await ok('stream.open', { kind: 'thread', threadId: thread.id })
      // Once its folder is watched, it is told to read everything again.
      await vi.waitFor(() => expect(kinds()).toEqual(['files', 'git']))
      heard.length = 0
      writeFileSync(project.child('made.txt'), 'by a terminal there')
      await vi.waitFor(() => expect(kinds()).toEqual(['files']))

      // Two changes close together: the later one does not take the place of the first.
      heard.length = 0
      f.mms.followedFolders.announce({ threadId: thread.id, changed: ['folder'] })
      f.mms.followedFolders.announce({ threadId: thread.id, changed: ['git'] })
      await vi.waitFor(() => expect(kinds()).toEqual(expect.arrayContaining(['folder', 'git'])))

      // Its reader left; the stream is kept for when it comes back.
      read = false
      await vi.waitFor(() => expect(liveFileWatchers()).toBe(unwatched), { timeout: 10_000 })
      heard.length = 0
      writeFileSync(project.child('meanwhile.txt'), 'nobody reads')
      read = true
      await vi.waitFor(() => expect(kinds()).toEqual(['files', 'git']))
      expect(liveFileWatchers()).toBeGreaterThan(unwatched)
    } finally {
      FOLDER_WATCH.pollMs = pollMs
      await cleanup()
      await project.close()
    }
  }, 60_000)
})

/**
 * Another computer opening one of this computer's threads that is not open yet. The transcript is read off the event
 * loop first; what the open depends on is checked again once it is read, as rows:
 * - nothing changed: the stream opens, from the page read, and the thread is not loaded, not even to learn where its
 *   database is (the thread is in no cache: the daemon just started);
 * - a value was registered as the thread's secret after a message holding it was saved: the viewer gets it masked;
 * - the computer's streams were closed meanwhile (a block, its access gone): it does not open;
 * - the caller's delegation expired meanwhile: it does not open;
 * - the thread is no longer one this computer shares: it does not open;
 * - the stream is open already: it is returned as it is, nothing is read or built.
 */
describe('a thread stream opened cold', () => {
  async function owner(first = '0:') {
    const o = await routedOwner({ streams: true })
    const t = o.f.mms.threads.createThread('Long', undefined, undefined, { started: true })
    const all = Array.from({ length: 8 }, (_, index) => message(index, (index ? `${index}:` : first).padEnd(512 * 1024, 'x')))
    o.f.mms.threads.mutateThreadData(t.id, () => ({ messages: all as never }))
    // As after a restart: no thread is held in memory, so a synchronous read of one would load it whole.
    o.f.mms.threads.forgetThreadData(t.id)
    return { ...o, t }
  }
  /** Holds the transcript read until `release`; `reading` settles once it has started. */
  function heldRead() {
    const original = MmsRemoteBackend.prototype.warm
    let release!: () => void, started!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve)),
      reading = new Promise<void>((resolve) => (started = resolve))
    const warm = vi
      .spyOn(MmsRemoteBackend.prototype, 'warm')
      .mockImplementation(async function (this: MmsRemoteBackend, ...args) {
        started()
        await gate
        return original.apply(this, args)
      })
    return { warm, reading, release }
  }

  it('does not open when the streams of that computer are closed while its transcript is read', async () => {
    const { raw, f, t, adapter } = await owner()
    const held = heldRead()
    const opening = raw('stream.open', { kind: 'thread', threadId: t.id })
    await held.reading
    // As a block does: everything open, or opening, for that computer closes.
    expect(adapter!.privateReaders()).toEqual([f.callerNode])
    adapter!.closePrivate({ reader: f.callerNode })
    held.release()
    await expect(opening).rejects.toMatchObject({ code: 'cancelled' })
    expect(adapter!.privateHead(f.callerNode, t.id)).toBeUndefined()
  }, 120_000)

  it('masks a value registered as the thread secret after the message holding it was saved', async () => {
    const { ok, f, t } = await owner('my token is hunter2 ')
    f.mms.orchestrator.setSecrets({
      tools: {} as never,
      masker: (threadId) => (threadId === t.id ? (text) => text.replaceAll('hunter2', '[secret]') : undefined)
    })
    const opened = (await ok('stream.open', { kind: 'thread', threadId: t.id })) as RoutedStreamOpened
    const { snapshot } = readStream(f, (opened.descriptor as { id: never }).id, t.id)
    const first = (snapshot.messages as Array<{ content: string }>)[0].content
    expect(first.startsWith('my token is [secret] ')).toBe(true)
    expect(JSON.stringify(snapshot)).not.toContain('hunter2')
  }, 120_000)

  it('does not open when the caller delegation expires while its transcript is read', async () => {
    const { raw, f, t, adapter } = await owner()
    const held = heldRead()
    const opening = raw('stream.open', { kind: 'thread', threadId: t.id })
    await held.reading
    // The caller's delegation on this computer's roster has lapsed; this computer's own has not.
    const verify = f.targetIdentity.verifySigned.bind(f.targetIdentity)
    vi.spyOn(f.targetIdentity, 'verifySigned').mockImplementation(((signed: never, root: never) => {
      const value = verify(signed, root) as { subject?: string; expiresAt?: number }
      return value?.subject === f.callerNode && value.expiresAt !== undefined ? { ...value, expiresAt: 0 } : value
    }) as never)
    const builds = vi.spyOn(MmsRemoteBackend.prototype, 'snapshot')
    held.release()
    await expect(opening).rejects.toMatchObject({ code: 'bad_delegation' })
    expect(adapter!.privateHead(f.callerNode, t.id)).toBeUndefined()
    expect(builds).not.toHaveBeenCalled()
  }, 120_000)

  it('does not open when the thread is no longer shared once its transcript is read', async () => {
    const { call, f, t, adapter } = await owner()
    const held = heldRead()
    const opening = call('stream.open', { kind: 'thread', threadId: t.id })
    await held.reading
    const getThread = f.mms.threads.getThread.bind(f.mms.threads)
    vi.spyOn(f.mms.threads, 'getThread').mockImplementation((id: string) =>
      id === t.id ? undefined : getThread(id)
    )
    held.release()
    expect(await opening).toMatchObject({ ok: false, error: { code: 'thread_not_found' } })
    expect(adapter!.privateHead(f.callerNode, t.id)).toBeUndefined()
  }, 120_000)
})
