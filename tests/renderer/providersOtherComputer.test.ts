// @vitest-environment jsdom
/**
 * Settings → Providers manages another of the user's computers: the toolbar names the computers that work on threads
 * with this one, and with one chosen every call of the page goes to it, sign-ins included. Mounted over a fake service.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ProvidersSettings } from '../../src/renderer/components/providers/ProvidersSettings'
import { ArgsRow, EnvRow, ExecutableRow } from '../../src/renderer/components/providers/CliSections'
import { NO_COMPUTERS, useComputersStore } from '../../src/renderer/lib/computers'
import { useAppStore } from '../../src/renderer/stores/appStore'
import type { InstanceSnapshot } from '../../src/shared/harness/status'
import type { ProviderEventEntry, ProviderOperationEvent } from '../../src/shared/harness/types'
import { openAddProvider, openProvider, openProvidersOf, openSettingsSection } from '../../src/renderer/lib/settingsNavigation'
import { watchPendingSignIn } from '../../src/renderer/lib/providerSnapshots'
import { getDefaultSettings } from '../../src/shared/settings'
import { snapshot } from '../providerSnapshotFixture'

const MAC = 'nod_0123456789abcdefghjkmnpqrs'
const device = (node: string, name: string, patch: Record<string, unknown> = {}) => ({
  node, name, caps: ['read', 'chat', 'write', 'settings'], keyEpoch: 1, expiresAt: 0, kind: 'computer', self: false, revoked: false, state: 'open', ...patch
})

describe('Settings → Providers of another computer', () => {
  let host: HTMLDivElement
  let root: Root
  let nodes: unknown[]
  /** What the Mac answers its next `providers.events` read with. */
  let macEvents: ProviderEventEntry[]
  let macCursor: number
  const macEmits = (event: ProviderOperationEvent) => macEvents.push({ seq: ++macCursor, kind: 'operation', event })
  let local: Record<string, ReturnType<typeof vi.fn>>
  let remote: ReturnType<typeof vi.fn>
  let openLoginUrl: ReturnType<typeof vi.fn>
  let macEntries: InstanceSnapshot[]

  const settle = async () => {
    for (let round = 0; round < 8; round += 1) await act(async () => { await new Promise((done) => setTimeout(done, 0)) })
  }
  const text = () => document.body.textContent ?? ''
  const click = async (element: Element | undefined | null) => {
    if (!element) throw new Error('nothing to click')
    await act(async () => { element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })) })
    await settle()
  }
  const button = (label: string) => [...document.body.querySelectorAll<HTMLButtonElement>('button')].find((item) => item.textContent?.trim() === label)
  const computerMenu = () => document.body.querySelector('[role="combobox"][aria-label="Computer"]')
  const chooseComputer = async (name: string) => {
    await click(computerMenu())
    await click([...document.body.querySelectorAll('[role="option"]')].find((option) => option.textContent?.trim() === name))
  }
  const remoteCalls = (method: string) => remote.mock.calls.filter((call) => call[1] === method)

  const mount = async () => {
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
    act(() => root.render(createElement(ProvidersSettings, {
      settings: getDefaultSettings(),
      refreshProviderData: async () => ({ opts: { themes: [], accentColors: [], llmProviders: [], agentTypes: [] } as never }),
      updateSettings: async () => {},
      ensureValidProviderSelection: async (next) => next
    })))
    await settle()
  }

  beforeEach(() => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    useComputersStore.setState(NO_COMPUTERS)
    // Settings shows only once the window's profile is bound; before that nothing reads the computers.
    useAppStore.setState({ profileReady: true })
    nodes = [device('nod_self00000000000000000000000', 'This PC', { self: true }), device(MAC, 'Mac mini')]
    macEvents = []
    macCursor = 0
    macEntries = [snapshot({ instanceId: 'claude:work', builtIn: false, displayName: 'Work Claude', auth: { state: 'signed_out', account: undefined }, nextStep: { action: 'sign_in', label: 'Sign in' } })]
    local = {
      setEnabled: vi.fn(async () => snapshot()),
      signIn: vi.fn(),
      respondSignIn: vi.fn(),
      recheck: vi.fn(async () => snapshot())
    }
    openLoginUrl = vi.fn(async () => ({ ok: true }))
    remote = vi.fn(async (_node: string, method: string, params: Record<string, unknown>) => {
      switch (method) {
        case 'providers.snapshots': return macEntries
        case 'providers.catalog.addOptions': return []
        case 'providers.instances.setEnabled': return snapshot({ ...macEntries[0], enabled: { device: params.enabled as boolean, effective: params.enabled as boolean, setBy: 'device' } })
        case 'providers.instances.signIn': return { operationId: 'op-mac-1', instanceId: params.instanceId, kind: 'sign_in' }
        case 'providers.instances.respondSignIn': return true
        case 'providers.instances.recheck': return macEntries[0]
        case 'providers.instances.update': return { operationId: 'op-mac-2', instanceId: params.instanceId, kind: params.version ? 'rollback' : 'update' }
        case 'providers.events': {
          // A first read gets the operations still kept there (of any window of this computer), as the Mac answers.
          const events = params.after === undefined ? macEvents.filter((entry) => entry.kind === 'operation') : macEvents.filter((entry) => entry.seq > (params.after as number))
          macEvents = []
          return { cursor: macCursor, events }
        }
        default: throw new Error(`unexpected ${method}`)
      }
    })
    ;(window as unknown as { mousse: unknown }).mousse = {
      platform: 'linux',
      dialog: { pickExecutable: async () => null },
      platformRequest: {
        request: async (method: string) => {
          if (method === 'net.status') return { enabled: true, self: { node: 'nod_self00000000000000000000000' }, keystore: 'unlocked', features: { netBridge: true, netBridgeThreads: true } }
          if (method === 'bridge.nodes') return { nodes }
          throw new Error('not here')
        }
      },
      providers: {
        snapshots: async () => [snapshot()],
        onSnapshots: () => () => {},
        onOperation: () => () => {},
        openLoginUrl,
        remote,
        catalog: { addOptions: async () => [] },
        registry: { search: async () => [] },
        instances: local
      }
    }
  })

  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    vi.restoreAllMocks()
  })

  it('offers no computer choice while this is the only computer', async () => {
    nodes = [device('nod_self00000000000000000000000', 'This PC', { self: true }), device('nod_phone0000000000000000000000', 'Phone', { kind: 'phone' })]
    await mount()
    expect(text()).toContain('Claude Code')
    expect(computerMenu()).toBeNull()
  })

  it("lists the other computer's providers once it is chosen, and turns them on or off there", async () => {
    await mount()
    expect(computerMenu()?.textContent).toContain('This device')
    await chooseComputer('Mac mini')
    expect(text()).toContain('Work Claude')
    expect(text()).not.toContain('Claude Code')
    await click(document.body.querySelector('[aria-label="Enable Work Claude"]'))
    expect(remoteCalls('providers.instances.setEnabled')).toEqual([[MAC, 'providers.instances.setEnabled', { instanceId: 'claude:work', enabled: false }]])
    expect(local.setEnabled).not.toHaveBeenCalled()
  })

  it("opens a sign-in there in this computer's browser, and sends the address it ended on back there", async () => {
    await mount()
    await chooseComputer('Mac mini')
    await click(button('Sign in'))
    expect(remoteCalls('providers.instances.signIn')).toEqual([[MAC, 'providers.instances.signIn', { instanceId: 'claude:work' }]])
    expect(local.signIn).not.toHaveBeenCalled()
    // The Mac's sign-in asks for the browser; its page returns to a server on the Mac. The page asks the Mac for it.
    macEmits({ operationId: 'op-mac-1', instanceId: 'claude:work', kind: 'sign_in', phase: 'prompt', prompt: { promptId: 'p1', type: 'auth_url', url: 'https://auth.example/start', usesCallbackServer: true, acceptsRedirectPaste: true } })
    await vi.waitFor(() => expect(openLoginUrl).toHaveBeenCalledWith('https://auth.example/start'), { timeout: 4_000 })
    await settle()
    // The browser here cannot reach the Mac's server, so the paste field is open at once.
    const field = document.body.querySelector<HTMLInputElement>('#provider-signin-redirect')
    expect(field).not.toBeNull()
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(field, 'http://localhost:1455/auth/callback?code=c')
      field!.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await click(button('Continue'))
    expect(remoteCalls('providers.instances.respondSignIn')).toEqual([
      [MAC, 'providers.instances.respondSignIn', { operationId: 'op-mac-1', response: { promptId: 'p1', kind: 'redirect_url', value: 'http://localhost:1455/auth/callback?code=c' } }]
    ])
    expect(local.respondSignIn).not.toHaveBeenCalled()
  })

  it.each([
    { name: 'an older Mousse', current: false },
    { name: 'a current Mousse', current: true }
  ])('says in one line when the sign-in runs on $name there, whose sign-in may open a browser there', async ({ current }) => {
    const answer = remote.getMockImplementation()!
    remote.mockImplementation(async (node: string, method: string, params: Record<string, unknown>) =>
      method === 'providers.instances.signIn' && current ? { ...(await answer(node, method, params)), remoteSignIn: true } : answer(node, method, params))
    await mount()
    await chooseComputer('Mac mini')
    await click(button('Sign in'))
    expect(text().includes('Mac mini runs an older Mousse')).toBe(!current)
  })

  it('never opens here a link that returns to that computer with nothing to paste back; it says to finish there and keeps Copy link', async () => {
    const answer = remote.getMockImplementation()!
    remote.mockImplementation(async (node: string, method: string, params: Record<string, unknown>) =>
      method === 'providers.instances.signIn' ? { operationId: 'op-mac-back', instanceId: params.instanceId, kind: 'sign_in' } : answer(node, method, params))
    await mount()
    await chooseComputer('Mac mini')
    await click(button('Sign in'))
    // An older Mac's Codex sign-in: its page returns to Codex's server on the Mac.
    macEmits({ operationId: 'op-mac-back', instanceId: 'claude:work', kind: 'sign_in', phase: 'prompt', prompt: { promptId: 'p1', type: 'auth_url', url: 'https://auth.example/start?redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback', usesCallbackServer: true } })
    await vi.waitFor(() => expect(text()).toContain("returns to Mac mini, so it can’t finish here"), { timeout: 4_000 })
    expect(openLoginUrl).not.toHaveBeenCalled()
    expect(button('Open sign-in page again')).toBeUndefined()
    expect(button('Copy link')).toBeTruthy()
    expect(document.body.querySelector('#provider-signin-redirect')).toBeNull()
  })

  it('tells that computer which steps of its own sign-in it applied, so they go there; a sign-in of another window is never applied or opened', async () => {
    const answer = remote.getMockImplementation()!
    remote.mockImplementation(async (node: string, method: string, params: Record<string, unknown>) =>
      method === 'providers.instances.signIn' ? { operationId: 'op-mac-ack', instanceId: params.instanceId, kind: 'sign_in' } : answer(node, method, params))
    // Another window of this computer signed in there: this page's first read sees it.
    macEmits({ operationId: 'op-other-window', instanceId: 'claude:work', kind: 'sign_in', phase: 'prompt', prompt: { promptId: 'q1', type: 'auth_url', url: 'https://auth.example/other', usesCallbackServer: false } })
    await mount()
    await chooseComputer('Mac mini')
    await settle()
    expect(openLoginUrl).not.toHaveBeenCalled()
    expect(text()).not.toContain('Sign in to')
    await click(button('Sign in'))
    macEmits({ operationId: 'op-mac-ack', instanceId: 'claude:work', kind: 'sign_in', phase: 'prompt', prompt: { promptId: 'p1', type: 'device_code', userCode: 'CODE-1', verificationUri: 'https://auth.example/device' } })
    const seq = macCursor
    await vi.waitFor(() => expect(text()).toContain('CODE-1'), { timeout: 4_000 })
    await vi.waitFor(() => expect(remoteCalls('providers.events').some((call) => (call[2] as { ack?: Record<string, number> }).ack?.['op-mac-ack'] === seq)).toBe(true), { timeout: 4_000 })
    expect(remoteCalls('providers.events').some((call) => (call[2] as { ack?: Record<string, number> }).ack?.['op-other-window'] !== undefined)).toBe(false)
    expect(openLoginUrl.mock.calls).toEqual([['https://auth.example/device']])
  })

  it.each([
    ['op-mac-device', 'http://127.0.0.1:8085/device'],
    // The URL parser writes it as [::ffff:7f00:1].
    ['op-mac-device-mapped', 'http://[::ffff:127.0.0.1]:8085/device']
  ])('never opens here a device page that returns to that computer (%s: %s)', async (operationId, verificationUri) => {
    const answer = remote.getMockImplementation()!
    remote.mockImplementation(async (node: string, method: string, params: Record<string, unknown>) =>
      method === 'providers.instances.signIn' ? { operationId, instanceId: params.instanceId, kind: 'sign_in' } : answer(node, method, params))
    await mount()
    await chooseComputer('Mac mini')
    await click(button('Sign in'))
    macEmits({ operationId, instanceId: 'claude:work', kind: 'sign_in', phase: 'prompt', prompt: { promptId: 'p1', type: 'device_code', userCode: 'CODE-2', verificationUri } })
    await vi.waitFor(() => expect(text()).toContain('CODE-2'), { timeout: 4_000 })
    expect(text()).toContain('is on Mac mini')
    expect(openLoginUrl).not.toHaveBeenCalled()
    expect(button('Open page again')).toBeUndefined()
  })

  it('rolls back on that computer, and shows why it failed there with Retry', async () => {
    macEntries = [snapshot({ ...macEntries[0], binary: { path: '/m/claude', version: '2.1.4', source: 'managed', owner: 'managed' }, rollback: { version: '2.1.0', kept: true } })]
    await mount()
    await chooseComputer('Mac mini')
    await click(button('Roll back'))
    expect(remoteCalls('providers.instances.update')).toEqual([[MAC, 'providers.instances.update', { instanceId: 'claude:work', version: '2.1.0' }]])
    macEmits({ operationId: 'op-mac-2', instanceId: 'claude:work', kind: 'rollback', phase: 'failed', error: { code: 'protocol', message: 'The earlier files changed since install.' } })
    await vi.waitFor(() => expect(text()).toContain("Couldn't roll back: The earlier files changed since install."), { timeout: 4_000 })
    // Said once, on the row: not again above the page.
    expect(text().split('The earlier files changed since install.').length - 1).toBe(1)
    expect(button('Retry')).toBeDefined()
  })

  it('opens on this computer again for every link into the page, whichever computer it showed', async () => {
    await mount()
    await chooseComputer('Mac mini')
    expect(text()).toContain('Work Claude')
    // A bot's Sign in (or Usage's Reconnect) names an entry of this computer.
    await act(async () => openProvider('claude'))
    await settle()
    expect(computerMenu()?.textContent).toContain('This device')
    expect(text()).toContain('Claude Code')
    expect(text()).not.toContain('Work Claude')
    // First-run setup's Add key opens Add provider for this computer.
    await chooseComputer('Mac mini')
    const before = remote.mock.calls.length
    await act(async () => openAddProvider())
    await settle()
    expect(computerMenu()?.textContent).toContain('This device')
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull()
    expect(remote.mock.calls.slice(before).some((call) => call[1] === 'providers.catalog.addOptions')).toBe(false)
  })

  it("opens on the computer a chat runs on from its model picker's Add provider, before or while the page is shown", async () => {
    // Asked before the page is shown (Settings was closed).
    openProvidersOf(MAC)
    await mount()
    expect(computerMenu()?.textContent).toContain('Mac mini')
    expect(text()).toContain('Work Claude')
    expect(text()).not.toContain('Claude Code')
    // Any other link goes back to this computer, and the request was used up.
    await act(async () => openSettingsSection('providers'))
    await settle()
    expect(computerMenu()?.textContent).toContain('This device')
    // Asked while the page is shown.
    await act(async () => openProvidersOf(MAC))
    await settle()
    expect(computerMenu()?.textContent).toContain('Mac mini')
    expect(text()).toContain('Work Claude')
  })

  // A chat or bot of a computer this one doesn't manage asked for its page: this computer's page never stands in for it,
  // as a change there would land here instead.
  it('a computer asked for that is not listed shows that it is not available, never this computer\'s page, until this device is picked', async () => {
    nodes = [device('nod_self00000000000000000000000', 'This PC', { self: true }), device(MAC, 'Mac mini', { caps: ['read', 'chat'] })]
    openProvidersOf(MAC)
    await mount()
    expect(text()).toContain("Mac mini isn't available from here.")
    expect(text()).not.toContain('Claude Code')
    expect(remote).not.toHaveBeenCalled()
    await click(button("This device's providers"))
    expect(text()).toContain('Claude Code')
    expect(text()).not.toContain("isn't available from here")
  })

  it('cancels a sign-in still running on the other computer when another computer is chosen', async () => {
    await mount()
    await chooseComputer('Mac mini')
    await click(button('Sign in'))
    macEmits({ operationId: 'op-mac-1', instanceId: 'claude:work', kind: 'sign_in', phase: 'prompt', prompt: { promptId: 'p1', type: 'device_code', userCode: 'ABCD', verificationUri: 'https://auth.example/device' } })
    await vi.waitFor(() => expect(openLoginUrl).toHaveBeenCalled(), { timeout: 4_000 })
    await settle()
    await chooseComputer('This device')
    expect(remoteCalls('providers.instances.respondSignIn')).toEqual([[MAC, 'providers.instances.respondSignIn', { operationId: 'op-mac-1', response: { kind: 'cancel' } }]])
    // The page of this computer asks the Mac nothing more.
    const asked = remote.mock.calls.length
    await new Promise((done) => setTimeout(done, 1_500))
    expect(remote.mock.calls.length).toBe(asked)
  })

  it("checks a pending sign-in of this computer without reading another computer's list", async () => {
    await mount()
    await chooseComputer('Mac mini')
    await chooseComputer('This device')
    const snapshots = vi.fn(async () => [snapshot()])
    ;(window as unknown as { mousse: { providers: { snapshots: unknown } } }).mousse.providers.snapshots = snapshots
    remote.mockClear()
    const stop = watchPendingSignIn('claude')
    await vi.waitFor(() => expect(snapshots).toHaveBeenCalled(), { timeout: 4_000 })
    stop()
    expect(remote).not.toHaveBeenCalled()
  })

  it("shows the other computer's refusal in one line", async () => {
    remote.mockImplementation(async (_node: string, method: string) => {
      if (method === 'providers.snapshots') throw new Error('Mac mini does not let this computer work on it.')
      return []
    })
    await mount()
    if (!computerMenu()?.textContent?.includes('Mac mini')) await chooseComputer('Mac mini')
    const line = [...document.body.querySelectorAll('.prov-error')].map((element) => element.textContent).join('\n')
    expect(line).toContain('Mac mini does not let this computer work on it.')
    expect(line).not.toMatch(/\n/)
  })
})

describe('launch settings another computer hides from this one', () => {
  it('shows the variable names with their values hidden, and saves nothing from here', async () => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    const entry = snapshot({
      instanceId: 'claude:work',
      binary: { path: '/opt/claude', version: '2.1.0', source: 'override', owner: 'npm' },
      config: { home: 'default', binaryPath: '/opt/claude', args: [], env: { OPENAI_API_KEY: '', LOG_LEVEL: '' }, launchHidden: true }
    } as never)
    const saved = vi.fn(async () => {})
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    act(() =>
      root.render(
        createElement('div', null,
          createElement(EnvRow, { snapshot: entry, onSave: saved }),
          createElement(ArgsRow, { snapshot: entry, onSave: saved }),
          createElement(ExecutableRow, { snapshot: entry, label: 'Claude Code', onSave: saved })
        )
      )
    )
    const names = [...host.querySelectorAll<HTMLInputElement>('input[aria-label="Variable name"]')].map((input) => input.value)
    expect(names).toEqual(['OPENAI_API_KEY', 'LOG_LEVEL'])
    const values = [...host.querySelectorAll<HTMLInputElement>('input[aria-label^="Value of"]')]
    expect(values.map((input) => [input.value, input.placeholder, input.disabled])).toEqual([['', 'Hidden', true], ['', 'Hidden', true]])
    const args = host.querySelector<HTMLInputElement>('input[aria-label="Launch arguments"]')!
    expect([args.placeholder, args.disabled]).toEqual(['Hidden', true])
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Executable path"]')!.disabled).toBe(true)
    expect(host.querySelector<HTMLButtonElement>('button[aria-label="Add variable"]')!.disabled).toBe(true)
    // Leaving a field never writes the hidden (empty) values back.
    await act(async () => {
      for (const input of host.querySelectorAll('input')) input.dispatchEvent(new FocusEvent('blur', { bubbles: false }))
      for (const input of host.querySelectorAll('input')) input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
    })
    expect(saved).not.toHaveBeenCalled()
    act(() => root.unmount())
    host.remove()
  })
})
