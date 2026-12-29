// @vitest-environment jsdom
/**
 * Settings → Devices, where a wrong reaction lets a device in, cuts something off or leaves half of it behind: what a
 * device may do from when it is let in on, what Remove takes, turning off the last way, and pairing by a link or a code. How the page looks is checked in the app. The daemon is stubbed at `platformRequest`.
 */
import { act, createElement, Fragment } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AccessAsk, AccessHere, AccessThere, DeviceAccess } from '../../src/shared/netEngine/deviceAccess'
import type { NetEngineApproval, NetEngineInvite, NetEngineRemoval } from '../../src/shared/netEngine/local'
import type { AccessRow } from '../../src/shared/access'
import { buildBugReportDraft } from '../../src/shared/bugReports'
import { useBugReportStore } from '../../src/renderer/stores/bugReportStore'
import { useUpdateStore } from '../../src/renderer/stores/updateStore'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { button, choice, click, daemon, device, flush, LINK, mount, part, pick, soon, text, tick, type, unmount } from './devicesHarness'

const { EngineDevicesSection } = await import('../../src/renderer/components/netEngine/EngineDevicesSection')
const { AskHost } = await import('../../src/renderer/components/netEngine/AskHost')
const { dismissToast, isToastShown, ToastHost } = await import('../../src/renderer/components/ui/Toast')
const { BugReportDialogHost } = await import('../../src/renderer/components/bugReports/BugReportDialog')

afterEach(unmount)

const page = () => mount(createElement(EngineDevicesSection))
const pill = (name: string) => [...document.querySelectorAll<HTMLButtonElement>('button[data-device-node]')].find((item) => text(item.querySelector('span')) === name)
/** The card of this computer, which says what the open device may do on it. */
const here = () => document.querySelector<HTMLElement>('.dp-side.here')!
const checked = (within: ParentNode = here()) => [...within.querySelectorAll('[role="radio"][aria-checked="true"]')].map((item) => text(item))

const invite: NetEngineInvite = { invitation: 'inv-link', kind: 'link', way: 'lan', expiresAt: soon() }
const asking = (request: string, name: string, id: string, extra: Partial<NetEngineApproval> = {}): NetEngineApproval =>
  ({ request, invitation: 'inv-link', name, device: id, identity: 'ff', state: 'connected', ...extra }) as NetEngineApproval

/** What this computer may do on Studio, as the daemon says it. */
type Now<T = AccessThere> = T extends unknown ? Omit<T, 'ask'> : never
const there = (now: Now, ask: AccessAsk = { state: 'none' }): DeviceAccess => ({ there: { ...now, ask }, here: { level: 'full', change: 'now' } })
const OFF: Now = { kind: 'level', level: 'off', raise: ['read', 'full'] }
const READ: Now = { kind: 'level', level: 'read', raise: ['full'] }
const FULL: Now = { kind: 'level', level: 'full', raise: [] }

describe('access that is on and does nothing', () => {
  const uses = (more: Partial<AccessHere>): Pick<DeviceAccess, 'here'> => ({ here: { level: 'full', change: 'now', ...more } })

  it.each<[string, Pick<DeviceAccess, 'here'>, boolean]>([
    ['the other one uses it', uses({}), false],
    ['the other one doesn’t', uses({ unused: true }), true]
  ])('is said, and only then: %s', async (_, access, said) => {
    daemon({ devices: [device({ node: 'n1', access: { ...there(FULL), ...access } })] })
    await page()
    expect(text(document.querySelector('.dp-duo')).includes('It doesn’t use this computer yet')).toBe(said)
  })
})

describe('what this computer may do on the other one', () => {
  const card = () => part('What you can do on Studio')!
  const seen = { node: 'n1', name: 'Studio', self: false, revoked: false, caps: [], kind: 'computer', platform: 'linux', state: 'open', source: 'engine', routes: [] }
  const show = (access: DeviceAccess) =>
    daemon({ devices: [device({ node: 'n1', access })] }, { 'bridge.nodes': () => ({ nodes: [seen] }) })
  const asks = () => ['Ask for Read-only', 'Ask for Full'].filter((label) => button(label, card()))

  // Every state the daemon can say, each in words of its own, and what can be asked for.
  it.each<[string, DeviceAccess, string[], string]>([
    ['off', there(OFF), ['Ask for Read-only', 'Ask for Full'], 'Off'],
    ['off, and nothing to ask over', there({ ...OFF, raise: [] }), [], 'Off'],
    ['reading', there(READ), ['Ask for Full'], 'Read-only'],
    ['all of it', there(FULL), [], 'Full'],
    ['not said yet', there({ kind: 'reading' }), [], 'Checking…'],
    ['said again now', there({ kind: 'reading', last: 'read' }), [], 'Read-only'],
    ['away, had a level', there({ kind: 'offline', last: 'read' }), [], 'Read-only'],
    ['away, never said', there({ kind: 'offline' }), [], 'Not known yet'],
    ['added over SSH from there', there({ kind: 'unavailable', why: 'one_way' }), [], 'It added this computer over SSH'],
    ['asked', there(READ, { state: 'waiting', level: 'full' }), [], 'Asked for Full. Someone has to say yes on Studio.'],
    ['asked, and it is away', there({ kind: 'offline', last: 'off' }, { state: 'waiting', level: 'full' }), [], 'Studio isn’t connected right now.'],
    ['answered no', there(READ, { state: 'declined', level: 'full' }), [], 'Studio said no to Full.'],
    ['not answered', there(READ, { state: 'expired', level: 'full' }), [], 'No one on Studio answered about Full.']
  ])('says what holds: %s', async (_, access, can, line) => {
    show(access)
    await page()
    expect(text(card())).toContain(line)
    expect(asks()).toEqual(can)
  })

  it('asks for more, and takes the request back', async () => {
    const d = show(there(OFF))
    await page()
    await click(button('Ask for Full', card()))
    expect(d.called('netEngine.access.ask')).toEqual([{ node: 'n1', level: 'full' }])
    await d.change({ devices: [device({ node: 'n1', access: there(OFF, { state: 'waiting', level: 'full' }) })] })
    await click(button('Cancel', card()))
    await d.change({ devices: [device({ node: 'n1', access: there(OFF, { state: 'declined', level: 'full' }) })] })
    await click(button('OK', card()))
    expect(d.called('netEngine.access.cancel')).toEqual([{ node: 'n1' }, { node: 'n1' }])
  })

  it('keeps a request that can be taken back while the pairing itself is in the way', async () => {
    const d = show(there({ kind: 'unavailable', why: 'link' }, { state: 'waiting', level: 'full' }))
    await page()
    expect(text(card())).toContain('Asked for Full.')
    await click(button('Cancel', card()))
    expect(d.called('netEngine.access.cancel')).toEqual([{ node: 'n1' }])
  })

  it('offers its update as before while more access is asked for', async () => {
    const behind = { ...seen, version: '0.3.0', olderThanThis: true, update: { channel: 'stable', self: true, requests: true } }
    daemon({ devices: [device({ node: 'n1', access: there(READ, { state: 'waiting', level: 'full' }) })] }, {
      'bridge.nodes': () => ({ nodes: [behind] })
    })
    useUpdateStore.setState({ currentVersion: '0.3.1' })
    await page()
    expect(button('Update')).toBeTruthy()
  })
})

describe('a device asks to be let in', () => {
  const box = (name: string) => part(name)
  const laptop = asking('r-lap', 'Laptop', '0a1b2c3d4e5f6071')
  const desktop = asking('r-desk', 'Desktop', '1111222233334444')
  const phone = { kind: 'account', request: 'account-aa-bb', identity: '04aa', device: 'a1b2c3d4e5f67890', name: 'Pixel', platform: 'android', endpoint: 'bb', since: 1 } as NetEngineApproval
  const projects = [{ id: 'prj_a', name: 'Alpha' }, { id: 'prj_b', name: 'Beta' }]

  it('answers the one that was picked when two ask on the same link, with the mode it was given', async () => {
    const d = daemon({ devices: [device({ node: 'n1' })], invites: [invite], approvals: [laptop, desktop] })
    await page()
    expect(text(box('Laptop'))).toContain('0a1b 2c3d 4e5f 6071')
    await pick('Full', box('Laptop'))
    expect(text(box('Desktop'))).toContain('1111 2222 3333 4444')
    await pick('Off', box('Desktop'))
    await click(button('Allow', box('Desktop')))
    expect(d.called('netEngine.approve')).toEqual([{ request: 'r-desk', yes: true, access: { level: 'off' } }])
  })

  // A yes that says less than it gives would let a device do more than was meant.
  it('lets nothing in while no mode is picked, nor to read while no project is ticked', async () => {
    const d = daemon({ devices: [device({ node: 'n1' })], invites: [invite], approvals: [laptop] }, {}, { tickable: projects })
    await page()
    const pressed = async () => {
      await click(button('Allow', box('Laptop')))
      return d.called('netEngine.approve').length
    }
    expect(checked(box('Laptop')!)).toEqual([])
    expect(await pressed()).toBe(0)
    await click(choice('Read-only', box('Laptop')!))
    expect(tick('All projects', box('Laptop')!)!.checked).toBe(true)
    await click(tick('All projects', box('Laptop')!))
    expect(await pressed()).toBe(0)
    await click(tick('Beta', box('Laptop')!))
    expect(await pressed()).toBe(1)
    expect(d.called('netEngine.approve')).toEqual([{ request: 'r-lap', yes: true, access: { level: 'read', projects: ['prj_b'] } }])
  })

  it('a no gives no mode', async () => {
    const d = daemon({ devices: [device({ node: 'n1' })], invites: [invite], approvals: [laptop] })
    await page()
    await pick('Full', box('Laptop'))
    await click(button('Don’t allow', box('Laptop')))
    expect(d.called('netEngine.approve')).toEqual([{ request: 'r-lap', yes: false }])
  })

  it('after a yes it asks nothing again while the device is away, and Cancel takes the yes back', async () => {
    const d = daemon({ devices: [device({ node: 'n1' })], invites: [invite], approvals: [{ ...laptop, state: 'away', decision: 'allowed' } as never] })
    await page()
    expect(button('Allow')).toBeUndefined()
    await click(button('Cancel'))
    expect(d.called('netEngine.invite.cancel')).toEqual([{ invitation: 'inv-link' }])
  })

  it('a phone of the Mousse ID gets the same answer here as in the window over the app, which stays away meanwhile', async () => {
    const start = () => daemon({ devices: [device({ node: 'n1' })], approvals: [phone] })
    const answer = { request: 'account-aa-bb', choice: 'allow', access: { level: 'full' } }
    const over = () => document.querySelector('.access-ask-prompt')
    useAppStore.setState({ profileId: 'prf_a' })
    const d = start()
    await mount(createElement('div', null, createElement(AskHost), createElement(EngineDevicesSection)))
    expect(over()).toBeNull()
    // Being on the Mousse ID gives it nothing by itself.
    expect(button('Allow')!.disabled).toBe(true)
    await pick('Full', box('Pixel'))
    await click(button('Allow'))
    expect(d.called('netEngine.account.answer')).toEqual([answer])
    unmount()
    const e = start()
    await mount(createElement(AskHost))
    expect(button('Allow', over())!.disabled).toBe(true)
    await pick('Full', over())
    await click(button('Allow', over()))
    expect(e.called('netEngine.account.answer')).toEqual([answer])
  })

  it('one that asks for more gets the mode that is picked, and nothing with a no', async () => {
    const start = () =>
      daemon({ devices: [device({ node: 'n1' })], accessAsks: [{ node: 'n1', request: 'r1', name: 'Studio', level: 'full' }] }, {}, { modes: { n1: { level: 'read' } } })
    const asked = () => document.querySelector<HTMLElement>('.ask-box')!
    const d = start()
    await page()
    expect(text(asked())).toContain('Studio asks for Full')
    expect(text(asked())).toContain('It has Read-only · all projects')
    expect(button('Allow', asked())!.disabled).toBe(true)
    await pick('Full', asked())
    await click(button('Allow', asked()))
    expect(d.called('netEngine.access.answer')).toEqual([{ node: 'n1', request: 'r1', yes: true, access: { level: 'full' } }])
    unmount()
    const e = start()
    await page()
    await pick('Full', asked())
    await click(button('Don’t allow', asked()))
    expect(e.called('netEngine.access.answer')).toEqual([{ node: 'n1', request: 'r1', yes: false }])
  })
})

describe('the devices on the Mousse ID', () => {
  const devices = [
    device({ node: 'n1', name: 'Pixel', deviceKind: 'phone', fromAccount: true, online: false, state: 'offline' }),
    device({ node: 'n2', name: 'Laptop', automaticComputer: true }),
    device({ node: 'n3', name: 'Studio', onAccount: true }),
    device({ node: 'n4', name: 'Workshop' }),
    device({ node: 'n5', name: 'New one', automaticComputer: true })
  ]
  const names = (label: string) => [...(part(label)?.querySelectorAll('button[data-device-node]') ?? [])].map((item) => text(item))

  it('have a row of their own, the connected ones first, and the ones paired by hand stand below', async () => {
    daemon({ devices })
    await page()
    expect(names('On the Mousse ID')).toEqual(['Laptop', 'Studio', 'New one', 'Pixel'])
    expect(names('Paired by hand')).toEqual(['Workshop'])
  })

  // The Mousse ID alone lets nothing in, and nothing may look as if it were picked.
  it('a new one is Off with nothing preselected until a mode is picked on its card', async () => {
    const d = daemon({ devices }, {}, { modes: { n5: { level: 'off', fresh: true } } })
    await page()
    expect(pill('New one')!.title).toContain('Off until you pick what it may do')
    await click(pill('New one'))
    expect(checked()).toEqual([])
    expect(text(here())).toContain('Off until you pick one.')
    await click(choice('Full', here()))
    expect(d.called('deviceAccess.set')).toEqual([{ device: 'n5', level: 'full' }])
    expect(checked()).toEqual(['Full'])
  })

  // With networking off nothing is said of its connection, only of its mode.
  it('stay in that row with networking off', async () => {
    daemon({ enabled: false, on: false, devices: [] }, {
      'deviceAccess.list': () => ({
        devices: [
          { device: 'n9', name: 'New one', kind: 'computer', direction: 'both', online: false, level: 'off', projects: null, fresh: true, onAccount: true },
          { device: 'n4', name: 'Workshop', kind: 'computer', direction: 'both', online: false, level: 'full', projects: null }
        ],
        tickable: []
      })
    })
    await page()
    expect(names('On the Mousse ID')).toEqual(['New one'])
    expect(names('Paired by hand')).toEqual(['Workshop'])
  })
})

it('a connected device stands before one that can’t connect with every way off', async () => {
  daemon({ devices: [device({ node: 'n1', name: 'Attic', state: 'offline', online: false, direction: 'in', waysOff: ['lan', 'relay'] } as never), device({ node: 'n2', name: 'Laptop' })] })
  await page()
  expect([...document.querySelectorAll('button[data-device-node]')].map((item) => text(item))).toEqual(['Laptop', 'Attic'])
})

describe('going from one device to another', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    delete (HTMLElement.prototype as { animate?: unknown }).animate
  })

  // Networking answers at once, the modes a moment later: the page is drawn only then.
  it('moves the cards, however late the modes came, and leaves this computer’s name alone', async () => {
    const moved: string[] = []
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
    HTMLElement.prototype.animate = function (this: HTMLElement) {
      moved.push(`${this.closest('[data-card]')?.getAttribute('data-card')} ${this.className}`)
      return { cancel: () => undefined, effect: null } as unknown as Animation
    }
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('device') ? 268 : 150
    })
    let told = () => undefined as void
    const row = (device: string, name: string, kind: AccessRow['kind']): AccessRow => ({ device, name, kind, direction: 'both', online: true, level: 'full', projects: null })
    const modes = { devices: [row('n1', 'Studio', 'computer'), row('n2', 'Pixel', 'phone')], tickable: [] }
    daemon({ devices: [device({ node: 'n1' }), device({ node: 'n2', name: 'Pixel', deviceKind: 'phone' })] }, {
      'deviceAccess.list': () => new Promise((done) => (told = () => done(modes)))
    })
    await page()
    expect(document.querySelector('.dp')).toBeNull()
    await act(async () => told())
    await flush()
    const name = document.querySelector('[data-card="here"] .dp-who')
    expect(name?.textContent).toContain('This computer')
    expect(moved).toEqual([])
    await click(document.querySelector<HTMLElement>('button[data-device-node="n2"]'))
    expect(moved).toContain('there dp-surface')
    expect(document.querySelector('[data-card="here"] .dp-who')).toBe(name)
  })
})

describe('the mode of a device', () => {
  const tickable = [{ id: 'app', name: 'App' }, { id: 'site', name: 'Site' }]
  const start = (mode: Partial<AccessRow>, ends = {}) => daemon({ devices: [device({ node: 'n1' })] }, {}, { modes: { n1: mode }, ends, tickable })

  it('is lowered only after what that ends was said', async () => {
    const d = start({ level: 'full' }, { turns: 2, schedules: 1 })
    await page()
    await click(choice('Off', here()))
    expect(d.called('deviceAccess.ends')).toEqual([{ device: 'n1', level: 'off' }])
    expect(text(here())).toContain('Stops 2 turns and 1 schedule.')
    expect(d.called('deviceAccess.set')).toEqual([])
    await click(button('Cancel', here()))
    expect(checked()).toEqual(['Full'])
    await click(choice('Off', here()))
    await click(button('Save', here()))
    expect(d.called('deviceAccess.set')).toEqual([{ device: 'n1', level: 'off' }])
    expect(checked()).toEqual(['Off'])
  })

  it('is saved as it is picked when nothing ends, with nothing to press after it', async () => {
    const d = start({ level: 'read' })
    await page()
    for (const [mode, level] of [['Full', 'full'], ['Off', 'off']] as const) {
      await click(choice(mode, here()))
      expect(d.called('deviceAccess.set').at(-1)).toEqual({ device: 'n1', level })
      expect(checked()).toEqual([mode])
      expect(button('Save', here())).toBeUndefined()
      expect(button('Cancel', here())).toBeUndefined()
    }
  })

  // What the first pick lets the device start isn't known before that pick is through.
  it.each<[string, boolean, object, string[]]>([
    ['is saved next', true, {}, ['full', 'off']],
    ['is saved next after a failed one too', false, {}, ['full', 'off']],
    ['asks about work that began in between', true, { turns: 2 }, ['full']]
  ])('a pick made while the one before it is being saved %s', async (_what, works, began, sent) => {
    const modes: Record<string, Partial<AccessRow>> = { n1: { level: 'read' } }
    let ends: object = {}
    let done = () => undefined as void
    const d = daemon({ devices: [device({ node: 'n1' })] }, {
      'deviceAccess.ends': () => ends,
      'deviceAccess.set': (params: unknown) => new Promise((answer, fail) => (done = () => {
        const { level } = params as { level: AccessRow['level'] }
        if (level === 'full' && !works) return fail(new Error('It didn’t work.'))
        modes.n1 = { level }
        ends = began
        answer({})
      }))
    }, { modes, tickable })
    await page()
    await click(choice('Full', here()))
    await click(choice('Off', here()))
    expect(d.called('deviceAccess.set')).toEqual([{ device: 'n1', level: 'full' }])
    expect(checked()).toEqual(['Off'])
    await act(async () => done())
    await flush()
    expect(d.called('deviceAccess.set').map((params) => (params as { level: string }).level)).toEqual(sent)
    expect(checked()).toEqual(['Off'])
    expect(!!button('Save', here())).toBe(sent.length === 1)
  })

  it('goes back to what it is when it can’t be saved, and says why', async () => {
    const d = daemon({ devices: [device({ node: 'n1' })] }, { 'deviceAccess.set': () => Promise.reject(new Error('Turn networking on first.')) }, { modes: { n1: { level: 'read' } }, tickable })
    await page()
    await click(choice('Full', here()))
    expect(text(here())).toContain('Turn networking on first.')
    expect(checked()).toEqual(['Read-only'])
    expect(d.called('deviceAccess.set')).toHaveLength(1)
  })

  it('has its projects under Read-only: all of them until some are ticked, each tick saved', async () => {
    const d = start({ level: 'full' })
    await page()
    expect(part('Projects')).toBeNull()
    await click(choice('Read-only', here()))
    expect(tick('App', here())).toBeUndefined()
    await click(tick('All projects', here()))
    await click(tick('App', here()))
    await click(tick('No project', here()))
    // Never more than the ticks show: with none of them it reads nothing.
    expect(d.called('deviceAccess.set')).toEqual([null, [], ['app'], ['app', null]].map((projects) => ({ device: 'n1', level: 'read', projects })))
    expect(pill('Studio')!.title).toContain('Read-only · 1 project and No project')
  })

  it.each(['Full', 'Off'])('has the same projects ticked again after %s and back', async (between) => {
    const d = start({ level: 'read', projects: ['app'] })
    await page()
    await click(choice(between, here()))
    await click(choice('Read-only', here()))
    expect(d.called('deviceAccess.set').at(-1)).toEqual({ device: 'n1', level: 'read', projects: ['app'] })
    expect([tick('All projects', here())!.checked, tick('App', here())!.checked, tick('Site', here())!.checked]).toEqual([false, true, false])
  })

  it('keeps All projects when it was picked last, however fast', async () => {
    let done = () => undefined as void
    const d = daemon({ devices: [device({ node: 'n1' })] }, { 'deviceAccess.set': () => new Promise((answer) => (done = () => answer({}))) }, { modes: { n1: { level: 'full', ticked: ['app'] } }, tickable })
    await page()
    await click(choice('Read-only', here()))
    await click(tick('All projects', here()))
    await click(choice('Off', here()))
    await click(choice('Read-only', here()))
    expect(tick('All projects', here())!.checked).toBe(true)
    await act(async () => done())
    await flush()
    expect(d.called('deviceAccess.set')).toEqual([['app'], null].map((projects) => ({ device: 'n1', level: 'read', projects })))
  })

  // Another window changes it between a change here and its Undo.
  it.each<[string, Partial<AccessRow>, boolean]>([
    ['nothing else changed', {}, false],
    ['its mode was changed since', { level: 'off' }, true],
    ['its projects were changed since', { projects: ['app'] }, true]
  ])('Undo takes back that change only: %s', async (_what, meanwhile, said) => {
    const modes: Record<string, Partial<AccessRow>> = { n1: { level: 'full' } }
    const d = daemon({ devices: [device({ node: 'n1' })] }, {}, { modes, tickable })
    await mount(createElement(Fragment, null, createElement(EngineDevicesSection), createElement(ToastHost)))
    await click(choice('Read-only', here()))
    modes.n1 = { ...modes.n1, ...meanwhile }
    await click(button('Undo'))
    expect(text().includes('was changed since.')).toBe(said)
    act(() => dismissToast())
    expect(d.called('deviceAccess.set').slice(1)).toEqual(said ? [] : [{ device: 'n1', level: 'full' }])
  })

  it.each<[AccessHere['change'], string]>([
    ['offline', 'It needs to be connected first.'],
    ['link', 'It needs pairing first.'],
    ['one_way', 'You added it over SSH, so only you use it.']
  ])('can’t be changed while the device can’t be let in (%s), and the card says why', async (change, line) => {
    daemon({ devices: [device({ node: 'n1', direction: 'out', access: { ...there(FULL), here: { level: 'off', change } } })] })
    await page()
    expect(text(here())).toContain(line)
    expect([...here().querySelectorAll<HTMLButtonElement>('[role="radio"]')].every((item) => item.disabled)).toBe(true)
  })
})

describe('before the first device', () => {
  // The page is then only "Add your first device": what it hides can't be undone anywhere else.
  it('a phone that was blocked can be let ask again, and what needs an answer still shows', async () => {
    const d = daemon({
      plus: { configured: true, state: 'connected' },
      account: { state: 'active', phones: [{ id: 'p1', name: 'Pixel', blocked: true }] } as never,
      removalAsks: [{ identity: 'x1', name: 'Tablet', host: 'h3', hostName: 'Laptop', grant: 12 }]
    })
    await page()
    await click(button('Let it ask again'))
    expect(d.called('netEngine.account.unblock')).toEqual([{ id: 'p1' }])
    await click(button('Keep'))
    expect(d.called('netEngine.removeEverywhere.answer')).toEqual([{ identity: 'x1', host: 'h3', grant: 12, yes: false }])
    expect(button('Manage Mousse ID')).toBeTruthy()
  })
})

describe('Remove', () => {
  const plan = (hosts: unknown[]) => ({ 'netEngine.removeEverywhere.plan': () => ({ hosts }) })

  it('asks first, and takes every pairing with that device', async () => {
    const d = daemon({
      devices: [
        device({ node: 'n1', deviceId: 'dev-1' }),
        device({ node: 'n1-old', deviceId: 'dev-1', state: 'offline', online: false }),
        device({ node: 'n2', name: 'Laptop', deviceId: 'dev-2' })
      ]
    })
    await page()
    // One device, one entry, though two pairings with it are stored.
    expect(pill('Studio')).toBeTruthy()
    expect(document.querySelectorAll('button[data-device-node]')).toHaveLength(2)
    await click(button('Remove Studio…'))
    expect(d.called('netEngine.remove')).toEqual([])
    await click(button('Remove', part('Remove Studio')))
    expect(d.called('netEngine.remove')).toEqual([{ node: 'n1' }])
  })

  it('says first what it ends', async () => {
    const d = daemon({ devices: [device({ node: 'n1' })] }, {}, { ends: { terminals: 1 } })
    await page()
    await click(button('Remove Studio…'))
    expect(d.called('deviceAccess.ends')).toEqual([{ device: 'n1', remove: true }])
    expect(text(part('Remove Studio'))).toContain('Stops 1 terminal.')
  })

  it('takes it off the other computers that have it, unless unticked', async () => {
    const hosts = [
      { host: 'h1', name: 'Studio PC', grant: 4 },
      { host: 'h2', name: 'NAS', grant: null }
    ]
    const status = { identity: 'me', devices: [device({ node: 'n1', name: 'Pixel', deviceKind: 'phone', direction: 'in' })] }
    const d = daemon(status, plan(hosts))
    await page()
    await click(button('Remove Pixel…'))
    // Only the computer that has it is named.
    expect(text(part('Remove Pixel'))).toContain('Also from Studio PC')
    expect(text(part('Remove Pixel'))).not.toContain('NAS')
    await click(button('Remove', part('Remove Pixel')))
    expect(d.called('netEngine.remove')).toEqual([{ node: 'n1', hosts: [{ host: 'h1', grant: 4 }] }])

    unmount()
    const e = daemon(status, plan(hosts))
    await page()
    await click(button('Remove Pixel…'))
    await click(part('Remove Pixel')!.querySelector<HTMLElement>('input[type="checkbox"]'))
    await click(button('Remove', part('Remove Pixel')))
    expect(e.called('netEngine.remove')).toEqual([{ node: 'n1' }])
  })

  it('of a device of the Mousse ID unlinks it here, and says why when it was refused', async () => {
    const why = "Studio is still here: your Mousse ID couldn't remove it. Try again, or unlink it on the website."
    let agrees = false
    const d = daemon(
      { devices: [device({ node: 'n1', name: 'Studio', fromAccount: true })] },
      { 'netEngine.remove': () => { if (!agrees) throw new Error(why); return {} } }
    )
    await page()
    await click(button('Unlink Studio…'))
    expect(text(part('Unlink Studio'))).toContain('It leaves your Mousse ID, so every computer drops it.')
    await click(button('Unlink', part('Unlink Studio')))
    expect(d.called('netEngine.remove')).toEqual([{ node: 'n1' }])
    expect(document.body.textContent).toContain(why)
    agrees = true
    await click(button('Unlink Studio…'))
    await click(button('Unlink', part('Unlink Studio')))
    expect(document.body.textContent).not.toContain(why)
  })

  it.each([
    ['once it is', undefined, true],
    ['but not while the page still shows it as Removing', 'removing', false]
  ] as const)('says that it is removed %s', async (_, state, said) => {
    const devices = [device({ node: 'n1', name: 'Studio', fromAccount: true })]
    daemon({ devices }, { 'netEngine.remove': () => ({ devices: state ? [{ ...devices[0], state }] : [] }) })
    dismissToast()
    await page()
    await click(button('Unlink Studio…'))
    await click(button('Unlink', part('Unlink Studio')))
    expect(isToastShown('devices-change')).toBe(said)
  })

  it('says that one paired by hand leaves the Mousse ID too, when it is on it', async () => {
    daemon({ devices: [device({ node: 'n1', name: 'Studio', onAccount: true })] }, plan([]))
    await page()
    await click(button('Remove Studio…'))
    expect(text(part('Remove Studio'))).toContain('It leaves your Mousse ID too, so every computer drops it. To use it again, pair it again.')
  })
})

describe('the ways to a device', () => {
  const relay = 'relay://r1.example:443'

  it('the last one is turned off only after saying so', async () => {
    const d = daemon({
      devices: [device({ node: 'n1', direction: 'in', deviceKind: 'phone', inbound: { ways: ['relay'], route: 'relay' } } as never)],
      relays: { available: true, list: [{ id: 'aa', endpoint: 'r1.example:443', state: 'registered' }] }
    })
    await page()
    await click(document.querySelector<HTMLElement>('[data-way="relay"] button'))
    await click(button('Turn off'))
    expect(d.called('netEngine.way.set')).toEqual([])
    await click(button('Turn off anyway'))
    expect(d.called('netEngine.way.set')).toEqual([{ node: 'n1', way: 'relay', on: false, force: true }])
  })

  it('the same network can’t be turned off where this computer finds the device by itself, so nothing offers it', async () => {
    daemon({ devices: [device({ node: 'n1', route: 'lan' })] })
    await page()
    await click(document.querySelector<HTMLElement>('[data-way="lan"] button'))
    expect(text()).toContain('finds Studio by itself')
    expect(button('Turn off')).toBeUndefined()
  })

  it('an address that went stale is changed in place, and one the device gives itself is not', async () => {
    const old = 'tcp://203.0.113.7:47100'
    const devices = [
      device({ node: 'n1', route: 'lan', addresses: [old, 'tcp://100.101.7.2:47100'], reach: { addresses: ['tcp://100.101.7.2:47100'], off: [] } } as never)
    ]
    const d = daemon({ devices })
    await page()
    await click(document.querySelector<HTMLElement>('[data-way="tailnet"] button'))
    expect(button('Change address')).toBeUndefined()
    await click(document.querySelector<HTMLElement>('[data-way="public"] button'))
    await click(button('Change address'))
    const input = document.querySelector<HTMLInputElement>('.dp-pop input')!
    expect(input.value).toBe('203.0.113.7:47100')
    await type(input, '203.0.113.8')
    await click(button('Save'))
    expect(d.called('netEngine.address.add')).toEqual([{ node: 'n1', address: '203.0.113.8:47100', replaces: old }])
  })

  it('one of several is turned off for both directions at once, and can be turned on again', async () => {
    const devices = (waysOff?: string[]) => [
      device({ node: 'n1', route: 'lan', addresses: ['tcp://192.168.1.20:47100'], relay: { allowed: [relay], offered: [], kinds: { [relay]: 'own' } }, ...(waysOff ? { waysOff } : {}) } as never)
    ]
    const d = daemon({ devices: devices() })
    await page()
    await click(document.querySelector<HTMLElement>('[data-way="relay"] button'))
    await click(button('Turn off'))
    expect(d.called('netEngine.way.set')).toEqual([{ node: 'n1', way: 'relay', on: false }])
    await d.change({ devices: devices(['relay']) })
    expect(document.querySelector('[data-way="relay"]')).toBeNull()
    await click(button('Add a way'))
    await click([...document.querySelectorAll<HTMLElement>('button')].find((item) => /relay/i.test(item.textContent ?? '') && /Turn back on/.test(item.textContent ?? '')))
    expect(d.called('netEngine.way.set').at(-1)).toEqual({ node: 'n1', way: 'relay', on: true })
  })
})

describe('Add a device', () => {
  const add = async () => {
    await page()
    await click(button('Add a device'))
  }
  const typed = () => document.querySelector<HTMLInputElement>('input[placeholder="Link, address or user@host"]')
  const submit = async () => {
    await act(async () => typed()!.form!.requestSubmit())
    await flush()
  }

  it('makes one invitation per way and kind, however often the page switches between them', async () => {
    const d = daemon({ devices: [device({ node: 'n1' })], invites: [] })
    await add()
    await click(button('Type it instead'))
    expect(text()).toContain('K7QM-2XPA-9RTE')
    await click(button('QR code'))
    await click(button('Type it instead'))
    expect(d.called('netEngine.invite')).toEqual([{ way: 'lan' }, { kind: 'direct', way: 'lan' }])
    expect(d.called('netEngine.invite.cancel')).toEqual([])
  })

  it('shows this computer’s ID with the code, for the phone or computer the link is pasted on', async () => {
    daemon({ devices: [device({ node: 'n1' })], me: { name: 'Studio', device: '1cd8fcc2dbab8a3d' } })
    await add()
    await click(button('Phone'))
    expect(text()).toContain('1cd8 fcc2 dbab 8a3d')
    await click(button('Computer'))
    await click(button('QR code'))
    expect(text()).toContain('1cd8 fcc2 dbab 8a3d')
  })

  it('opens the device that came in on it by itself, and none that was here before', async () => {
    const d = daemon({ devices: [device({ node: 'n1' })] })
    await add()
    await d.change({ approvals: [asking('r-lap', 'Laptop', '0a1b2c3d4e5f6071')] })
    expect(text()).toContain('Let Laptop use this computer?')
    await pick('Full', part('Laptop'))
    await click(button('Allow', part('Laptop')))
    await d.change({ approvals: [], devices: [device({ node: 'n1' }), device({ node: 'n9', name: 'Laptop' })] })
    expect(pill('Laptop')?.getAttribute('aria-pressed')).toBe('true')
  })

  it('says of a device that never connected neither that it is a computer nor that you could use it', async () => {
    const d = daemon({ devices: [device({ node: 'n9', name: 'Pixel', direction: 'in', online: false, access: there({ kind: 'offline', last: 'off' }) })] })
    await page()
    const card = () => text(document.querySelector('[aria-label="What you can do on Pixel"], section[aria-label="Pixel"]'))
    expect(card()).toContain('Not connected yet')
    expect(card()).not.toMatch(/Computer|access|asked first/i)
    await d.change({ devices: [device({ node: 'n9', name: 'Pixel', direction: 'in', deviceKind: 'phone' })] })
    expect(card()).toMatch(/^PixelPhone/)
  })

  describe('what it made only to show it', () => {
    const code: NetEngineInvite = { invitation: 'inv-code', kind: 'ip', way: 'lan', expiresAt: soon() }
    const cancelled = (d: ReturnType<typeof daemon>) => d.called('netEngine.invite.cancel').map((params) => params?.invitation)

    it('ends when the page goes, but not what was copied, and is no open link of the list meanwhile', async () => {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => undefined } })
      const d = daemon({ devices: [device({ node: 'n1' })], invites: [] })
      await add()
      await click(button('Copy link'))
      await click(button('Type it instead'))
      await d.change({ invites: [invite, code] })
      expect(button('1 open link')).toBeTruthy()
      expect(cancelled(d)).toEqual([])
      await click(button('Back'))
      expect(cancelled(d)).toEqual(['inv-code'])
    })

    // Nothing is paired yet, so the page goes in the very moment someone asks: the link they came on must live on.
    it('stays when the first device asks on it', async () => {
      const d = daemon({ devices: [], invites: [] })
      await page()
      await d.change({ invites: [invite] })
      await d.change({ approvals: [asking('r-lap', 'Laptop', '0a1b2c3d4e5f6071')] })
      expect(text()).toContain('Let Laptop use this computer?')
      expect(cancelled(d)).toEqual([])
    })

    it('ends even when it was only made after the page went', async () => {
      let made: (value: unknown) => void = () => undefined
      const d = daemon({ devices: [device({ node: 'n1' })], invites: [] }, { 'netEngine.invite': () => new Promise((resolve) => (made = resolve)) })
      await add()
      await click(button('Back'))
      expect(cancelled(d)).toEqual([])
      await act(async () => made({ invitation: 'inv-late', uri: LINK, expiresAt: soon() }))
      await flush()
      expect(cancelled(d)).toEqual(['inv-late'])
    })
  })

  it('a pasted link pairs only with the id shown for it, once that id is known', async () => {
    let answer: (value: unknown) => void = () => undefined
    const id = '0a1b2c3d4e5f6071'
    const d = daemon(
      { devices: [device({ node: 'n1' })] },
      {
        'netEngine.join.preview': () => ({ kind: 1, name: 'Office', device: id, destinations: [], shareable: [] }),
        'netEngine.join.check': () => new Promise((resolve) => (answer = resolve))
      }
    )
    await add()
    await click([...document.querySelectorAll<HTMLElement>('[role="radio"]')].find((item) => text(item) === 'Computer'))
    await type(typed(), LINK)
    await submit()
    expect(button('Connect')!.disabled).toBe(true)
    await act(async () => answer({ kind: 1, name: 'Office', device: id, hostDevice: id, needsConfirm: true, hints: [{ route: 'tcp://192.168.1.20:47100', way: 'lan', eligibility: 'automatic', local: 'interface_present' }] }))
    await flush()
    expect(text()).toContain('0a1b 2c3d 4e5f 6071')
    expect(text()).toContain('Same on the other screen?')
    expect(d.called('netEngine.join.probe')).toEqual([])
    expect(button('Connect')!.disabled).toBe(true)
    await pick('Off')
    await click(button('Connect'))
    expect(d.called('netEngine.join')).toEqual([{ ticket: LINK, access: { level: 'off' }, arrival: 'link', confirmed: id }])
  })

  it('says that a link is this computer’s own, with nothing to connect to', async () => {
    daemon(
      { devices: [device({ node: 'n1' })] },
      {
        'netEngine.join.preview': () => ({ kind: 1, name: 'Studio', own: true, destinations: [], shareable: [] }),
        'netEngine.join.check': () => Promise.reject(Object.assign(new Error('This link is damaged.'), { code: 'bad_request' }))
      }
    )
    await add()
    await click([...document.querySelectorAll<HTMLElement>('[role="radio"]')].find((item) => text(item) === 'Computer'))
    await type(typed(), LINK)
    await submit()
    await flush()
    expect(text()).toContain('This link is from this computer. Open it on the other one.')
    expect(button('Connect')).toBeUndefined()
  })

  it('an address and code are sent as the other computer reads them, and a failure says what to do', async () => {
    const d = daemon({ devices: [device({ node: 'n1' })] }, { 'netEngine.join.direct': () => ({ join: 'j1' }) })
    await add()
    await click([...document.querySelectorAll<HTMLElement>('[role="radio"]')].find((item) => text(item) === 'Computer'))
    await type(typed(), 'fd00::5')
    await type(document.querySelector<HTMLInputElement>('input[aria-label="The code it shows"]'), 'k7qm 2xpa 9rte')
    await submit()
    expect(d.called('netEngine.join.direct')).toEqual([])
    await pick('Full')
    await submit()
    expect(d.called('netEngine.join.direct')).toEqual([{ address: '[fd00::5]:47100', code: 'K7QM-2XPA-9RTE', access: { level: 'full' } }])
    await d.change({ directJoins: [{ join: 'j1', flow: 'f', address: '[fd00::5]:47100', step: 'awaiting_approval', shortId: 'a1b2c3d4e5f67890' }] })
    expect(text()).toContain('a1b2 c3d4 e5f6 7890')
    await d.change({ directJoins: [{ join: 'j1', flow: 'f', address: '[fd00::5]:47100', error: 'declined' }] } as never)
    const alert = document.querySelector('[role="alert"]')
    expect(alert).toBeTruthy()
    // A sentence, never the reason's own word.
    expect(text(alert)).toMatch(/^[A-Z].* .*\.$/)
    expect(text(alert)).not.toMatch(/declined|_/)
  })

  it('goes on with a pairing that waits for its code after a restart', async () => {
    const d = daemon({
      devices: [device({ node: 'n1', state: 'finishing', online: false, unfinished: true, linkValid: true })],
      joins: [{ invitation: 'inv-r', node: 'n1', needsCode: true, attemptsLeft: 2 }]
    } as never)
    await page()
    await type(document.querySelector<HTMLInputElement>('[aria-label^="Digit "]'), '654321')
    await click(button('Confirm'))
    expect(d.called('netEngine.join.code')).toEqual([{ invitation: 'inv-r', code: '654321' }])
  })

  it('an SSH key is trusted only by the click on the one shown, and connects the profile picked', async () => {
    const d = daemon(
      { devices: [device({ node: 'n1' })], reach: { lan: true, tailnet: false, public: [], tunnels: [] } },
      {
        'netEngine.ssh.resolve': () => ({ routeId: 'r1', user: 'me', hostname: 'box.example', port: 22, pinned: false }),
        'netEngine.ssh.probe': () => ({ keyType: 'ssh-ed25519', sha256: 'SHA256:abc', inUserKnownHosts: true }),
        'netEngine.ssh.trust': () => ({}),
        'netEngine.ssh.profiles': () => ({
          computer: 'Box',
          os: 'macos',
          profiles: [
            { selector: 'a'.repeat(26), label: 'Main', networking: true },
            { selector: 'b'.repeat(26), label: 'Work', networking: true, identity: 'ff' }
          ]
        }),
        'netEngine.ssh.connect': () => ({ node: 'n9' })
      }
    )
    await add()
    await click([...document.querySelectorAll<HTMLElement>('[role="radio"]')].find((item) => text(item) === 'Computer'))
    await type(typed(), 'me@box.example')
    await submit()
    expect(text()).toContain('SHA256:abc')
    expect(d.called('netEngine.ssh.profiles')).toEqual([])
    await click(button('Trust and continue'))
    expect(d.called('netEngine.ssh.trust')).toEqual([{ routeId: 'r1', sha256: 'SHA256:abc', host: 'box.example' }])
    await click([...document.querySelectorAll<HTMLElement>('[role="radio"]')].find((item) => text(item).startsWith('Work')))
    // What it may do here is picked once it is paired.
    expect(choice('Full')).toBeUndefined()
    await click(button('Connect'))
    expect(d.called('netEngine.ssh.connect')).toEqual([
      { routeId: 'r1', target: 'me@box.example', host: 'box.example', user: 'me', selector: 'b'.repeat(26) }
    ])
  })
})

describe('a removal on the other computers', () => {
  const line = async (fields: Partial<NetEngineRemoval>) => {
    daemon({
      devices: [device({ node: 'n1', direction: 'both' })],
      removals: [{ id: 'r1', host: 'h1', hostName: 'Office', removed: 'x1', name: 'Phone', grant: 4, state: 'waiting', ...fields }]
    })
    await page()
    const shown = [...document.querySelectorAll('.dp-note')].map((item) => item.textContent).join()
    unmount()
    return shown
  }

  // A removed device that still gets in somewhere must be said: nothing else on the page would show it.
  it('says where the device still gets in, and nothing once it is gone everywhere', async () => {
    expect(await line({ state: 'done', result: 'applied' })).toBe('')
    for (const result of ['stale', 'refused'] as const)
      expect(await line({ state: 'done', result })).toBe('Office still lets Phone in. Remove it there.')
    expect(await line({ state: 'expired' })).toContain('Remove it there.')
    for (const state of ['waiting', 'sent', 'delivered', 'quota'] as const)
      expect(await line({ state })).toBe('Office drops Phone when it’s next online.')
  })
})

describe('a device whose own side ended the pairing', () => {
  const ended = [{ node: 'n9', name: 'Laptop', at: 1, why: 'removed_there' as const }]

  it('is said once, with a way to pair again, until it is read', async () => {
    const d = daemon({ devices: [device({ node: 'n1' })], ended })
    await page()
    expect(text()).toContain('Laptop removed this computer')
    await click(button('OK'))
    expect(d.called('netEngine.ended.dismiss')).toEqual([{ node: 'n9' }])
    await click(button('Pair again'))
    expect(text()).toContain('Add a device')
  })

  it.each([
    ['declined', 'Laptop didn’t let this computer in'],
    ['link_over', 'That link doesn’t work any more. Get a new one there.'],
    ['not_reached', 'Couldn’t reach Laptop']
  ] as const)('says why a pairing asked for here never came about (%s)', async (why, line) => {
    const d = daemon({ devices: [device({ node: 'n1' })], ended: [{ ...ended[0]!, why }] })
    await page()
    expect(text()).toContain(line)
    expect(button('Try again')).toBeDefined()
    await click(button('OK'))
    expect(d.called('netEngine.ended.dismiss')).toEqual([{ node: 'n9' }])
  })

  it('is said over Add a device when it was the only one, with no button that opens what is open', async () => {
    daemon({ ended })
    await page()
    expect(text()).toContain('Laptop removed this computer')
    expect(button('Pair again')).toBeUndefined()
  })
})

describe('Report a bug in Diagnostics, which files a public issue', () => {
  afterEach(() => useBugReportStore.setState({ open: null }))

  // Each name reaches the report another way: in the line of its own, in what is wrong, and in why a way fails.
  it.each([
    ['Maya’s Laptop (work)', { unreachable: 'out' as const, online: false, state: 'offline' as const }],
    ['Maya-PC', {}]
  ])('names neither the device nor an address of it, even while the page shows them: %s', async (name, extra) => {
    const LAN6 = 'tcp://[fd12:3456:789a::42]:47100'
    daemon({
      devices: [
        device({
          node: 'n1',
          name,
          realName: 'MAYA-HOME-7',
          direction: 'both',
          route: 'tunnel',
          routeAddress: 'wss://maya.example/a/mousse-net/1',
          addresses: [LAN6, 'wss://maya.example/a/mousse-net/1'],
          routeChoice: { checks: [{ key: LAN6, failed: true, refused: true }] },
          directMisses: [{ kind: 'quic', why: 'timeout', at: 1_000, routeAddress: '[2001:db8::7]:9', reason: 'dial [2001:db8::7]:9: no answer' }],
          ...extra
        } as never)
      ]
    }, { 'bugReports.draft': ({ source }) => ({ draft: buildBugReportDraft({ ...source, kind: 'error' }), diagnostics: { logs: [] } }) })
    // The app behind Settings is inert, and so is all that it shows itself.
    await mount(createElement('div', null, createElement('div', { inert: true }, createElement(BugReportDialogHost)), createElement(EngineDevicesSection)))
    await click(button('Diagnostics'))
    await click(part('Include IP addresses'))
    const shown = text(document.querySelector('.dp-report'))
    expect(shown).toContain(name)
    expect(shown).toMatch(/fd12:3456[^]*maya\.example[^]*2001:db8/)
    await click(button('Report a bug'))
    const dialog = document.querySelector('.bug-report-overlay')
    expect(dialog?.closest('[inert]')).toBeNull()
    const sent = [...dialog!.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input:not([type=checkbox]), textarea')].map((field) => field.value).join('\n')
    expect(sent).toMatch(/Device: the other device[^]*QUIC: failed \(timeout\)/)
    expect(sent).not.toMatch(/maya|fd12|2001:db8|\.example/i)
  })
})

describe('a request that failed', () => {
  it('says why in the daemon’s words and leaves the page as it was', async () => {
    const d = daemon(
      { devices: [device({ node: 'n1' })] },
      {
        'netEngine.remove': () => {
          throw new Error('Studio couldn’t be removed. Try again.')
        }
      }
    )
    await page()
    await click(button('Remove Studio…'))
    await click(button('Remove', part('Remove Studio')))
    expect(d.called('netEngine.remove')).toHaveLength(1)
    expect(text(document.querySelector('[role="alert"]'))).toBe('Studio couldn’t be removed. Try again.')
    expect(pill('Studio')).toBeTruthy()
  })
})
