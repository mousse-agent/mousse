// @vitest-environment jsdom
/**
 * First-run setup on a fresh profile. Exercise each route through the real host with a device
 * bridge, including changing routes, going back, skipping and opening a first thread.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { OnboardingHost, useOnboarding } from '../../src/renderer/components/onboarding/Onboarding'
import { forgetOwnerNameClaims } from '../../src/renderer/lib/ownerAddress'
import { applyOperationEvent, applySnapshot, stopPendingSignIns, useProviderSnapshotsStore } from '../../src/renderer/lib/providerSnapshots'
import { takePendingAddProvider } from '../../src/renderer/lib/settingsNavigation'
import { useAppStore } from '../../src/renderer/stores/appStore'
import type { InstanceSnapshot } from '../../src/shared/harness/status'
import type { Project } from '../../src/shared/types'
import { snapshot } from '../providerSnapshotFixture'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** Every toast's line, as it is shown, and the Retry of each that has one. */
const { toasts, retries } = vi.hoisted(() => ({ toasts: [] as string[], retries: [] as Array<() => void> }))
vi.mock('../../src/renderer/components/ui/Toast', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/renderer/components/ui/Toast')>()
  return {
    ...real,
    showToast: (input: { message?: string; action?: { run: () => void } }) => {
      toasts.push(input.message ?? '')
      if (input.action) retries.push(input.action.run)
      return real.showToast(input)
    }
  }
})

const PROFILE = 'profile-1'
const site: Project = { id: 'p-site', name: 'website', path: '/home/me/website', createdAt: '2026-11-23T10:00:00.000Z', order: 0 }
const draft = { id: 't-draft', name: 'New Chat' }
const started = { id: 't-old', name: 'Fix the build', projectId: null, startedAt: '2026-11-20T10:00:00.000Z' }

/** Signed in, networking on, keys protected, and this computer owns the devices list: it can make a phone code. */
const owningNet = { enabled: true, self: { isAuthority: true }, keystore: 'unlocked', protected: true }
const signedIn = { connected: true, email: 'me@example.com' }

let host: HTMLDivElement
let root: Root
let entries: InstanceSnapshot[]
let net: unknown
let plus: unknown
/** The networking engine's status (`netEngine.status`); undefined: networking off, so no Plus. */
let engine: unknown
const plusEngine = (plusState: Record<string, unknown>) => ({
  enabled: true,
  on: true,
  helper: { state: 'running' },
  devices: [],
  approvals: [],
  plus: { configured: true, ...plusState }
})
let requests: string[]
/** The profile's bots, and the entry its default model is on. */
let profileBots: unknown[]
let defaultEntry: string
const created = vi.fn()

const settle = async () => {
  for (let round = 0; round < 6; round += 1) await act(async () => { await new Promise((done) => setTimeout(done, 0)) })
}
const page = () => document.body.querySelector('section[aria-label="Set up Mousse"]')
const button = (name: string) =>
  [...document.body.querySelectorAll('button')].find((item) => item.textContent?.trim() === name) ?? null
const click = async (name: string) => {
  const target = button(name)
  if (!target) throw new Error(`No ${name} button`)
  await act(async () => { target.click() })
  await settle()
}
const headings = () => [...document.body.querySelectorAll('.onb-title')].map((item) => item.textContent)
const title = () => headings()[0]
const level = (value: string) => document.querySelector<HTMLInputElement>(`input[type="radio"][value="${value}"]`)!
const start = async (experience = 'intermediate') => {
  await act(async () => level(experience).click())
  await click('Get started')
}
/** Get started, then Next, until the page with this title shows. */
const toPage = async (name: string) => {
  if (button('Get started')) await start()
  for (let hop = 0; hop < 5 && title() !== name; hop += 1) await click('Next')
  expect(title()).toBe(name)
}
const signIn = async () => {
  await act(async () => { applySnapshot(snapshot({ auth: { state: 'signed_in', account: { id: 'a', label: 'me@example.com' } } })) })
  await settle()
}
const rowOf = (title: string) =>
  [...document.body.querySelectorAll('.settings-item')].find((row) => row.textContent?.includes(title)) ?? null

function bridge(options: { openFolder?: Project | null } = {}) {
  ;(window as unknown as { mousse: unknown }).mousse = {
    platform: 'linux',
    window: { isMaximized: async () => false, onMaximizedChange: () => () => {} },
    app: { getInfo: async () => ({ deviceName: 'agibook' }) },
    providers: {
      snapshots: async () => entries,
      onSnapshots: () => () => {},
      onOperation: () => () => {},
      catalog: { addOptions: async () => [] },
      // Agents with no entry are still being checked, unless a test answers.
      instances: { computerSignIns: () => new Promise(() => {}) }
    },
    settings: { get: async () => ({ provider: { instanceId: defaultEntry } }) },
    projects: { open: async () => options.openFolder ?? null },
    threads: {
      create: async (...args: unknown[]) => {
        created(...args)
        return { id: 't-new', name: 'New Chat', projectId: args[1] }
      },
      select: vi.fn(async () => {})
    },
    platformRequest: {
      request: async (method: string) => {
        requests.push(method)
        if (method === 'bots.personal.list') return { bots: profileBots }
        // A build without Plus answers with networking off.
        if (method === 'netEngine.status') return engine ?? { enabled: false, on: false, helper: { state: 'stopped' }, devices: [], approvals: [] }
        if (method === 'netEngine.plus.signIn') return { userCode: 'C', verifyUrl: 'https://plus.test/link', expiresAt: 0, browserUrl: 'https://dash.mousse.work/link/r/h#v=x' }
        if (method === 'net.status') return net
        if (method === 'net.plus.status') return plus
        if (method === 'net.plus.discover') return {}
        if (method === 'net.plus.login.begin') return { id: 'login-1', userCode: 'QKMT-4821', verificationUri: 'https://id.example/activate', expiresAt: Date.now() + 600_000 }
        // The browser approval never comes back in these tests: the sign-in stays pending.
        if (method === 'net.plus.login.finish') return new Promise(() => {})
        if (method === 'net.plus.login.cancel') return {}
        if (method === 'net.plus.enrollment.offer') return { offerId: 'o1', url: 'mousse://net/join?o=o1', inviteId: 'i1', expiresAt: Date.now() + 300_000 }
        throw new Error(`unexpected ${method}`)
      }
    }
  }
}

async function mount(state: { projects?: Project[]; threads?: unknown[] } = {}) {
  act(() => useAppStore.setState({ profileId: PROFILE, workspaceReady: true, projects: state.projects ?? [], threads: (state.threads ?? [draft]) as never }))
  act(() => root.render(createElement(OnboardingHost)))
  await settle()
}

beforeEach(() => {
  localStorage.clear()
  profileBots = []
  defaultEntry = 'claude'
  created.mockClear()
  requests = []
  entries = [snapshot({ auth: { state: 'signed_out', account: undefined } })]
  net = owningNet
  plus = { connected: false }
  // Plus is set up and signed out: setup has its phone page.
  engine = plusEngine({ state: 'unlinked' })
  useOnboarding.setState({ open: false, projectId: null })
  useProviderSnapshotsStore.setState({ profileId: null, scopes: {}, operations: {}, prompts: {} })
  window.open = (() => null) as typeof window.open
  bridge({ openFolder: site })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  stopPendingSignIns()
  act(() => root.unmount())
  host.remove()
})

describe('What should Mousse call you?', () => {
  let record: Record<string, unknown>
  let saved: Array<[string, unknown]>
  /** The next name save fails to be written. */
  let failNext: boolean
  /** The profile's record as the service keeps it, and what the page sends it (a new window: no claims yet). */
  function owner(initial: Record<string, unknown>, claimedElsewhere = false) {
    record = initial
    saved = []
    toasts.length = 0
    retries.length = 0
    failNext = false
    forgetOwnerNameClaims()
    const mousse = window.mousse as unknown as { settings?: unknown; platformRequest: { request: (method: string, params?: unknown) => Promise<unknown> } }
    const base = mousse.platformRequest.request
    mousse.settings = { get: async () => ({ profile: { ownerAddress: record } }), onChanged: () => () => {} }
    mousse.platformRequest.request = async (method, params) => {
      if (!method.startsWith('ownerAddress.')) return base(method, params)
      saved.push([method, params])
      if (method === 'ownerAddress.set') {
        const { name, setup, replaces } = params as { name: string; setup?: boolean; replaces?: string }
        if (failNext) { failNext = false; throw { code: 'owner_name_not_saved', message: 'EIO: i/o error, rename' } }
        // A setup save keeps a name saved since, unless it is the one this field saved.
        if (setup && record.name !== null && record.name !== replaces) return { saved: false, settings: { profile: { ownerAddress: record } } }
        record = { ...record, name }
        return { saved: true, settings: { profile: { ownerAddress: record } } }
      }
      const claimed = !claimedElsewhere && !record.setupShown
      record = { ...record, setupShown: true }
      return { claimed, settings: { profile: { ownerAddress: record } } }
    }
  }
  const field = () => document.body.querySelector<HTMLInputElement>('input[aria-label="What should Mousse call you?"]')
  async function type(value: string) {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    await act(async () => { setter.call(field()!, value); field()!.dispatchEvent(new Event('input', { bubbles: true })) })
  }

  it('Welcome asks once, optional; Get started saves a typed name and Back still shows it', async () => {
    owner({ name: null, invitation: null })
    await mount()
    expect(rowOf('What should Mousse call you?')?.textContent).toContain('Optional. Change it later in Settings.')
    expect(field()?.placeholder).toBe('Your name')
    expect(saved).toEqual([['ownerAddress.shown', { surface: 'setup' }]])
    await type('  Sam ')
    await start()
    expect(title()).toBe('Connect an AI')
    expect(saved.at(-1)).toEqual(['ownerAddress.set', { name: 'Sam', setup: true }])
    await click('Back')
    expect(field()?.value).toBe('  Sam ')
    // Going on again with the same name sends nothing more.
    await start()
    expect(saved.filter(([method]) => method === 'ownerAddress.set')).toHaveLength(1)
  })

  it('an empty field is a skip, and Skip setup keeps a name typed on Welcome', async () => {
    owner({ name: null, invitation: null })
    await mount()
    await start()
    expect(saved).toEqual([['ownerAddress.shown', { surface: 'setup' }]])
    await click('Back')
    await type('Ana')
    await click('Skip setup')
    expect(page()).toBeNull()
    expect(saved.at(-1)).toEqual(['ownerAddress.set', { name: 'Ana', setup: true }])
  })

  it('a name corrected on Welcome replaces the one it saved', async () => {
    owner({ name: null, invitation: null })
    await mount()
    await type('Sam')
    await start()
    await click('Back')
    await type('Samuel')
    await start()
    expect(saved.at(-1)).toEqual(['ownerAddress.set', { name: 'Samuel', setup: true, replaces: 'Sam' }])
    expect(record.name).toBe('Samuel')
    expect(toasts).toEqual([])
  })

  it('Retry of a save that failed never replaces a name corrected since', async () => {
    owner({ name: null, invitation: null })
    await mount()
    await type('Sam')
    await start()
    await click('Back')
    await type('Samuel')
    failNext = true
    await start()
    expect(retries).toHaveLength(1)
    await click('Back')
    await type('Samantha')
    await start()
    expect(record.name).toBe('Samantha')
    // The older toast's Retry, clicked last: it still replaces only Sam, so Samantha stays.
    await act(async () => retries[0]!())
    await settle()
    expect(saved.at(-1)).toEqual(['ownerAddress.set', { name: 'Samuel', setup: true, replaces: 'Sam' }])
    expect(record.name).toBe('Samantha')
  })

  it('a name saved elsewhere first stays, and Welcome says its own was not saved', async () => {
    owner({ name: null, invitation: null })
    await mount()
    await type('Sam')
    // Settings in another window saves Alex before this window hears of it.
    record = { ...record, name: 'Alex' }
    await start()
    expect(record.name).toBe('Alex')
    expect(toasts).toEqual(['Not saved: bots already use another name. Change it in Settings.'])
  })

  it('shows only in the window that got it', async () => {
    owner({ name: null, invitation: null }, true)
    await mount()
    expect(saved).toEqual([['ownerAddress.shown', { surface: 'setup' }]])
    expect(field()).toBeNull()
  })

  it.each([
    ['a name is set', { name: 'Sam', invitation: null }],
    ['Welcome asked before', { name: null, setupShown: true, invitation: null }],
    ['a bot already asked in its chat', { name: null, invitation: { deliveryId: 'act-1', botId: 'ada', at: '2026-11-30T10:00:00.000Z', spentAt: '2026-11-30T10:00:05.000Z' } }]
  ])('is not there when %s', async (_label, initial) => {
    owner(initial)
    await mount()
    expect(title()).toBe('Welcome to Mousse')
    expect(field()).toBeNull()
    expect(saved).toEqual([])
  })
})

describe('when first-run setup opens', () => {
  it.each([
    { profile: 'a fresh profile with only an empty draft', projects: [], threads: [draft], done: false, opens: true },
    { profile: 'a profile that finished or skipped setup', projects: [], threads: [draft], done: true, opens: false },
    { profile: 'a profile with a project', projects: [site], threads: [draft], done: false, opens: false },
    { profile: 'a profile with a started thread', projects: [], threads: [started], done: false, opens: false }
  ])('$profile: opens $opens', async ({ projects, threads, done, opens }) => {
    if (done) localStorage.setItem(`mousse-profile-${PROFILE}-setup.done`, 'done')
    await mount({ projects, threads })
    expect(!!page()).toBe(opens)
  })
})

describe('Set up Mousse', () => {
  it('opens the browser prompt for the sign-in started from setup and closes it on completion', async () => {
    const account = { driver: 'codex', instanceId: 'codex', displayName: 'Codex' } as const
    entries = [snapshot({ ...account, auth: { state: 'signed_out', canSignIn: true } })]
    const operation = { operationId: 'op-codex', instanceId: 'codex', kind: 'sign_in' } as const
    const url = 'https://auth.example/sign-in'
    const openLoginUrl = vi.fn()
    window.mousse.providers.openLoginUrl = openLoginUrl
    window.mousse.providers.instances.signIn = vi.fn(async () => operation)
    await mount()
    await start('guided')
    await click('Next')
    await click('Sign in')
    expect(window.mousse.providers.instances.signIn).toHaveBeenCalledWith('codex')
    act(() => applyOperationEvent({
      ...operation, phase: 'prompt',
      prompt: { type: 'auth_url', promptId: 'first', url, usesCallbackServer: true }
    }))
    expect(openLoginUrl).toHaveBeenCalledWith(url)
    expect(page()?.querySelector('[role="dialog"]')?.textContent).toContain('Sign in to Codex')
    act(() => {
      applyOperationEvent({ ...operation, phase: 'completed' })
      applySnapshot(snapshot(account))
    })
    expect(page()?.querySelector('[role="dialog"]')).toBeNull()
    await click('Next')
    expect(button('Start chatting')?.disabled).toBe(false)
  })

  it('keeps the installing app visible throughout a guided install', async () => {
    entries = [snapshot({ install: { state: 'not_installed', canInstall: true } })]
    window.mousse.providers.instances.install = async () => {
      applySnapshot(snapshot({ install: { state: 'installing', operationId: 'op-install' } }))
      return { instanceId: 'claude', operationId: 'op-install', kind: 'install' }
    }
    await mount()
    await start('guided')
    await click('Next')
    await click('Install')
    expect(rowOf('Claude Code')?.textContent).toContain('Installing')
    expect(page()?.textContent).not.toContain('No AI apps')
  })

  it('can finish later on the last page without starting a chat when an AI is ready', async () => {
    await mount({ threads: [] })
    await signIn()
    await start('expert')
    await click('Finish later')
    expect(page()).toBeNull()
    expect(created).not.toHaveBeenCalled()
  })

  it('offers account sign-in before terminal commands and lets someone finish later', async () => {
    entries = [
      snapshot({ auth: { state: 'signed_out', canSignIn: false }, nextStep: { action: 'sign_in', label: 'Sign in', command: 'claude auth login' } }),
      snapshot({ driver: 'codex', instanceId: 'codex', displayName: 'Codex', install: { state: 'not_installed', canInstall: true } })
    ]
    await mount()
    await start('guided')
    await click('Next')
    expect(rowOf('Codex')?.textContent).toContain('ChatGPT')
    expect(button('Install')).not.toBeNull()
    expect(rowOf('Claude Code')).toBeNull()
    await click('More options')
    expect(rowOf('Claude Code')?.textContent).toContain('terminal')
    await click('Finish later')
    expect(page()).toBeNull()
    expect(created).not.toHaveBeenCalled()
  })

  it('installs an agent that is missing and then opens its sign-in', async () => {
    const missing = { install: { state: 'not_installed', canInstall: true }, auth: { state: 'signed_out', canSignIn: true } } as const
    entries = [snapshot(missing)]
    const instances = window.mousse.providers.instances
    const operation = { operationId: 'op-install', instanceId: 'claude', kind: 'install' } as const
    instances.install = vi.fn(async () => operation)
    instances.recheck = vi.fn(async () => snapshot({ auth: { state: 'signed_out', canSignIn: true } }))
    instances.signIn = vi.fn(async () => ({ operationId: 'op-in', instanceId: 'claude', kind: 'sign_in' as const }))
    await mount()
    await start('guided')
    await click('Next')
    expect(rowOf('Claude Code')?.textContent).toContain('Continue with Claude')
    await click('Install')
    expect(instances.signIn).not.toHaveBeenCalled()
    act(() => applyOperationEvent({ ...operation, phase: 'completed' }))
    await settle()
    expect(instances.signIn).toHaveBeenCalledWith('claude')
    expect(page()?.querySelector('[role="dialog"]')?.textContent).toContain('Sign in to Claude Code')
  })

  it('does not open a sign-in after an install when another AI is connected by then', async () => {
    entries = [
      snapshot({ install: { state: 'not_installed', canInstall: true }, auth: { state: 'signed_out', canSignIn: true } }),
      snapshot({ driver: 'antigravity', instanceId: 'antigravity', displayName: 'Antigravity', auth: { state: 'signed_out', canSignIn: true } })
    ]
    const instances = window.mousse.providers.instances
    const operation = { operationId: 'op-install', instanceId: 'claude', kind: 'install' } as const
    instances.install = vi.fn(async () => operation)
    instances.recheck = vi.fn(async () => snapshot({ auth: { state: 'signed_out', canSignIn: true } }))
    instances.signIn = vi.fn()
    await mount()
    await start('guided')
    await click('Next')
    await click('Install')
    act(() => applySnapshot(snapshot({ driver: 'antigravity', instanceId: 'antigravity', displayName: 'Antigravity' })))
    act(() => applyOperationEvent({ ...operation, phase: 'completed' }))
    await settle()
    expect(instances.recheck).toHaveBeenCalled()
    expect(instances.signIn).not.toHaveBeenCalled()
  })

  it('puts the Codex Mousse installs in place of the one it did not find, and opens its sign-in', async () => {
    const codex = { driver: 'codex', displayName: 'Codex' } as const
    entries = [snapshot({ ...codex, instanceId: 'codex', install: { state: 'not_installed', canInstall: false }, auth: { state: 'unknown' } })]
    const instances = window.mousse.providers.instances
    instances.add = vi.fn(async () => snapshot({ ...codex, instanceId: 'codex:codex', builtIn: false, auth: { state: 'signed_out', canSignIn: true } }))
    instances.install = vi.fn(async () => ({ operationId: 'op-install', instanceId: 'codex:codex', kind: 'install' as const }))
    instances.remove = vi.fn(async () => {}) as never
    instances.signIn = vi.fn(async () => ({ operationId: 'op-in', instanceId: 'codex:codex', kind: 'sign_in' as const }))
    await mount()
    await start('guided')
    await click('Next')
    await click('Install')
    expect(instances.add).toHaveBeenCalledWith({ driver: 'codex', config: { displayName: 'Codex', setup: 'managed' } })
    expect(instances.remove).toHaveBeenCalledWith('codex')
    expect(instances.signIn).toHaveBeenCalledWith('codex:codex')
    expect([...document.querySelectorAll('.onb-agent-name')].map((row) => row.textContent).filter((name) => name?.startsWith('Codex'))).toEqual(['Codex'])
  })

  it.each([
    ['the default model', () => { defaultEntry = 'codex' }],
    ['a bot', () => { profileBots = [{ id: 'b1' }] }]
  ])('keeps the Codex it did not find while %s may run on it, and adds the one it installs beside it', async (_what, use) => {
    use()
    const codex = { driver: 'codex', displayName: 'Codex' } as const
    entries = [snapshot({ ...codex, instanceId: 'codex', install: { state: 'not_installed', canInstall: false }, auth: { state: 'unknown' } })]
    const instances = window.mousse.providers.instances
    instances.add = vi.fn(async () => snapshot({ ...codex, displayName: 'Codex 2', instanceId: 'codex:codex', builtIn: false, auth: { state: 'signed_out', canSignIn: true } }))
    instances.install = vi.fn(async () => ({ operationId: 'op-install', instanceId: 'codex:codex', kind: 'install' as const }))
    instances.remove = vi.fn(async () => {}) as never
    instances.signIn = vi.fn(async () => ({ operationId: 'op-in', instanceId: 'codex:codex', kind: 'sign_in' as const }))
    await mount()
    await start('guided')
    await click('Next')
    await click('Install')
    expect(instances.add).toHaveBeenCalledWith({ driver: 'codex', config: { displayName: 'Codex 2', setup: 'managed' } })
    expect(instances.remove).not.toHaveBeenCalled()
    expect(instances.signIn).toHaveBeenCalledWith('codex:codex')
    // The kept one no longer offers Install, which would add a third.
    expect([...document.querySelectorAll('.onb-agent-name')].map((row) => row.textContent).filter((name) => name?.startsWith('Codex'))).toEqual(['Codex 2'])
  })

  it('recovers from a failed account check without leaving setup', async () => {
    const read = vi.spyOn(window.mousse.providers, 'snapshots').mockRejectedValueOnce(new Error('offline'))
    await mount()
    await start('expert')
    expect(button('Start chatting')?.disabled).toBe(true)
    await click('Try again')
    expect(read).toHaveBeenCalledTimes(2)
    expect(rowOf('Claude Code')).not.toBeNull()
    expect(button('Try again')).toBeNull()
  })

  it('lets a newcomer pause on the bot’s role, the request and the finished draft without creating a chat', async () => {
    await mount()
    await start('guided')
    const video = page()!.querySelector('video')!
    expect(video.getAttribute('src')).toMatch(/mira\.webm/)
    const pause = vi.spyOn(video, 'pause').mockImplementation(() => {})
    const chapter = (label: string) => page()!.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!
    for (const [label, from, until] of [
      ['Create a bot', 2, 4.5],
      ['Give Mira a role', 6.72, 10],
      ['Choose an AI', 10, 12.5],
      ['Review access', 12.52, 15],
      ['Send the notes', 17.68, 20],
      ['Check the draft', 21.04, 27]
    ] as const) {
      await act(async () => chapter(label).click())
      expect(video.currentTime).toBeGreaterThanOrEqual(from)
      expect(video.currentTime).toBeLessThan(until)
      expect(chapter(label).getAttribute('aria-current')).toBe('step')
      const detail = document.getElementById(chapter(label).getAttribute('aria-describedby')!)!
      expect(page()?.querySelector('.onb-caption')?.textContent).toBe(detail.textContent)
    }
    expect(pause).toHaveBeenCalledTimes(6)
    await act(async () => {
      video.currentTime = 0
      video.dispatchEvent(new Event('timeupdate'))
    })
    expect(chapter('Create a bot').getAttribute('aria-current')).toBe('step')
    expect(created).not.toHaveBeenCalled()
  })

  it('pauses for the transcript and returns to the video on a chapter jump', async () => {
    await mount()
    await start('guided')
    const video = page()!.querySelector('video')!
    const pause = vi.spyOn(video, 'pause').mockImplementation(() => {})
    await click('Transcript')
    expect(pause).toHaveBeenCalled()
    expect(button('Transcript')?.getAttribute('aria-expanded')).toBe('true')
    expect(video.hidden).toBe(true)
    expect(page()?.textContent).toContain('Include names and deadlines.')
    expect(page()?.textContent).toContain('Ravi to propose a 10% travel cut on Friday. No vote yet.')
    expect(page()?.textContent).toContain('We haven’t approved the cut yet.')
    await act(async () => page()!.querySelector<HTMLButtonElement>('button[aria-label="Check the draft"]')!.click())
    expect(button('Transcript')?.getAttribute('aria-expanded')).toBe('false')
    expect(video.hidden).toBe(false)
    expect(video.currentTime).toBeGreaterThan(21)
  })

  it('keeps the steps and transcript readable and setup usable if the demo cannot play', async () => {
    await mount()
    await start('guided')
    await act(async () => { page()!.querySelector('video')!.dispatchEvent(new Event('error')) })
    expect(page()?.textContent).toContain('The video couldn’t play')
    expect(page()?.textContent).toContain('Give Mira a role')
    expect(page()?.textContent).toContain('Flag anything we haven’t agreed on.')
    expect(page()?.textContent).toContain('No vote yet.')
    expect(page()?.textContent).toContain('We haven’t approved the cut yet.')
    await click('Next')
    expect(rowOf('Claude Code')).not.toBeNull()
    expect(created).not.toHaveBeenCalled()
  })

  it('keeps the walkthrough still with reduced motion and lets the user continue without playing it', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }))
    try {
      await mount()
      await start('guided')
      expect(page()?.querySelector('video')?.autoplay).toBe(false)
      await click('Next')
      expect(page()?.querySelector('video')).toBeNull()
      expect(rowOf('Claude Code')).not.toBeNull()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('keeps advanced setup out of the guided path and lets a new user chat without a folder', async () => {
    await mount({ threads: [] })
    await start('guided')
    await click('Next')
    expect(button('Add key')).toBeNull()
    expect(rowOf('Claude Code')?.textContent).toContain('Continue with Claude')
    expect(page()?.textContent).toContain('Settings → Providers')
    await click('More options')
    expect(button('Add key')).not.toBeNull()
    await click('Next')
    expect(button('Clone')).toBeNull()
    expect(button('Start chatting')?.disabled).toBe(true)
    await click('connect an AI')
    await signIn()
    await click('Next')
    await click('Start chatting')
    expect(page()).toBeNull()
    expect(created).toHaveBeenCalledWith()
  })

  it('asks about experience before starting, and Back lets someone switch paths', async () => {
    await mount()
    expect(button('Get started')?.disabled).toBe(true)
    expect(document.querySelectorAll('input[type="radio"]')).toHaveLength(3)
    await start('guided')
    expect(page()?.querySelector('video')).not.toBeNull()
    expect(button('Choose folder')).toBeNull()
    await click('Back')
    expect(level('guided').checked).toBe(true)
    await start('expert')
    expect(button('Choose folder')).not.toBeNull()
    expect(button('Add key')).not.toBeNull()
    expect(button('Next')).toBeNull()
    expect(button('Start chatting')?.disabled).toBe(true)
    expect(document.querySelector('.onb-steps')?.textContent).toBe('Step 2 of 2')
    await click('Choose folder')
    await click('Back')
    await start()
    expect(title()).toBe('Connect an AI')
    await click('Next')
    expect(rowOf('website')).not.toBeNull()
  })

  it('lets an expert with an AI start a chat without adding a project or setting up a phone', async () => {
    await mount({ threads: [] })
    await signIn()
    await start('expert')
    await click('Start chatting')
    expect(page()).toBeNull()
    expect(created).toHaveBeenCalledWith()
  })

  it('opens on Welcome with the README image, and Get started moves on to Connect an AI', async () => {
    await mount()
    expect(headings()).toEqual(['Welcome to Mousse'])
    expect(document.body.querySelector('.onb-art img')?.getAttribute('src')).toContain('welcome')
    await start()
    expect(headings()).toEqual(['Connect an AI'])
    expect(rowOf('Claude Code')?.textContent).toContain('Not signed in')
  })

  it('goes through the pages in order with Next and back with Back, each with its own picture', async () => {
    const pages = [
      { title: 'Welcome to Mousse', art: 'welcome', step: undefined },
      { title: 'Connect an AI', art: 'connect', step: 'Step 2 of 4' },
      { title: 'Pick a project (optional)', art: 'project', step: 'Step 3 of 4' },
      { title: 'Use Mousse on your phone', art: 'phone', step: 'Step 4 of 4' }
    ]
    const where = () => ({
      title: title(),
      art: document.body.querySelector('.onb-art img')?.getAttribute('src')?.match(/(welcome|connect|project|phone)\./)?.[1],
      step: document.body.querySelector('.onb-steps')?.textContent
    })
    await mount()
    expect(button('Back')).toBeNull()
    for (const [position, expected] of pages.entries()) {
      if (position === 1) await start()
      if (position > 1) await click('Next')
      expect(where()).toEqual(expected)
    }
    expect(button('Next')).toBeNull()
    for (const expected of pages.slice(0, -1).reverse()) {
      await click('Back')
      expect(where()).toEqual(expected)
    }
    expect(button('Back')).toBeNull()
  })

  it('puts keyboard focus on the title of the page that opens', async () => {
    await mount()
    await start()
    expect(document.activeElement?.textContent).toBe('Connect an AI')
    await click('Back')
    expect(document.activeElement?.textContent).toBe('Welcome to Mousse')
  })

  it.each([
    { ai: false, project: false, needs: 'To start chatting, connect an AI first.', links: ['connect an AI'] },
    { ai: true, project: false, needs: undefined, links: [] },
    { ai: false, project: true, needs: 'To start chatting, connect an AI first.', links: ['connect an AI'] },
    { ai: true, project: true, needs: undefined, links: [] }
  ])('with an AI $ai and a project $project, Start chatting requires only an AI', async ({ ai, project, needs, links }) => {
    await mount()
    await toPage('Connect an AI')
    if (ai) {
      await signIn()
      // The account's email stays hidden until clicked.
      expect(rowOf('Claude Code')?.textContent).toContain('Signed in · ')
      expect(rowOf('Claude Code')?.textContent).not.toContain('me@example.com')
      expect(rowOf('Claude Code')?.querySelector('button[aria-label="Show email"]')).not.toBeNull()
    }
    if (project) {
      await toPage('Pick a project (optional)')
      await click('Choose folder')
      expect(rowOf('website')?.textContent).toContain('~/website')
    }
    await toPage('Use Mousse on your phone')
    expect(button('Start chatting')?.disabled).toBe(!ai)
    expect(document.body.querySelector('.onb-needs')?.textContent).toBe(needs)
    expect([...document.body.querySelectorAll('.onb-needs button')].map((link) => link.textContent)).toEqual(links)
    expect(!!button('Finish later')).toBe(!(ai && project))
  })

  it('goes back from the last page to the page that sets what is missing', async () => {
    await mount()
    await toPage('Use Mousse on your phone')
    await click('connect an AI')
    expect(title()).toBe('Connect an AI')
  })

  it('opens Add provider from Add key', async () => {
    await mount()
    await toPage('Connect an AI')
    await click('Add key')
    expect(useAppStore.getState().settingsOpen).toBe(true)
    // Settings closes with Add provider, back to setup.
    expect(takePendingAddProvider()).toEqual({ andReturn: true })
    act(() => useAppStore.getState().setSettingsOpen(false))
  })

  it('opens a new thread in the picked project on Start chatting, and does not open again', async () => {
    await mount()
    await signIn()
    await toPage('Pick a project (optional)')
    await click('Choose folder')
    await toPage('Use Mousse on your phone')
    await click('Start chatting')

    expect(page()).toBeNull()
    expect(created).toHaveBeenCalledWith(undefined, 'p-site', { rememberedChoices: true })

    act(() => root.unmount())
    root = createRoot(host)
    useOnboarding.setState({ open: false })
    await mount({ projects: [], threads: [draft] })
    expect(page()).toBeNull()
  })

  it('closes on Skip setup with nothing set, and does not open again', async () => {
    await mount()
    await click('Skip setup')
    expect(page()).toBeNull()
    expect(created).not.toHaveBeenCalled()
    expect(localStorage.getItem(`mousse-profile-${PROFILE}-setup.done`)).toBe('done')
  })

  it('picks the project New project adds from Clone', async () => {
    await mount()
    await signIn()
    await toPage('Pick a project (optional)')
    await click('Clone')
    expect(useAppStore.getState().newProjectOpen).toBe(true)
    act(() => {
      useAppStore.getState().setNewProjectOpen(false)
      useAppStore.getState().setProjects([site])
    })
    await settle()
    expect(rowOf('website')).not.toBeNull()
    await toPage('Use Mousse on your phone')
    expect(button('Start chatting')?.disabled).toBe(false)
  })

  it('has no phone page without Mousse ID (networking off)', async () => {
    engine = undefined
    await mount()
    await signIn()
    await toPage('Pick a project (optional)')
    expect(button('Next')).toBeNull()
    expect(button('Start chatting')?.disabled).toBe(false)
    await click('Choose folder')
    expect(rowOf('website')).not.toBeNull()
    await click('Clear')
    expect(rowOf('website')).toBeNull()
    expect(button('Start chatting')?.disabled).toBe(false)
    await click('Start chatting')
    expect(window.mousse.threads.select).toHaveBeenCalledWith('t-draft')
    expect(created).not.toHaveBeenCalled()
  })
})

describe('Connect an AI on a profile with no agents added', () => {
  type State = 'not_installed' | 'signed_in' | 'signed_out' | 'unknown'
  let answers: Partial<Record<string, State | Promise<State>>>
  const names = () => [...document.querySelectorAll('.onb-agent-name')].map((row) => row.textContent)
  const added = (driver: InstanceSnapshot['driver'], displayName: string, patch: Parameters<typeof snapshot>[0] = {}) =>
    snapshot({ driver, instanceId: `${driver}:1`, displayName, builtIn: false, ...patch })
  const inRow = async (title: string, name: string) => {
    const target = [...rowOf(title)!.querySelectorAll('button')].find((item) => item.textContent === name)
    if (!target) throw new Error(`No ${name} in ${title}`)
    await act(async () => { target.click() })
    await settle()
  }
  const show = async (who = 'guided') => {
    const instances = window.mousse.providers.instances
    instances.computerSignIns = vi.fn(async ({ driver }) => answers[driver] ?? 'unknown') as never
    await mount()
    await start(who)
    if (who === 'guided') await click('Next')
    return instances
  }
  beforeEach(() => {
    entries = []
    answers = { claude: 'signed_in', codex: 'signed_out', antigravity: 'not_installed' }
  })

  it('offers each agent by what this computer says of it, and one with nothing to answer only when it is signed in', async () => {
    const instances = await show()
    expect(names()).toEqual(['Claude Code', 'Codex', 'Antigravity'])
    expect(rowOf('Claude Code')?.textContent).toBe('Claude CodeSigned in on this computerUse')
    expect(rowOf('Codex')?.textContent).toBe('CodexContinue with ChatGPTSign in')
    expect(rowOf('Antigravity')?.textContent).toBe('AntigravityContinue with GoogleInstall')
    expect(vi.mocked(instances.computerSignIns).mock.calls.filter(([input]) => input.driver === 'claude')).toHaveLength(1)
    act(() => root.unmount())
    root = createRoot(host)
    useOnboarding.setState({ open: false, projectId: null })
    answers.opencode = 'signed_in'
    await show()
    expect(names()).toContain('OpenCode')
  })

  it('shows an agent still being checked on its own, and one that did not answer with Try again', async () => {
    let answer!: (state: State) => void
    answers = { claude: new Promise<State>((done) => { answer = done }), codex: 'signed_in', antigravity: 'unknown' }
    await show()
    expect(rowOf('Claude Code')?.textContent).toBe('Claude CodeChecking status')
    expect(rowOf('Codex')?.textContent).toContain('Use')
    expect(rowOf('Antigravity')?.textContent).toBe('AntigravityDidn’t answerTry againSign in')
    await act(async () => answer('signed_out'))
    await settle()
    expect(rowOf('Claude Code')?.textContent).toContain('Sign in')
    answers.antigravity = 'signed_in'
    await inRow('Antigravity', 'Try again')
    expect(rowOf('Antigravity')?.textContent).toContain('Signed in on this computer')
  })

  it('Use adds the agent on this computer\'s own sign-in, with no sign-in of its own, and it keeps its place', async () => {
    answers.codex = 'signed_in'
    const instances = await show()
    instances.signIn = vi.fn()
    instances.add = vi.fn(async ({ driver }) => added(driver, driver === 'codex' ? 'Codex' : 'Claude Code')) as never
    await inRow('Codex', 'Use')
    await inRow('Claude Code', 'Use')
    expect(vi.mocked(instances.add).mock.calls.map(([input]) => input)).toEqual([
      { driver: 'codex', config: { displayName: 'Codex', setup: 'existing' } },
      { driver: 'claude', config: { displayName: 'Claude Code', home: 'default' } }
    ])
    expect(instances.signIn).not.toHaveBeenCalled()
    expect(names()).toEqual(['Claude Code', 'Codex', 'Antigravity'])
    expect(document.querySelector('.onb-lead')?.textContent).toContain('You’re connected')
  })

  it.each([
    ['opens its sign-in', async () => {}, ['claude:1']],
    ['leaves another one that shows by then', () => inRow('Codex', 'Sign in'), ['codex:1']],
    ['opens none once setup is closed', () => click('Finish later'), []]
  ])('Sign in adds an account of its own, checks it and %s', async (_what, meanwhile, opened) => {
    answers.claude = 'signed_out'
    const instances = await show()
    const signedOut = { auth: { state: 'signed_out', canSignIn: true } } as const
    let checked!: () => void
    instances.add = vi.fn(async ({ driver }) => added(driver, driver === 'codex' ? 'Codex' : 'Claude Code', signedOut)) as never
    instances.recheck = vi.fn(() => new Promise<InstanceSnapshot>((done) => { checked = () => done(added('claude', 'Claude Code', signedOut)) }))
    instances.install = vi.fn(async () => ({ operationId: 'op-install', instanceId: 'codex:1', kind: 'install' as const }))
    instances.signIn = vi.fn(async (instanceId: string) => ({ operationId: `op-${instanceId}`, instanceId, kind: 'sign_in' as const }))
    await inRow('Claude Code', 'Sign in')
    expect(instances.add).toHaveBeenLastCalledWith({ driver: 'claude', config: { displayName: 'Claude Code', home: 'private' } })
    expect(instances.install).not.toHaveBeenCalled()
    await meanwhile()
    await act(async () => checked())
    await settle()
    expect(vi.mocked(instances.signIn).mock.calls.map(([id]) => id)).toEqual(opened)
    // Mousse's own Codex: its sign-in does not wait for the download.
    if (opened[0] === 'codex:1') {
      expect(instances.add).toHaveBeenLastCalledWith({ driver: 'codex', config: { displayName: 'Codex', setup: 'managed' } })
      expect(instances.install).toHaveBeenCalledWith('codex:1')
    }
  })

  it('Install adds the agent, installs it, then opens its sign-in', async () => {
    const instances = await show()
    const operation = { operationId: 'op-install', instanceId: 'antigravity:1', kind: 'install' } as const
    const missing = { install: { state: 'not_installed', canInstall: true }, auth: { state: 'signed_out', canSignIn: true } } as const
    instances.add = vi.fn(async () => added('antigravity', 'Antigravity', missing))
    instances.recheck = vi.fn()
      .mockResolvedValueOnce(added('antigravity', 'Antigravity', missing))
      .mockResolvedValue(added('antigravity', 'Antigravity', { auth: { state: 'signed_out', canSignIn: true } }))
    instances.install = vi.fn(async () => operation)
    instances.signIn = vi.fn(async () => ({ operationId: 'op-in', instanceId: 'antigravity:1', kind: 'sign_in' as const }))
    await inRow('Antigravity', 'Install')
    expect(instances.install).toHaveBeenCalledWith('antigravity:1')
    expect(instances.signIn).not.toHaveBeenCalled()
    act(() => applyOperationEvent({ ...operation, phase: 'completed' }))
    await settle()
    expect(instances.signIn).toHaveBeenCalledWith('antigravity:1')
  })
})

describe('Your phone with Mousse ID', () => {
  it('offers Sign in for Mousse ID and Pair phone', async () => {
    engine = plusEngine({ state: 'unlinked' })
    await mount()
    await toPage('Use Mousse on your phone')
    expect(document.body.textContent).toContain('Sign in to Mousse ID')
    expect(requests).not.toContain('net.plus.status')
    expect(button('Pair phone')?.disabled).toBe(false)
    await click('Sign in')
    expect(requests).toContain('netEngine.plus.signIn')
  })

  it('shows the signed-in Mousse ID without putting its email on screen', async () => {
    engine = plusEngine({ state: 'connected', plan: 'none', linkedAccount: 'ada@example.com' })
    await mount()
    await toPage('Use Mousse on your phone')
    expect(button('Sign in')).toBeNull()
    expect(document.body.innerHTML).not.toContain('ada@example.com')
  })

  it('Pair phone opens Settings → Devices on Add a device', async () => {
    await mount()
    await toPage('Use Mousse on your phone')
    const navigation = await import('../../src/renderer/lib/settingsNavigation')
    await click('Pair phone')
    expect(navigation.takePendingSettingsRequest()?.section).toBe('connections')
    expect(navigation.takePendingAddDevice()).toEqual({})
  })

  it('has no phone page while the helper status read failed', async () => {
    const mousse = window.mousse as unknown as { platformRequest: { request: (method: string, params?: unknown) => Promise<unknown> } }
    const base = mousse.platformRequest.request
    mousse.platformRequest.request = async (method, params) => {
      if (method === 'netEngine.status') throw new Error('helper not answering')
      return base(method, params)
    }
    await mount()
    await signIn()
    await toPage('Pick a project (optional)')
    expect(button('Next')).toBeNull()
  })
})
