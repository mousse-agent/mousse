/**
 * A window's cheap check reads a thread's turn with `thread.snapshot` `statusOnly`: the answer has the turn, the
 * activity and the transcript's mark, and builds nothing else. The mark equals the one a full answer carries while
 * nothing changed, and changes with any change a window would show.
 */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MousseMainService } from '../src/mms/MousseMainService'
import { dispatchMethod, transcriptMark } from '../src/mms/protocol/handlers'
import type { ChatMessage } from '../src/shared/types'

const message = (id: string, content: string, extra: Partial<ChatMessage> = {}): ChatMessage =>
  ({ id, role: 'assistant', content, timestamp: '2026-12-01T12:00:00.000Z', ...extra }) as ChatMessage

describe('transcriptMark', () => {
  const base = [message('u1', 'Fix it', { role: 'user' }), message('a1', 'Looking', { streaming: true, toolCall: { status: 'processing' } } as unknown as Partial<ChatMessage>)]
  const queue = [{ id: 'q1', text: 'and then' }]
  const held = transcriptMark(base, queue)

  // Each row is a change a window would show; the mark must differ from the one held.
  const changes: Array<[string, () => string]> = [
    ['text streamed onto the last message', () => transcriptMark([base[0], { ...base[1], content: 'Looking!' }], queue)],
    ['the reply stopped streaming', () => transcriptMark([base[0], { ...base[1], streaming: false }], queue)],
    ['a tool call finished', () => transcriptMark([base[0], { ...base[1], toolCall: { status: 'complete' } } as unknown as ChatMessage], queue)],
    ['a message was added', () => transcriptMark([...base, message('a2', 'Done')], queue)],
    ['a message was removed', () => transcriptMark([base[0]], queue)],
    ['a message was replaced by another id', () => transcriptMark([base[0], { ...base[1], id: 'a1b' }], queue)],
    ['a queued message was added', () => transcriptMark(base, [...queue, { id: 'q2', text: 'more' }])],
    ['a queued message was edited to the same length', () => transcriptMark(base, [{ id: 'q1', text: 'and THAT' }])],
    ['a message was edited to the same length in the middle', () => transcriptMark([message('u1', 'Fxx it', { role: 'user' }), base[1]], queue)],
    ['the queue was claimed', () => transcriptMark(base, [])]
  ]

  it.each(changes)('changes when %s', (_, next) => {
    expect(next()).not.toBe(held)
  })

  it('stays the same for equal messages as new objects', () => {
    expect(transcriptMark(base.map((row) => ({ ...row })), queue.map((row) => ({ ...row })))).toBe(held)
  })

  it('distinguishes queue edits that collided under 32-bit FNV-1a', () => {
    const a = transcriptMark([], [{ id: 'q1', text: 'Check fixture bff4d63ecbe1' }])
    const b = transcriptMark([], [{ id: 'q1', text: 'Check fixture 41c71869c366' }])
    expect(a).not.toBe(b)
  })
})

describe('thread.snapshot statusOnly', () => {
  let home: string
  let mms: MousseMainService
  const ctx = () => ({ mms, globalSequence: () => 7 })

  beforeEach(async () => {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-status-only-')))
    process.env.MOUSSE_HOME = home
    mms = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'test' })
    await mms.start()
    // Startup queue recovery loads every unsettled thread's session; let it finish before the test makes threads.
    await new Promise((resolve) => setTimeout(resolve, 100))
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await mms.stop()
    rmSync(home, { recursive: true, force: true })
    delete process.env.MOUSSE_HOME
  })

  it('answers the turn, activity and transcript mark without building the rest of a snapshot', async () => {
    const thread = mms.threads.createThread('Shown', undefined, undefined, { started: true })
    mms.threads.mutateThreadData(thread.id, () => ({ messages: [message('u1', 'Fix it', { role: 'user' }), message('a1', 'Done')] }))
    mms.orchestrator.getOrCreateSession(thread.id)
    const full = await dispatchMethod(ctx(), 'thread.snapshot', { threadId: thread.id }) as { messagesMark?: string; messages: ChatMessage[] }
    expect(full.messages.map((row) => row.id)).toEqual(['u1', 'a1'])

    // The expensive parts of a snapshot: none of them may run for a status read.
    const builders = [
      vi.spyOn(mms.threadRuntimes, 'getOrHydrate'),
      vi.spyOn(mms.ptyManager, 'list'),
      vi.spyOn(mms.questions, 'listShownForThread'),
      vi.spyOn(mms.threads, 'loadMessageQueue')
    ]
    const status = await dispatchMethod(ctx(), 'thread.snapshot', { threadId: thread.id, transcript: false, statusOnly: true }) as Record<string, unknown>
    for (const builder of builders) expect(builder).not.toHaveBeenCalled()
    expect(Object.keys(status).sort()).toEqual(['activeTurn', 'activity', 'messagesMark', 'revision', 'turnHeld', 'turnState'])
    expect(typeof status.activity).toBe('string')
    expect(status).toMatchObject({ activeTurn: { active: false, running: false }, turnState: { threadId: thread.id, phase: 'idle' }, revision: 7 })
    // Nothing changed since the full read: the window that holds that transcript is current.
    expect(status.messagesMark).toBe(full.messagesMark)
  })

  it('gives no mark for a thread that is not loaded, so a window reads it in full', async () => {
    const thread = mms.threads.createThread('Unloaded', undefined, undefined, { started: true })
    expect(mms.orchestrator.hasSession(thread.id)).toBe(false)
    const status = await dispatchMethod(ctx(), 'thread.snapshot', { threadId: thread.id, transcript: false, statusOnly: true }) as Record<string, unknown>
    expect(status.messagesMark).toBeUndefined()
    expect(mms.orchestrator.hasSession(thread.id)).toBe(false)
  })
})
