// @vitest-environment jsdom
import { act, createElement, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChatComposer, type ChatComposerProps } from '../../src/renderer/components/ChatComposer'
import {
  pickComposerReviewTarget,
  resetComposerReviewTargetsForTest,
  setComposerReviewTarget,
  useComposerReviewTarget,
  type ComposerReviewTarget
} from '../../src/renderer/lib/composerReview'
import { collectReviewModels, resetReviewTargetsForTest, type ReviewInstanceInput, type ReviewPick } from '../../src/renderer/lib/modelReviewTargets'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { DEFAULT_BOT_LOOK } from '../../src/shared/bots/personal/look'

/**
 * Where a thread composer's message goes once direct reviews are on (issues #3456, #3496): to the thread as typed, or to
 * a read-only review of another model, named by its chip in the text. A wrong turn sends the person's words to the
 * wrong agent, so the keys are checked on the mounted composer. Inputs that change the outcome:
 * - how the model is named: an `@` pick (mid-text, at the start, with `:account` or `:level`), Tab on "ask <model> …"
 *   (with a level, with nothing more), a target set from outside the text (Review with…)
 * - what then happens to the chip: Backspace right after it or after its space, Delete before it, the arrows, ×, another
 *   model or account picked, the chip brought back as Undo does
 * - the model: with levels and a default, with levels and no default, with no levels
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

const OPUS_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultracode']
const INSTANCES: ReviewInstanceInput[] = [
  { instanceId: 'claude', driver: 'claude', label: 'Claude Code', status: 'ready', models: [{ id: 'claude-opus-5-5', label: 'Claude Opus 5.5', efforts: OPUS_LEVELS, defaultEffort: 'high' }] },
  { instanceId: 'antigravity', driver: 'antigravity', label: 'agy1', status: 'ready', models: [{ id: 'gemini-neon', label: 'Gemini Neon', efforts: ['low', 'medium', 'high', 'xhigh'] }] },
  { instanceId: 'antigravity-2', driver: 'antigravity', label: 'agy2', status: 'ready', models: [{ id: 'gemini-neon', label: 'Gemini Neon', efforts: ['low', 'medium', 'high'] }] },
  { instanceId: 'cursor', driver: 'cursor', label: 'Cursor', status: 'ready', models: [{ id: 'composer-2', label: 'Composer 2' }] }
]
const MODELS = collectReviewModels({ instances: INSTANCES })

let root: Root
let host: HTMLElement

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', NoResizeObserver)
  Element.prototype.scrollIntoView ??= () => {}
  localStorage.clear()
  resetComposerReviewTargetsForTest()
  resetReviewTargetsForTest()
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

/** The composer as a thread's chat mounts it: the review target is the thread's, in the targets store. */
function render(options: {
  input: string
  target?: ComposerReviewTarget
  loading?: boolean
  onSendNewestNow?: () => boolean
  searchMentions?: ChatComposerProps['searchMentions']
}) {
  const onSend = vi.fn()
  const onSubmit = vi.fn()
  const onRemove = vi.fn()
  const picks: ReviewPick[] = []
  const controls: { setDraftKey?: (key: string) => void } = {}
  if (options.target) setComposerReviewTarget('thread-a', options.target)
  function Harness() {
    const [input, setInput] = useState(options.input)
    const [draftKey, setDraftKey] = useState('thread-a')
    const target = useComposerReviewTarget(draftKey)
    controls.setDraftKey = setDraftKey
    const props: ChatComposerProps = {
      input,
      onInputChange: (value) => setInput(value),
      draftKey,
      ...(options.onSendNewestNow ? { onSendNewestNow: options.onSendNewestNow } : {}),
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
        onPick: (pick, anchor) => {
          picks.push(pick)
          pickComposerReviewTarget(draftKey, pick, anchor)
        },
        onRemove: () => {
          onRemove()
          setComposerReviewTarget(draftKey, null)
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
/** The text as the person reads it: the chip's invisible marks gone, its unbreaking spaces plain. */
const seen = () => box().value.replace(/[\u2060-\u2069]/g, '').replace(/\u00a0/g, ' ')
/** The chip the backdrop draws over the text. */
const chips = () => [...host.querySelectorAll('.composer-input-backdrop .composer-review-chip')].map((chip) => chip.textContent?.replace(/[\u2060-\u2069]/g, '').replace(/\u00a0/g, ' '))
const effortButton = () => host.querySelector<HTMLButtonElement>('.composer-review-effort')

function key(init: KeyboardEventInit) {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
  act(() => {
    box().focus()
    box().dispatchEvent(event)
  })
  return event
}

function typeAtEnd(value: string) {
  setValue(value, value.length)
}

/** The text box's value set as typing (or Undo) leaves it, the caret at `caret`. */
function setValue(value: string, caret: number) {
  const node = box()
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(node, value)
    node.setSelectionRange(caret, caret)
    node.dispatchEvent(new Event('input', { bubbles: true }))
  })
  act(() => {
    node.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true }))
  })
}

/** Lets the composer's next-frame edits (the chip following its target, the caret after an edit) happen. */
async function frame() {
  await act(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)))
  })
}

/** Where the review chip ends in the raw text. */
const chipEnd = () => box().value.indexOf('\u2069', box().value.indexOf('\u2062')) + 1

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

  it('Tab makes it a review of that model on the account shown: its chip opens the text, and what to ask stays', async () => {
    const { onSend, onSubmit, picks } = render({ input: '' })
    typeAtEnd('ask neon to check the plan')
    key({ key: 'Tab' })
    await frame()
    expect(picks).toEqual([{ instanceId: 'antigravity', model: 'gemini-neon', modelLabel: 'Gemini Neon', accountLabel: 'agy1' }])
    expect(seen()).toBe('@Gemini Neon · agy1 check the plan')
    expect(chips()).toEqual(['@Gemini Neon · agy1'])
    expect(box().selectionStart).toBe(box().value.length)
    expect(reviewBar()).not.toBeNull()
    expect(hint()).toBeNull()
    key({ key: 'Enter' })
    expect(onSubmit).toHaveBeenCalledTimes(1)
    expect(onSend).not.toHaveBeenCalled()
  })

  it('a level written after the model holds; with nothing more asked, one Backspace takes the chip and the review back', async () => {
    const { picks, onRemove } = render({ input: 'ask opus xhigh' })
    expect(hint()?.textContent).toContain('Extra high')
    key({ key: 'Tab' })
    await frame()
    expect(picks.map((pick) => pick.effort)).toEqual(['xhigh'])
    expect(seen()).toBe('@Claude Opus 5.5 ')
    expect(box().selectionStart).toBe(box().value.length)
    key({ key: 'Backspace' })
    await frame()
    expect(box().value).toBe('')
    expect(onRemove).toHaveBeenCalledTimes(1)
    expect(reviewBar()).toBeNull()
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

  it('takes a level typed after it was picked, where that account offers it', () => {
    const { picks } = render({ input: '' })
    typeAtEnd('ask neon high to check')
    pickAccount('agy2')
    typeAtEnd('ask neon medium to check')
    expect(hint()?.textContent).toContain('Medium')
    key({ key: 'Tab' })
    expect(picks.map((pick) => `${pick.instanceId}:${pick.effort}`)).toEqual(['antigravity-2:medium'])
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
    const onSendNewestNow = vi.fn(() => true)
    const { onSend, onSubmit } = render({ input: '', target, loading: true, onSendNewestNow })
    key({ key: 'Enter', ctrlKey: true })
    key({ key: 'Enter' })
    key({ key: 'Enter', altKey: true })
    expect(onSendNewestNow).not.toHaveBeenCalled()
    expect(onSubmit).toHaveBeenCalledTimes(3)
    expect(onSend).not.toHaveBeenCalled()
  })

  it('Shift+Enter still breaks the line', () => {
    const { onSubmit } = render({ input: 'is this safe?', target })
    key({ key: 'Enter', shiftKey: true })
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('set from outside the text (Review with…), its chip opens the text; × takes it out, and Undo brings it back with the reply it reviews', async () => {
    const anchored = { ...target, anchor: { messageId: 'm-1', text: 'The cache key is the user id.' } }
    const { onRemove } = render({ input: 'is this safe?', target: anchored })
    await frame()
    expect(seen()).toBe('@Gemini Neon · agy2 is this safe?')
    const withChip = box().value
    act(() => host.querySelector<HTMLButtonElement>('.composer-review-remove[aria-label^="Remove Gemini"]')!.click())
    await frame()
    expect(onRemove).toHaveBeenCalledTimes(1)
    expect(box().value).toBe('is this safe?')
    expect(reviewBar()).toBeNull()
    setValue(withChip, withChip.length)
    await frame()
    expect(reviewBar()?.textContent).toContain('The cache key is the user id.')
    expect(seen()).toBe('@Gemini Neon · agy2 is this safe?')
  })

  it('another account picked beside it changes the chip where it is, keeping the words around it and the level', async () => {
    const { picks } = render({ input: '' })
    typeAtEnd('hey @neon:agy1')
    key({ key: 'Enter' })
    await frame()
    setValue(`${box().value}check this`, box().value.length + 'check this'.length)
    act(() => host.querySelector<HTMLButtonElement>('.composer-review-effort')!.click())
    act(() => [...document.querySelectorAll<HTMLElement>('.review-effort-menu [role="option"]')].find((row) => row.textContent?.includes('Medium'))!.click())
    act(() => host.querySelector<HTMLButtonElement>('.composer-review-account')!.click())
    act(() => [...document.querySelectorAll<HTMLElement>('.review-menu [role="option"]')].find((row) => row.textContent?.includes('agy2'))!.click())
    await frame()
    expect(seen()).toBe('hey @Gemini Neon · agy2 check this')
    expect(chips()).toEqual(['@Gemini Neon · agy2'])
    expect(picks.at(-1)).toMatchObject({ instanceId: 'antigravity-2', effort: 'medium' })
  })
})

describe('the @ list', () => {
  it('offers models before bots; a model pick puts its chip where the @ word was, and one Backspace takes it back', async () => {
    const { picks, onRemove } = render({ input: '' })
    typeAtEnd('please @ne')
    const names = rows().map((row) => row.textContent ?? '')
    expect(names[0]).toContain('Gemini Neon')
    expect(names.some((name) => name.includes('Nemo'))).toBe(true)
    key({ key: 'Enter' })
    await frame()
    expect(picks.map((pick) => pick.model)).toEqual(['gemini-neon'])
    expect(seen()).toBe('please @Gemini Neon · agy1 ')
    expect(chips()).toEqual(['@Gemini Neon · agy1'])
    expect(reviewBar()).not.toBeNull()
    key({ key: 'Backspace' })
    await frame()
    expect(box().value).toBe('please ')
    expect(onRemove).toHaveBeenCalledTimes(1)
    expect(reviewBar()).toBeNull()
  })

  it('the chip moves and deletes as one character: the arrows step over it, and Delete before it takes it with its space', async () => {
    const { onRemove } = render({ input: '' })
    typeAtEnd('hey @opus')
    key({ key: 'Enter' })
    await frame()
    setValue(`${box().value}there`, box().value.length + 'there'.length)
    act(() => box().setSelectionRange(chipEnd(), chipEnd()))
    expect(key({ key: 'ArrowLeft' }).defaultPrevented).toBe(true)
    expect(box().selectionStart).toBe('hey '.length)
    key({ key: 'ArrowRight' })
    expect(box().selectionStart).toBe(chipEnd())
    act(() => box().setSelectionRange('hey '.length, 'hey '.length))
    key({ key: 'Delete' })
    await frame()
    expect(box().value).toBe('hey there')
    expect(onRemove).toHaveBeenCalledTimes(1)
  })

  it('a second model picked leaves only its own chip, where it was tagged: a draft names one model', async () => {
    const { picks } = render({ input: '' })
    typeAtEnd('@neon')
    key({ key: 'Enter' })
    await frame()
    typeAtEnd(`${box().value}check this with @opus`)
    key({ key: 'Enter' })
    await frame()
    expect(seen()).toBe('check this with @Claude Opus 5.5 ')
    expect(chips()).toEqual(['@Claude Opus 5.5'])
    expect(picks.map((pick) => pick.model)).toEqual(['gemini-neon', 'claude-opus-5-5'])
    expect(reviewBar()?.textContent).toContain('Claude Opus 5.5')
  })

  it('names the level with model:level, the row says it, and it is where the next pick of the model starts', async () => {
    const { picks } = render({ input: '' })
    typeAtEnd('@opus:xh')
    expect(rows()[0]?.textContent).toContain('Extra high')
    key({ key: 'Enter' })
    await frame()
    expect(picks.map((pick) => pick.effort)).toEqual(['xhigh'])
    expect(effortButton()?.textContent).toBe('Extra high')
    act(() => host.querySelector<HTMLButtonElement>('.composer-review-remove')!.click())
    await frame()
    typeAtEnd('@opus')
    key({ key: 'Enter' })
    await frame()
    expect(picks.at(-1)?.effort).toBe('xhigh')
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

  it('names the account with model:account', async () => {
    const { picks } = render({ input: '' })
    typeAtEnd('@neon:agy2')
    key({ key: 'Enter' })
    await frame()
    expect(picks.map((pick) => pick.instanceId)).toEqual(['antigravity-2'])
    expect(seen()).toBe('@Gemini Neon · agy2 ')
  })
})

describe('the level beside the review', () => {
  const pickByAt = async (word: string) => {
    typeAtEnd(`@${word}`)
    key({ key: 'Enter' })
    await frame()
  }

  it('starts at the model\'s default, and a level picked is where the next pick of that model and account starts', async () => {
    const { picks } = render({ input: '' })
    await pickByAt('opus')
    expect(picks.at(-1)?.effort).toBe('high')
    expect(effortButton()?.textContent).toBe('High')
    act(() => effortButton()!.click())
    const options = [...document.querySelectorAll<HTMLElement>('.review-effort-menu [role="option"]')]
    expect(options.map((option) => option.textContent)).toEqual(['Low', 'Medium', 'High', 'Extra high', 'Max', 'Ultracode'])
    act(() => options.find((option) => option.textContent === 'Max')!.click())
    expect(picks.at(-1)?.effort).toBe('max')
    expect(effortButton()?.textContent).toBe('Max')
    act(() => host.querySelector<HTMLButtonElement>('.composer-review-remove')!.click())
    await frame()
    expect(box().value).toBe('')
    await pickByAt('opus')
    expect(picks.at(-1)?.effort).toBe('max')
  })

  it('gives focus back to the text box once a level is picked from the keyboard, or its list is closed with Escape', async () => {
    const { picks } = render({ input: '' })
    await pickByAt('opus')
    const menu = () => document.querySelector<HTMLElement>('.review-effort-menu')
    const press = (name: string) => act(() => menu()!.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })))
    act(() => effortButton()!.click())
    expect(document.activeElement).toBe(menu())
    press('ArrowDown')
    press('Enter')
    expect(picks.at(-1)?.effort).toBe('xhigh')
    expect(document.activeElement).toBe(box())
    act(() => effortButton()!.click())
    expect(document.activeElement).toBe(menu())
    press('Escape')
    expect(menu()).toBeNull()
    expect(document.activeElement).toBe(box())
  })

  it('is not offered for a model with no levels, nor sent', async () => {
    const { picks } = render({ input: '' })
    await pickByAt('composer')
    expect(picks.at(-1)?.model).toBe('composer-2')
    expect(picks.at(-1)?.effort).toBeUndefined()
    expect(reviewBar()).not.toBeNull()
    expect(effortButton()).toBeNull()
  })
})
