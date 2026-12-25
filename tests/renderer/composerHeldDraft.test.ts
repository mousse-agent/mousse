// @vitest-environment jsdom
import { act, createElement, StrictMode, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChatComposer, COMPOSER_DRAFT_FLUSH_MS, type ChatComposerProps } from '../../src/renderer/components/ChatComposer'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const dictated = vi.hoisted(() => ({ onTranscript: (_text: string, _instead?: string): void => {} }))
vi.mock('../../src/renderer/dictation/useDictation', () => ({
  useDictation: ({ onTranscript }: typeof dictated) => (dictated.onTranscript = onTranscript, { isRecording: false, recordingPending: false, transcribing: false, recordingDuration: 0, levels: null, error: undefined, dismissError: () => {}, notice: null, start: () => {}, stop: () => {} })
}))

class NoResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

let root: Root
let host: HTMLElement

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('ResizeObserver', NoResizeObserver)
  Element.prototype.scrollIntoView ??= () => {}
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

/** What the parent heard, in order: a draft given back (with its key), or a send. */
type Heard = { draft: string; key: string | undefined } | 'send'

/** A parent that keeps one draft per thread, as the chat view's store does, and shows one thread at a time. */
function render(initial: Record<string, string> = {}, { strict = false } = {}) {
  const heard: Heard[] = []
  const parent: { show: (key: string) => void; write: (key: string, value: string) => void; hear: (words: string | null) => void } = { show: () => {}, write: () => {}, hear: () => {} }
  function Harness() {
    const [key, setKey] = useState('thread-a')
    const [drafts, setDrafts] = useState(initial)
    // Words heard in a running voice chat; null while none runs.
    const [words, setWords] = useState<string | null>(null)
    parent.show = setKey
    parent.hear = setWords
    parent.write = (target, value) => setDrafts((current) => ({ ...current, [target]: value }))
    const props: ChatComposerProps = {
      input: drafts[key] ?? '',
      draftKey: key,
      onInputChange: (value, draftKey) => {
        heard.push({ draft: value, key: draftKey })
        setDrafts((current) => ({ ...current, [draftKey ?? key]: value }))
      },
      attachedFiles: [],
      onAttachedFilesChange: () => {},
      voiceMessages: [],
      onVoiceMessagesChange: () => {},
      enabledSkills: [],
      onSend: () => { heard.push('send') },
      ...(words === null ? {} : {
        voiceSession: { snapshot: { state: 'hearing', partial: words, levels: null }, error: null, start() {}, end() {}, setMuted() {}, sendNow() {}, interrupt() {}, dismissError() {} }
      })
    }
    return createElement(ChatComposer, props)
  }
  act(() => root.render(strict ? createElement(StrictMode, null, createElement(Harness)) : createElement(Harness)))
  return { heard, parent }
}

const box = () => host.querySelector<HTMLTextAreaElement>('textarea.composer-input')!

function type(value: string) {
  const node = box()
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(node, value)
    node.setSelectionRange(value.length, value.length)
    node.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

const rest = (ms = COMPOSER_DRAFT_FLUSH_MS) => act(() => { vi.advanceTimersByTime(ms) })

describe('a composer holding its own draft', () => {
  it('gives the draft on blur, and before a send', () => {
    const { heard } = render({ 'thread-a': 'Fix' })
    type('Fix the')
    act(() => { box().dispatchEvent(new FocusEvent('focusout', { bubbles: true })) })
    expect(heard).toEqual([{ draft: 'Fix the', key: 'thread-a' }])
    type('Fix the build')
    act(() => { box().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })) })
    expect(heard).toEqual([{ draft: 'Fix the', key: 'thread-a' }, { draft: 'Fix the build', key: 'thread-a' }, 'send'])
  })

  it('gives a switched-away thread its own text, and shows the next thread\'s draft', () => {
    const { heard, parent } = render({ 'thread-a': 'Hi', 'thread-b': 'Other draft' })
    type('Hi there')
    act(() => parent.show('thread-b'))
    expect(heard).toEqual([{ draft: 'Hi there', key: 'thread-a' }])
    expect(box().value).toBe('Other draft')
    act(() => parent.show('thread-a'))
    expect(box().value).toBe('Hi there')
    rest()
    expect(heard).toHaveLength(1)
  })

  it('keeps text typed since the last flush when the parent appends to the draft', () => {
    const { heard, parent } = render({ 'thread-a': 'Hi' })
    type('Hi th')
    act(() => parent.write('thread-a', 'Hi\n\nChart: weekly signups'))
    expect(box().value).toBe('Hi th\n\nChart: weekly signups')
    rest()
    expect(heard).toEqual([{ draft: 'Hi th\n\nChart: weekly signups', key: 'thread-a' }])
  })

  it('puts the whole of a dictation in place of what was heard of it, or at the caret when that was changed', () => {
    render({ 'thread-a': 'Notes:' })
    type('Notes:')
    act(() => dictated.onTranscript('One. Three.'))
    type(`${box().value} Then more.`)
    act(() => dictated.onTranscript('One. Two. Three.', 'One. Three.'))
    expect(box().value).toBe('Notes: One. Two. Three. Then more.')
    type('Mine')
    act(() => dictated.onTranscript('All of it.', 'One. Two. Three.'))
    expect(box().value).toBe('Mine All of it.')
  })

  it('gives the draft when it unmounts and when the window is closing', () => {
    const first = render({ 'thread-a': 'Draft' })
    type('Draft one')
    act(() => { window.dispatchEvent(new Event('pagehide')) })
    expect(first.heard).toEqual([{ draft: 'Draft one', key: 'thread-a' }])
    type('Draft one two')
    act(() => root.render(createElement('div')))
    expect(first.heard).toEqual([{ draft: 'Draft one', key: 'thread-a' }, { draft: 'Draft one two', key: 'thread-a' }])
  })
})
