// @vitest-environment jsdom
/**
 * Add MCP server, in Skills & MCP: a server added on ("Turn on after saving", on by default) has its connection checked
 * at once, and one on OAuth starts its sign-in instead; one added off is left alone. Mounted with the isolated integration client.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IntegrationsWorkspace } from '../../src/renderer/components/integrations'
import { IsolatedIntegrationPlatformClient } from '../fixtures/agent-platform/integration-editor-client'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root
let client: IsolatedIntegrationPlatformClient

const settle = async () => {
  for (let round = 0; round < 8; round += 1) await act(async () => { await new Promise((done) => setTimeout(done, 0)) })
}
const click = async (element: Element | null | undefined) => {
  if (!element) throw new Error('nothing to click')
  await act(async () => { (element as HTMLElement).click() })
  await settle()
}
const dialog = () => document.body.querySelector('[role="dialog"][aria-label="Add MCP server"]')
const field = (label: string) => [...document.body.querySelectorAll('label.integration-field')].find((item) => item.querySelector('span')?.textContent === label)
async function type(label: string, value: string) {
  const input = field(label)?.querySelector<HTMLInputElement>('input, textarea')
  if (!input) throw new Error(`no ${label} field`)
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')!.set!
  await act(async () => { setter.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })) })
}
/** A button in the dialog: the list's own Add server opens it. */
const button = (text: string) => [...(dialog()?.querySelectorAll('button') ?? [])].find((item) => item.textContent?.trim() === text)

beforeEach(async () => {
  client = new IsolatedIntegrationPlatformClient()
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  act(() => root.render(createElement(IntegrationsWorkspace, { client, profileId: 'profile-a' })))
  await settle()
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

describe('Add MCP server', () => {
  it('adds a server on by default and checks its connection at once', async () => {
    const test = vi.spyOn(client, 'testMcp')
    const create = vi.spyOn(client, 'createMcp')
    await click(document.body.querySelector('[data-action="add-mcp"]'))
    expect(dialog()).not.toBeNull()
    expect(document.body.querySelector('#mcp-enable')?.getAttribute('aria-checked')).toBe('true')
    await type('Name', 'Fixture')
    await type('Command', 'node')
    await click(button('Add server'))
    expect(dialog()).toBeNull()
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ name: 'Fixture', enable: true }))
    const added = (await create.mock.results[0]!.value).installationId
    expect(test).toHaveBeenCalledWith(expect.objectContaining({ installationId: added }))
  })

  it('starts the OAuth sign-in of a server on OAuth', async () => {
    const begin = vi.spyOn(client, 'beginMcpAuth').mockResolvedValue({ success: true })
    await click(document.body.querySelector('[data-action="add-mcp"]'))
    await type('Name', 'Remote')
    await click(button('Remote'))
    await type('Server URL', 'https://example.invalid/mcp')
    await click(field('Authentication')?.querySelector('button'))
    await click([...document.body.querySelectorAll('[role="option"]')].find((option) => option.textContent?.includes('Sign in with OAuth')))
    await click(button('Add server'))
    expect(dialog()).toBeNull()
    expect(begin).toHaveBeenCalledOnce()
  })
  it('leaves a server added off unchecked', async () => {
    const test = vi.spyOn(client, 'testMcp')
    const create = vi.spyOn(client, 'createMcp')
    await click(document.body.querySelector('[data-action="add-mcp"]'))
    await type('Name', 'Fixture')
    await type('Command', 'node')
    await click(document.body.querySelector('#mcp-enable'))
    await click(button('Add server'))
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ name: 'Fixture', enable: false }))
    expect(test).not.toHaveBeenCalled()
  })
})
