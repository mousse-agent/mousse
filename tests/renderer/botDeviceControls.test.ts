// @vitest-environment jsdom
/**
 * The controls of which devices reach a bot, on the screens a person uses: About → Devices (each bot) and Make private
 * in the bot's menu. Each saves what was picked, and nothing else.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeBots, installPreload, summary, type FakeBots } from './fakeBotsClient'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { BotAboutPanel } = await import('../../src/renderer/components/bots/BotAboutPanel')
const { BotMenu } = await import('../../src/renderer/components/bots/BotMenu')
const { setBotsClient, useBotsStore } = await import('../../src/renderer/stores/botsStore')

let root: Root
let host: HTMLElement
const flush = async () => { for (let i = 0; i < 5; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) }) }
const click = async (element: Element | null | undefined) => { await act(async () => { (element as HTMLElement).click() }); await flush() }

beforeEach(() => {
  // Devices sits in About's Runs on section, which opens on a click: open it, as the owner had.
  window.localStorage.setItem('mousse-profile-default-mousse:bot-about-open', JSON.stringify(['setup']))
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  window.localStorage.clear()
})

describe('About → Devices', () => {
  let fake: FakeBots
  const botsInitial = useBotsStore.getInitialState()
  const bot = summary('b1', { name: 'Server keeper' })
  beforeEach(() => {
    fake = fakeBots({ bots: [bot] })
    fake.devices.b1 = {
      access: { mode: 'this_computer' },
      devices: [
        { node: 'nod_pocket', name: 'Pocket', kind: 'phone' },
        { node: 'nod_tablet', name: 'Tablet', kind: 'computer', botsOff: true }
      ]
    }
    installPreload(fake)
    setBotsClient(fake.client)
  })
  afterEach(() => {
    setBotsClient(null)
    useBotsStore.setState(botsInitial)
  })
  const show = async () => {
    await act(async () => root.render(createElement(BotAboutPanel, { bot })))
    await flush()
  }
  const toggle = (name: string) => host.querySelector<HTMLButtonElement>(`[role="switch"][aria-label="${name} reaches Server keeper"]`)
  const every = () => host.querySelector<HTMLButtonElement>('[data-testid="bot-device-every"] [role="switch"]')
  const ticks = () => [...host.querySelectorAll('[data-testid="bot-about-device"] [role="switch"]')].map((item) => item.getAttribute('aria-checked'))
  const saves = () => fake.calls.filter(([name]) => name === 'setDevices')

  it('saves each device turned on, and this computer alone once the last is off', async () => {
    await show()
    await click(toggle('Pocket'))
    expect(saves()).toEqual([['setDevices', 'b1', { mode: 'chosen', nodes: ['nod_pocket'] }]])
    await click(toggle('Tablet'))
    expect(saves().at(-1)).toEqual(['setDevices', 'b1', { mode: 'chosen', nodes: ['nod_pocket', 'nod_tablet'] }])
    expect(ticks()).toEqual(['true', 'true'])
    // Each save says which devices the page showed, so nothing of any other one changes.
    expect(vi.mocked(fake.client.setDevices).mock.lastCall?.[2]).toEqual({ listed: ['nod_pocket', 'nod_tablet'] })
    await click(toggle('Pocket'))
    await click(toggle('Tablet'))
    expect(saves().at(-1)).toEqual(['setDevices', 'b1', { mode: 'this_computer' }])
    expect(ticks()).toEqual(['false', 'false'])
  })

  it('All my devices is saved as one choice; turned off, the devices that reach the bot keep it', async () => {
    fake.devices.b1 = { access: { mode: 'every_device', except: ['nod_spare'] }, devices: [...fake.devices.b1!.devices, { node: 'nod_laptop', name: 'Laptop', kind: 'computer' }, { node: 'nod_spare', name: 'Spare', kind: 'computer' }] }
    await show()
    expect(every()?.getAttribute('aria-checked')).toBe('true')
    expect(ticks()).toEqual([])
    expect(host.querySelector('[data-testid="bot-device-every"]')?.textContent).toContain('not Spare')
    await click(every())
    // Tablet's bots are Off and Spare was taken out: neither is turned on by this.
    expect(saves().at(-1)).toEqual(['setDevices', 'b1', { mode: 'chosen', nodes: ['nod_pocket', 'nod_laptop'] }])
    expect(ticks()).toEqual(['true', 'false', 'true', 'false'])
    await click(every())
    expect(saves().at(-1)).toEqual(['setDevices', 'b1', { mode: 'every_device' }])
  })

  it('a refused change goes back to what was saved and says why', async () => {
    await show()
    vi.mocked(fake.client.setDevices).mockRejectedValueOnce({ code: 'forbidden', message: 'Change which devices reach a bot on its own computer.' })
    await click(toggle('Pocket'))
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('Change which devices reach a bot on its own computer.')
    expect(ticks()).toEqual(['false', 'false'])
  })

  it('with an older service, which has no such choice, shows no row', async () => {
    vi.mocked(fake.client.devices).mockRejectedValueOnce({ code: 'unknown_method', message: 'Unknown method' })
    await show()
    expect(host.querySelector('[data-testid="bot-about-devices"]')).toBeNull()
    expect(host.querySelector('[role="alert"]')).toBeNull()
  })
})

describe('Make private in the bot\'s menu', () => {
  let fake: FakeBots
  const botsInitial = useBotsStore.getInitialState()
  afterEach(() => {
    setBotsClient(null)
    useBotsStore.setState(botsInitial)
  })
  /** The bot's menu and its About, both reading the bot from the list, as the chat header and About do. */
  function Bot() {
    const bot = useBotsStore((state) => state.bots.find((entry) => entry.id === 'b1'))
    // The store is emptied after each test, before the root unmounts.
    if (!bot) return null
    return createElement('div', null, createElement(BotMenu, { bot }), createElement(BotAboutPanel, { bot }))
  }
  const show = async (reach?: 'chosen' | 'this_computer') => {
    const bot = summary('b1', { name: 'Server keeper', ...(reach ? { reach } : {}) })
    fake = fakeBots({ bots: [bot] })
    if (reach) fake.devices.b1 = { access: reach === 'chosen' ? { mode: 'chosen', nodes: ['nod_pocket'] } : { mode: 'this_computer' }, devices: [{ node: 'nod_pocket', name: 'Pocket', kind: 'phone' }] }
    installPreload(fake)
    setBotsClient(fake.client)
    useBotsStore.setState({ bots: [bot] })
    await act(async () => root.render(createElement(Bot)))
    await flush()
  }
  const items = async () => {
    await click(host.querySelector('[aria-label="Bot menu"]'))
    const names = [...host.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent)
    await act(async () => { host.querySelector('.bot-menu-root')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    return names
  }
  const pocket = () => host.querySelector('[role="switch"][aria-label="Pocket reaches Server keeper"]')!.getAttribute('aria-checked')

  it('saves this computer alone in one click, and About and the menu follow', async () => {
    await show('chosen')
    expect(pocket()).toBe('true')
    await click(host.querySelector('[aria-label="Bot menu"]'))
    await click([...host.querySelectorAll('[role="menuitem"]')].find((item) => item.textContent === 'Make private'))
    expect(fake.calls.filter(([name]) => name === 'setDevices')).toEqual([['setDevices', 'b1', { mode: 'this_computer' }]])
    expect(useBotsStore.getState().bots[0]?.reach).toBe('this_computer')
    expect(pocket()).toBe('false')
    expect(await items()).not.toContain('Make private')
  })
})
