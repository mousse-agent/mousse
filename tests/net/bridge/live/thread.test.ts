/** A thread as its user's other devices follow it (`ThreadSource`), and what opening one that is not loaded reads. */
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LiveView, type ViewReader } from '../../../../src/mms/bridge/live/LiveView'
import { LiveViews } from '../../../../src/mms/bridge/live/LiveViews'
import { ThreadSource } from '../../../../src/mms/bridge/live/thread'
import { MmsRemoteBackend } from '../../../../src/mms/bridge/remote/MmsBackend'
import { liveFileWatchers } from '../../../../src/mms/diagnostics/liveCounts'
import type { Channel } from '../../../../src/mms/netEngine/session/transport'
import { NetError, type NodeId } from '../../../../src/shared/net'
import type { PermissionMode } from '../../../../src/shared/permissionMode'
import { ownedTemp } from '../../../support/tmp'
import { cleanup } from '../hub/fixture'
import { routedOwner } from '../routed/routedFixture'
import { watchSource } from './readSource'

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
        { id: 'allow_always', label: 'Always', decision: 'allow' as const, scope: 'always' as const },
        { id: 'reject', label: 'Reject', decision: 'reject' as const }
      ]
    }
  ],
  ...extra
})

it('offers "Always for this thread" only on a card where the device may make the rule, in the state and in a change', async () => {
  const { f, thread } = await routedOwner()
  const t = thread()
  f.mms.runEngine.approvals.create(approval(t.id, 'r-1') as never)
  f.mms.runEngine.approvals.create(
    approval(t.id, 'r-reserved', { fingerprint: 'e'.repeat(64), reason: 'Claude Code keeps this for a person' }) as never
  )
  type Pending = Array<{ requestId: string; questions: Array<{ options?: Array<{ id: string }> }> }>
  const options = (pending: Pending) =>
    Object.fromEntries(pending.map((entry) => [entry.requestId, entry.questions[0]!.options!.map((option) => option.id)]))
  // One view for two devices: each is told what its own limit allows.
  const limits: Record<string, PermissionMode> = { full: 'full', edits: 'accept_edits' }
  let limitChanged!: () => void
  const source = () => new ThreadSource(f.mms, new MmsRemoteBackend(f.mms), t.id, {
    of: (reader) => limits[reader]!,
    onChange: (listener) => {
      limitChanged = listener
      return () => undefined
    }
  })
  for (const reader of ['full', 'edits']) {
    const watched = watchSource(source(), reader)
    f.mms.questions.emit('pending', { requestId: 'r-1', threadId: t.id, questions: [] })
    const told = watched.changes.find((change) => change.type === 'questions.updated')!.data as { pending: Pending }
    const expected = {
      // A device limited to Auto-accept edits is asked before a command, so it makes no rule for one.
      'r-1': reader === 'full' ? ['allow', 'allow_always', 'reject'] : ['allow', 'reject'],
      // The provider keeps this one for a person, whatever the limit.
      'r-reserved': ['allow', 'reject']
    }
    expect(options(told.pending)).toEqual(expected)
    expect(options((watched.full() as { pendingQuestions: Pending }).pendingQuestions)).toEqual(expected)
    // Its limit goes down while the card is open: it is told what is left.
    const before = limits[reader]!
    limits[reader] = 'ask'
    limitChanged()
    expect(options((watched.changes.at(-1)!.data as { pending: Pending }).pending)['r-1']).toEqual(['allow', 'reject'])
    limits[reader] = before
    watched.stop()
  }
}, 60_000)

it("says every kind of change in the thread's folder, which is watched only while a device reads it", async () => {
  const project = ownedTemp('mousse-view-files-')
  execFileSync('git', ['init', '-q'], { cwd: project.path })
  const { f } = await routedOwner()
  const { id } = f.mms.projects.openProject(project.path)
  const thread = f.mms.threads.createThread('Followed', id, project.path, { worktreeEnabled: false })
  const view = new LiveView(new ThreadSource(f.mms, new MmsRemoteBackend(f.mms), thread.id, { of: () => 'full', onChange: () => () => undefined }))
  /** The newest note of each key, as a device that is slow to take them gets them. */
  const notes = new Map<string, string[]>()
  const kinds = () => [...new Set([...notes.values()].flat())].sort()
  const device = (): ViewReader => ({
    wake: () => undefined,
    end: () => undefined,
    notice: (key, { type, data }) => type === 'files.changed' && void notes.set(key, (data as { changed: string[] }).changed)
  })
  const [first, second] = [device(), device()]
  const unwatched = liveFileWatchers()
  try {
    view.join(first)
    // Once its folder is watched, everything in it may have changed.
    await vi.waitFor(() => expect(kinds()).toEqual(['files', 'git']))
    notes.clear()
    writeFileSync(project.child('made.txt'), 'by a terminal there')
    await vi.waitFor(() => expect(kinds()).toEqual(['files']))

    notes.clear()
    f.mms.followedFolders.announce({ threadId: thread.id, changed: ['folder'] })
    f.mms.followedFolders.announce({ threadId: thread.id, changed: ['git'] })
    await vi.waitFor(() => expect(kinds()).toEqual(['files', 'folder', 'git']))

    // The view is kept after its last device left, the watch is not.
    view.join(second)
    view.leave(first)
    expect(liveFileWatchers()).toBeGreaterThan(unwatched)
    view.leave(second)
    await vi.waitFor(() => expect(liveFileWatchers()).toBe(unwatched))
    notes.clear()
    writeFileSync(project.child('meanwhile.txt'), 'nobody reads')
    view.join(first)
    await vi.waitFor(() => expect(kinds()).toEqual(['files', 'git']))
    expect(liveFileWatchers()).toBeGreaterThan(unwatched)
    view.close()
    await vi.waitFor(() => expect(liveFileWatchers()).toBe(unwatched))
  } finally {
    view.close()
    await cleanup()
    await project.close()
  }
}, 60_000)

/** A thread that is in no cache (the daemon just started): its transcript is read off the event loop. */
describe('a thread opened cold', () => {
  async function cold(first = '0:') {
    const o = await routedOwner()
    const t = o.f.mms.threads.createThread('Long', undefined, undefined, { started: true })
    const all = Array.from({ length: 8 }, (_, index) => message(index, (index ? `${index}:` : first).padEnd(512 * 1024, 'x')))
    o.f.mms.threads.mutateThreadData(t.id, () => ({ messages: all as never }))
    o.f.mms.threads.forgetThreadData(t.id)
    const backend = new MmsRemoteBackend(o.f.mms)
    const views = new LiveViews({ source: () => ({ source: new ThreadSource(o.f.mms, backend, t.id, { of: () => 'full', onChange: () => () => undefined }) }) })
    const sent: Array<{ header: Record<string, unknown>; text: string }> = []
    let open = true
    const channel = {
      send: (header: Record<string, unknown>, parts: Uint8Array[] = []) =>
        void sent.push({ header, text: Buffer.concat(parts).toString() }),
      drained: async () => undefined,
      isOpen: () => open,
      end: () => void (open = false),
      reset: () => void (open = false),
      onEnd: () => undefined
    } as unknown as Channel
    let refused: NetError | undefined
    const reading = () =>
      views.open({ kind: 'thread', threadId: t.id }, 'device' as NodeId, channel, undefined, () => {
        if (refused) throw refused
      })
    return { ...o, t, sent, reading, views, refuse: (error: NetError) => (refused = error) }
  }

  it('is read without loading it, and a value registered as its secret after it was saved is masked', async () => {
    const { f, t, sent, reading, views } = await cold('my token is hunter2 ')
    f.mms.orchestrator.setSecrets({
      tools: {} as never,
      masker: (threadId) => (threadId === t.id ? (text) => text.replaceAll('hunter2', '[secret]') : undefined)
    })
    await reading()
    // A note that its folder is watched now may come before or after the state.
    const parts = () => sent.filter((message) => message.header.t === 'batch')
    await vi.waitFor(() => {
      expect(parts().at(-1)?.header).toMatchObject({ full: true })
      expect(parts().at(-1)?.header).not.toHaveProperty('more')
    }, { timeout: 20_000 })
    const whole = parts().map((message) => message.text).join('')
    const { messages } = JSON.parse(whole) as { messages: Array<{ content: string }> }
    expect(messages[0]!.content.startsWith('my token is [secret] ')).toBe(true)
    expect(whole).not.toContain('hunter2')
    expect(f.mms.orchestrator.hasSession(t.id)).toBe(false)
    views.close()
  }, 120_000)

  it('sends nothing of it when the device may no longer read it once its transcript was read', async () => {
    const { sent, reading, refuse, views } = await cold()
    const real = MmsRemoteBackend.prototype.warm
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    const warm = vi.spyOn(MmsRemoteBackend.prototype, 'warm').mockImplementation(async function (this: MmsRemoteBackend, ...args) {
      await held
      return real.apply(this, args)
    })
    await reading()
    await vi.waitFor(() => expect(warm).toHaveBeenCalled())
    refuse(new NetError('forbidden'))
    release()
    await vi.waitFor(() => expect(sent).toHaveLength(1), { timeout: 20_000 })
    expect(sent[0]).toMatchObject({ header: { t: 'end', error: { code: 'forbidden' } }, text: '' })
    expect(views.readBy('device' as NodeId)).toEqual([])
    views.close()
  }, 120_000)
})
