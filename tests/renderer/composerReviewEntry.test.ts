// @vitest-environment jsdom
import { act, createElement, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChatComposer, type ChatComposerProps } from '../../src/renderer/components/ChatComposer'
import type { ComposerReviewTarget } from '../../src/renderer/lib/composerReview'
import { collectReviewModels, type ReviewInstanceInput, type ReviewPick } from '../../src/renderer/lib/modelReviewTargets'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { DEFAULT_BOT_LOOK } from '../../src/shared/bots/personal/look'

/**
 * Where a thread composer's message goes once direct reviews are on (issue #3456): to the thread as typed, or to a
 * read-only review of another model. A wrong turn sends the person's words to the wrong agent, so the keys are checked
 * on the mounted composer.
 */

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../../src/renderer/dictation/useDictation', () => ({
  useDictation: () => ({ isRecording: false, recordingPending: false, transcribing: false, recordingDuration: 0, levels: null, error: undefined, dismissError: () => {}, notice: null, start: () => {}, stop: () => {} })
}))

class NoResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const INSTANCES: ReviewInstanceInput[] = [
  { instanceId: 'claude', driver: 'claude', label: 'Claude Code', status: 'ready', models: [{ id: 'claude-opus-5-5', label: 'Claude Opus 5.5' }] },
  { instanceId: 'antigravity', driver: 'antigravity', label: 'agy1', status: 'ready', models: [{ id: 'gemini-neon', label: 'Gemini Neon' }] },
  { instanceId: 'antigravity-2', driver: 'antigravity', label: 'agy2', status: 'ready', models: [{ id: 'gemini-neon', label: 'Gemini Neon' }] }
]
const MODELS = collectReviewModels({ instances: INSTANCES })

let root: Root
let host: HTMLElement

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', NoResizeObserver)
  Element.prototype.scrollIntoView ??= () => {}
  localStorage.clear()
  useAppStore.setState({ profileId: 'profile-1', activeThreadId: 'thread-a', appInfo: { platform: 'linux' } as never })
  host = document.createElement('div')
  host.className = 'chat-input-area'
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  document.body.innerHTML = ''
  useAppStore.setState({ appInfo: null, activeThreadId: null })
  vi.unstubAllGlobals()
})

function render(options: {
  input: string
  target?: ComposerReviewTarget
  loading?: boolean
  onSteerQueued?: () => boolean
  searchMentions?: ChatComposerProps['searchMentions']
}) {
  const onSend = vi.fn()
  const onSubmit = vi.fn()
  const onRemove = vi.fn()
  const picks: ReviewPick[] = []
  const controls: { setDraftKey?: (key: string) => void } = {}
  function Harness() {
    const [input, setInput] = useState(options.input)
    const [target, setTarget] = useState<ComposerReviewTarget | undefined>(options.target)
    const [draftKey, setDraftKey] = useState('thread-a')
    controls.setDraftKey = setDraftKey
    const props: ChatComposerProps = {
      input,
      onInputChange: (value) => setInput(value),
      draftKey,
      ...(options.onSteerQueued ? { onSteerQueued: options.onSteerQueued } : {}),
      ...(options.searchMentions ? { searchMentions: options.searchMentions, mentionScope: { scopeKey: 'thread-a' } } : {}),
      attachedFiles: [],
      onAttachedFilesChange: () => {},
      voiceMessages: [],
      onVoiceMessagesChange: () => {},
      enabledSkills: [],
      onSend,
      loading: options.loading ?? false,
      sendModeThreadId: 'thread-a',
      mentionBots: [{ id: 'bot-nemo', name: 'Nemo', look: DEFAULT_BOT_LOOK }],
      review: {
        models: MODELS,
        ...(target ? { target } : {}),
        onPick: (pick) => {
          picks.push(pick)
          setTarget({ ...pick })
        },
        onRemove: () => {
          onRemove()
          setTarget(undefined)
        },
        onRemoveAnchor: () => {},
        onRunWithoutReadOnly: () => {},
        onSubmit
      }
    }
    return createElement(ChatComposer, props)
  }
  act(() => root.render(createElement(Harness)))
  return { onSend, onSubmit, onRemove, picks, switchThread: (key: string) => act(() => controls.setDraftKey!(key)) }
}

const box = () => host.querySelector<HTMLTextAreaElement>('textarea.composer-input')!
const hint = () => host.querySelector('.composer-ask-hint')
const reviewBar = () => host.querySelector('.composer-review')
const rows = () => [...host.querySelectorAll<HTMLElement>('#composer-command-suggestions [role="option"]')]

function key(init: KeyboardEventInit) {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
  act(() => {
    box().focus()
    box().dispatchEvent(event)
  })
}

function typeAtEnd(value: string) {
  const node = box()
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(node, value)
    node.setSelectionRange(value.length, value.length)
    node.dispatchEvent(new Event('input', { bubbles: true }))
  })
  act(() => {
    node.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true }))
  })
}

describe('"ask <model> …" in the composer', () => {
  it('offers the model and account quietly; Enter without Tab sends the draft to the thread as written', () => {
    const { onSend, onSubmit, picks } = render({ input: 'ask neon to check the plan' })
    expect(hint()?.textContent).toContain('Gemini Neon')
    expect(hint()?.textContent).toContain('agy1')
    key({ key: 'Enter' })
    expect(onSend).toHaveBeenCalledTimes(1)
    expect(onSubmit).not.toHaveBeenCalled()
    expect(picks).toEqual([])
  })

  it('Tab makes it a review of that model on the account shown, and leaves what to ask', () => {
    const { onSend, onSubmit, picks } = render({ input: 'ask neon to check the plan' })
    key({ key: 'Tab' })
    expect(picks).toEqual([{ instanceId: 'antigravity', model: 'gemini-neon', modelLabel: 'Gemini Neon', accountLabel: 'agy1' }])
    expect(box().value).toBe('check the plan')
    expect(reviewBar()?.textContent).toContain('Gemini Neon')
    expect(hint()).toBeNull()
    key({ key: 'Enter' })
    expect(onSubmit).toHaveBeenCalledTimes(1)
    expect(onSend).not.toHaveBeenCalled()
  })

  it('Escape hides the offer for this draft, and Tab then does nothing of the kind', () => {
    const { onSend, picks } = render({ input: 'ask neon to check the plan' })
    key({ key: 'Escape' })
    expect(hint()).toBeNull()
    key({ key: 'Tab' })
    expect(picks).toEqual([])
    key({ key: 'Enter' })
    expect(onSend).toHaveBeenCalledTimes(1)
  })
})

describe('the account picked from the "ask" hint', () => {
  const pickAccount = (label: string) => {
    act(() => hint()!.querySelector<HTMLButtonElement>('.composer-review-account')!.click())
    const row = [...document.querySelectorAll<HTMLElement>('.review-menu [role="option"]')].find((entry) => entry.textContent?.includes(label))!
    act(() => row.click())
  }

  it('holds while only what the model is asked changes', () => {
    const { picks } = render({ input: 'ask neon to check' })
    pickAccount('agy2')
    expect(hint()?.textContent).toContain('agy2')
    typeAtEnd('ask neon to check the plan again')
    expect(hint()?.textContent).toContain('agy2')
    key({ key: 'Tab' })
    expect(picks.map((pick) => pick.instanceId)).toEqual(['antigravity-2'])
  })

  it('drops when the draft names another account, or the thread changes', () => {
    const { picks, switchThread } = render({ input: 'ask neon to check' })
    pickAccount('agy2')
    typeAtEnd('ask neon:agy1 to check')
    expect(hint()?.textContent).toContain('agy1')
    typeAtEnd('ask neon to check')
    expect(hint()?.textContent).toContain('agy1')
    pickAccount('agy2')
    switchThread('thread-b')
    expect(hint()?.textContent).toContain('agy1')
    key({ key: 'Tab' })
    expect(picks.map((pick) => pick.instanceId)).toEqual(['antigravity'])
  })

  it('Escape hides it for this thread only: another thread with the same draft offers it again', () => {
    const { switchThread } = render({ input: 'ask neon to check' })
    key({ key: 'Escape' })
    expect(hint()).toBeNull()
    switchThread('thread-b')
    expect(hint()?.textContent).toContain('Gemini Neon')
  })
})

describe('a review target in the composer', () => {
  const target: ComposerReviewTarget = { instanceId: 'antigravity-2', model: 'gemini-neon', modelLabel: 'Gemini Neon', accountLabel: 'agy2' }

  it('sends the message as the review even while a reply runs, never to the thread', () => {
    const { onSend, onSubmit } = render({ input: 'is this safe?', target, loading: true })
    expect(reviewBar()?.textContent).toContain('agy2')
    key({ key: 'Enter' })
    key({ key: 'Enter', ctrlKey: true })
    expect(onSubmit).toHaveBeenCalledTimes(2)
    expect(onSend).not.toHaveBeenCalled()
  })

  it('with nothing typed while a reply runs, Enter and the steer chord start the review, never send a queued message', () => {
    const onSteerQueued = vi.fn(() => true)
    const { onSend, onSubmit } = render({ input: '', target, loading: true, onSteerQueued })
    key({ key: 'Enter', ctrlKey: true })
    key({ key: 'Enter' })
    key({ key: 'Enter', altKey: true })
    expect(onSteerQueued).not.toHaveBeenCalled()
    expect(onSubmit).toHaveBeenCalledTimes(3)
    expect(onSend).not.toHaveBeenCalled()
  })

  it('Shift+Enter still breaks the line', () => {
    const { onSubmit } = render({ input: 'is this safe?', target })
    key({ key: 'Enter', shiftKey: true })
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('Backspace at the very start removes it; the words stay', () => {
    const { onRemove } = render({ input: 'is this safe?', target })
    act(() => box().setSelectionRange(0, 0))
    key({ key: 'Backspace' })
    expect(onRemove).toHaveBeenCalledTimes(1)
    expect(box().value).toBe('is this safe?')
    expect(reviewBar()).toBeNull()
  })
})

describe('the @ list', () => {
  it('offers models before bots; a model pick sets the target and drops the @ word', () => {
    const { picks } = render({ input: '' })
    typeAtEnd('please @ne')
    const names = rows().map((row) => row.textContent ?? '')
    expect(names[0]).toContain('Gemini Neon')
    expect(names.some((name) => name.includes('Nemo'))).toBe(true)
    key({ key: 'Enter' })
    expect(picks.map((pick) => pick.model)).toEqual(['gemini-neon'])
    expect(box().value).toBe('please ')
  })

  it('a bot picked from it stays a chip in the text, not a reviewer', () => {
    const { picks, onSend } = render({ input: '' })
    typeAtEnd('ping @nemo')
    const botRow = rows().findIndex((row) => row.textContent?.includes('Nemo'))
    expect(botRow).toBeGreaterThanOrEqual(0)
    for (let i = 0; i < botRow; i++) key({ key: 'ArrowDown' })
    key({ key: 'Enter' })
    expect(picks).toEqual([])
    expect(box().value).toContain('Nemo')
    expect(reviewBar()).toBeNull()
    key({ key: 'Enter' })
    expect(onSend).toHaveBeenCalledTimes(1)
  })

  it('a row chosen before the file search answers stays chosen; model:account searches no files', async () => {
    vi.useFakeTimers()
    try {
      const searchMentions = vi.fn(async () => ({ root: '/p', source: 'git' as const, results: [{ path: 'neon.ts', kind: 'file' as const, score: 1, positions: [] }], indexed: 1, indexedAt: null, truncated: false, indexing: false, complete: true }))
      const { picks } = render({ input: '', searchMentions })
      typeAtEnd('@ne')
      key({ key: 'ArrowDown' })
      const chosen = rows().findIndex((row) => row.getAttribute('aria-selected') === 'true')
      expect(chosen).toBe(1)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200)
      })
      expect(searchMentions).toHaveBeenCalledWith('ne')
      expect(rows().some((row) => row.textContent?.includes('neon.ts'))).toBe(true)
      expect(rows().findIndex((row) => row.getAttribute('aria-selected') === 'true')).toBe(chosen)
      key({ key: 'Enter' })
      expect(picks).toEqual([])
      expect(box().value).toContain('Nemo')
      searchMentions.mockClear()
      typeAtEnd('@neon:agy')
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200)
      })
      expect(searchMentions).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('names the account with model:account', () => {
    const { picks } = render({ input: '' })
    typeAtEnd('@neon:agy2')
    key({ key: 'Enter' })
    expect(picks.map((pick) => pick.instanceId)).toEqual(['antigravity-2'])
    expect(box().value).toBe('')
  })
})
