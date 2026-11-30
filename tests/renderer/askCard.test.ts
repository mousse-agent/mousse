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

describe('an open ask', () => {
  it('names the bot and what it wants, with the note and two answers', () => {
    act(() => root.render(createElement(BotAsk, { botName: 'Notes tidier', ask: ask(), onAnswer: () => undefined })))
    expect(host.querySelector('.ask-card-title')?.textContent).toBe('Notes tidier wants to use files on this computer')
    expect(host.querySelector('.ask-card-title strong')?.textContent).toBe('use files on this computer')
    expect(host.querySelector('.ask-card-note')?.textContent).toBe("Read and change any file or folder, except Mousse's own data.")
    expect([...host.querySelectorAll('.ask-card-actions button')].map((element) => element.textContent)).toEqual(['Not now', 'Allow'])
  })

  it('leaves out an empty note', () => {
    act(() => root.render(createElement(BotAsk, { botName: 'Bot', ask: ask({ note: '' }), onAnswer: () => undefined })))
    expect(host.querySelector('.ask-card-note')).toBeNull()
  })

  it('answers Allow and Not now', async () => {
    const onAnswer = vi.fn()
    act(() => root.render(createElement(BotAsk, { botName: 'Bot', ask: ask(), onAnswer })))
    await click(button('Allow'))
    await click(button('Not now'))
    expect(onAnswer.mock.calls).toEqual([['allow'], ['not_now']])
  })

  it('an MCP server still loading its tools: Allow is off, Not now works; once filled in, Allow is on and the tools show', async () => {
    const onAnswer = vi.fn()
    const loading = ask({ title: 'use your GitHub tools', note: 'GitHub is still starting, so its tools aren\'t listed yet. Allow turns on once they are.', loading: true })
    act(() => root.render(createElement(BotAsk, { botName: 'Kai', ask: loading, onAnswer })))
    expect(button('Allow')!.disabled).toBe(true)
    expect(button('Allow')!.title).toBe('Its tools are still loading')
    expect(host.querySelector('.ask-card-details')).toBeNull()
    await click(button('Not now'))
    expect(onAnswer.mock.calls).toEqual([['not_now']])
    const filled = ask({ title: 'use your GitHub tools', note: 'GitHub says some of these tools can change things.', details: { summary: '2 tools', items: ['create_issue', 'list_issues'], more: '1 more of GitHub\'s tools can\'t be used by a bot.' } })
    act(() => root.render(createElement(BotAsk, { botName: 'Kai', ask: filled, onAnswer })))
    expect(button('Allow')!.disabled).toBe(false)
    expect([...host.querySelectorAll('.ask-card-details p')].map((element) => element.textContent)).toEqual(['create_issue, list_issues', '1 more of GitHub\'s tools can\'t be used by a bot.'])
  })
})

describe('an answered ask', () => {
  it('becomes one line', () => {
    act(() => root.render(createElement(BotAsk, { botName: 'Bot', ask: ask({ status: 'allowed' }), onAnswer: () => undefined })))
    expect(host.querySelector('.ask-card')).toBeNull()
    expect(host.querySelector('.ask-card-answer')?.textContent).toBe('Allowed: use files on this computer')
    expect(host.querySelector('.ask-card-answer svg')).not.toBeNull()
  })

  it('says when a command was allowed once', () => {
    expect(askAnswerLine(ask({ title: 'run `rm -rf x`', status: 'allowed', once: true, allowedOnce: true }), true)).toBe('Allowed once: run `rm -rf x`')
  })

  it('says how many pieces of work carry on, and words Not now and withdrawn', () => {
    // A limit the owner's work waits on: Allow carries that work on now, and says how many when it was several.
    expect(askAnswerLine(ask({ status: 'allowed', title: 'take up to 40 steps per run', carriesOn: true, carried: 3 }), true)).toBe('Allowed: take up to 40 steps per run. 3 pieces of work carry on now.')
    expect(askAnswerLine(ask({ status: 'not_now' }))).toBe('Not now: use files on this computer')
    expect(askAnswerLine(ask({ status: 'withdrawn' }))).toBe('No longer needed: use files on this computer')
  })

  it('says what Allow did for a run’s permission: the work carries on, the next run has it, or nothing is running', () => {
    // The work that asked is still running or waiting: it continues with the permission.
    expect(askAnswerLine(ask({ status: 'allowed', title: 'run commands', carriesOn: true }), true)).toBe('Allowed: run commands. It carries on with this now.')
    // It ended, and other work runs: the next run has it.
    expect(askAnswerLine(ask({ status: 'allowed', title: 'run commands' }), true)).toBe('Allowed: run commands. It uses it from the next run.')
    // Nothing of the bot was running or waiting.
    expect(askAnswerLine(ask({ status: 'allowed', title: 'run commands', idle: true }), true)).toBe('Allowed: run commands. Nothing is running now; it has this from now on.')
  })
})

describe('in the chat', () => {
  const bot = summary('b1', { name: 'Notes tidier', state: 'needs_you', stateText: 'Wants to use files on this computer' })
  async function show(card: Ask) {
    fake.bots = [bot]
    fake.chats.b1 = [message(1, { text: 'Can I?', ask: card })]
    await act(async () => { await useBotsStore.getState().loadChat('b1') })
    act(() => root.render(createElement(BotChatView, { bot })))
  }

  it('answers from the quick replies, then says so in a quiet line with what Allow did on hover', async () => {
    await show(ask())
    await click(button('Allow'))
    expect(fake.calls).toContainEqual(['answer', 'b1', 'k1', 'allow'])
    const line = host.querySelector('.bot-system-line')!
    expect(line.textContent).toBe('You let Notes tidier use files on this computer')
    expect(line.getAttribute('title')).toBe('Allowed: use files on this computer')
    expect(host.querySelector('.bot-ask-buttons')).toBeNull()
  })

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

  it('exports the memory to the folder picked, then closes the ask', async () => {
    await show(ask({ kind: 'export_memory', title: 'save its memory to a folder', note: 'You pick the folder. Nothing else changes.' }))
    await click(button('Allow'))
    expect(pickFolder).toHaveBeenCalledTimes(1)
    expect(fake.calls).toContainEqual(['exportMemory', 'b1', '/home/me/Backups'])
    expect(fake.calls).toContainEqual(['answer', 'b1', 'k1', 'allow'])
    expect(fake.calls.findIndex(([name]) => name === 'exportMemory')).toBeLessThan(fake.calls.findIndex(([name]) => name === 'answer'))
    expect(host.querySelector('.bot-system-line')?.getAttribute('title')).toBe('Saved its memory to the folder you picked')
  })

  it('keeps the export ask open when no folder is picked', async () => {
    pickFolder.mockResolvedValueOnce(null)
    await show(ask({ kind: 'export_memory', title: 'save its memory to a folder' }))
    await click(button('Allow'))
    expect(fake.calls.some(([name]) => name === 'exportMemory' || name === 'answer')).toBe(false)
    expect(host.querySelector('.bot-ask-buttons')).not.toBeNull()
  })

  it('does nothing but answer for Not now on an export ask', async () => {
    await show(ask({ kind: 'export_memory', title: 'save its memory to a folder' }))
    await click(button('Not now'))
    expect(pickFolder).not.toHaveBeenCalled()
    expect(fake.calls).toContainEqual(['answer', 'b1', 'k1', 'not_now'])
  })

  it('keeps Allow off, with why, once the service refuses it ("Use your threads" from a device below Full access); Not now still works', async () => {
    vi.mocked(fake.client.answer).mockRejectedValueOnce(new Error('Allow this on the computer.'))
    await show(ask({ title: 'use your threads' }))
    await click(button('Allow'))
    expect(button('Allow')?.disabled).toBe(true)
    expect(button('Allow')?.title).toBe('Allow this on the computer.')
    await click(button('Not now'))
    expect(fake.calls).toContainEqual(['answer', 'b1', 'k1', 'not_now'])
  })

  it('keeps Allow off while an MCP ask’s tools are still loading', async () => {
    await show(ask({ loading: true }))
    expect(button('Allow')?.disabled).toBe(true)
    expect(button('Allow')?.title).toBe('Its tools are still loading')
  })
})

describe('in Needs you', () => {
  it('is a row: the line, Allow as its one action, and Not now with the rest in "…"', async () => {
    const { AskCard } = await import('../../src/renderer/components/asks/AskCard')
    const onAnswer = vi.fn()
    const onOpen = vi.fn()
    act(() => root.render(createElement(AskCard, {
      layout: 'row', line: 'Wants your approval', lineText: 'Wants your approval', onAnswer,
      row: { name: 'Lint sweep', key: 'job:j2', kind: 'job', onOpen, menu: [{ label: 'Open thread', onSelect: () => undefined }] }
    })))
    expect(host.querySelector('[data-key="job:j2"] .automation-row-meta')?.textContent).toBe('Wants your approval')
    await click(host.querySelector('[data-testid="automation-ask-allow"]') ?? undefined)
    expect(onAnswer).toHaveBeenCalledWith('allow')
    await click(host.querySelector('.automation-row-main') ?? undefined)
    expect(onOpen).toHaveBeenCalledTimes(1)
    await click(host.querySelector('[aria-label="More actions for Lint sweep"]') ?? undefined)
    expect([...document.querySelectorAll('[role="menuitem"]')].map((entry) => entry.textContent)).toEqual(['Not now', 'Open thread'])
  })
})
