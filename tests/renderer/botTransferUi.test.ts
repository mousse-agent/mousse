// @vitest-environment jsdom
/**
 * UI tests for moving a personal bot between computers:
 * - Single computer: transfer option is completely hidden in both BotMenu and About → Runs on.
 * - Multiple computers: option shows in BotMenu and About → Runs on, marks offline/unavailable computers,
 *   asks for confirmation before transferring, updates active bot on success, and reports errors cleanly.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeBots, installPreload, summary, type FakeBots } from './fakeBotsClient'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { BotAboutPanel } = await import('../../src/renderer/components/bots/BotAboutPanel')
const { BotMenu } = await import('../../src/renderer/components/bots/BotMenu')
const { BotDialogs } = await import('../../src/renderer/components/bots/BotDialogs')
const { setBotsClient, useBotsStore } = await import('../../src/renderer/stores/botsStore')
const { useChatsStore } = await import('../../src/renderer/stores/chatsStore')

let root: Root
let host: HTMLElement
let fake: FakeBots
const botsInitial = useBotsStore.getInitialState()
const chatsInitial = useChatsStore.getInitialState()

const localBot = summary('b1', { name: 'Pip', description: 'Helps with daily tasks.' })
const remoteBot = summary('nod_laptop:b2', {
  name: 'Atlas',
  description: 'Runs on laptop.',
  lives: { node: 'nod_laptop', name: 'Laptop', level: 'full' }
})
const remoteUseOnlyBot = summary('nod_laptop:b3', {
  name: 'Reader',
  description: 'Use-only remote bot.',
  lives: { node: 'nod_laptop', name: 'Laptop' }
})

const click = async (element: Element | null | undefined) => {
  expect(element).toBeTruthy()
  await act(async () => { (element as HTMLElement).click() })
  await act(async () => {})
}

beforeEach(() => {
  window.localStorage.setItem('mousse-profile-default-mousse:bot-about-open', JSON.stringify(['setup']))
  fake = fakeBots({ bots: [localBot] })
  installPreload(fake)
  setBotsClient(fake.client)
  useBotsStore.setState({ ...botsInitial, bots: [localBot], loaded: true })
  useChatsStore.setState({ ...chatsInitial, activeBotId: localBot.id })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  setBotsClient(null)
  useBotsStore.setState(botsInitial)
  useChatsStore.setState(chatsInitial)
  window.localStorage.clear()
})

describe('personal bot transfer UI', () => {
  it('hides the transfer option completely when the user only has one computer', async () => {
    await act(async () => {
      root.render(createElement('div', null, createElement(BotMenu, { bot: localBot }), createElement(BotAboutPanel, { bot: localBot }), createElement(BotDialogs)))
    })
    await act(async () => {})

    // About → Runs on has no Computer row
    expect(host.querySelector('[data-testid="bot-about-computer"]')).toBeNull()

    // BotMenu has no Move to another computer item
    await click(host.querySelector('[aria-label="Bot menu"]'))
    const menuItems = [...host.querySelectorAll('[role="menuitem"]')].map((el) => el.textContent ?? '')
    expect(menuItems.some((text) => text.includes('Move to another computer'))).toBe(false)
  })

  it('shows computer states in About and asks for confirmation before transferring a local bot', async () => {
    const computers = [
      { id: 'this_computer', name: 'Desk' },
      { id: 'nod_laptop', name: 'Laptop' },
      { id: 'nod_mini', name: 'Mac mini', offline: true as const, unavailable: 'Mac mini is offline.' },
      { id: 'nod_studio', name: 'Studio', unavailable: 'Needs Full bot access on Studio.' }
    ]
    fake.allComputers = computers.slice(1)
    vi.mocked(fake.client.model).mockImplementation(async () => ({
      model: null,
      models: [],
      computer: 'this_computer',
      computers
    }))
    useBotsStore.setState({ allComputers: computers.slice(1), bots: [localBot] })

    await act(async () => {
      root.render(createElement('div', null, createElement(BotAboutPanel, { bot: localBot }), createElement(BotDialogs)))
    })
    await act(async () => {})

    // About → Runs on shows Computer picker with online, offline, and no-full-access states
    expect(host.querySelector('[data-testid="bot-about-computer"]')).not.toBeNull()
    await click(host.querySelector('[aria-label="Pip\'s computer"]'))
    const options = [...document.querySelectorAll('[role="option"]')]
    const laptopOpt = options.find((el) => el.textContent?.includes('Laptop'))
    const miniOpt = options.find((el) => el.textContent?.includes('Mac mini · offline'))
    const studioOpt = options.find((el) => el.textContent?.includes('Studio'))
    expect(laptopOpt?.getAttribute('aria-disabled')).not.toBe('true')
    expect(miniOpt?.getAttribute('aria-disabled')).toBe('true')
    expect(studioOpt?.getAttribute('aria-disabled')).toBe('true')

    // Picking Laptop opens confirmation dialog WITHOUT transferring yet
    await click(laptopOpt)
    expect(fake.calls.some(([name]) => name === 'transfer')).toBe(false)
    const dialog = host.querySelector('[role="dialog"]')
    expect(dialog?.textContent).toContain('Move Pip?')
    expect(dialog?.textContent).toContain('move to Laptop')

    // Cancel closes dialog without calling transfer
    await click([...dialog!.querySelectorAll('button')].find((b) => b.textContent === 'Cancel'))
    expect(host.querySelector('[role="dialog"]')).toBeNull()
    expect(fake.calls.some(([name]) => name === 'transfer')).toBe(false)

    // Pick Laptop again and confirm
    await click(host.querySelector('[aria-label="Pip\'s computer"]'))
    await click([...document.querySelectorAll('[role="option"]')].find((el) => el.textContent?.includes('Laptop')))
    const confirmDialog = host.querySelector('[role="dialog"]')!
    await click([...confirmDialog.querySelectorAll('button')].find((b) => b.textContent === 'Move bot'))

    expect(fake.calls).toContainEqual(['transfer', 'b1', 'nod_laptop'])
    expect(host.querySelector('[role="dialog"]')).toBeNull()
    expect(useChatsStore.getState().activeBotId).toBe('nod_laptop:b1')
  })

  it('shows Move to another computer in BotMenu for multi-computer setups and supports moving a remote bot to this computer', async () => {
    fake.bots = [remoteBot]
    fake.allComputers = [{ id: 'nod_laptop', name: 'Laptop' }]
    useBotsStore.setState({ bots: [remoteBot], allComputers: [{ id: 'nod_laptop', name: 'Laptop' }] })
    useChatsStore.setState({ activeBotId: remoteBot.id })

    await act(async () => {
      root.render(createElement('div', null, createElement(BotMenu, { bot: remoteBot }), createElement(BotDialogs)))
    })
    await act(async () => {})

    await click(host.querySelector('[aria-label="Bot menu"]'))
    const moveItem = [...host.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent?.includes('Move to another computer'))
    expect(moveItem).toBeTruthy()
    expect(moveItem?.getAttribute('aria-disabled')).not.toBe('true')

    await click(moveItem)
    const dialog = host.querySelector('[role="dialog"]')!
    expect(dialog.textContent).toContain('Move Atlas?')
    expect(dialog.textContent).toContain('this computer')

    await click([...dialog.querySelectorAll('button')].find((b) => b.textContent === 'Move bot'))
    expect(fake.calls).toContainEqual(['transfer', 'nod_laptop:b2', 'this_computer'])
    expect(useChatsStore.getState().activeBotId).toBe('b2')
  })

  it('greys out Move in BotMenu when a remote bot lacks Full bot access and disables Move bot when all destinations are offline', async () => {
    const offlineOnly = [{ id: 'nod_mini', name: 'Mac mini', offline: true as const, unavailable: 'Mac mini is offline.' }]
    fake.bots = [localBot, remoteUseOnlyBot]
    fake.allComputers = offlineOnly
    useBotsStore.setState({ bots: [localBot, remoteUseOnlyBot], allComputers: offlineOnly })

    // 1. Remote bot with Use-only access has Move greyed out with reason
    await act(async () => {
      root.render(createElement('div', null, createElement(BotMenu, { bot: remoteUseOnlyBot }), createElement(BotDialogs)))
    })
    await click(host.querySelector('[aria-label="Bot menu"]'))
    const greyed = [...host.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((el) => el.textContent?.includes('Move to another computer'))
    expect(greyed?.getAttribute('aria-disabled')).toBe('true')
    expect(greyed?.title).toContain('Full bot access')

    // 2. Local bot with only offline peers opens dialog with disabled Move bot button
    await act(async () => {
      root.render(createElement('div', { key: 'local' }, createElement(BotMenu, { key: localBot.id, bot: localBot }), createElement(BotDialogs)))
    })
    await click(host.querySelector('[aria-label="Bot menu"]'))
    const moveBtn = [...host.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent?.includes('Move to another computer'))
    await click(moveBtn)
    const dialog = host.querySelector('[role="dialog"]')!
    expect(dialog.textContent).toContain('No other computer is online with Full bot access')
    const submit = [...dialog.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === 'Move bot')
    expect(submit?.disabled).toBe(true)
  })

  it('shows an inline alert and keeps the dialog open if transfer fails', async () => {
    fake.allComputers = [{ id: 'nod_laptop', name: 'Laptop' }]
    useBotsStore.setState({ bots: [localBot], allComputers: [{ id: 'nod_laptop', name: 'Laptop' }] })
    vi.mocked(fake.client.transfer).mockRejectedValueOnce(new Error('Laptop went offline during move.'))

    await act(async () => {
      root.render(createElement('div', null, createElement(BotMenu, { bot: localBot }), createElement(BotDialogs)))
    })
    await click(host.querySelector('[aria-label="Bot menu"]'))
    await click([...host.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent?.includes('Move to another computer')))
    const dialog = host.querySelector('[role="dialog"]')!
    await click([...dialog.querySelectorAll('button')].find((b) => b.textContent === 'Move bot'))

    expect(host.querySelector('[role="dialog"]')).not.toBeNull()
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('Laptop went offline during move.')
    expect(useChatsStore.getState().activeBotId).toBe('b1')
  })
})
