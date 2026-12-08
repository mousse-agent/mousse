// @vitest-environment jsdom
/**
 * Voice chat in the composer of threads and bot chats (pill plan 6.4, slice C4). An empty box with no run offers
 * Voice chat where the disabled Send was; typing brings Send back and a run keeps Stop. While voice chat runs the
 * footer is the voice bar, whose controls drive the session, and the words heard show in the box without becoming the
 * draft. End, Esc and a change of conversation end it; a microphone that cannot be opened is said in the notice.
 */
import { act, createElement, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChatComposer, type ChatComposerProps } from '../../src/renderer/components/ChatComposer'
import { ComposerNoticeProvider, ComposerNoticeSlot } from '../../src/renderer/components/ComposerNotice'
import type { VoiceSessionOptions, VoiceSessionSnapshot } from '../../src/renderer/voice/VoiceSession'
import type { VoiceTarget } from '../../src/renderer/voice/voiceTarget'
import { useAppStore } from '../../src/renderer/stores/appStore'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// The microphone pulls in audio worklets jsdom does not have; dictation is not what these tests are about.
vi.mock('../../src/renderer/dictation/useDictation', () => ({
  useDictation: () => ({ isRecording: false, recordingPending: false, transcribing: false, recordingDuration: 0, levels: null, error: undefined, dismissError: () => {}, notice: null, start: () => {}, stop: () => {}, cancel: () => {} })
}))

/** The sessions the composer made, standing in for the microphone, the speech models and the target. */
const fake = vi.hoisted(() => ({ sessions: [] as Array<{
  options: VoiceSessionOptions
  start: ReturnType<typeof vi.fn>
  setMuted: ReturnType<typeof vi.fn>
  sendNow: ReturnType<typeof vi.fn>
  interrupt: ReturnType<typeof vi.fn>
  end: ReturnType<typeof vi.fn>
}> }))

vi.mock('../../src/renderer/voice/VoiceSession', () => ({
  VoiceSession: class {
    readonly options: VoiceSessionOptions
    readonly start = vi.fn(async () => true)
    readonly setMuted = vi.fn()
    readonly sendNow = vi.fn()
    readonly interrupt = vi.fn()
    readonly end = vi.fn(() => this.options.onChange({ state: 'ended', partial: '', levels: null }))
    constructor(options: VoiceSessionOptions) {
      this.options = options
      fake.sessions.push(this)
    }
  }
}))

let root: Root
let host: HTMLElement
const target: VoiceTarget = { send: async () => {}, onReply: () => () => {}, onTurnEnd: () => () => {}, conversation: () => null }

beforeEach(() => {
  fake.sessions.length = 0
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  Element.prototype.scrollIntoView ??= () => {}
  ;(window as unknown as { mousse: unknown }).mousse = {
    app: { serviceConnection: async () => 'ready', onServiceConnectionChanged: () => () => {} },
    settings: { get: async () => ({ pill: { voice: { endOfTurnMs: 1200, interruptByVoice: false } } }) }
  }
  useAppStore.setState({ profileId: 'profile-1', activeThreadId: 'thread-a', appInfo: { platform: 'win32' } as never })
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

interface Shown { draft?: string; running?: boolean; conversation?: string | null }

/** The composer as a chat mounts it, with the notice dock above it. `show` changes what the parent passes. */
function render(initial: Shown = {}) {
  const onSend = vi.fn()
  const makeTarget = vi.fn(() => target)
  let show: (next: Shown) => void = () => {}
  let draft = (): string => ''
  function Harness() {
    const [shown, setShown] = useState<Shown>(initial)
    const [input, setInput] = useState(initial.draft ?? '')
    show = (next) => setShown((current) => ({ ...current, ...next }))
    draft = () => input
    const conversation = shown.conversation === undefined ? 'thread-a' : shown.conversation
    const props: ChatComposerProps = {
      input,
      onInputChange: setInput,
      attachedFiles: [],
      onAttachedFilesChange: () => {},
      voiceMessages: [],
      onVoiceMessagesChange: () => {},
      enabledSkills: [],
      loading: shown.running ?? false,
      onSend,
      onStop: () => {},
      ...(conversation ? { voiceChat: { key: conversation, target: makeTarget } } : {})
    }
    return createElement(ComposerNoticeProvider, null, createElement(ComposerNoticeSlot), createElement(ChatComposer, props))
  }
  act(() => root.render(createElement(Harness)))
  return { onSend, makeTarget, show: (next: Shown) => act(() => show(next)), draft: () => draft() }
}

const box = () => host.querySelector<HTMLTextAreaElement>('textarea')!
const button = (name: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)
const names = () => [...host.querySelectorAll<HTMLButtonElement>('button')].map((node) => node.getAttribute('aria-label'))
const click = (name: string) => act(() => { button(name)!.click() })
const type = (text: string) => act(() => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box(), text)
  box().dispatchEvent(new Event('input', { bubbles: true }))
})
const press = (key: string, on: EventTarget = box()) => act(() => {
  on.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
})
const loaded = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
const session = () => fake.sessions.at(-1)!
const publish = (snapshot: Partial<VoiceSessionSnapshot>) => act(() => {
  session().options.onChange({ state: 'listening', partial: '', levels: null, ...snapshot })
})

/** Starts voice chat and lets its session load; it then listens. */
async function startVoiceChat() {
  click('Voice chat')
  await loaded()
  publish({ state: 'listening' })
}

describe('the Voice chat button', () => {
  it('takes the send slot only while the box is empty and no run goes; Send and Stop work as before', async () => {
    const { onSend, show } = render()
    expect(names()).toContain('Voice chat')
    expect(names()).not.toContain('Send message')

    // A character brings Send back, and Enter sends as always.
    type('h')
    expect(names()).not.toContain('Voice chat')
    expect(button('Send message')!.disabled).toBe(false)
    press('Enter')
    expect(onSend).toHaveBeenCalledTimes(1)

    // Only spaces is nothing to send.
    type('  ')
    expect(names()).toContain('Voice chat')

    // A run with an empty box keeps Stop in the slot; with words, Queue and Stop.
    show({ running: true })
    expect(names()).toContain('Stop run')
    expect(names()).not.toContain('Voice chat')
    type('and then')
    expect(names()).toEqual(expect.arrayContaining(['Stop run', 'Queue message']))
    expect(names()).not.toContain('Voice chat')
  })

  it('is not offered where the chat has no voice chat', () => {
    render({ conversation: null })
    expect(names()).not.toContain('Voice chat')
    expect(button('Send message')!.disabled).toBe(true)
  })
})

describe('the voice bar', () => {
  it('drives the session: Mute, Send now, a click on the voice, End', async () => {
    const { makeTarget, draft, onSend } = render()
    click('Voice chat')
    // The bar shows at once while the session loads.
    expect(names()).toContain('End voice chat')
    await loaded()
    expect(makeTarget).toHaveBeenCalledTimes(1)
    expect(session().options.target).toBe(target)
    expect(session().options.settings).toEqual({ endOfTurnMs: 1200, interruptByVoice: false })
    expect(session().start).toHaveBeenCalledTimes(1)

    publish({ state: 'listening' })
    expect(names()).not.toContain('Dictate')
    expect(button('Send now')!.disabled).toBe(true)
    expect(box().readOnly).toBe(true)

    // The words show in the box as they are heard; they are not the draft.
    publish({ state: 'hearing', partial: 'turn on the' })
    expect(box().placeholder).toBe('turn on the')
    expect(draft()).toBe('')
    press('Enter')
    expect(onSend).not.toHaveBeenCalled()
    click('Send now')
    expect(session().sendNow).toHaveBeenCalledTimes(1)

    click('Mute')
    expect(session().setMuted).toHaveBeenLastCalledWith(true)
    publish({ state: 'muted' })
    expect(button('Mute')!.getAttribute('aria-pressed')).toBe('true')
    click('Mute')
    expect(session().setMuted).toHaveBeenLastCalledWith(false)

    publish({ state: 'speaking' })
    click('Stop the voice')
    expect(session().interrupt).toHaveBeenCalledTimes(1)

    click('End voice chat')
    expect(session().end).toHaveBeenCalledTimes(1)
    expect(names()).toContain('Voice chat')
    expect(box().readOnly).toBe(false)
    expect(draft()).toBe('')
  })

  it('ends on Esc and when another conversation is shown', async () => {
    const { show } = render()
    await startVoiceChat()
    press('Escape', window)
    expect(session().end).toHaveBeenCalledTimes(1)
    expect(names()).toContain('Voice chat')

    await startVoiceChat()
    const second = session()
    show({ conversation: 'thread-b' })
    expect(second.end).toHaveBeenCalledTimes(1)
    expect(names()).toContain('Voice chat')
  })

  it('keeps running when Esc closes a dialog or menu', async () => {
    render()
    await startVoiceChat()
    for (const role of ['dialog', 'menu']) {
      const owner = document.createElement('div')
      owner.setAttribute('role', role)
      const inside = document.createElement('button')
      owner.append(inside)
      document.body.append(owner)
      press('Escape', inside)
      owner.remove()
    }
    expect(session().end).not.toHaveBeenCalled()
    expect(names()).toContain('End voice chat')
  })

  it('ends when the composer goes away', async () => {
    render()
    await startVoiceChat()
    const running = session()
    act(() => root.render(createElement('div')))
    expect(running.end).toHaveBeenCalledTimes(1)
  })

  it('says why the microphone could not be used in the composer notice, and leaves the composer as it was', async () => {
    render()
    click('Voice chat')
    await loaded()
    publish({ state: 'ended', error: 'The microphone is in use by dictation.' })
    expect(host.querySelector('.composer-notice-slot')?.textContent).toContain('The microphone is in use by dictation.')
    expect(names()).toContain('Voice chat')
    expect(names()).not.toContain('End voice chat')
  })
})
