// @vitest-environment jsdom
import { act, createElement, Fragment } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { QueuedMessages, queuedContentWithText, splitQueuedContent } from '../../src/renderer/components/QueuedMessages'
import { ComposerNoticeProvider, ComposerNoticeSlot, ComposerNoticeSource } from '../../src/renderer/components/ComposerNotice'
import { QUEUE_DRAFT_MOVED_NOTICE, STARTING_ITEM_HOLD_MS, useThreadQueue, type QueueHold } from '../../src/renderer/hooks/useThreadQueue'
import { useAppStore } from '../../src/renderer/stores/appStore'
import type { TurnSenders } from '../../src/renderer/chat/adapters/mousseToUI'
import { withPendingSteers } from '../../src/renderer/lib/pendingSteers'
import { forkedReviewPreamble } from '../../src/mms/run/delegation/guidance'
import type { QueuedMessage, Thread } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const queued = (id: string, content: string, patch: Partial<QueuedMessage> = {}): QueuedMessage =>
  ({ id, threadId: 't1', content, enqueuedAt: '2026-11-09T10:00:00Z', order: 1, intent: 'normal', state: 'pending', source: 'gui', ...patch }) as QueuedMessage

let host: HTMLDivElement
let root: Root
let push: ((event: { threadId: string; items: QueuedMessage[] }) => void) | null
/** What the daemon lists. */
let listed: QueuedMessage[]
let api: { list: ReturnType<typeof vi.fn>; edit: ReturnType<typeof vi.fn>; reorder: ReturnType<typeof vi.fn>; remove: ReturnType<typeof vi.fn>; promoteToSteer: ReturnType<typeof vi.fn> }
/** What the queue handed to the composer. */
let toComposer: ReturnType<typeof vi.fn>

/** The queue as the chat renders it: in the conversation, with its errors and notes in the composer's notice slot. */
function Chat({ hold = null, lastPromptId = null, lastPromptQueueItemId = null, turnSettingUp = false, senders }: { senders?: TurnSenders; hold?: QueueHold | null; lastPromptId?: string | null; lastPromptQueueItemId?: string | null; turnSettingUp?: boolean }) {
  const thread = useThreadQueue({ threadId: 't1', hold, onDraftToComposer: toComposer, lastPromptId, lastPromptQueueItemId, turnSettingUp })
  // The reply's steered messages, as the conversation shows them: the transcript with the turn's waiting steers.
  const transcript = useAppStore((state) => state.messages)
  const steered = withPendingSteers(transcript, thread.steers, thread.uncertain).filter((message) => message.role === 'user' && message.steered)
  return createElement(Fragment, null,
    createElement('ol', { className: 'reply' }, steered.map((message) => createElement('li', { key: message.id }, message.content))),
    createElement(ComposerNoticeSource, { notice: thread.error ? { tone: 'error', title: thread.error, onDismiss: thread.clearError } : null }),
    createElement(ComposerNoticeSource, { notice: thread.draftMoved ? { tone: 'info', title: QUEUE_DRAFT_MOVED_NOTICE, onDismiss: thread.dismissDraftMoved } : null }),
    createElement(ComposerNoticeSource, { notice: thread.notice ? { tone: 'info', title: thread.notice, onDismiss: thread.clearNotice } : null }),
    createElement(ComposerNoticeSlot),
    // The transcript's prompt of the turn now starting, before it is saved.
    thread.opening && createElement('p', { className: 'opening-prompt', 'data-opening-id': thread.opening.id }, thread.opening.content),
    createElement(QueuedMessages, { queue: thread, senders }))
}

beforeEach(async () => {
  ;(await import('../../src/renderer/lib/steerKey')).forgetSteerKey()
})

beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  push = null
  listed = []
  toComposer = vi.fn()
  // Open edits and their notices live in the app store, by thread.
  useAppStore.setState({ queueEditDrafts: {}, queueDraftNotices: {}, messages: [] })
  api = {
    list: vi.fn(async () => listed),
    edit: vi.fn(async (_thread: string, itemId: string, content: string) => ({ item: queued(itemId, content) })),
    reorder: vi.fn(async (_thread: string, ids: string[]) => ids.map((id) => listed.find((item) => item.id === id)!)),
    remove: vi.fn(async () => null),
    promoteToSteer: vi.fn(async () => ({ ok: true }))
  }
  ;(window as unknown as { mousse: unknown }).mousse = {
    queue: { ...api, onUpdated: (listener: typeof push) => { push = listener; return () => { push = null } } }
  }
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const show = async (items: QueuedMessage[], hold: QueueHold | null = null) => {
  listed = items
  act(() => root.render(createElement(ComposerNoticeProvider, null, createElement(Chat, { hold }))))
  await act(async () => { push!({ threadId: 't1', items }) })
}
const rows = () => [...host.querySelectorAll<HTMLElement>('.queued-message')]
/** The steered messages the reply shows, by their words. */
const reply = () => [...host.querySelectorAll<HTMLElement>('.reply li')].map((item) => item.textContent)
const row = (id: string) => host.querySelector<HTMLElement>(`[data-queued-id="${id}"]`)!
const button = (id: string, label: string) => row(id).querySelector<HTMLButtonElement>(`button[aria-label^="${label}"]`)
const click = async (element: HTMLElement | null) => { await act(async () => { element!.click() }) }
const key = async (element: HTMLElement, init: KeyboardEventInit) => {
  await act(async () => { element.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })) })
}
const type = async (area: HTMLTextAreaElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(area, value)
    area.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

describe('queued messages in the conversation', () => {
  it('hides the markers the agent reads and keeps them when the text is edited', async () => {
    const content = 'Look at this\n\n[Attached files: notes.txt]'
    expect(splitQueuedContent(content)).toEqual({ text: 'Look at this', markers: '[Attached files: notes.txt]' })
    expect(queuedContentWithText(content, ' Look at that ')).toBe('Look at that\n\n[Attached files: notes.txt]')
    expect(queuedContentWithText('Plain', 'Changed')).toBe('Changed')
    await show([queued('a', content)])
    expect(row('a').querySelector('.chat-user-bubble p')?.textContent).toBe('Look at this')
  })

  it('shows and edits images sent without words as the images alone, and keeps what the agent reads for them', async () => {
    const images = [{ name: 'chart.png', mimeType: 'image/png', data: 'aGk=' }]
    await show([queued('a', '[Image attachment]', { images }), queued('b', '[Image attachment]\n\n[Attached files: notes.txt]', { images })])
    for (const id of ['a', 'b']) {
      expect(row(id).querySelector('.chat-user-message img')).not.toBeNull()
      expect(row(id).textContent).not.toContain('Image attachment')
      await click(button(id, 'Edit'))
      expect(row(id).querySelector('textarea')!.value).toBe('')
      await key(row(id).querySelector('textarea')!, { key: 'Enter' })
      expect(host.querySelector('textarea')).toBeNull()
    }
    // Nothing was typed, so nothing was saved.
    expect(api.edit).not.toHaveBeenCalled()
    await click(button('b', 'Edit'))
    await type(row('b').querySelector('textarea')!, 'What is this?')
    await key(row('b').querySelector('textarea')!, { key: 'Enter' })
    expect(api.edit).toHaveBeenCalledWith('t1', 'b', 'What is this?\n\n[Attached files: notes.txt]', '[Image attachment]\n\n[Attached files: notes.txt]')
  })

  it('shows a waiting review question as the person\'s words, and an edit keeps the guidance its agent reads before them', async () => {
    const guidance = `${forkedReviewPreamble('Cache user lookups', 'thread-1')}\n\n`
    const origin = { kind: 'agent' as const, threadId: 'thread-1', title: 'Cache user lookups', body: { head: guidance.length, tail: 0 } }
    await show([queued('a', `${guidance}Is the key right?`, { origin })])
    // In the person's queue, not a row of an agent's.
    expect(rows()).toHaveLength(1)
    expect(row('a').querySelector('.chat-user-bubble p')?.textContent).toBe('Is the key right?')
    await click(button('a', 'Edit'))
    expect(row('a').querySelector('textarea')!.value).toBe('Is the key right?')
    await type(row('a').querySelector('textarea')!, 'Is the size right?')
    await key(row('a').querySelector('textarea')!, { key: 'Enter' })
    expect(api.edit).toHaveBeenCalledWith('t1', 'a', `${guidance}Is the size right?`, `${guidance}Is the key right?`)
  })

  it('edits in place: Enter saves the new text and the message keeps its place', async () => {
    await show([queued('a', 'one'), queued('b', 'two'), queued('c', 'three')])
    await click(button('b', 'Edit'))
    const area = row('b').querySelector('textarea')!
    expect(area.value).toBe('two')
    expect(document.activeElement).toBe(area)
    await type(area, 'two, but better\nwith a second line')
    await key(area, { key: 'Enter' })
    // Saved only if the message still has the text the edit started from.
    expect(api.edit).toHaveBeenCalledWith('t1', 'b', 'two, but better\nwith a second line', 'two')
    expect(host.querySelector('textarea')).toBeNull()
    expect(rows().map((entry) => entry.dataset.queuedId)).toEqual(['a', 'b', 'c'])
    expect(row('b').querySelector('.chat-user-bubble p')?.textContent).toBe('two, but better\nwith a second line')
  })

  it('keeps the editor open and shows the error when the edit is refused', async () => {
    api.edit.mockRejectedValueOnce(new Error("Error invoking remote method 'queue:edit': Error: Queue item a already started and can no longer be edited."))
    await show([queued('a', 'one')])
    await click(button('a', 'Edit'))
    const area = row('a').querySelector('textarea')!
    await type(area, 'changed')
    await click(button('a', 'Save'))
    expect(host.querySelector('textarea')).not.toBeNull()
    expect(host.querySelector('.composer-notice')?.textContent).toContain('already started')
  })

  describe('when the message changes elsewhere while it is edited', () => {
    const changedLine = () => row('a').querySelector('.queued-message-changed')
    const textButton = (label: string) => [...row('a').querySelectorAll<HTMLButtonElement>('.queued-message-text-btn')].find((entry) => entry.textContent === label)!

    it('keeps the draft and says so when the save finds newer text, then loads the new text on request', async () => {
      api.edit.mockResolvedValueOnce({ item: queued('a', 'theirs'), changed: true })
      await show([queued('a', 'one')])
      await click(button('a', 'Edit'))
      await type(row('a').querySelector('textarea')!, 'mine')
      await click(button('a', 'Save'))
      expect(api.edit).toHaveBeenCalledWith('t1', 'a', 'mine', 'one')
      const area = row('a').querySelector('textarea')!
      expect(area.value).toBe('mine')
      expect(changedLine()?.textContent).toContain('Changed elsewhere')
      expect(button('a', 'Save')!.disabled).toBe(true)
      // The error line of the composer is for failures; this is not one.
      expect(host.querySelector('.composer-notice')).toBeNull()
      await click(textButton('Load new'))
      expect(row('a').querySelector('textarea')!.value).toBe('theirs')
      expect(changedLine()).toBeNull()
    })

    it('saves the kept draft over the new text', async () => {
      api.edit.mockResolvedValueOnce({ item: queued('a', 'theirs'), changed: true })
      await show([queued('a', 'one')])
      await click(button('a', 'Edit'))
      await type(row('a').querySelector('textarea')!, 'mine')
      await click(button('a', 'Save'))
      await click(textButton('Keep mine'))
      expect(changedLine()).toBeNull()
      expect(row('a').querySelector('textarea')!.value).toBe('mine')
      await click(button('a', 'Save'))
      expect(api.edit).toHaveBeenLastCalledWith('t1', 'a', 'mine', 'theirs')
      expect(host.querySelector('textarea')).toBeNull()
    })

    it('says so as soon as the queue shows the new text, when the draft has changes', async () => {
      await show([queued('a', 'one')])
      await click(button('a', 'Edit'))
      await type(row('a').querySelector('textarea')!, 'mine')
      await act(async () => { push!({ threadId: 't1', items: [queued('a', 'theirs')] }) })
      expect(row('a').querySelector('textarea')!.value).toBe('mine')
      expect(changedLine()?.textContent).toContain('Changed elsewhere')
    })

    it('follows the new text when the draft has no changes of its own', async () => {
      await show([queued('a', 'one')])
      await click(button('a', 'Edit'))
      await act(async () => { push!({ threadId: 't1', items: [queued('a', 'one, revised')] }) })
      const area = row('a').querySelector('textarea')!
      expect(area.value).toBe('one, revised')
      expect(changedLine()).toBeNull()
      await type(area, 'one, revised again')
      await click(button('a', 'Save'))
      expect(api.edit).toHaveBeenCalledWith('t1', 'a', 'one, revised again', 'one, revised')
    })
  })

  describe('when the message starts while it is edited', () => {
    const editA = async (text: string) => {
      await show([queued('a', 'one'), queued('b', 'two')])
      await click(button('a', 'Edit'))
      await type(row('a').querySelector('textarea')!, text)
    }

    it('moves the unsaved edit to the composer when the message leaves the queue', async () => {
      await editA('one, but better')
      await act(async () => { push!({ threadId: 't1', items: [queued('b', 'two')] }) })
      expect(toComposer).toHaveBeenCalledWith('t1', expect.objectContaining({ text: 'one, but better', markers: '' }))
      expect(host.querySelector('textarea')).toBeNull()
      expect(host.querySelector('.composer-notice')?.textContent).toContain(QUEUE_DRAFT_MOVED_NOTICE)
    })

    it('moves it too when the message is still listed but already sending', async () => {
      await editA('one, but better')
      await act(async () => { push!({ threadId: 't1', items: [queued('a', 'one', { state: 'steering' }), queued('b', 'two')] }) })
      expect(toComposer).toHaveBeenCalledWith('t1', expect.objectContaining({ text: 'one, but better', markers: '' }))
      expect(host.querySelector('textarea')).toBeNull()
    })

    it('shows only the composer note when the save was refused because the message started', async () => {
      const answer = deferred<{ item: QueuedMessage }>()
      api.edit.mockReturnValueOnce(answer.promise)
      await editA('one, but better')
      await click(button('a', 'Save'))
      await act(async () => { push!({ threadId: 't1', items: [queued('b', 'two')] }) })
      await act(async () => { answer.reject(new Error("Error invoking remote method 'queue:edit': Error: Queue item a already started and can no longer be edited.")) })
      expect(toComposer).toHaveBeenCalledWith('t1', expect.objectContaining({ text: 'one, but better', markers: '' }))
      const notices = [...host.querySelectorAll('.composer-notice')].map((entry) => entry.textContent)
      expect(notices).toHaveLength(1)
      expect(notices[0]).toContain(QUEUE_DRAFT_MOVED_NOTICE)
    })

    it('waits for a save in flight, and recovers nothing when it went through', async () => {
      const answer = deferred<{ item: QueuedMessage }>()
      api.edit.mockReturnValueOnce(answer.promise)
      await editA('one, but better')
      await click(button('a', 'Save'))
      // The daemon saved it and the message started before the answer came back.
      await act(async () => { push!({ threadId: 't1', items: [queued('b', 'two')] }) })
      expect(toComposer).not.toHaveBeenCalled()
      await act(async () => { answer.resolve({ item: queued('a', 'one, but better') }) })
      expect(toComposer).not.toHaveBeenCalled()
      expect(host.querySelector('textarea')).toBeNull()
      expect(host.querySelector('.composer-notice')).toBeNull()
    })

    it("keeps the message's attachments and references with the recovered draft", async () => {
      const image = { name: 'shot.png', mimeType: 'image/png', data: btoa('png bytes') }
      const markers = '[Attached files: notes.txt]'
      await show([queued('a', `Look at this\n\n${markers}`, { images: [image] }), queued('b', 'two')])
      await click(button('a', 'Edit'))
      await type(row('a').querySelector('textarea')!, 'Look at that')
      await act(async () => { push!({ threadId: 't1', items: [queued('b', 'two')] }) })
      expect(toComposer).toHaveBeenCalledWith('t1', expect.objectContaining({ text: 'Look at that', markers, images: [image] }))
    })

    it('gives the images back when the edit cleared the text of a message with images', async () => {
      const image = { name: 'shot.png', mimeType: 'image/png', data: btoa('png bytes') }
      await show([queued('a', 'Look at this', { images: [image] }), queued('b', 'two')])
      await click(button('a', 'Edit'))
      await type(row('a').querySelector('textarea')!, '')
      await act(async () => { push!({ threadId: 't1', items: [queued('b', 'two')] }) })
      expect(toComposer).toHaveBeenCalledWith('t1', expect.objectContaining({ text: '', markers: '', images: [image] }))
      expect(host.querySelector('.composer-notice')?.textContent).toContain(QUEUE_DRAFT_MOVED_NOTICE)
    })
  })

  it('sends the clicked message now, by its id, once however often Send now is clicked before it answers', async () => {
    let answer!: () => void
    api.promoteToSteer.mockImplementation(() => new Promise((resolve) => { answer = () => resolve({ ok: true }) }))
    await show([queued('a', 'one'), queued('b', 'two'), queued('c', 'three')])
    const send = button('c', 'Send')!
    // Two clicks in the same frame, before the button shows busy.
    await act(async () => { send.click(); send.click() })
    expect(api.promoteToSteer).toHaveBeenCalledTimes(1)
    expect(api.promoteToSteer).toHaveBeenCalledWith('t1', 'c')
    await act(async () => { answer() })
    // The daemon lists C as the turn's steer: it leaves the queue for the reply, A and B wait in order.
    await act(async () => { push!({ threadId: 't1', items: [queued('a', 'one'), queued('b', 'two'), queued('c', 'three', { intent: 'steer', state: 'steering' })] }) })
    expect(rows().map((item) => item.dataset.queuedId)).toEqual(['a', 'b'])
    expect(reply()).toEqual(['three'])
  })

  it("agents' waiting messages are one row ahead of the person's, each still removable, and keep their places when the person reorders theirs", async () => {
    const agent = { origin: { kind: 'agent' as const, threadId: 'writer', title: 'Changelog writer' } }
    await show([queued('x', 'from an agent', agent), queued('y', 'from it again', agent), queued('a', 'one'), queued('b', 'two')])
    // The person's messages are all their list holds, so agents' ones take none of the room it shows them in.
    expect(rows().map((item) => item.dataset.queuedId)).toEqual(['a', 'b'])
    expect(row('x').closest('.queued-messages-list')).toBeNull()
    expect(row('x').closest('details')).toBe(row('y').closest('details'))
    expect(row('x').closest('details')?.open).toBe(false)
    await key(row('b').querySelector<HTMLElement>('.queued-message-grip')!, { key: 'ArrowUp', altKey: true })
    expect(api.reorder).toHaveBeenCalledWith('t1', ['x', 'y', 'b', 'a'])
    await click(button('y', 'Remove'))
    expect(api.remove).toHaveBeenCalledWith('t1', 'y')
  })

  it("an agent's message that waits its turn shows where it runs: between the person's, or behind them all", async () => {
    const agent = { origin: { kind: 'agent' as const, threadId: 'writer', title: 'Changelog writer' } }
    const order = () => [...host.querySelectorAll<HTMLElement>('.queued-agent-message, .queued-message-bubble')].map((item) => item.closest<HTMLElement>('[data-queued-id]')!.dataset.queuedId)
    const items = [queued('x', 'first', agent), queued('a', 'one'), queued('q', 'its turn', agent), queued('b', 'two'), queued('z', 'last', agent)]
    await show(items)
    expect(order()).toEqual(['x', 'a', 'q', 'b', 'z'])
    // The keys on its row are not the next message's.
    await key(button('q', 'Remove')!, { key: 'Enter', ctrlKey: true })
    expect(api.promoteToSteer).not.toHaveBeenCalled()
    await click(button('q', 'Remove'))
    expect(api.remove).toHaveBeenCalledWith('t1', 'q')
  })

  it('a double click on Send now sends only the clicked message', async () => {
    await show([queued('a', 'one'), queued('b', 'two'), queued('c', 'three')])
    await click(button('c', 'Send'))
    // The second click of the double click, wherever it lands, sends nothing.
    await act(async () => { button('b', 'Send')!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 2 })) })
    expect(api.promoteToSteer).toHaveBeenCalledTimes(1)
    expect(api.promoteToSteer).toHaveBeenCalledWith('t1', 'c')
  })

  it('shows a message sent now in the reply once the daemon lists it as the turn\'s steer, while the provider holds it, and once when the turn reads it', async () => {
    await show([queued('a', 'one'), queued('b', 'two')])
    await click(button('b', 'Send'))
    await act(async () => { push!({ threadId: 't1', items: [queued('a', 'one'), queued('b', 'two', { intent: 'steer', state: 'steering' })] }) })
    expect(reply()).toEqual(['two'])
    expect(rows().map((item) => item.dataset.queuedId)).toEqual(['a'])
    // Handed to the provider (`claimed`), which queues it until a tool ends: still the reply's, the only sign of the steer.
    await act(async () => { push!({ threadId: 't1', items: [queued('a', 'one'), queued('b', 'two', { intent: 'steer', state: 'claimed' })] }) })
    expect(reply()).toEqual(['two'])
    expect(rows().map((item) => item.dataset.queuedId)).toEqual(['a'])
    // The row the turn writes when it reads it has the queued message's id: shown once, before and after the list drops it.
    await act(async () => {
      useAppStore.getState().addMessage({ id: 'b', role: 'user', content: 'two', timestamp: '2026-11-09T10:01:00Z', steered: true } as never)
    })
    expect(reply()).toEqual(['two'])
    await act(async () => { push!({ threadId: 't1', items: [queued('a', 'one')] }) })
    expect(reply()).toEqual(['two'])
    expect(rows().map((item) => item.dataset.queuedId)).toEqual(['a'])
  })

  it('shows a steer the turn hands back in the queue again, first, and out of the reply', async () => {
    await show([queued('a', 'one'), queued('b', 'two')])
    await click(button('b', 'Send'))
    await act(async () => { push!({ threadId: 't1', items: [queued('a', 'one'), queued('b', 'two', { intent: 'steer', state: 'steering' })] }) })
    expect(reply()).toEqual(['two'])
    // The turn ended without reading it: the daemon lists B as waiting, first.
    await act(async () => { push!({ threadId: 't1', items: [queued('b', 'two'), queued('a', 'one')] }) })
    expect(rows().map((item) => item.dataset.queuedId)).toEqual(['b', 'a'])
    expect(reply()).toEqual([])
  })

  it('shows a message whose delivery is uncertain in the reply, not in the queue', async () => {
    await show([queued('a', 'one'), queued('u', 'maybe read', { state: 'uncertain' })])
    expect(rows().map((item) => item.dataset.queuedId)).toEqual(['a'])
    expect(reply()).toEqual(['maybe read'])
  })

  it('takes a refused message out of the reply as it comes back to the queue', async () => {
    api.promoteToSteer.mockResolvedValueOnce({ ok: false })
    await show([queued('a', 'one'), queued('b', 'two')])
    await click(button('b', 'Send'))
    expect(rows().map((item) => item.dataset.queuedId)).toEqual(['a', 'b'])
    expect(reply()).toEqual([])
  })

  it('a second steer key press right after the first does not send the next queued message too', async () => {
    await show([queued('a', 'one'), queued('b', 'two'), queued('c', 'three')])
    const row = rows().find((item) => item.dataset.queuedId === 'a')!
    row.focus()
    await key(row, { key: 'Enter', ctrlKey: true })
    // Focus moved on to B; the same chord pressed again a moment later lands there.
    const next = document.activeElement as HTMLElement
    expect(next.dataset.queuedId).toBe('b')
    await key(next, { key: 'Enter', ctrlKey: true })
    expect(api.promoteToSteer).toHaveBeenCalledTimes(1)
    expect(api.promoteToSteer).toHaveBeenCalledWith('t1', 'a')
    // Held down past that moment, the same press still sends nothing more.
    ;(await import('../../src/renderer/lib/steerKey')).forgetSteerKey()
    await key(next, { key: 'Enter', ctrlKey: true, repeat: true })
    expect(api.promoteToSteer).toHaveBeenCalledTimes(1)
  })

  it('puts a message back in the queue when Send now is refused', async () => {
    api.promoteToSteer.mockRejectedValueOnce(new Error('No active turn to steer on this thread.'))
    await show([queued('a', 'one'), queued('b', 'two')])
    await click(button('b', 'Send'))
    expect(rows().map((item) => item.dataset.queuedId)).toEqual(['a', 'b'])
  })

  it('sends a focused queued message now with the steer key, once', async () => {
    await show([queued('a', 'one'), queued('b', 'two')])
    const row = rows().find((item) => item.dataset.queuedId === 'b')!
    row.focus()
    await key(row, { key: 'Enter', ctrlKey: true })
    await key(row, { key: 'Enter', ctrlKey: true })
    expect(api.promoteToSteer).toHaveBeenCalledTimes(1)
    expect(api.promoteToSteer).toHaveBeenCalledWith('t1', 'b')
    // Focus moves on to the next queued message (here the first, as B was last), not to the page, where the same
    // chord would answer an approval; and that is held off for a moment too.
    expect(document.activeElement).toBe(rows().find((item) => item.dataset.queuedId === 'a'))
    const { steerKeyRecently } = await import('../../src/renderer/lib/steerKey')
    expect(steerKeyRecently()).toBe(true)
    // Enter alone, or with another modifier, does nothing here.
    await key(rows()[0]!, { key: 'Enter' })
    await key(rows()[0]!, { key: 'Enter', ctrlKey: true, shiftKey: true })
    expect(api.promoteToSteer).toHaveBeenCalledTimes(1)
  })
})

describe('the first queued message when its turn starts', () => {
  /** The chat with the transcript's last prompt: `p1` until the next turn's prompt shows. */
  const render = (prompt: { id: string; queueItemId?: string }, turnSettingUp = false) =>
    act(() => root.render(createElement(ComposerNoticeProvider, null, createElement(Chat, { lastPromptId: prompt.id, lastPromptQueueItemId: prompt.queueItemId ?? null, turnSettingUp }))))
  const start = async (items: QueuedMessage[]) => {
    listed = items
    render({ id: 'p1' })
    await act(async () => { push!({ threadId: 't1', items }) })
  }
  const ids = () => rows().map((item) => item.dataset.queuedId)

  /** The prompt the transcript shows for the turn now starting, before it is saved. */
  const opening = () => host.querySelector<HTMLElement>('.opening-prompt')?.dataset.openingId ?? null

  it('leaves the queue as the daemon takes it, and is the starting turn’s prompt until its saved prompt shows', async () => {
    await start([queued('a', 'one'), queued('b', 'two')])
    // The daemon took A for its turn; its prompt is not saved yet. It shows as that turn's prompt, above its Working
    // row, never in the queue under it.
    await act(async () => { push!({ threadId: 't1', items: [queued('b', 'two')] }) })
    expect(ids()).toEqual(['b'])
    expect(opening()).toBe('a')
    // Its saved prompt shows: it hands over in the same render.
    render({ id: 'p2', queueItemId: 'a' })
    expect(ids()).toEqual(['b'])
    expect(opening()).toBeNull()
  })

  it('is the starting turn’s prompt whatever it waited for before', async () => {
    await start([queued('a', 'one', { waitsFor: 'finish' })])
    expect(row('a').querySelector('.queued-message-state')?.textContent).toBe('Waits for the last turn to finish')
    // The last turn finished and the daemon took A for the next one, still being set up.
    await act(async () => { push!({ threadId: 't1', items: [] }) })
    expect(ids()).toEqual([])
    expect(opening()).toBe('a')
  })

  it('stays as long as its turn is being set up, then waits a while for its prompt', async () => {
    vi.useFakeTimers()
    try {
      await start([queued('a', 'one')])
      // The daemon took A for its turn, whose setup takes a minute.
      render({ id: 'p1' }, true)
      await act(async () => { push!({ threadId: 't1', items: [] }) })
      await act(async () => { vi.advanceTimersByTime(60_000) })
      expect(ids()).toEqual([])
      expect(opening()).toBe('a')
      // The setup ends: its prompt is due; with none, it leaves after the usual while.
      render({ id: 'p1' })
      await act(async () => { vi.advanceTimersByTime(STARTING_ITEM_HOLD_MS) })
      expect(opening()).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('leaves when another prompt shows, or after a while when none does', async () => {
    vi.useFakeTimers()
    try {
      await start([queued('a', 'one'), queued('b', 'two')])
      await act(async () => { push!({ threadId: 't1', items: [queued('b', 'two')] }) })
      render({ id: 'p2' })
      expect(ids()).toEqual(['b'])
      await act(async () => { push!({ threadId: 't1', items: [] }) })
      expect(ids()).toEqual([])
      expect(opening()).toBe('b')
      await act(async () => { vi.advanceTimersByTime(STARTING_ITEM_HOLD_MS) })
      expect(opening()).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
})

/** A promise the test settles. */
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

describe('a message shown while its send is on its way', () => {
  function SendingChat({ optimistic, hidden, onQueueObserved }: {
    optimistic: QueuedMessage[]
    hidden?: ReadonlySet<string>
    onQueueObserved?: (threadId: string, items: QueuedMessage[]) => void
  }) {
    const thread = useThreadQueue({ threadId: 't1', optimisticItems: optimistic, hiddenRequestIds: hidden, onQueueObserved })
    return createElement(QueuedMessages, { queue: thread })
  }
  const ids = () => rows().map((item) => item.dataset.queuedId)

  it('shows once when the queue lists it before the send answers', async () => {
    const observed = vi.fn()
    const copy = queued('optimistic:x', 'two', { clientRequestId: 'req-2' })
    act(() => root.render(createElement(SendingChat, { optimistic: [copy], onQueueObserved: observed })))
    await act(async () => { push!({ threadId: 't1', items: [queued('a', 'one')] }) })
    expect(ids()).toEqual(['a', 'optimistic:x'])
    // The daemon lists the item its send queued; the send has not answered yet.
    await act(async () => { push!({ threadId: 't1', items: [queued('a', 'one'), queued('srv-2', 'two', { clientRequestId: 'req-2' })] }) })
    expect(ids()).toEqual(['a', 'srv-2'])
    expect(observed).toHaveBeenLastCalledWith('t1', expect.arrayContaining([
      expect.objectContaining({ id: 'srv-2', clientRequestId: 'req-2' })
    ]), [expect.objectContaining({ id: 'a' })])
  })

  it('keeps an identical message sent earlier apart from it', async () => {
    const copy = queued('optimistic:x', 'two', { clientRequestId: 'req-2' })
    act(() => root.render(createElement(SendingChat, { optimistic: [copy] })))
    await act(async () => { push!({ threadId: 't1', items: [queued('srv-1', 'two', { clientRequestId: 'req-1' })] }) })
    expect(ids()).toEqual(['srv-1', 'optimistic:x'])
  })
})

describe('a change that answers after the thread changed', () => {
  /** The chat with a thread switch: the hook stays, the conversation (and its queue) is drawn per thread. */
  function SwitchingChat({ threadId }: { threadId: string | null }) {
    const thread = useThreadQueue({ threadId, onDraftToComposer: toComposer })
    return createElement(Fragment, null,
      createElement(ComposerNoticeSource, { notice: thread.error ? { tone: 'error', title: thread.error, onDismiss: thread.clearError } : null }),
      createElement(ComposerNoticeSource, { notice: thread.draftMoved ? { tone: 'info', title: QUEUE_DRAFT_MOVED_NOTICE, onDismiss: thread.dismissDraftMoved } : null }),
      createElement(ComposerNoticeSlot),
      createElement(QueuedMessages, { key: threadId ?? 'none', queue: thread }))
  }
  const open = async (threadId: string, items: QueuedMessage[]) => {
    act(() => root.render(createElement(ComposerNoticeProvider, null, createElement(SwitchingChat, { threadId }))))
    await act(async () => { push!({ threadId, items }) })
  }
  /** Shows no thread at all. */
  const close = () => { act(() => root.render(createElement(ComposerNoticeProvider, null, createElement(SwitchingChat, { threadId: null })))) }
  /** The thread list as the app has it; a thread that leaves it was deleted. */
  const threadList = (...ids: string[]) => { act(() => { useAppStore.setState({ threads: ids.map((id) => ({ id, name: id }) as Thread) }) }) }
  const editT1 = async (text: string) => {
    await open('t1', t1)
    await click(button('a', 'Edit'))
    await type(row('a').querySelector('textarea')!, text)
  }
  const t1 = [queued('a', 'one'), queued('b', 'two')]
  const t2 = [queued('x', 'other thread', { threadId: 't2' })]
  const ids = () => rows().map((entry) => entry.dataset.queuedId)

  it("leaves the new thread's queue alone when a reorder of the old one is saved late", async () => {
    const answer = deferred<QueuedMessage[]>()
    api.reorder.mockReturnValueOnce(answer.promise)
    await open('t1', t1)
    await key(button('a', 'Reorder')!, { key: 'ArrowDown', altKey: true })
    await open('t2', t2)
    await act(async () => { answer.resolve([t1[1]!, t1[0]!]) })
    expect(ids()).toEqual(['x'])
  })

  it('shows nothing and reloads nothing when a change of the old thread fails late', async () => {
    const reorder = deferred<QueuedMessage[]>()
    const remove = deferred<null>()
    const steer = deferred<boolean>()
    api.reorder.mockReturnValueOnce(reorder.promise)
    api.remove.mockReturnValueOnce(remove.promise)
    api.promoteToSteer.mockReturnValueOnce(steer.promise)
    await open('t1', t1)
    await key(button('a', 'Reorder')!, { key: 'ArrowDown', altKey: true })
    await click(button('b', 'Remove'))
    await click(button('a', 'Send'))
    await open('t2', t2)
    api.list.mockClear()
    await act(async () => {
      reorder.reject(new Error('nope'))
      remove.reject(new Error('nope'))
      steer.resolve(false)
    })
    await act(async () => { await new Promise((done) => setTimeout(done, 200)) })
    expect(ids()).toEqual(['x'])
    expect(host.querySelector('.composer-notice')).toBeNull()
    expect(api.list).not.toHaveBeenCalledWith('t1')
  })

  it("does not put the old thread's messages back when its edit fails late", async () => {
    const answer = deferred<{ item: QueuedMessage }>()
    api.edit.mockReturnValueOnce(answer.promise)
    await open('t1', t1)
    await click(button('a', 'Edit'))
    await type(row('a').querySelector('textarea')!, 'changed')
    await click(button('a', 'Save'))
    await open('t2', t2)
    await act(async () => { answer.reject(new Error('nope')) })
    expect(ids()).toEqual(['x'])
    expect(host.querySelector('.composer-notice')).toBeNull()
  })

  it('says who sent a message that waits, as a sent one does', async () => {
    await show([queued('theirs', 'Sent there'), queued('here', 'Sent here')])
    act(() => root.render(createElement(ComposerNoticeProvider, null, createElement(Chat, { senders: { theirs: { device: 'Travel laptop' } } }))))
    expect(rows().map((item) => item.querySelector('.chat-user-sent-from')?.textContent)).toEqual(['from Travel laptop', undefined])
  })

  it('keeps an unsaved edit open with its draft across a switch to another thread and back', async () => {
    await open('t1', t1)
    await click(button('a', 'Edit'))
    await type(row('a').querySelector('textarea')!, 'one, still being written')
    await open('t2', t2)
    expect(host.querySelector('textarea')).toBeNull()
    await open('t1', t1)
    expect(row('a').querySelector('textarea')?.value).toBe('one, still being written')
    expect(toComposer).not.toHaveBeenCalled()
  })

  it('recovers the draft into its own thread when the message starts while another thread is shown', async () => {
    await open('t1', t1)
    await click(button('a', 'Edit'))
    await type(row('a').querySelector('textarea')!, 'one, edited')
    await open('t2', t2)
    await act(async () => { push!({ threadId: 't1', items: [t1[1]!] }) })
    expect(toComposer).toHaveBeenCalledWith('t1', expect.objectContaining({ text: 'one, edited', markers: '' }))
    // The note belongs to that thread: it shows there, not here.
    expect(host.querySelector('.composer-notice')).toBeNull()
    await open('t1', [t1[1]!])
    expect(host.querySelector('textarea')).toBeNull()
    expect(host.querySelector('.composer-notice')?.textContent).toContain(QUEUE_DRAFT_MOVED_NOTICE)
    expect(toComposer).toHaveBeenCalledTimes(1)
  })

  it('recovers the draft when the thread is shown again without the message', async () => {
    await open('t1', t1)
    await click(button('a', 'Edit'))
    await type(row('a').querySelector('textarea')!, 'one, edited')
    await open('t2', t2)
    await open('t1', [t1[1]!])
    expect(toComposer).toHaveBeenCalledWith('t1', expect.objectContaining({ text: 'one, edited', markers: '' }))
    expect(host.querySelector('textarea')).toBeNull()
  })

  it('recovers the draft once when two updates of the hidden thread come before a render', async () => {
    await editT1('one, edited')
    await open('t2', t2)
    await act(async () => {
      push!({ threadId: 't1', items: [t1[1]!] })
      push!({ threadId: 't1', items: [t1[1]!] })
    })
    expect(toComposer).toHaveBeenCalledTimes(1)
  })

  for (const away of ['another thread', 'no thread'] as const) {
    it(`recovers the draft when a save fails after its message left the queue, with ${away} shown`, async () => {
      const answer = deferred<{ item: QueuedMessage }>()
      api.edit.mockReturnValueOnce(answer.promise)
      await editT1('one, edited')
      await click(button('a', 'Save'))
      if (away === 'no thread') close()
      else await open('t2', t2)
      // The message started while the save was in flight: nothing is decided until the save answers.
      await act(async () => { push!({ threadId: 't1', items: [t1[1]!] }) })
      expect(toComposer).not.toHaveBeenCalled()
      await act(async () => { answer.reject(new Error('Queue item a already started and can no longer be edited.')) })
      expect(toComposer).toHaveBeenCalledWith('t1', expect.objectContaining({ text: 'one, edited', markers: '' }))
      expect(useAppStore.getState().queueEditDrafts.t1).toBeUndefined()
    })
  }

  it('forgets the edit and its notice when the thread is deleted', async () => {
    threadList('t1', 't2')
    await editT1('one, edited')
    await open('t2', t2)
    expect(useAppStore.getState().queueEditDrafts.t1).toBeDefined()
    threadList('t2')
    expect(useAppStore.getState().queueEditDrafts.t1).toBeUndefined()
    // The deleted thread's queue drains later: there is nothing to recover.
    await act(async () => { push!({ threadId: 't1', items: [] }) })
    expect(toComposer).not.toHaveBeenCalled()
    // A notice of a deleted thread goes too.
    useAppStore.getState().setQueueDraftNotice('t3', true)
    threadList('t2', 't3')
    threadList('t2')
    expect(useAppStore.getState().queueDraftNotices).toEqual({})
  })

  it('does not recover the edit of a thread deleted while its save was in flight', async () => {
    const answer = deferred<{ item: QueuedMessage }>()
    api.edit.mockReturnValueOnce(answer.promise)
    threadList('t1', 't2')
    await editT1('one, edited')
    await click(button('a', 'Save'))
    await open('t2', t2)
    await act(async () => { push!({ threadId: 't1', items: [] }) })
    threadList('t2')
    await act(async () => { answer.reject(new Error('Thread not found')) })
    expect(toComposer).not.toHaveBeenCalled()
    expect(useAppStore.getState().queueEditDrafts.t1).toBeUndefined()
    expect(useAppStore.getState().queueDraftNotices.t1).toBeUndefined()
  })

  it("does not reload the old thread over the new one's load", async () => {
    const answer = deferred<QueuedMessage[]>()
    api.reorder.mockReturnValueOnce(answer.promise)
    await open('t1', t1)
    await key(button('a', 'Reorder')!, { key: 'ArrowDown', altKey: true })
    // The new thread has no update yet: its own load fills it.
    listed = t2
    act(() => root.render(createElement(ComposerNoticeProvider, null, createElement(SwitchingChat, { threadId: 't2' }))))
    await act(async () => { answer.reject(new Error('nope')) })
    await act(async () => { await new Promise((done) => setTimeout(done, 200)) })
    expect(api.list).not.toHaveBeenCalledWith('t1')
    expect(api.list).toHaveBeenCalledWith('t2')
    expect(ids()).toEqual(['x'])
  })
})
