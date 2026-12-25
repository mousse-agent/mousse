// @vitest-environment jsdom
/**
 * Settings → Devices of another of the owner's computers, picked in the page's own "Applying settings for": the picker
 * lists the ones whose lists said that they have this page, and every question and change goes to the picked computer,
 * never to this one. The page is mounted as a person uses it, with only the daemon stubbed.
 */
import { act, createElement } from 'react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { PeopleView } from '../../src/shared/people'
import { button, click, daemon, device, flush, mount, person, text, tick, unmount, whose } from './devicesHarness'

const { DevicesSettings } = await import('../../src/renderer/components/netEngine/DevicesSettings')
const { takeComputerStatus } = await import('../../src/renderer/lib/computers')
const { useComputerProjectsStore } = await import('../../src/renderer/lib/computerProjects')

const ONLINE = { kind: 'online', since: 0, revision: 1, links: { out: 'ready', in: true }, facts: { calls: true, accepted: true } }
const COMPUTERS = [device({ node: 'nod_mac', name: 'Mac mini' }), device({ node: 'nod_old', name: 'Old PC' }), device({ node: 'nod_ravi', name: 'Ravi’s desk' })]
COMPUTERS[2]!.access.there = { kind: 'level', level: 'read', isMe: false, raise: ['full'], ask: { state: 'none' } }

/** The people of Mac mini. This computer is one of its owner's. */
const people = (): PeopleView => ({
  people: [
    { id: 'me', name: 'Me', level: 'full', projects: null, devices: [{ device: 'nod_pc', name: 'PC', kind: 'computer', direction: 'both', online: true, caller: true }] },
    person('p-ravi', 'Ravi', ['Ravi’s laptop'], { projects: ['app'] })
  ],
  unplaced: [{ device: 'nod_tab', name: 'Tablet', kind: 'phone', direction: 'in', online: false, level: 'read' }],
  tickable: [{ id: 'app', name: 'App' }, { id: 'site', name: 'Site' }],
  mayChange: true
})

let view: PeopleView
let page: ReturnType<typeof daemon>
const lists = (devices: string) =>
  useComputerProjectsStore.setState({
    lists: Object.fromEntries(['nod_mac', 'nod_old', 'nod_ravi'].map((node) => [node, { node, kind: 'ready', revision: 1, live: true, ...(node === 'nod_old' ? {} : { devices }) }])) as never
  })

beforeEach(() => {
  view = people()
  const there = () => view
  page = daemon({ devices: COMPUTERS }, {
    'people.list': (params) => (params.node ? view : { ...people(), people: people().people.slice(0, 1), unplaced: [] }),
    'people.place': () => (view = { ...view, unplaced: [] }),
    'people.change': there,
    'people.remove': there,
    'bridge.nodes': () => ({ nodes: COMPUTERS.map(({ node, name }) => ({ node, name, self: false, revoked: false, caps: ['read'], kind: 'computer', state: 'open', source: 'engine', computerStatus: ONLINE })) })
  })
  // What each computer's lists said: Old PC's don't name this page (older Mousse).
  lists('d1')
})
afterEach(unmount)

const options = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')]
const openPicker = () => click(document.querySelector<HTMLElement>('[role="combobox"][aria-label="Computer"]'))
/** Shows the page, then picks Mac mini in it. */
const pick = async () => {
  await mount(createElement(DevicesSettings))
  await openPicker()
  await click(options().find((option) => option.textContent?.startsWith('Mac mini')))
}
const sent = (method: string) => page.called(method)
/** The one press that says the tablet is mine. */
const mine = () => [...(remote()?.querySelectorAll<HTMLElement>('[role="radio"]') ?? [])].find((item) => text(item) === 'Mine')
const remote = () => document.querySelector('[data-remote-devices="nod_mac"]')

describe('Settings → Devices of another computer', () => {
  it('is offered only where this computer has Full', async () => {
    await mount(createElement(DevicesSettings))
    await openPicker()
    const names = options().map((option) => text(option))
    expect(names.some((name) => name.startsWith('Mac mini'))).toBe(true)
    expect(names.find((name) => name.startsWith('Old PC'))).toContain('needs update')
    expect(names.some((name) => name.startsWith('Ravi’s desk'))).toBe(false)
  })

  it('places, changes and removes on that computer', async () => {
    await pick()
    await click(mine())
    expect(sent('people.place')).toEqual([{ node: 'nod_mac', device: 'nod_tab', whose: 'me' }])

    await click(document.querySelector<HTMLElement>('button[title^="Ravi: "]'))
    await click(tick('Site', remote()!))
    expect(sent('people.ends').at(-1)).toEqual({ node: 'nod_mac', change: { person: 'p-ravi', level: 'read', projects: ['app', 'site'] } })
    await click(button('Save'))
    expect(sent('people.change')).toEqual([{ node: 'nod_mac', person: 'p-ravi', level: 'read', projects: ['app', 'site'] }])

    await click(document.querySelector<HTMLElement>('[data-device-node="Ravi’s laptop"]'))
    await click(button('Whose is it…'))
    await whose({ name: 'Asha', level: 'Off' }, remote())
    await click(button('Save'))
    expect(sent('people.place').at(-1)).toEqual({ node: 'nod_mac', device: 'Ravi’s laptop', whose: { name: 'Asha', level: 'off' } })

    await click(button('Remove…'))
    await click(button('Remove'))
    expect(sent('people.remove')).toEqual([{ node: 'nod_mac', device: 'Ravi’s laptop' }])
  })

  it.each<[string, () => void, string]>([
    ['its owner alone changes it', () => { view = { ...view, mayChange: false }; lists('d2') }, 'Only the owner of Mac mini changes this.'],
    ['it is out of reach', () => takeComputerStatus({ node: 'nod_mac', status: { ...ONLINE, kind: 'offline', revision: 2 } } as never), 'Mac mini is offline']
  ])('shows the people and changes nothing while %s', async (_what, before, line) => {
    await pick()
    await act(async () => before())
    await flush()
    expect(text(remote())).toContain(line)
    expect(text(remote())).toContain('Ravi')
    expect(mine()).toBeUndefined()
    await click(document.querySelector<HTMLElement>('button[title^="Ravi: "]'))
    expect(tick('Site', remote()!)?.disabled).toBe(true)
    expect(button('Remove Ravi…')).toBeUndefined()
  })
})
