import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EditorAskView } from '../../src/shared/bridge/editorAsk'
import type { NodeId } from '../../src/shared/net/ids'
import { currentEditorAsk, useEditorAskStore } from '../../src/renderer/stores/editorAskStore'
import { EditorAskPrompt } from '../../src/renderer/components/EditorAskPrompt'

const now = 1_000_000
const ask = (node: string, extra: Partial<EditorAskView> = {}): EditorAskView => ({
  node: node as NodeId,
  name: `Computer ${node.toUpperCase()}`,
  at: now,
  expiresAt: now + 60_000,
  ...extra
})

const globals = globalThis as { window?: unknown; document?: unknown }
const original = { window: globals.window, document: globals.document }

/** A window with the preload calls the store uses. `answers` maps request methods to replies. */
function stubWindow(answers: Record<string, (params: unknown) => Promise<unknown>> = {}, withAskEvents = true) {
  const win = new EventTarget() as EventTarget & Record<string, unknown>
  const askListeners = new Set<() => void>()
  const request = vi.fn((method: string, params: unknown) => {
    const answer = answers[method]
    return answer ? answer(params) : Promise.reject(new Error(`unexpected ${method}`))
  })
  win.mousse = {
    platformRequest: { request },
    net: withAskEvents
      ? {
          onEditorAsks: (cb: () => void) => {
            askListeners.add(cb)
            return () => askListeners.delete(cb)
          }
        }
      : {}
  }
  globals.window = win
  const doc = new EventTarget() as EventTarget & { visibilityState: string }
  doc.visibilityState = 'visible'
  globals.document = doc
  return { win, doc, request, askListeners }
}

beforeEach(() => {
  useEditorAskStore.getState().reset()
  useEditorAskStore.setState({ dismissed: new Map() })
})

afterEach(() => {
  vi.useRealTimers()
  globals.window = original.window
  globals.document = original.document
})

describe('ask store', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(now)
  })

  it.each([
    ['Allow', true],
    ['Not now', false]
  ])('%s answers the ask and moves on', async (_label, allow) => {
    const { request } = stubWindow({
      'bridge.editorAsks': async () => ({ asks: [ask('a', { at: now - 1 }), ask('b')] }),
      'bridge.editorAsk.answer': async () => ({ ok: true, allowed: allow })
    })
    const store = useEditorAskStore.getState()
    await store.load()
    expect(await store.answer('a' as NodeId, allow)).toEqual({ ok: true, allowed: allow })
    expect(request).toHaveBeenLastCalledWith('bridge.editorAsk.answer', { node: 'a', allow })
    const state = useEditorAskStore.getState()
    expect(state.asks.map((row) => row.node)).toEqual(['b'])
    expect(currentEditorAsk(state, now)?.node).toBe('b')
    expect(state.busy).toBe(false)
  })

  it('ignores a list that arrives after a profile switch', async () => {
    let release!: () => void
    stubWindow({
      'bridge.editorAsks': () =>
        new Promise((resolve) => {
          release = () => resolve({ asks: [ask('late')] })
        })
    })
    const pending = useEditorAskStore.getState().load()
    useEditorAskStore.getState().reset()
    release()
    await pending
    expect(useEditorAskStore.getState().asks).toEqual([])
  })
})

describe('ask dialog', () => {
  const render = (props: Partial<Parameters<typeof EditorAskPrompt>[0]> = {}) =>
    renderToStaticMarkup(
      createElement(EditorAskPrompt, {
        ask: ask('b', { name: 'Computer B' }),
        busy: false,
        error: '',
        onDecide: () => undefined,
        onClose: () => undefined,
        ...props
      })
    )

  it('arms Allow only after a moment, so a click meant for something else cannot grant it', () => {
    // Rendered on the server, the first paint is the unarmed one: Allow is disabled, Not now is not.
    const html = render()
    expect(html).toMatch(/data-action="allow-editor-ask" disabled=""/)
    expect(html).not.toMatch(/data-action="decline-editor-ask" disabled=""/)
  })
})
