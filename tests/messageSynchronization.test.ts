import { describe, expect, it } from 'vitest'
import { reconcileMessageSnapshot, sortMessagesDeterministic, upsertMessage, useAppStore } from '../src/renderer/stores/appStore'
import type { ChatMessage } from '../src/shared/types'

const stopped: ChatMessage = {
  id: 'assistant-1',
  role: 'assistant',
  content: '(Stopped)',
  timestamp: '2026-07-15T12:00:00.000Z',
  incomplete: true,
  streaming: false
}

describe('renderer message synchronization', () => {
  it('keeps the arrival order of messages that share a timestamp, whatever their ids', () => {
    const at = '2026-07-15T12:00:00.000Z'
    // The id of the tool call sorts before the id of the text it followed.
    const text: ChatMessage = { id: 'f0-text', role: 'assistant', content: 'Looking at the code first.', timestamp: at, turnId: 't1' }
    const tool: ChatMessage = { id: '0a-tool', role: 'assistant', content: 'Read checkout.ts', timestamp: at, turnId: 't1' }
    const user: ChatMessage = { id: 'u1', role: 'user', content: 'Fix it', timestamp: '2026-07-15T11:59:59.000Z', turnId: 't1' }
    expect(upsertMessage(upsertMessage([user], text), tool).map((message) => message.id)).toEqual(['u1', 'f0-text', '0a-tool'])
    // A late, older message still sorts by time; the tie keeps its order.
    const late: ChatMessage = { ...user, id: 'u0', timestamp: '2026-07-15T11:59:58.000Z' }
    expect(sortMessagesDeterministic([user, text, tool, late]).map((message) => message.id)).toEqual(['u0', 'u1', 'f0-text', '0a-tool'])
    expect(reconcileMessageSnapshot([user, text, tool], [user, text, tool]).map((message) => message.id)).toEqual(['u1', 'f0-text', '0a-tool'])
  })

  it('retains a completion update even if the initial message event is delayed', () => {
    expect(upsertMessage([], stopped)).toEqual([stopped])
  })

  it('does not duplicate a delayed initial event after the completion update', () => {
    const streaming = { ...stopped, content: '', incomplete: undefined, streaming: true }
    expect(upsertMessage([stopped], streaming)).toEqual([stopped])
  })

  it('keeps live rows missing from a stale long-thread snapshot', () => {
    const history = Array.from({ length: 1_000 }, (_, index): ChatMessage => ({
      id: `history-${String(index).padStart(4, '0')}`,
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: `message ${index}`,
      timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString()
    }))
    const optimistic: ChatMessage = {
      id: 'optimistic:new', role: 'user', content: 'latest prompt',
      timestamp: '2026-07-15T12:00:01.000Z'
    }
    const stream: ChatMessage = {
      id: 'assistant-new', role: 'assistant', content: 'partial answer', streaming: true,
      timestamp: '2026-07-15T12:00:02.000Z'
    }

    const reconciled = reconcileMessageSnapshot([...history, optimistic, stream], history)
    expect(reconciled).toHaveLength(1_002)
    expect(reconciled.slice(-2)).toEqual([optimistic, stream])
  })

  it('keeps ordinary snapshot reconciliation while authoritative restores replace the selected transcript', () => {
    useAppStore.setState({ profileId: 'message-sync', activeThreadId: 'task', messages: [stopped] })
    useAppStore.getState().applyThreadMessages({ threadId: 'task', messages: [] }, 'message-sync')
    expect(useAppStore.getState().messages).toEqual([stopped])
    useAppStore.getState().applyThreadMessages({ threadId: 'task', messages: [], replace: true }, 'message-sync')
    expect(useAppStore.getState().messages).toEqual([])
    useAppStore.getState().applyThreadMessages({ threadId: 'task', messages: [stopped], replace: true }, 'message-sync')
    expect(useAppStore.getState().messages).toEqual([stopped])
  })

  it('shows a sent message once when the thread view brings its saved copy', () => {
    const earlier: ChatMessage = { id: 'u-earlier', role: 'user', content: 'yes', timestamp: '2026-07-15T11:00:00.000Z' }
    const painted: ChatMessage = { id: 'optimistic:a', role: 'user', content: 'Fix it', timestamp: '2026-07-15T12:00:00.000Z' }
    const saved: ChatMessage = { ...painted, id: 'u-saved', timestamp: '2026-07-15T12:00:15.000Z' }
    useAppStore.setState({ profileId: 'message-sync', activeThreadId: 'new', openingThreadId: null, messages: [painted] })
    useAppStore.getState().applyThreadView({ threadId: 'new', messages: [saved] })
    expect(useAppStore.getState().messages.map((message) => message.id)).toEqual(['u-saved'])

    // The same text sent again while the earlier one is shown keeps its copy until it is saved too.
    const again: ChatMessage = { id: 'optimistic:b', role: 'user', content: 'yes', timestamp: '2026-07-15T12:01:00.000Z' }
    useAppStore.setState({ messages: [earlier, saved, again] })
    useAppStore.getState().applyThreadView({ threadId: 'new', messages: [earlier, saved] })
    expect(useAppStore.getState().messages.map((message) => message.id)).toEqual(['u-earlier', 'u-saved', 'optimistic:b'])

    // A transcript still loading shows only the copy; the earlier "yes" it brings does not take the copy's place.
    useAppStore.setState({ messages: [again] })
    useAppStore.getState().applyThreadView({ threadId: 'new', messages: [earlier, saved] })
    expect(useAppStore.getState().messages.map((message) => message.id)).toEqual(['u-earlier', 'u-saved', 'optimistic:b'])
  })

  it('shows a message with files sent to another computer once, when that computer saves it naming them by its paths', () => {
    // Inputs: the saved copy (the same names, each with its path there), one with fewer files, one with other files of the
    // same count, and a message sent here, whose copy already names its files by path.
    const painted: ChatMessage = { id: 'optimistic:f', role: 'user', content: 'Read these\n\n[Attached files: report.pdf, a_b.txt]', timestamp: '2026-07-15T12:00:00.000Z' }
    const kept = (id: string, list: string): ChatMessage => ({ id, role: 'user', content: `Read these\n\n[Attached files: ${list}]`, timestamp: '2026-07-15T12:00:02.000Z' })
    const fewer = kept('u-fewer', 'report.pdf (/tmp/mousse-attachments/t-1/1a2b3c4d-report.pdf)')
    const other = kept('u-other', 'old.pdf (/tmp/mousse-attachments/t-1/0a0b0c0d-old.pdf), a_b.txt (/tmp/mousse-attachments/t-1/0e0f0a0b-a_b.txt)')
    const saved = kept('u-files', 'report.pdf (/tmp/mousse-attachments/t-1/1a2b3c4d-report.pdf), a_b.txt (/tmp/mousse-attachments/t-1/5e6f7a8b-a_b.txt)')
    useAppStore.setState({ profileId: 'message-sync', activeThreadId: 'remote', openingThreadId: null, messages: [painted] })
    useAppStore.getState().applyThreadView({ threadId: 'remote', messages: [fewer, other] })
    expect(useAppStore.getState().messages.map((message) => message.id)).toEqual(['optimistic:f', 'u-fewer', 'u-other'])
    useAppStore.getState().applyThreadView({ threadId: 'remote', messages: [fewer, other, saved] })
    expect(useAppStore.getState().messages.map((message) => message.id)).toEqual(['u-fewer', 'u-other', 'u-files'])

    // A copy that names its files by path (sent here) is replaced only by the same text.
    const local: ChatMessage = { id: 'optimistic:l', role: 'user', content: 'Here\n\n[Attached files: a.md (/work/a.md)]', timestamp: '2026-07-15T12:01:00.000Z' }
    const another: ChatMessage = { id: 'u-another', role: 'user', content: 'Here\n\n[Attached files: b.md (/work/b.md)]', timestamp: '2026-07-15T12:01:01.000Z' }
    useAppStore.setState({ messages: [local] })
    useAppStore.getState().applyThreadView({ threadId: 'remote', messages: [another] })
    expect(useAppStore.getState().messages.map((message) => message.id)).toEqual(['optimistic:l', 'u-another'])
  })

  it('does not shorten streaming text when a lagging snapshot arrives', () => {
    const live = { ...stopped, content: 'a much longer partial answer', incomplete: undefined, streaming: true }
    const stale = { ...live, content: 'a much' }
    expect(reconcileMessageSnapshot([live], [stale])).toEqual([live])
  })

  describe('a replacement while a sent prompt is not saved yet', () => {
    const saved: ChatMessage = { id: 'u-old', role: 'user', content: 'yes', timestamp: '2026-07-15T11:00:00.000Z' }
    const painted: ChatMessage = { id: 'optimistic:p', role: 'user', content: 'yes', timestamp: '2026-07-15T12:00:00.000Z' }
    const landed: ChatMessage = { ...painted, id: 'u-new', timestamp: '2026-07-15T12:00:02.000Z' }
    const ids = () => useAppStore.getState().messages.map((message) => message.id)
    const replace = (threadId: string, messages: ChatMessage[]) =>
      useAppStore.getState().applyThreadMessages({ threadId, messages, replace: true }, 'message-sync')

    it('keeps the prompt through an empty replacement and swaps it for its saved copy', () => {
      useAppStore.setState({ profileId: 'message-sync', activeThreadId: 'task', messages: [painted] })
      replace('task', [])
      expect(ids()).toEqual(['optimistic:p'])
      replace('task', [landed])
      expect(ids()).toEqual(['u-new'])
    })

    it('keeps a new copy when the replacement brings only an older saved message with the same text', () => {
      useAppStore.setState({ profileId: 'message-sync', activeThreadId: 'task', messages: [saved, painted] })
      replace('task', [saved])
      expect(ids()).toEqual(['u-old', 'optimistic:p'])
    })

    it('still drops saved messages an undo took back', () => {
      useAppStore.setState({ profileId: 'message-sync', activeThreadId: 'task', messages: [saved, stopped] })
      replace('task', [])
      expect(ids()).toEqual([])
    })

    it('keeps the prompt in the cache of a thread not shown', () => {
      useAppStore.setState({ profileId: 'message-sync', activeThreadId: 'bg', messages: [], threads: [] })
      useAppStore.getState().setMessages([saved, stopped, painted])
      useAppStore.getState().switchToThread('other')
      // The undo took back the saved rows; the prompt sent after the replacement was read stays.
      replace('bg', [])
      useAppStore.getState().switchToThread('bg')
      expect(ids()).toEqual(['optimistic:p'])
    })
  })
})
