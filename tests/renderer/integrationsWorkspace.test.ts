// @vitest-environment jsdom
/** The Skills & MCP list holds only the person's own skills and servers: what an extension brings is on its page. */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IntegrationsWorkspace } from '../../src/renderer/components/integrations/IntegrationsWorkspace'
import { getDefaultSettings } from '../../src/shared/settings'
import type { IntegrationPlatformClient } from '../../src/shared/integrationPlatform'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const skill = (name: string, source: string) => ({ id: name, installationId: name, name, description: '', source, metadata: { extensionId: 'mousse.gmail', extensionName: 'Gmail' } })
const server = (name: string, source: string) => ({ id: name, installationId: name, name, source, transport: 'stdio', command: name, enabled: true })

describe('Skills & MCP', () => {
  let host: HTMLDivElement
  let root: Root
  const testMcp = vi.fn(async () => ({ success: true, tools: [] }))
  const mount = async (skills: unknown[], servers: unknown[]) => {
    const client = { snapshot: vi.fn(async () => ({ skills: { skills, diagnostics: [] }, mcp: { servers, diagnostics: [] } })), testMcp, cancelMcpAuth: vi.fn(async () => {}) }
    await act(async () => root.render(createElement(IntegrationsWorkspace, { client: client as unknown as IntegrationPlatformClient, profileId: 'p1' })))
    await act(async () => { await new Promise((resolve) => setTimeout(resolve)) })
  }

  beforeEach(() => {
    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
    testMcp.mockClear()
  })
  afterEach(async () => {
    await act(async () => root.unmount())
    host.remove()
  })

  it('leaves out an extension’s skills and servers, and starts no check for them', async () => {
    await mount([skill('triage', 'extension'), skill('my-skill', 'mousse')], [server('gmail', 'extension'), server('my-server', 'mousse')])
    expect([...host.querySelectorAll('[data-skill-card], [data-mcp-card]')]).toHaveLength(2)
    expect(host.textContent).toContain('my-skill')
    expect(host.textContent).toContain('my-server')
    expect(host.textContent).not.toMatch(/triage|gmail/i)
    expect(testMcp.mock.calls.map(([params]: any) => params.installationId)).not.toContain('gmail')
  })

  it('starts no managed server on a visit and tests only the one chosen', async () => {
    await mount([], [server('one', 'mousse'), server('two', 'mousse')])
    expect(testMcp).not.toHaveBeenCalled()
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Check connection to two"]')!.click())
    expect(testMcp).toHaveBeenCalledTimes(1)
    expect(host.querySelector('[data-mcp-card="two"] [role=status]')?.textContent).toContain('Connected')
  })

  it('keeps the new server’s sign-in when its enabled setting arrives before the server list', async () => {
    const added = { ...server('Example', 'mousse'), transport: 'http', url: 'https://example.com/mcp', authMode: 'oauth' }
    const listing = (servers: unknown[]) => ({ skills: { skills: [] }, mcp: { servers } })
    let publish!: () => void
    const client = {
      snapshot: vi.fn(async () => listing([])),
      createMcp: async () => ({ server: added, installationId: added.id }),
      beginMcpAuth: vi.fn(async () => ({ success: true })),
      cancelMcpAuth: vi.fn(async () => {}),
      testMcp
    }
    const show = (enabledServers: string[]) => {
      const integrations = getDefaultSettings().integrations
      integrations.mcp = { ...integrations.mcp, enabled: true, enabledServers }
      root.render(createElement(IntegrationsWorkspace, {
        profileId: 'p1', client: client as unknown as IntegrationPlatformClient,
        policy: { integrations, refresh: () => show([added.id]) }
      }))
    }
    await act(async () => { show([]) })
    client.snapshot.mockImplementationOnce(() => new Promise((resolve) => { publish = () => resolve(listing([added])) }))
    await act(async () => host.querySelector<HTMLButtonElement>('[data-action="add-mcp"]')!.click())
    const form = document.querySelector<HTMLFormElement>('[data-mcp-form]')!
    await act(async () => form.querySelector<HTMLButtonElement>('[title="A server reached over HTTP"]')!.click())
    await act(async () => form.querySelector('summary')!.click())
    await act(async () => form.querySelector<HTMLButtonElement>('[role=combobox]')!.click())
    await act(async () => [...document.querySelectorAll<HTMLElement>('[role=option]')].find((option) => option.textContent === 'Sign in with OAuth')!.click())
    const type = (field: HTMLInputElement, value: string) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value)
      field.dispatchEvent(new Event('input', { bubbles: true }))
    }
    await act(async () => {
      type(form.querySelector('input')!, added.name)
      type(form.querySelector('input[type=url]')!, added.url)
    })
    await act(async () => form.requestSubmit())
    await act(async () => { publish() })
    expect(client.beginMcpAuth).toHaveBeenCalledTimes(1)
    expect(client.cancelMcpAuth).not.toHaveBeenCalled()
    expect(host.querySelector('[data-mcp-card="Example"] [role=status]')?.textContent).toContain('Connected')
  })

  it('says it is empty when extensions bring everything', async () => {
    await mount([skill('triage', 'extension')], [server('gmail', 'extension')])
    expect(host.textContent).toContain('No skills yet.')
    expect(host.textContent).toContain('No MCP servers yet.')
  })
})
