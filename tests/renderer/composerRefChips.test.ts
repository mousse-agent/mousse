// @vitest-environment jsdom
/**
 * A restored draft holding a link copied on this computer (`mousse://thread/cmp_<this computer>:<id>`), read before
 * this computer's id came in (`net.status`), becomes its chip once the id is known, with the text unchanged meanwhile.
 */
import { act, createElement, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ChatComposer, type ChatComposerProps } from '../../src/renderer/components/ChatComposer'
import { NO_COMPUTERS, useComputersStore } from '../../src/renderer/lib/computers'
import { useAppStore } from '../../src/renderer/stores/appStore'
import type { Thread } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../../src/renderer/dictation/useDictation', () => ({
  useDictation: () => ({ isRecording: false, recordingPending: false, transcribing: false, recordingDuration: 0, levels: null, error: undefined, dismissError: () => {}, notice: null, start: () => {}, stop: () => {} })
}))

const SELF = `cmp_${'t'.repeat(26)}`
let root: Root
let host: HTMLElement
const initial = { threads: useAppStore.getState().threads }

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  Element.prototype.scrollIntoView ??= () => {}
  // `net.status` has not answered yet.
  ;(window as unknown as { mousse: unknown }).mousse = { platformRequest: { request: () => new Promise(() => {}) }, platform: 'linux' }
  useComputersStore.setState(NO_COMPUTERS)
  useAppStore.setState({ threads: [{ id: 'thread-1', name: 'Link demo thread' } as Thread] })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
  useComputersStore.setState(NO_COMPUTERS)
  useAppStore.setState(initial)
})

it('turns a restored link to a thread here into its chip once this computer’s id arrives', () => {
  const link = `mousse://thread/${SELF}:thread-1`
  const heard: string[] = []
  function Harness() {
    const [input, setInput] = useState(`see ${link}`)
    const props: ChatComposerProps = {
      input,
      draftKey: 'thread-a',
      onInputChange: (value) => { heard.push(value); setInput(value) },
      attachedFiles: [],
      onAttachedFilesChange: () => {},
      voiceMessages: [],
      onVoiceMessagesChange: () => {},
      enabledSkills: [],
      onSend: () => {}
    }
    return createElement(ChatComposer, props)
  }
  act(() => root.render(createElement(Harness)))
  const box = () => host.querySelector<HTMLTextAreaElement>('textarea.composer-input')!
  expect(box().value).toBe(`see ${link}`)

  act(() => useComputersStore.setState({ selfComputer: SELF as never }))
  expect(box().value).not.toContain('mousse://')
})
