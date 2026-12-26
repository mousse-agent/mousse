// @vitest-environment jsdom
import { act, createElement, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChatComposer, type ChatComposerProps } from '../../src/renderer/components/ChatComposer'
import { attachCommandShortcuts } from '../../src/renderer/commands/useCommandShortcuts'
import { forgetSendModes, setProfileSendMode } from '../../src/renderer/lib/sendMode'
import { forgetSteerKey, steerKeyRecently } from '../../src/renderer/lib/steerKey'
import { useAppStore } from '../../src/renderer/stores/appStore'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// The microphone pulls in audio worklets jsdom does not have; these tests never record.
vi.mock('../../src/renderer/dictation/useDictation', () => ({
  useDictation: () => ({ isRecording: false, recordingPending: false, transcribing: false, recordingDuration: 0, levels: null, error: undefined, dismissError: () => {}, notice: null, start: () => {}, stop: () => {} })
}))

class NoResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const PROFILE = 'profile-1'
let root: Root
let host: HTMLElement
let detachKeys: () => void

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', NoResizeObserver)
  Element.prototype.scrollIntoView ??= () => {}
  localStorage.clear()
  forgetSendModes()
  forgetSteerKey()
  useAppStore.setState({ profileId: PROFILE, activeThreadId: 'thread-a', appInfo: { platform: 'win32' } as never })
  // The thread composer sits in the chat's input area, which is where the shortcut dispatcher looks for it.
  host = document.createElement('div')
  host.className = 'chat-input-area'
  document.body.append(host)
  root = createRoot(host)
  detachKeys = attachCommandShortcuts(window)
})

afterEach(() => {
  detachKeys()
  act(() => root.unmount())
  host.remove()
  document.body.innerHTML = ''
  useAppStore.setState({ appInfo: null, activeThreadId: null })
  vi.unstubAllGlobals()
})

interface Options {
  input?: string
  loading?: boolean
  thread?: string
  sendLabel?: string
  onSendNewestNow?: () => boolean
  stoppable?: boolean
  noAi?: boolean
}

function render(options: Options = {}) {
  const onSend = vi.fn()
  function Harness() {
    const [input, setInput] = useState(options.input ?? 'use the smaller fixture')
    const props: ChatComposerProps = {
      input,
      onInputChange: setInput,
      attachedFiles: [],
      onAttachedFilesChange: () => {},
      voiceMessages: [],
      onVoiceMessagesChange: () => {},
      enabledSkills: [],
      loading: options.loading ?? true,
      onSend,
      ...(options.noAi ? { noAi: true } : {}),
      ...(options.onSendNewestNow ? { onSendNewestNow: options.onSendNewestNow } : {}),
      ...(options.stoppable !== undefined ? { stoppable: options.stoppable } : {}),
      ...(options.sendLabel ? { sendLabel: options.sendLabel } : {}),
      ...('thread' in options ? (options.thread ? { sendModeThreadId: options.thread } : {}) : { sendModeThreadId: 'thread-a' })
    }
    return createElement(ChatComposer, props)
  }
  act(() => root.render(createElement(Harness)))
  return { onSend }
}

function rerender(options: Options = {}) {
  act(() => root.unmount())
  root = createRoot(host)
  return render(options)
}

const box = () => host.querySelector<HTMLTextAreaElement>('textarea.composer-input')!
const press = (init: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init })
  act(() => {
    box().focus()
    box().dispatchEvent(event)
  })
  return event
}
const steer = [undefined, { steer: true }]

describe('send mode keys', () => {
  it('with no AI, Enter sends a command that needs none and holds a message', () => {
    const { onSend } = render({ input: 'Hello', loading: false, noAi: true })
    press()
    expect(onSend).not.toHaveBeenCalled()
    const command = rerender({ input: '/new Trip plan', loading: false, noAi: true })
    press()
    expect(command.onSend).toHaveBeenCalledOnce()
  })

  it('keeps the approval guard after the chord queues in Steer mode, and after Enter steers', () => {
    setProfileSendMode(PROFILE, 'steer')
    render()
    press({ ctrlKey: true })
    expect(steerKeyRecently()).toBe(true)
    forgetSteerKey()
    press()
    expect(steerKeyRecently()).toBe(true)
  })

  it('the chord in an empty composer sends the newest waiting message now, in either mode', () => {
    const onSendNewestNow = vi.fn(() => true)
    const { onSend } = render({ input: '', onSendNewestNow })
    press({ ctrlKey: true })
    expect(onSendNewestNow).toHaveBeenCalledTimes(1)
    expect(steerKeyRecently()).toBe(true)
    setProfileSendMode(PROFILE, 'steer')
    rerender({ input: '', onSendNewestNow })
    press({ ctrlKey: true })
    expect(onSendNewestNow).toHaveBeenCalledTimes(2)
    // Plain Enter with nothing typed sends nothing, as before.
    press()
    expect(onSendNewestNow).toHaveBeenCalledTimes(2)
    expect(onSend).not.toHaveBeenCalled()
  })

  it('the chord with text typed steers that text, not a queued message, and with no run it does nothing to the queue', () => {
    const onSendNewestNow = vi.fn(() => true)
    let { onSend } = render({ onSendNewestNow })
    press({ ctrlKey: true })
    expect(onSend.mock.lastCall).toEqual(steer)
    expect(onSendNewestNow).not.toHaveBeenCalled()
    ;({ onSend } = rerender({ input: '', loading: false, onSendNewestNow }))
    press({ ctrlKey: true })
    expect(onSendNewestNow).not.toHaveBeenCalled()
  })

  it('a held chord acts once: its repeats do not go on to the messages that wait', () => {
    const onSendNewestNow = vi.fn(() => true)
    const { onSend } = render({ onSendNewestNow })
    press({ ctrlKey: true })
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box(), '')
      box().dispatchEvent(new Event('input', { bubbles: true }))
    })
    press({ ctrlKey: true, repeat: true })
    press({ ctrlKey: true, repeat: true })
    expect(onSend).toHaveBeenCalledTimes(1)
    expect(onSendNewestNow).not.toHaveBeenCalled()
    // Let go and pressed again.
    press({ ctrlKey: true })
    expect(onSendNewestNow).toHaveBeenCalledTimes(1)
  })
})
