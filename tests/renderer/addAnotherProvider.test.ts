// @vitest-environment jsdom
/**
 * Add provider, once a provider is picked: one that signs in from Mousse offers that as its primary path
 * ("Continue with ChatGPT"), which adds it with its defaults and starts its sign-in with no step between, beside
 * Configure manually (the usual settings steps). An agent on a CLI with no sign-in from Mousse offers Add, which adds
 * it as found and installs it when it is missing; the others offer only Next. An agent already added is offered
 * again as "<Label> 2": another account, with a home of its own.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AddProviderDialog, type AddProviderHandlers } from '../../src/renderer/components/providers/AddProviderDialog'
import type { InstanceSnapshot } from '../../src/shared/harness/status'
import type { ProviderAddOption, ProviderOperationEvent, RegistryAgentView } from '../../src/shared/harness/types'
import { UNVERIFIED_NOTE } from '../../src/renderer/components/providers/providerView'
import { applyOperationEvent } from '../../src/renderer/lib/providerSnapshots'
import { ProvidersComputerContext } from '../../src/renderer/lib/providersComputer'
import { snapshot } from '../providerSnapshotFixture'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root
const install = vi.fn(async (_instanceId: string): Promise<{ operationId: string; instanceId: string; kind: 'install' }> => ({ operationId: 'install', instanceId: 'x', kind: 'install' }))
/** What checking an entry just added finds; set per test. */
let rechecked: InstanceSnapshot | undefined
const recheck = vi.fn(async (_instanceId: string) => rechecked)
let registry: RegistryAgentView[] = []
beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  install.mockClear()
  recheck.mockClear()
  rechecked = undefined
  registry = []
  ;(window as unknown as { mousse: unknown }).mousse = { providers: { instances: { install, recheck }, registry: { search: async () => registry } } }
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

function open(snapshots: InstanceSnapshot[], addOptions: ProviderAddOption[] = []) {
  const handlers = {
    add: vi.fn(async (driver: string) => `${driver}:added`),
    connectApi: vi.fn(async (option: ProviderAddOption) => option.instanceId),
    connectLocal: vi.fn(),
    signIn: vi.fn()
  } satisfies AddProviderHandlers
  const onFinished = vi.fn()
  const onClose = vi.fn()
  act(() => root.render(createElement(AddProviderDialog, { open: true, snapshots, addOptions, handlers, onClose, onFinished })))
  return { handlers, onFinished, onClose }
}

const choice = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find((button) => button.textContent === label)
const button = (text: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].find((entry) => entry.textContent === text)
const footer = () => [...document.querySelectorAll<HTMLButtonElement>('.modal-footer button')].map((entry) => entry.textContent)
const click = async (element: HTMLElement | undefined) => {
  expect(element).toBeDefined()
  await act(async () => { element!.click() })
}

const antigravity = snapshot({ instanceId: 'antigravity', driver: 'antigravity', displayName: 'Google Antigravity', binary: { path: 'C:/agy/agy.exe', version: '1.5.17', source: 'path' } })

describe('the sign-in path of a picked provider', () => {
  it.each([
    ['Codex', 'Continue with ChatGPT'],
    ['Antigravity', 'Continue with Google'],
    ['Cursor', 'Continue with Cursor'],
    ['Grok', 'Continue with Grok']
  ])('offers %s with "%s" beside Configure manually', async (label, signIn) => {
    open([snapshot()])
    await click(choice(label))
    expect(footer()).toEqual(['Cancel', 'Configure manually', signIn])
  })

  it.each(['OpenCode', 'Claude Code (API key)'])('offers %s, an agent CLI with no sign-in from Mousse, with Add beside Configure manually', async (label) => {
    open([snapshot()])
    await click(choice(label))
    expect(footer()).toEqual(['Cancel', 'Configure manually', 'Add'])
  })

  it.each(['Custom command', 'Local models'])('offers %s, which has no sign-in from Mousse, with Next only', async (label) => {
    open([snapshot()])
    await click(choice(label))
    expect(footer()).toEqual(['Cancel', 'Next'])
  })

  it.each([
    ['found on this computer', { state: 'installed', canInstall: true }, false],
    ['missing, and Mousse can install it', { state: 'not_installed', canInstall: true }, true],
    ['missing, with nothing to install', { state: 'not_installed', canInstall: false }, false]
  ] as const)('adds OpenCode %s from the Provider step in one click, installing it only when missing', async (_name, found, installs) => {
    rechecked = snapshot({ instanceId: 'opencode:added', driver: 'opencode', displayName: 'OpenCode', install: found })
    const { handlers, onFinished } = open([snapshot()])
    await click(choice('OpenCode'))
    await click(button('Add'))
    expect(handlers.add).toHaveBeenCalledExactlyOnceWith('opencode', { displayName: 'OpenCode' })
    expect(recheck).toHaveBeenCalledWith('opencode:added')
    expect(onFinished).toHaveBeenCalledWith('opencode:added')
    if (installs) expect(install).toHaveBeenCalledExactlyOnceWith('opencode:added')
    else expect(install).not.toHaveBeenCalled()
  })

  it.each([
    ['found', {}, false],
    ['missing, and Mousse can install it', { install: { state: 'not_installed' as const, canInstall: true }, binary: undefined }, true]
  ])('adds Claude Code (API key) on a Claude Code Mousse already checked (%s) without checking again', async (_name, patch, installs) => {
    const { handlers } = open([snapshot(patch)])
    await click(choice('Claude Code (API key)'))
    await click(button('Add'))
    expect(handlers.add).toHaveBeenCalledOnce()
    expect(recheck).not.toHaveBeenCalled()
    expect(install).toHaveBeenCalledTimes(installs ? 1 : 0)
  })

  it('Configure manually on OpenCode opens on the executable field', async () => {
    const { handlers } = open([snapshot()])
    await click(choice('OpenCode'))
    await click(button('Configure manually'))
    expect(handlers.add).not.toHaveBeenCalled()
    expect(document.querySelector('[aria-label="OpenCode executable path"]')).not.toBeNull()
  })

  it('adds the first Codex as Mousse-managed: its download starts and its sign-in opens', async () => {
    const { handlers, onFinished } = open([snapshot()])
    await click(choice('Codex'))
    await click(button('Continue with ChatGPT'))
    expect(handlers.add).toHaveBeenCalledExactlyOnceWith('codex', { displayName: 'Codex', setup: 'managed' })
    expect(install).toHaveBeenCalledWith('codex:added')
    expect(onFinished).toHaveBeenCalledWith('codex:added')
    expect(handlers.signIn).toHaveBeenCalledExactlyOnceWith('codex:added', 'Codex')
  })

  it('adds the first Claude Code on the person’s own setup, and signs in only if it is not signed in already', async () => {
    const { handlers } = open([snapshot({ instanceId: 'codex', driver: 'codex', displayName: 'Codex' })])
    await click(choice('Claude Code'))
    await click(button('Continue with Claude'))
    expect(handlers.add).toHaveBeenCalledExactlyOnceWith('claude', { displayName: 'Claude Code', home: 'default' })
    expect(handlers.signIn).toHaveBeenCalledExactlyOnceWith('claude:added', 'Claude Code', { unlessSignedIn: true })
  })

  it('Configure manually goes to the settings step and adds nothing', async () => {
    const { handlers } = open([snapshot()])
    await click(choice('Codex'))
    await click(button('Configure manually'))
    expect(handlers.add).not.toHaveBeenCalled()
    expect(document.body.textContent).toContain('Provider: Codex')
    expect(document.querySelector('[aria-label="Codex setup"]')).not.toBeNull()
  })

  it('offers no sign-in path for an agent Mousse found missing with nothing to install', async () => {
    const missing = { ...antigravity, install: { state: 'not_installed' as const, canInstall: false }, binary: undefined, checkedAt: '2026-11-27T00:00:00.000Z' }
    open([snapshot(), missing])
    await click(choice('Antigravity 2'))
    expect(footer()).toEqual(['Cancel', 'Next'])
  })

  it('signs a model API in through its browser sign-in, and lands on its Connect step when that fails', async () => {
    const copilot: ProviderAddOption = { id: 'github-copilot', label: 'GitHub Copilot', methods: ['oauth'], add: { driver: 'pi', config: { provider: 'github-copilot' } }, instanceId: 'pi:github-copilot', added: false, hasSavedKey: false }
    const { handlers } = open([snapshot()], [copilot])
    handlers.connectApi.mockRejectedValueOnce(new Error('Sign-in was cancelled.'))
    await click(choice('GitHub Copilot'))
    await click(button('Continue with GitHub Copilot'))
    expect(handlers.connectApi).toHaveBeenCalledExactlyOnceWith(copilot, 'oauth', '')
    expect(document.body.textContent).toContain('Provider: GitHub Copilot')
    expect(document.body.textContent).toContain('Sign-in was cancelled.')
    expect(button('Sign in')).toBeDefined()
  })
})

describe('the Codex setup', () => {
  const OWN = 'C:/Users/me/.codex/config.toml'
  const SEPARATE = 'C:/Users/me/.mousse/harness/codex_codex-2/home/config.toml'
  /** The computer answers which file an entry added with each config would read. */
  const preview = (config: { setup?: string }) => ({ settingsFile: { path: config.setup === 'managed' ? SEPARATE : OWN, shared: config.setup !== 'managed' } })

  const setupStep = async () => {
    await click(choice('Codex'))
    await click(button('Configure manually'))
  }
  const row = () => document.querySelector('[aria-label="Codex setup"]')!.closest('.settings-item')!
  const description = () => row().textContent
  /** The full path, in the reads line's tooltip. */
  const path = () => row().querySelector('[title]:not([role="radio"])')?.getAttribute('title')

  it('is one choice between the existing setup and a separate Codex, each naming the config.toml it reads', async () => {
    const addPreview = vi.fn(async (input: { config: { setup?: string } }) => preview(input.config))
    ;(window as unknown as { mousse: unknown }).mousse = { providers: { instances: { install, addPreview } } }
    const { handlers } = open([snapshot()])
    await setupStep()
    await act(async () => {})
    expect([...document.querySelectorAll('[aria-label="Codex setup"] [role="radio"]')].map((item) => item.textContent)).toEqual(['Use my existing Codex setup', 'Set up a separate Codex in Mousse'])
    // A separate Codex is picked first, as before, and names its own file.
    expect(description()).toContain('Reads its own config.toml')
    expect(path()).toBe(SEPARATE)
    await click(choice('Use my existing Codex setup'))
    expect(description()).toContain('Reads your config.toml')
    expect(path()).toBe(OWN)
    // Each was asked with what Add then stores.
    await click(button('Add'))
    expect(addPreview).toHaveBeenCalledWith({ driver: 'codex', config: { displayName: 'Codex', setup: 'existing', home: 'default' } })
    expect(handlers.add).toHaveBeenCalledExactlyOnceWith('codex', { displayName: 'Codex', setup: 'existing', home: 'default' })
  })

  it('offers the existing setup as added once an entry reads it, never as a folder of its own, and adds only a separate Codex', async () => {
    // The computer answers that the user's own config.toml is already read by its entry "Codex".
    const addPreview = vi.fn(async (input: { config: { setup?: string } }) =>
      input.config.setup === 'managed' ? preview(input.config) : { ...preview(input.config), addedAs: { instanceId: 'codex', displayName: 'Codex' } })
    ;(window as unknown as { mousse: unknown }).mousse = { providers: { instances: { install, addPreview } } }
    const codex = snapshot({ instanceId: 'codex', driver: 'codex', displayName: 'Codex' })
    const { handlers } = open([snapshot(), codex])
    await click(choice('Codex 2'))
    await click(button('Configure manually'))
    await act(async () => {})
    // The existing setup is asked of on the user's own home, never a folder of its own.
    expect(addPreview).toHaveBeenCalledWith({ driver: 'codex', config: { displayName: 'Codex 2', setup: 'existing', home: 'default' } })
    expect(addPreview.mock.calls.every(([input]) => (input.config as { home?: string }).home !== 'private')).toBe(true)
    // It shows as added, greyed, naming the entry, with the file in the tooltip.
    expect(choice('Use my existing Codex setup')!.disabled).toBe(true)
    expect(description()).toContain('Your Codex setup is added as Codex')
    expect(row().querySelector(`[title="${OWN}"]`)).not.toBeNull()
    expect(description()).toContain('Reads its own config.toml')
    // Only a separate Codex is added.
    await click(button('Add'))
    expect(handlers.add).toHaveBeenCalledExactlyOnceWith('codex', { displayName: 'Codex 2', setup: 'managed' })
  })

  it("asks the other computer the page shows, and names it", async () => {
    const remote = vi.fn(async (_node: string, _method: string, params: { config: { setup?: string } }) => preview(params.config))
    ;(window as unknown as { mousse: unknown }).mousse = { providers: { instances: { install }, remote } }
    const handlers = { add: vi.fn(async () => 'codex:added'), connectApi: vi.fn(), connectLocal: vi.fn(), signIn: vi.fn() } satisfies AddProviderHandlers
    act(() => root.render(createElement(ProvidersComputerContext.Provider, { value: { node: 'node-laptop', name: 'Laptop' } },
      createElement(AddProviderDialog, { open: true, snapshots: [snapshot()], addOptions: [], handlers, onClose: vi.fn(), onFinished: vi.fn() }))))
    await setupStep()
    await act(async () => {})
    expect(remote).toHaveBeenCalledWith('node-laptop', 'providers.instances.addPreview', { driver: 'codex', config: { displayName: 'Codex', setup: 'managed' } })
    expect(description()).toContain('Reads its own config.toml on Laptop')
    expect(path()).toBe(SEPARATE)
  })

  it('says to update Mousse on a computer too old to say, and still adds', async () => {
    // The router's `computer_outdated`, as the window gets it (`ipcResult`).
    const remote = vi.fn(async () => { throw { name: 'AppError', code: 'computer_outdated', message: 'Update Mousse on Laptop to do this.', details: { node: 'node-laptop', name: 'Laptop' } } })
    ;(window as unknown as { mousse: unknown }).mousse = { providers: { instances: { install }, remote } }
    const handlers = { add: vi.fn(async () => 'codex:added'), connectApi: vi.fn(), connectLocal: vi.fn(), signIn: vi.fn() } satisfies AddProviderHandlers
    act(() => root.render(createElement(ProvidersComputerContext.Provider, { value: { node: 'node-laptop', name: 'Laptop' } },
      createElement(AddProviderDialog, { open: true, snapshots: [snapshot()], addOptions: [], handlers, onClose: vi.fn(), onFinished: vi.fn() }))))
    await setupStep()
    await act(async () => {})
    expect(description()).toContain('Update Mousse on Laptop')
    expect(button('Add')!.disabled).toBe(false)
  })
})

describe('adding another account of an agent', () => {
  it('adds "Antigravity 2" with a home of its own and opens its sign-in, from the Provider step', async () => {
    const { handlers, onFinished } = open([snapshot(), antigravity])
    await click(choice('Antigravity 2'))
    await click(button('Continue with Google'))
    expect(handlers.add).toHaveBeenCalledExactlyOnceWith('antigravity', { displayName: 'Antigravity 2', home: 'private' })
    expect(onFinished).toHaveBeenCalledWith('antigravity:added')
    expect(handlers.signIn).toHaveBeenCalledExactlyOnceWith('antigravity:added', 'Antigravity 2', undefined)
    expect(install).not.toHaveBeenCalled()
  })

  it('adds it on a double-click too, with the executable the first entry was set to', async () => {
    const manual = snapshot({ binary: { path: 'D:/tools/claude.exe', version: '2.1.0', source: 'override' }, config: { home: 'default', args: [], env: {}, binaryPath: 'D:/tools/claude.exe' } })
    const { handlers } = open([manual])
    await act(async () => { choice('Claude Code 2')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })) })
    expect(handlers.add).toHaveBeenCalledExactlyOnceWith('claude', { displayName: 'Claude Code 2', home: 'private', binaryPath: 'D:/tools/claude.exe' })
    expect(handlers.signIn).toHaveBeenCalledExactlyOnceWith('claude:added', 'Claude Code 2', undefined)
  })

  it('adds a further Codex as managed: its download starts and its sign-in opens', async () => {
    const codex = snapshot({ instanceId: 'codex', driver: 'codex', displayName: 'Codex' })
    const { handlers } = open([snapshot(), codex])
    await click(choice('Codex 2'))
    await click(button('Continue with ChatGPT'))
    expect(handlers.add).toHaveBeenCalledExactlyOnceWith('codex', { displayName: 'Codex 2', setup: 'managed' })
    expect(install).toHaveBeenCalledWith('codex:added')
    expect(handlers.signIn).toHaveBeenCalledExactlyOnceWith('codex:added', 'Codex 2')
  })

  it.each([
    ['completed', { phase: 'completed' }, true],
    ['failed', { phase: 'failed', error: { code: 'protocol', message: 'Download failed' } }, false],
    ['cancelled', { phase: 'cancelled' }, false]
  ] as const)('when the agent is not on this computer yet, installs first and opens the sign-in only once the install %s', async (_name, end, signsIn) => {
    const missing = { ...antigravity, install: { state: 'not_installed' as const, canInstall: true }, binary: undefined }
    const started = { operationId: `install-${_name}`, instanceId: 'antigravity:added', kind: 'install' as const }
    install.mockResolvedValueOnce(started)
    const { handlers } = open([snapshot(), missing])
    await click(choice('Antigravity 2'))
    await click(button('Continue with Google'))
    expect(install).toHaveBeenCalledWith('antigravity:added')
    expect(handlers.signIn).not.toHaveBeenCalled()
    await act(async () => { applyOperationEvent({ ...started, ...end } as ProviderOperationEvent) })
    if (signsIn) expect(handlers.signIn).toHaveBeenCalledExactlyOnceWith('antigravity:added', 'Antigravity 2', undefined)
    else expect(handlers.signIn).not.toHaveBeenCalled()
  })
})

describe('adding an agent from the ACP registry', () => {
  const listed = (patch: Partial<RegistryAgentView> = {}): RegistryAgentView => ({
    id: 'gemini', name: 'Gemini CLI', version: '1.2.0', description: '', authors: [], license: 'Apache-2.0',
    distribution: 'binary', checksum: 'registry', artifactUrl: 'https://example.com/gemini.tar.gz', args: [], env: {}, ...patch
  })
  const toList = async () => {
    await click(choice('More ACP agents…'))
    await click(button('Next'))
    await act(async () => { await new Promise((done) => setTimeout(done, 300)) })
  }

  it('adds and installs an agent from its own row, in one click', async () => {
    registry = [listed()]
    const { handlers, onFinished } = open([snapshot()])
    await toList()
    await click(document.querySelector<HTMLButtonElement>('[aria-label="Add Gemini CLI"]') ?? undefined)
    expect(handlers.add).toHaveBeenCalledExactlyOnceWith('acp', { displayName: 'Gemini CLI', source: { kind: 'registry', agentId: 'gemini', version: '1.2.0', distribution: 'binary' } })
    expect(install).toHaveBeenCalledWith('acp:added')
    expect(onFinished).toHaveBeenCalledWith('acp:added')
  })

  it('asks for its own yes in the row before adding a download without a checksum', async () => {
    registry = [listed({ checksum: 'none' })]
    const { handlers } = open([snapshot()])
    await toList()
    await click(document.querySelector<HTMLButtonElement>('[aria-label="Add Gemini CLI"]') ?? undefined)
    expect(handlers.add).not.toHaveBeenCalled()
    expect(document.body.textContent).toContain(UNVERIFIED_NOTE)
    expect(button('Add and install')?.disabled).toBe(true)
    await click(document.querySelector<HTMLInputElement>('.prov-check input') ?? undefined)
    await click(button('Add and install'))
    expect(handlers.add).toHaveBeenCalledOnce()
    expect(install).toHaveBeenCalledWith('acp:added')
  })
})
