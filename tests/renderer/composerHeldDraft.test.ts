// @vitest-environment jsdom
import { act, createElement, StrictMode, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  adoptComposerDraft,
  ChatComposer,
  COMPOSER_DRAFT_FLUSH_MS,
  draftHeightUnchanged,
  type ChatComposerProps,
  type ComposerDraft
} from '../../src/renderer/components/ChatComposer'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../../src/renderer/dictation/useDictation', () => ({
  useDictation: () => ({ isRecording: false, recordingPending: false, transcribing: false, recordingDuration: 0, levels: null, error: undefined, dismissError: () => {}, notice: null, start: () => {}, stop: () => {} })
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
  it('gives the parent the first text at once, then one draft once typing rests', () => {
    const { heard } = render()
    type('H')
    expect(heard).toEqual([{ draft: 'H', key: 'thread-a' }])
    for (const text of ['He', 'Hel', 'Hell', 'Hello']) type(text)
    expect(box().value).toBe('Hello')
    expect(heard).toHaveLength(1)
    rest(COMPOSER_DRAFT_FLUSH_MS - 1)
    expect(heard).toHaveLength(1)
    rest(1)
    expect(heard).toEqual([{ draft: 'H', key: 'thread-a' }, { draft: 'Hello', key: 'thread-a' }])
  })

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

  it('takes the parent\'s clear over text it held', () => {
    const { parent } = render({ 'thread-a': 'Sent text' })
    type('Sent text and more')
    act(() => parent.write('thread-a', ''))
    expect(box().value).toBe('')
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

describe('the text box height', () => {
  // jsdom has no layout. This models Chromium's: an empty box's scrollHeight counts its wrapped placeholder, so the
  // composer's placeholder measured 791px in a 24px-wide box, 98px at 133px and 62px at 383px (headless Edge).
  const layout = { width: 383 }
  const narrow = 133
  let watching: Array<() => void>
  beforeEach(() => {
    layout.width = 383
    watching = []
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(() => layout.width)
    vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(() => layout.width < 200 ? 300 : 62)
    vi.stubGlobal('ResizeObserver', class {
      constructor(private readonly callback: () => void) {}
      observe(target: Element) { if (target.matches('textarea.composer-input')) watching.push(this.callback) }
      unobserve() {}
      disconnect() {}
    })
  })
  afterEach(() => { vi.restoreAllMocks() })
  const frame = () => act(() => { vi.advanceTimersToNextFrame() })
  const resized = (width: number) => {
    layout.width = width
    act(() => { for (const callback of watching) callback() })
    frame()
  }
  const height = () => box().style.getPropertyValue('--draft-input-height')

  it.each([
    ['an empty box stays the shortest', '', '64px'],
    ['a box with text grows to it', 'A draft', '200px']
  ] as const)('measured while narrow: %s', (_name, draft, shown) => {
    layout.width = narrow
    render({ 'thread-a': draft })
    frame()
    expect(height()).toBe(shown)
  })

  it('a box measured at another width than it was first watched at is measured again when that width comes back', () => {
    // Watching began at 383px, the first measure ran while the box was briefly narrow, then the box was 383px again.
    render({ 'thread-a': 'A draft' })
    layout.width = narrow
    frame()
    expect(height()).toBe('200px')
    resized(383)
    expect(height()).toBe('64px')
  })

  it('grows with typed text and is the shortest again once the draft is cleared, at one width', () => {
    layout.width = narrow
    render()
    frame()
    type('Line one\nLine two')
    frame()
    expect(height()).toBe('200px')
    type('')
    frame()
    expect(height()).toBe('64px')
  })

  it('grows with the words heard in voice chat, and is the shortest again when voice chat ends', () => {
    layout.width = narrow
    const { parent } = render()
    frame()
    act(() => parent.hear('Words heard so far in a long spoken sentence'))
    frame()
    expect(height()).toBe('200px')
    act(() => parent.hear(null))
    frame()
    expect(height()).toBe('64px')
  })

  it('is measured after a remount cancelled its first frame, as StrictMode does in development', () => {
    render({ 'thread-a': 'A draft' }, { strict: true })
    frame()
    expect(height()).toBe('64px')
    layout.width = narrow
    act(() => { box().focus() })
    frame()
    expect(height()).toBe('200px')
  })
})

describe('adoptComposerDraft', () => {
  const held = (value: string, prop: string, key = 'a'): ComposerDraft => ({ value, prop, key })
  it.each([
    ['another key starts from its draft', held('typed', 'old'), 'theirs', 'b', 'theirs'],
    ['the echo of a flush changes nothing', held('typed', 'typed'), 'typed', 'a', 'typed'],
    ['an append keeps unflushed text ahead of it', held('Hi th', 'Hi'), 'Hi\n\nline', 'a', 'Hi th\n\nline'],
    ['a replacement wins over unflushed text', held('Hi th', 'Hi'), 'Other', 'a', 'Other'],
    ['a clear wins over unflushed text', held('Hi th', 'Hi'), '', 'a', ''],
    ['with nothing unflushed, the parent\'s draft is taken', held('Hi', 'Hi'), 'Hi\n\nline', 'a', 'Hi\n\nline']
  ] as const)('%s', (_name, draft, prop, key, shown) => {
    const next = adoptComposerDraft({ ...draft }, prop, key)
    expect(next.value).toBe(shown)
    expect(next.prop).toBe(prop)
    expect(next.key).toBe(key)
  })
})

describe('draftHeightUnchanged', () => {
  it.each([
    ['same text and width', { value: 'abc', width: 300, height: 64 }, { value: 'abc', width: 300 }, true],
    ['the width changed', { value: 'abc', width: 300, height: 64 }, { value: 'abc', width: 280 }, false],
    ['text grew below the tallest height', { value: 'abc', width: 300, height: 120 }, { value: 'abcd', width: 300 }, false],
    ['text grew at its end at the tallest height', { value: 'abc', width: 300, height: 200 }, { value: 'abcd', width: 300 }, true],
    ['text shrank at the tallest height', { value: 'abcd', width: 300, height: 200 }, { value: 'abc', width: 300 }, false],
    ['text changed inside at the tallest height', { value: 'abc', width: 300, height: 200 }, { value: 'axbc', width: 300 }, false]
  ] as const)('%s', (_name, last, next, unchanged) => {
    expect(draftHeightUnchanged(last, next)).toBe(unchanged)
  })
})
