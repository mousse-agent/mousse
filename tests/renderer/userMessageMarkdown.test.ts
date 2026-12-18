// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { UIMessage } from 'ai'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { UserMessage } from '../../src/renderer/chat/components/agent-elements/user-message'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let host: HTMLElement

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

function prompt(text: string): UIMessage {
  return { id: 'm1', role: 'user', parts: [{ type: 'text', text }] } as UIMessage
}

function show(message: UIMessage): Element {
  act(() => root.render(createElement(UserMessage, { message })))
  return host.querySelector('.chat-user-text')!
}

describe('a prompt written in Markdown', () => {
  it('shows raw HTML as the text that was typed, never as HTML', () => {
    const bubble = show(prompt('<b>not bold</b> and <script>alert(1)</script>\n\n<div onclick="x()">a block</div>\n\n<img src=x onerror="alert(1)">'))
    expect(bubble.querySelector('b, script, div[onclick], img')).toBeNull()
    expect(bubble.textContent).toContain('<b>not bold</b> and <script>alert(1)</script>')
    expect(bubble.textContent).toContain('<div onclick="x()">a block</div>')
    expect(bubble.textContent).toContain('<img src=x onerror="alert(1)">')
  })
})
