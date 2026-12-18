// @vitest-environment jsdom
/**
 * `/secform`'s form and chip as a person uses them: named fields from the composer, Add field, show/hide, Save
 * securely with names and values, and the chip's states with Revoke.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { SecformCard, type SecformSave } from '../../src/renderer/components/secrets/SecformCard'
import { parseSecform, type SecretShareView } from '../../src/shared/secform'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root | undefined
let host: HTMLDivElement | undefined
afterEach(() => {
  act(() => root?.unmount())
  host?.remove()
  root = undefined
})

function mount(element: ReturnType<typeof createElement>): HTMLDivElement {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  act(() => root!.render(element))
  return host
}

function type(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  act(() => {
    setter.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

const button = (within: HTMLElement, text: string) => [...within.querySelectorAll('button')].find((entry) => entry.textContent?.trim() === text)!

it('opens with the named fields typed in the composer: plain email, masked password and key, and saves names with values', async () => {
  const saves: SecformSave[] = []
  const view = mount(createElement(SecformCard, {
    fields: parseSecform('/secform for email, password and openrouterkey')!.fields,
    audiences: [{ value: 'thread', label: 'This thread' }],
    onSave: async (save: SecformSave) => { saves.push(save) },
    onCancel: vi.fn()
  }))
  expect(view.textContent).toContain('Share secrets')
  expect([...view.querySelectorAll('label')].map((label) => label.textContent)).toEqual(['Email', 'Password', 'Openrouter API key'])
  const values = [...view.querySelectorAll<HTMLInputElement>('input[data-private]')]
  expect(values.map((input) => input.type)).toEqual(['text', 'password', 'password'])
  expect(button(view, 'Save securely').disabled).toBe(true)
  type(values[0]!, 'me@example.test')
  type(values[1]!, 'pw-Synthetic-1')
  type(values[2]!, 'sk-or-Synthetic-2')
  // Show reveals one masked field.
  act(() => view.querySelector<HTMLButtonElement>('button[aria-label="Show the secret"]')!.click())
  expect(values[1]!.type).toBe('text')
  await act(async () => button(view, 'Save securely').click())
  expect(saves).toEqual([{
    fields: [
      { name: 'EMAIL', label: 'Email', value: 'me@example.test' },
      { name: 'PASSWORD', label: 'Password', value: 'pw-Synthetic-1' },
      { name: 'OPENROUTER_API_KEY', label: 'Openrouter API key', value: 'sk-or-Synthetic-2' }
    ],
    expiry: '1d',
    singleUse: false,
    audience: 'thread'
  }])
  // The values are gone from the form once saved.
  expect(values.every((input) => input.value === '')).toBe(true)
})

const base: SecretShareView = { shareId: 's1', threadId: 't1', names: ['GITHUB_TOKEN', 'DB_PASS'], createdAt: new Date().toISOString(), state: 'saved' }
