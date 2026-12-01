// @vitest-environment jsdom
/**
 * `/secform`'s form and chip as a person uses them: named fields from the composer, Add field, show/hide, Save
 * securely with names and values, and the chip's states with Revoke.
 */
import { act, createElement, StrictMode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { SecformCard, type SecformSave } from '../../src/renderer/components/secrets/SecformCard'
import { SecretShareChip, SecretSharesContext, type SecretShares } from '../../src/renderer/components/secrets/SecretShareChip'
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

it('adds and removes fields, makes a typed name a key name, and refuses a name used twice', async () => {
  const onSave = vi.fn(async () => {})
  const view = mount(createElement(SecformCard, { fields: [], audiences: [], onSave, onCancel: vi.fn() }))
  expect(view.textContent).toContain('Share a secret')
  expect(view.querySelector('button[aria-label^="Remove"]')).toBeNull()
  act(() => button(view, 'Add field').click())
  expect(view.textContent).toContain('Share secrets')
  const names = [...view.querySelectorAll<HTMLInputElement>('input[aria-label="Name"]')]
  const values = [...view.querySelectorAll<HTMLInputElement>('input[data-private]')]
  type(names[0]!, 'github token')
  act(() => names[0]!.dispatchEvent(new FocusEvent('focusout', { bubbles: true })))
  expect(names[0]!.value).toBe('GITHUB_TOKEN')
  type(names[1]!, 'GITHUB_TOKEN')
  type(values[0]!, 'ghp-Synthetic-1')
  type(values[1]!, 'ghp-Synthetic-2')
  await act(async () => button(view, 'Save securely').click())
  expect(onSave).not.toHaveBeenCalled()
  expect(view.querySelector('[role="alert"]')?.textContent).toBe('GITHUB_TOKEN is named twice.')
  act(() => view.querySelectorAll<HTMLButtonElement>('button[aria-label^="Remove"]')[1]!.click())
  expect(view.querySelectorAll('input[aria-label="Name"]')).toHaveLength(1)
})

it('says where the secrets are kept when another computer runs the thread', () => {
  const view = mount(createElement(SecformCard, { fields: [], audiences: [], storedOn: 'Mac mini', onSave: vi.fn(), onCancel: vi.fn() }))
  expect(view.textContent).toContain('Stored on Mac mini')
})

function chip(share: SecretShareView | undefined, revoke = vi.fn(async () => {})) {
  const shares: SecretShares = { get: () => share, revoke }
  return { view: mount(createElement(SecretSharesContext.Provider, { value: shares }, createElement(SecretShareChip, { shareId: 's1', names: ['GITHUB_TOKEN', 'DB_PASS'] }))), revoke }
}

const base: SecretShareView = { shareId: 's1', threadId: 't1', names: ['GITHUB_TOKEN', 'DB_PASS'], createdAt: new Date().toISOString(), state: 'saved' }

it.each([
  ['saved', { ...base, expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString() }, 'Shared 2 secrets: GITHUB_TOKEN, DB_PASS· expires in 1 day', true],
  ['saved with no end', base, 'Shared 2 secrets: GITHUB_TOKEN, DB_PASS· no expiry', true],
  ['past its end, before the sweep', { ...base, expiresAt: new Date(Date.now() - 1000).toISOString() }, 'Shared 2 secrets: GITHUB_TOKEN, DB_PASS· expired', false],
  ['expired', { ...base, state: 'expired' as const }, '· expired', false],
  ['revoked', { ...base, state: 'revoked' as const }, '· revoked', false]
])('the chip reads %s, with Revoke only while kept', (_label, share, text, revocable) => {
  const { view } = chip(share)
  expect(view.textContent).toContain(text)
  expect(Boolean(button(view, 'Revoke'))).toBe(revocable)
})

it('Revoke takes them back', async () => {
  const { view, revoke } = chip(base)
  await act(async () => button(view, 'Revoke').click())
  expect(revoke).toHaveBeenCalledWith('s1')
})

it('opens with its fields in Strict Mode, as the development app mounts it', () => {
  const view = mount(createElement(StrictMode, null, createElement(SecformCard, {
    fields: parseSecform('/secform 3')!.fields, audiences: [], onSave: vi.fn(), onCancel: vi.fn()
  })))
  expect(view.querySelectorAll('input[aria-label="Name"]')).toHaveLength(3)
  expect(button(view, 'Save securely').disabled).toBe(true)
})
