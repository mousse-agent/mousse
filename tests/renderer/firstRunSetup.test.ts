// @vitest-environment jsdom
/**
 * First-run setup: a fresh profile opens Set up Mousse over the window, one page per step: welcome,
 * connect an AI, pick a project, and Mousse ID for this computer and a phone (two separate actions).
 * Back and Next move between the pages. The last page's Start chatting, once an AI and a project are
 * set, opens a new thread in the picked project and never shows setup again for that profile; Skip
 * setup closes it at any time.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { OnboardingHost, useOnboarding } from '../../src/renderer/components/onboarding/Onboarding'
import { applySnapshot, useProviderSnapshotsStore } from '../../src/renderer/lib/providerSnapshots'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { useMousseIdStore } from '../../src/renderer/stores/mousseIdStore'
import type { InstanceSnapshot } from '../../src/shared/harness/status'
import type { Project } from '../../src/shared/types'
import { snapshot } from '../providerSnapshotFixture'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const PROFILE = 'profile-1'
const site: Project = { id: 'p-site', name: 'website', path: '/home/me/website', createdAt: '2026-11-23T10:00:00.000Z', order: 0 }
const draft = { id: 't-draft', name: 'New Chat', projectId: null }
const started = { id: 't-old', name: 'Fix the build', projectId: null, startedAt: '2026-11-20T10:00:00.000Z' }

/** Signed in, networking on, keys protected, and this computer owns the devices list: it can make a phone code. */
const owningNet = { enabled: true, self: { isAuthority: true }, keystore: 'unlocked', protected: true }
const signedIn = { connected: true, email: 'me@example.com' }

let host: HTMLDivElement
let root: Root
let entries: InstanceSnapshot[]
let net: unknown
let plus: unknown
let requests: string[]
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
/** Get started, then Next, until the page with this title shows. */
const toPage = async (name: string) => {
  for (let hop = 0; hop < 5 && title() !== name; hop += 1) await click(button('Get started') ? 'Get started' : 'Next')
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
    mousseId: { config: async () => ({ origin: 'https://id.example' }), startCallback: async () => undefined },
    providers: {
      snapshots: async () => entries,
      onSnapshots: () => () => {},
      onOperation: () => () => {},
      catalog: { addOptions: async () => [] },
      instances: {}
    },
    projects: { open: async () => options.openFolder ?? null },
    threads: {
      create: async (...args: unknown[]) => {
        created(...args)
        return { id: 't-new', name: 'New Chat', projectId: args[1] }
      },
      select: async () => {}
    },
    platformRequest: {
      request: async (method: string) => {
        requests.push(method)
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
  created.mockClear()
  requests = []
  entries = [snapshot({ auth: { state: 'signed_out', account: undefined } })]
  net = owningNet
  plus = { connected: false }
  useOnboarding.setState({ open: false, projectId: null })
  useProviderSnapshotsStore.setState({ profileId: null, scopes: {}, operations: {}, prompts: {} })
  useMousseIdStore.setState({ profileId: null, loaded: false, plus: undefined, net: undefined, runtimeOrigin: 'https://id.example', plusLegacy: undefined, pending: undefined, error: '', busy: false })
  window.open = (() => null) as typeof window.open
  bridge({ openFolder: site })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  useMousseIdStore.getState().cancelSignIn()
  act(() => root.unmount())
  host.remove()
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
  it('opens on Welcome with the README image, and Get started moves on to Connect an AI', async () => {
    await mount()
    expect(headings()).toEqual(['Welcome to Mousse'])
    expect(document.body.querySelector('.onb-art img')?.getAttribute('src')).toContain('welcome')
    await click('Get started')
    expect(headings()).toEqual(['Connect an AI'])
    expect(rowOf('Claude Code')?.textContent).toContain('Not signed in')
  })

  it('goes through the pages in order with Next and back with Back, each with its own picture', async () => {
    const pages = [
      { title: 'Welcome to Mousse', art: 'welcome', step: 'Step 1 of 4' },
      { title: 'Connect an AI', art: 'connect', step: 'Step 2 of 4' },
      { title: 'Pick a project', art: 'project', step: 'Step 3 of 4' },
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
      if (position === 1) await click('Get started')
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
    await click('Get started')
    expect(document.activeElement?.textContent).toBe('Connect an AI')
    await click('Back')
    expect(document.activeElement?.textContent).toBe('Welcome to Mousse')
  })

  it.each([
    { ai: false, project: false, needs: 'To start chatting, connect an AI and pick a project first.', links: ['connect an AI', 'pick a project'] },
    { ai: true, project: false, needs: 'To start chatting, pick a project first.', links: ['pick a project'] },
    { ai: false, project: true, needs: 'To start chatting, connect an AI first.', links: ['connect an AI'] },
    { ai: true, project: true, needs: undefined, links: [] }
  ])('on the last page with an AI $ai and a project $project, Start chatting waits for both and says what is missing', async ({ ai, project, needs, links }) => {
    await mount()
    await toPage('Connect an AI')
    if (ai) {
      await signIn()
      expect(rowOf('Claude Code')?.textContent).toContain('Signed in · me@example.com')
    }
    if (project) {
      await toPage('Pick a project')
      await click('Choose folder')
      expect(rowOf('website')?.textContent).toContain('~/website')
    }
    await toPage('Use Mousse on your phone')
    expect(button('Start chatting')?.disabled).toBe(!(ai && project))
    expect(document.body.querySelector('.onb-needs')?.textContent).toBe(needs)
    expect([...document.body.querySelectorAll('.onb-needs button')].map((link) => link.textContent)).toEqual(links)
    // Ready to finish, Skip setup would only repeat Start chatting.
    expect(!!button('Skip setup')).toBe(!(ai && project))
  })

  it('goes back from the last page to the page that sets what is missing', async () => {
    await mount()
    await toPage('Use Mousse on your phone')
    await click('pick a project')
    expect(title()).toBe('Pick a project')
    await toPage('Use Mousse on your phone')
    await click('connect an AI')
    expect(title()).toBe('Connect an AI')
  })

  it('opens Add provider from Add key', async () => {
    await mount()
    await toPage('Connect an AI')
    await click('Add key')
    expect(useAppStore.getState().settingsOpen).toBe(true)
    act(() => useAppStore.getState().setSettingsOpen(false))
  })

  it('opens a new thread in the picked project on Start chatting, and does not open again', async () => {
    await mount()
    await signIn()
    await toPage('Pick a project')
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
    await toPage('Pick a project')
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

  it('has no phone page when this build has no Mousse ID', async () => {
    useMousseIdStore.setState({ plusLegacy: false })
    await mount()
    await signIn()
    await toPage('Pick a project')
    expect(button('Next')).toBeNull()
    // The missing step is this page: named, not linked.
    expect(document.body.querySelector('.onb-needs')?.textContent).toBe('To start chatting, pick a project first.')
    expect(document.body.querySelector('.onb-needs button')).toBeNull()
    await click('Choose folder')
    expect(button('Start chatting')?.disabled).toBe(false)
  })
})

describe('Your phone', () => {
  const toPhone = async () => {
    await mount()
    await toPage('Use Mousse on your phone')
  }

  it('signs this computer in from its own row, with the code to check', async () => {
    await toPhone()
    expect(rowOf('This computer')?.textContent).toContain('Not signed in to Mousse ID')
    expect(button('Add phone')?.disabled).toBe(true)
    // Claude Code's row has a Sign in too: this one is This computer's.
    await act(async () => { rowOf('This computer')?.querySelector('button')?.click() })
    await settle()
    expect(requests).toContain('net.plus.login.begin')
    expect(rowOf('Finish in your browser')?.textContent).toContain('QKMT-4821')
  })

  it('adds a phone from its own row once this computer is signed in', async () => {
    plus = signedIn
    await toPhone()
    expect(rowOf('This computer')?.textContent).toContain('Signed in · me@example.com')
    expect(rowOf('Phone')?.textContent).toContain('sign in with the same Mousse ID')
    await click('Add phone')
    expect(requests).toContain('net.plus.enrollment.offer')
    expect(document.body.querySelector('[role="dialog"] h3')?.textContent).toBe('Add a phone')
    expect(document.body.querySelector('[aria-label="Phone sign-in QR code"]')).not.toBeNull()
  })

  it('leaves the phone to sign in by itself on a computer that does not own the devices list', async () => {
    plus = signedIn
    net = { ...owningNet, self: { isAuthority: false } }
    await toPhone()
    expect(rowOf('Phone')?.textContent).toContain('sign in with the same Mousse ID')
    expect(button('Add phone')).toBeNull()
  })
})
