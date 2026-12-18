// @vitest-environment jsdom
/**
 * The one ask card (Path step 3): a bot's ask in its message (bot-ui §4.5, Bot Phase 1 §5.4, §5.11): "<name> wants
 * to <title>", the note, Not now and Allow, then one line. An `export_memory` ask's Allow picks a folder and saves the
 * memory there through `bots.memory.export`. Needs you renders every ask through the same card, as a row.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BotAskCard as Ask } from '../../src/shared/bots/personal/chat'
import { fakeBots, installPreload, message, summary, type FakeBots } from './fakeBotsClient'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../../src/renderer/components/editors/MarkdownPreview', async () => {
  const { createElement: h } = await import('react')
  return { MarkdownPreview: ({ value, className }: { value: string; className?: string }) => h('div', { className }, value) }
})

// The chat's composer pulls in the microphone's audio worklets, which jsdom does not have; these tests never record.
vi.mock('../../src/renderer/dictation/microphone', () => ({}))

const { BotAsk, askAnswerLine } = await import('../../src/renderer/components/asks/AskCard')
const { BotChatView } = await import('../../src/renderer/components/bots/BotChatView')
const { setBotsClient, useBotsStore } = await import('../../src/renderer/stores/botsStore')

let root: Root
let host: HTMLElement
let fake: FakeBots
let pickFolder: ReturnType<typeof vi.fn>
const botsInitial = useBotsStore.getInitialState()
const ask = (over: Partial<Ask> = {}): Ask => ({ askId: 'k1', title: 'use files on this computer', note: "Read and change any file or folder, except Mousse's own data.", status: 'open', ...over })
const button = (label: string) => [...host.querySelectorAll<HTMLButtonElement>('button')].find((element) => element.textContent === label)
const click = async (element: Element | undefined) => { await act(async () => { (element as HTMLElement).click() }); await act(async () => {}) }

beforeEach(() => {
  fake = fakeBots()
  pickFolder = vi.fn(async () => '/home/me/Backups')
  installPreload(fake, { dialog: { pickFolder } })
  setBotsClient(fake.client)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  setBotsClient(null)
  useBotsStore.setState(botsInitial)
})

describe('in the chat', () => {
  const bot = summary('b1', { name: 'Notes tidier', state: 'needs_you', stateText: 'Wants to use files on this computer' })
  async function show(card: Ask) {
    fake.bots = [bot]
    fake.chats.b1 = [message(1, { text: 'Can I?', ask: card })]
    await act(async () => { await useBotsStore.getState().loadChat('b1') })
    act(() => root.render(createElement(BotChatView, { bot })))
  }

  it('a destructive command offers Allow once, Allow Full commands and Not now; each sends its own answer', async () => {
    const command = ask({ title: 'run `rm -rf /home/me/site`', note: 'It deletes /home/me/site, outside the bot’s folders.', once: true })
    await show(command)
    expect(button('Allow')).toBeUndefined()
    await click(button('Allow once'))
    expect(fake.calls).toContainEqual(['answer', 'b1', 'k1', 'allow_once'])
    act(() => root.unmount())
    root = createRoot(host)
    fake.calls.length = 0
    await show(command)
    await click(button('Allow Full commands'))
    expect(fake.calls).toContainEqual(['answer', 'b1', 'k1', 'allow'])
  })
})
