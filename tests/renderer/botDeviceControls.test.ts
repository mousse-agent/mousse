// @vitest-environment jsdom
/**
 * A bot is private or not: the one entry in its menu turns it round, and saves nothing else.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeBots, installPreload, summary, type FakeBots } from './fakeBotsClient'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { BotMenu } = await import('../../src/renderer/components/bots/BotMenu')
const { setBotsClient, useBotsStore } = await import('../../src/renderer/stores/botsStore')

let root: Root
let host: HTMLElement
const flush = async () => { for (let i = 0; i < 5; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) }) }
const click = async (element: Element | null | undefined) => { await act(async () => { (element as HTMLElement).click() }); await flush() }

beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  window.localStorage.clear()
})

describe('a bot that is private or not', () => {
  let fake: FakeBots
  const botsInitial = useBotsStore.getInitialState()
  afterEach(() => {
    setBotsClient(null)
    useBotsStore.setState(botsInitial)
  })
  /** The bot's menu, reading the bot from the list, as the chat header does. */
  function Bot() {
    const bot = useBotsStore((state) => state.bots.find((entry) => entry.id === 'b1'))
    // The store is emptied after each test, before the root unmounts.
    return bot ? createElement(BotMenu, { bot }) : null
  }
  /** Opens the menu and presses `label`. */
  const press = async (label: string) => {
    await click(host.querySelector('[aria-label="Bot menu"]'))
    await click([...host.querySelectorAll('[role="menuitem"]')].find((item) => item.textContent === label))
  }

  it('one press makes it private, and the same entry shows it on the other devices again', async () => {
    const bot = summary('b1', { name: 'Server keeper', reach: 'every_device' })
    fake = fakeBots({ bots: [bot] })
    installPreload(fake)
    setBotsClient(fake.client)
    useBotsStore.setState({ bots: [bot] })
    await act(async () => root.render(createElement(Bot)))
    await flush()
    const saves = () => fake.calls.filter(([name]) => name === 'setDevices')
    await press('Make private')
    expect(saves()).toEqual([['setDevices', 'b1', { mode: 'this_computer' }]])
    await press('Show on my other devices')
    expect(saves().at(-1)).toEqual(['setDevices', 'b1', { mode: 'every_device' }])
    // Shown again, it still takes no messages from other computers' bots: that has its own switch.
    expect(fake.calls.filter(([name]) => name === 'setOffers')).toEqual([['setOffers', 'b1', false]])
  })
})
