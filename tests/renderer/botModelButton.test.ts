// @vitest-environment jsdom
/**
 * A bot's model button in its chat header: the logo of the provider it talks on, ringed by the usage left as the
 * service keeps it, following each reading the service pushes, asking for the 5-minute refresh only while it shows a
 * ring, and opening the bot's four model rows. A bot of another computer rings what that computer tells (`bots:usage`).
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { fakeBots, installPreload, summary, type FakeBots } from './fakeBotsClient'
import { clearPrivateBotDrafts } from '../../src/renderer/components/bots/privateBotDrafts'
import { setAnimationSpeed } from '../../src/renderer/lib/motion'
import type { ProviderUsage } from '../../src/shared/providerAuth'
import type { BotTalkUsage, BotTalkUsageEvent } from '../../src/shared/bots/personal/talkUsage'
import { useProviderSnapshotsStore } from '../../src/renderer/lib/providerSnapshots'
import { useComputerProjectsStore } from '../../src/renderer/lib/computerProjects'
import { useComputersStore } from '../../src/renderer/lib/computers'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { model, snapshot } from '../providerSnapshotFixture'
import { remoteUsageReading } from '../../src/renderer/components/bots/botUsageRing'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../../src/renderer/components/chats/ChatResourcesPanel', () => ({ ChatResourcesPanel: () => null }))
vi.mock('../../src/renderer/components/chats/NetworkTranscript', () => ({ NetworkTranscript: () => null }))
vi.mock('../../src/renderer/components/chats/NetworkChatActions', () => ({ NetworkChatActions: () => null }))
vi.mock('../../src/renderer/components/chats/NetworkTaskPicker', () => ({ NetworkTaskPicker: () => null }))
vi.mock('../../src/renderer/components/ComposerQuestionModal', () => ({ ComposerQuestionModal: () => null }))
vi.mock('../../src/renderer/dictation/microphone', () => ({}))

const { ChatWorkspace } = await import('../../src/renderer/components/chats/ChatWorkspace')
const { useChatsStore } = await import('../../src/renderer/stores/chatsStore')
const { setBotsClient, useBotsStore } = await import('../../src/renderer/stores/botsStore')
const { clearBotLiveReplies } = await import('../../src/renderer/stores/botLiveReplies')

let root: Root
let host: HTMLElement
let fake: FakeBots
let pushed: Array<(event: { usage: ProviderUsage }) => void>
let watchUsage: ReturnType<typeof vi.fn>
const chatsInitial = useChatsStore.getInitialState()
const botsInitial = useBotsStore.getInitialState()

const SONNET = 'claude-sonnet-5-5'
const providers = [{ id: 'claude', instanceId: 'claude', label: 'Claude', models: [{ id: SONNET, label: 'Sonnet 5.5' }, { id: 'claude-opus-5-5', label: 'Opus 5.5' }] }]
const rows = { talk: { instanceId: 'claude', model: SONNET }, light: null, medium: { instanceId: 'claude', model: SONNET }, hard: { instanceId: 'claude', model: 'claude-opus-5-5' } }
/** What the bot's computer offers (`bots.model.get`); a test changes it as that computer's models change. */
/** The bot's rows as that computer answers them. */
let shownRows: typeof rows | (Omit<typeof rows, 'talk'> & { talk: { instanceId: string; model: string; effort?: string } }) = rows
let offer: Array<{ id: string; instanceId: string; label: string; models: Array<{ id: string; label: string; efforts?: string[] }> }> = providers
const pooled = (left: number): ProviderUsage => ({
  id: 'claude-subscription', label: 'Claude subscription', status: 'available', windows: [], readAt: new Date().toISOString(),
  accounts: [{ id: 'a', label: 'a', windows: [{ id: 'five_hour', label: '5-hour', remainingPercent: left }] }]
})

const button = () => host.querySelector<HTMLButtonElement>('[data-mousse="chat-header"] .bot-header-model')
const ring = () => button()?.querySelector('svg[data-usage-level]')
const settle = async () => { for (let turn = 0; turn < 5; turn += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) }) }

async function open(cached: ProviderUsage | undefined, bot = summary('pip', { name: 'Pip' })) {
  fake = fakeBots()
  fake.client.model = vi.fn(async () => ({ model: SONNET, models: [], computer: 'this_computer', computers: [{ id: 'this_computer', name: 'Desk' }], providers: offer, slots: shownRows })) as never
  pushed = []
  watchUsage = vi.fn(async () => ({ watched: true }))
  installPreload(fake, { providers: {
    usageSlots: async () => ({ slots: [{ id: 'claude-subscription', label: 'Claude subscription', instanceId: 'claude', ...(cached ? { cached } : {}) }] }),
    watchUsage,
    onUsage: (listener: (event: { usage: ProviderUsage }) => void) => { pushed.push(listener); return () => { pushed = pushed.filter((entry) => entry !== listener) } }
  } })
  setBotsClient(fake.client)
  fake.bots = [bot]
  await act(async () => useChatsStore.getState().activate('p1'))
  await act(async () => root.render(createElement(ChatWorkspace)))
  await act(async () => useChatsStore.getState().openBot(bot.id))
  await settle()
}

beforeEach(() => {
  offer = providers
  shownRows = rows
  vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  setAnimationSpeed('off')
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.restoreAllMocks()
  setBotsClient(null)
  clearBotLiveReplies()
  clearPrivateBotDrafts()
  useChatsStore.setState(chatsInitial)
  useBotsStore.setState(botsInitial)
  useProviderSnapshotsStore.setState({ profileId: null, scopes: {} })
  useComputerProjectsStore.setState({ lists: {} })
  useComputersStore.setState({ statuses: {} })
  setAnimationSpeed('normal')
})

it('rings the provider by the usage the CLI API proxy reports, follows each pushed reading, and asks for the refresh', async () => {
  await open(pooled(72))
  expect(button()?.title).toMatch(/^5-hour.*72% left\n1 of 1 accounts active$/)
  expect(ring()?.getAttribute('data-usage-level')).toBe('plenty')
  expect(watchUsage).toHaveBeenCalledWith('claude-subscription')
  // It sits just before the side-panel button.
  expect(button()?.closest('.bot-model-root')?.nextElementSibling?.getAttribute('aria-label')).toMatch(/side panel/)
  await act(async () => { for (const listener of pushed) listener({ usage: pooled(8) }) })
  expect(button()?.title).toMatch(/8% left/)
  expect(ring()?.getAttribute('data-usage-level')).not.toBe('plenty')
})

it('shows no ring for Claude without the proxy\'s numbers, and asks for no refresh', async () => {
  await open({ id: 'claude-subscription', label: 'Claude subscription', status: 'available', readAt: new Date().toISOString(), windows: [{ id: 'five_hour', label: '5-hour', remainingPercent: 50 }] })
  expect(button()?.title).toBe('No usage info')
  expect(ring()).toBeNull()
  expect(watchUsage).not.toHaveBeenCalled()
})

it('opens the bot\'s four model rows, each on its model', async () => {
  await open(undefined)
  // Nothing kept yet: it asks for a reading, and shows no ring meanwhile.
  expect(watchUsage).toHaveBeenCalledWith('claude-subscription')
  expect(ring()).toBeNull()
  await act(async () => button()!.click())
  const menu = host.querySelector<HTMLElement>('[role="dialog"][aria-label="Pip\'s models"]')!
  expect([...menu.querySelectorAll('.bot-model-row-label')].map((label) => label.textContent)).toEqual(['Talk', 'Light work', 'Medium work', 'Hard work'])
  expect(menu.textContent).toMatch(/Sonnet 5\.5.*Same as.*Sonnet 5\.5.*Opus 5\.5/)
  await act(async () => { document.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })) })
  await settle()
  expect(host.querySelector('[role="dialog"][aria-label="Pip\'s models"]')).toBeNull()
})

/** Pip, living on the owner's laptop, as `bots.remote.list` names it here. */
const remotePip = (level: 'use' | 'full') => summary('n_laptop:b_pip', { name: 'Pip', lives: { node: 'n_laptop', name: 'Laptop', level } })

/** What the laptop tells of the provider Pip talks on there: its 5-hour limit with `left` percent left. */
const told = (left: number, extra: Partial<BotTalkUsage> = {}): BotTalkUsageEvent => ({
  botId: 'n_laptop:b_pip',
  usage: { state: 'shown', provider: 'claude', limits: [{ label: '5-hour', left }], readAt: new Date().toISOString(), ...extra }
})

it('with Full bot access there, a bot of another computer rings what its computer tells, never this computer\'s own reading, and follows each update', async () => {
  // This computer's own Claude reading (72% left) is of other sign-ins: the laptop's bot never shows it.
  await open(pooled(72), remotePip('full'))
  expect(watchUsage).not.toHaveBeenCalled()
  // Nothing told yet: no ring, and it says so.
  expect(ring()).toBeNull()
  expect(button()?.title).toBe('Reading usage…')
  await act(async () => fake.emit.usage(told(31, { accounts: { active: 2, total: 3 } })))
  expect(button()?.title).toMatch(/^5-hour: 31% left\n2 of 3 accounts active$/)
  expect(button()?.title).not.toMatch(/72%/)
  expect(ring()?.getAttribute('data-usage-level')).toBe('getting-low')
  // The next reading there replaces it.
  await act(async () => fake.emit.usage(told(6)))
  expect(button()?.title).toBe('5-hour: 6% left')
  expect(ring()?.getAttribute('data-usage-level')).toBe('critical')
  // A read there that failed with nothing before it, and a computer from before this: no ring, saying why.
  await act(async () => fake.emit.usage({ botId: 'n_laptop:b_pip', usage: { state: 'read_failed', provider: 'claude' } }))
  expect(ring()).toBeNull()
  expect(button()?.title).toBe("Couldn't read usage on Laptop")
  await act(async () => fake.emit.usage({ botId: 'n_laptop:b_pip', usage: null }))
  expect(button()?.title).toBe('Update Mousse on Laptop to see usage')
})

it('with Full bot access there, a bot of another computer opens its rows read from there, and a pick is saved there by its qualified id', async () => {
  await open(pooled(72), remotePip('full'))
  expect(fake.client.model).toHaveBeenCalledWith('n_laptop:b_pip')
  await act(async () => button()!.click())
  const menu = host.querySelector<HTMLElement>('[role="dialog"][aria-label="Pip\'s models"]')!
  expect([...menu.querySelectorAll('.bot-model-row-label')].map((label) => label.textContent)).toEqual(['Talk', 'Light work', 'Medium work', 'Hard work'])
  await act(async () => menu.querySelector<HTMLButtonElement>('[aria-label^="Pip\'s Talk model"]')!.click())
  const opus = [...document.querySelectorAll<HTMLElement>('.composer-model-picker-shell [role="option"]')].find((option) => option.textContent?.includes('Opus 5.5'))!
  await act(async () => opus.click())
  await settle()
  expect(fake.calls).toContainEqual(['setSlots', 'n_laptop:b_pip', { slots: { talk: { instanceId: 'claude', model: 'claude-opus-5-5' } } }])
})

it('with Use bot access there, its button rings what its computer tells and says why its models can\'t be changed, reading and opening nothing', async () => {
  await open(pooled(72), remotePip('use'))
  expect(button()?.getAttribute('aria-disabled')).toBe('true')
  // Until its computer tells anything, the greyed button alone.
  expect(button()?.title).toBe('Needs Full bot access on Laptop')
  expect(ring()).toBeNull()
  await act(async () => fake.emit.usage(told(44)))
  expect(button()?.title).toBe('5-hour: 44% left\nNeeds Full bot access on Laptop')
  expect(ring()?.getAttribute('data-usage-level')).toBe('getting-low')
  await act(async () => button()!.click())
  expect(host.querySelector('[role="dialog"][aria-label="Pip\'s models"]')).toBeNull()
  expect(fake.client.model).not.toHaveBeenCalled()
  expect(watchUsage).not.toHaveBeenCalled()
  expect(fake.calls.some(([name]) => name === 'setSlots')).toBe(false)
})

it('a bot of another computer shows the logo of the provider its computer tells, and reads its rows again when their revision there moves', async () => {
  await open(pooled(72), remotePip('full'))
  const logo = () => button()?.querySelector('[data-provider-icon]')?.getAttribute('data-provider-icon')
  const reads = () => (fake.client.model as ReturnType<typeof vi.fn>).mock.calls.filter(([botId]) => botId === 'n_laptop:b_pip').length
  expect(button()?.getAttribute('aria-label')).toContain(SONNET)
  const openingReads = reads()
  // The owner saved a new Talk model after the first model read and before the chat sent its first revision.
  shownRows = { ...rows, talk: { ...rows.talk, model: OPUS } }
  await act(async () => fake.emit.usage({ ...told(44), rows: 'rows-1' }))
  await settle()
  expect(button()?.getAttribute('aria-label')).toContain(OPUS)
  expect(reads()).toBe(openingReads + 1)
  const claude = logo()
  expect(claude).toEqual(expect.any(String))
  const before = reads()
  // Talk saved on another provider there: the rows read here still say Claude, the logo follows what that computer told.
  await act(async () => fake.emit.usage({ botId: 'n_laptop:b_pip', usage: { state: 'shown', provider: 'openai', limits: [{ label: '5-hour', left: 90 }] }, rows: 'rows-2' }))
  await settle()
  expect(logo()).not.toBe(claude)
  expect(button()?.title).toBe('5-hour: 90% left')
  // and the rows are read again.
  expect(reads()).toBe(before + 1)
  // Another model of the same entry there: the same usage, a new revision, read again; the same revision again reads nothing.
  await act(async () => fake.emit.usage({ botId: 'n_laptop:b_pip', usage: { state: 'shown', provider: 'openai', limits: [{ label: '5-hour', left: 90 }] }, rows: 'rows-3' }))
  await settle()
  expect(reads()).toBe(before + 2)
  await act(async () => fake.emit.usage({ botId: 'n_laptop:b_pip', usage: { state: 'shown', provider: 'openai', limits: [{ label: '5-hour', left: 80 }] }, rows: 'rows-3' }))
  await settle()
  expect(reads()).toBe(before + 2)
})

it('keeps the rows of the newest read of a bot\'s models when an older one answers after it', async () => {
  await open(pooled(72), remotePip('full'))
  const answers: Array<(info: unknown) => void> = []
  fake.client.model = vi.fn(() => new Promise((resolve) => answers.push(resolve))) as never
  const older = useBotsStore.getState().loadModelInfo('n_laptop:b_pip')
  const newer = useBotsStore.getState().loadModelInfo('n_laptop:b_pip')
  const info = (talk: string) => ({ model: talk, models: [], computer: 'this_computer', computers: [], providers: laptopOffer, slots: { ...rows, talk: { instanceId: 'claude', model: talk } } })
  await act(async () => { answers[1]!(info(OPUS)); await newer })
  await act(async () => { answers[0]!(info(SONNET)); await older })
  expect((useBotsStore.getState().modelInfo['n_laptop:b_pip'] as { slots: typeof rows }).slots.talk.model).toBe(OPUS)
})

it('a pooled limit there follows each sign-in\'s own reset as its computer worked them out, with no new reading', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(Date.parse('2026-11-30T12:00:00.000Z'))
  try {
    await open(pooled(72), remotePip('full'))
    // Two sign-ins, 20% and 40% left, resetting at 13:00 and 14:00: 30% now, 70% after the first reset, 100% after both.
    await act(async () => fake.emit.usage({
      botId: 'n_laptop:b_pip',
      usage: {
        state: 'shown', provider: 'claude', readAt: new Date().toISOString(), accounts: { active: 2, total: 2 },
        limits: [{ label: '5-hour', left: 30, resetsAt: '2026-11-30T13:00:00.000Z', steps: [{ at: '2026-11-30T13:00:00.000Z', left: 70, resetsAt: '2026-11-30T14:00:00.000Z' }, { at: '2026-11-30T14:00:00.000Z', left: 100 }] }]
      }
    }))
    expect(button()?.title).toMatch(/^5-hour: 30% left/)
    const usage = useBotsStore.getState().talkUsage['n_laptop:b_pip']!
    expect(remoteUsageReading(usage, Date.parse('2026-11-30T13:00:01.000Z'), 'Laptop').tooltip).toMatch(/^5-hour: 70% left/)
    expect(remoteUsageReading(usage, Date.parse('2026-11-30T14:00:01.000Z'), 'Laptop').tooltip).toMatch(/^5-hour: 100% left/)
  } finally {
    vi.useRealTimers()
  }
})

it('a bot of another computer that is offline shows the greyed button saying so, whatever it told before', async () => {
  const away = summary('n_laptop:b_pip', { name: 'Pip', lives: { node: 'n_laptop', name: 'Laptop', level: 'full', offline: true } })
  await open(pooled(72), away)
  await act(async () => fake.emit.usage(told(44)))
  expect(button()?.getAttribute('aria-disabled')).toBe('true')
  expect(button()?.title).toBe('Laptop is offline')
  expect(ring()).toBeNull()
})

// ---------------------------------------------------------------------------------------------------------------
// The rows' model pickers: a bot of another computer offers that computer's models, as it lists them.

const OPUS = 'claude-opus-5-5'
/** A model only the laptop has, with levels only it lists. */
const MYTHOS = 'claude-mythos-1'
const laptopOffer = [{ id: 'claude', instanceId: 'claude', label: 'Claude', models: [{ id: SONNET, label: 'Sonnet 5.5' }, { id: OPUS, label: 'Opus 5.5' }, { id: MYTHOS, label: 'Mythos 1', efforts: ['high', 'max'] }] }]

/**
 * This computer's own entry of the same id ("claude"): it hides Opus 5.5, stars Sonnet 5.5, and has no Mythos. Set as
 * the window's own snapshots are.
 */
function localClaudeEntry() {
  useProviderSnapshotsStore.setState({
    profileId: useAppStore.getState().profileId,
    scopes: { device: { loading: false, snapshots: [snapshot({ models: { entries: [model(SONNET, { favorite: true }), model(OPUS, { hidden: true })], source: 'live' } })] } }
  })
}

/** Opens the header's model menu and the Talk row's picker: the names it lists. */
async function talkOptions(): Promise<string[]> {
  if (!host.querySelector('[role="dialog"][aria-label="Pip\'s models"]')) await act(async () => button()!.click())
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label^="Pip\'s Talk model"]')!.click())
  return [...document.querySelectorAll<HTMLElement>('.composer-model-picker-shell [role="option"]')].map((option) => option.textContent ?? '')
}

it('a bot of another computer offers that computer\'s models whatever this computer hides or lacks, with no stars of this one, and saves a pick and its level there', async () => {
  offer = laptopOffer
  shownRows = { ...rows, talk: { instanceId: 'claude', model: MYTHOS } }
  localClaudeEntry()
  await open(pooled(72), remotePip('full'))
  const names = await talkOptions()
  expect(names.some((name) => name.includes('Opus 5.5'))).toBe(true)
  expect(names.some((name) => name.includes('Mythos 1'))).toBe(true)
  // This computer's favorites are not that computer's: no stars, no favorites filter.
  const shell = document.querySelector('.composer-model-picker-shell')!
  expect(shell.querySelector('.model-picker-star')).toBeNull()
  expect(shell.querySelector('[aria-label="Show favorites only"]')).toBeNull()
  // The home-only model the bot talks on there, at a level only it lists: saved on the laptop, by the bot's qualified id.
  expect(shell.querySelector('[role="menu"]')?.getAttribute('aria-label')).toBe('Reasoning for Mythos 1')
  const max = [...document.querySelectorAll<HTMLElement>('.composer-model-picker-shell [role="menuitemradio"]')].find((item) => /max/i.test(item.textContent ?? ''))!
  await act(async () => max.click())
  await settle()
  expect(fake.calls).toContainEqual(['setSlots', 'n_laptop:b_pip', { slots: { talk: { instanceId: 'claude', model: MYTHOS, effort: 'max' } } }])
})

it('a bot of this computer still leaves out what this computer hides, and stars its favorites', async () => {
  offer = laptopOffer
  localClaudeEntry()
  await open(pooled(72))
  const names = await talkOptions()
  expect(names.some((name) => name.includes('Opus 5.5'))).toBe(false)
  expect(names.some((name) => name.includes('Sonnet 5.5'))).toBe(true)
  expect(document.querySelector('.composer-model-picker-shell .model-picker-star')).not.toBeNull()
})

it('with no project list from that computer (threads not shared), reads a bot of another computer\'s models again when its bots feed says its models changed', async () => {
  const laptop = { node: 'n_laptop', name: 'Laptop', models: 'feed-1' }
  await open(pooled(72), remotePip('full'))
  fake.remoteComputers = [laptop]
  await act(async () => fake.emit.remote())
  await settle()
  const reads = () => (fake.client.model as ReturnType<typeof vi.fn>).mock.calls.filter(([botId]) => botId === 'n_laptop:b_pip').length
  const before = reads()
  // Listed again with the same revision: nothing is read.
  await act(async () => fake.emit.remote())
  await settle()
  expect(reads()).toBe(before)
  // The laptop's models change: its feed carries a new revision, and the picker lists the new model.
  offer = laptopOffer
  fake.remoteComputers = [{ ...laptop, models: 'feed-2' }]
  await act(async () => fake.emit.remote())
  await settle()
  expect(reads()).toBe(before + 1)
  expect((await talkOptions()).some((name) => name.includes('Mythos 1'))).toBe(true)
})

it('reads a bot of another computer\'s models again when that computer\'s model list changes or it comes online again, and only then', async () => {
  useComputerProjectsStore.setState({ lists: { n_laptop: { node: 'n_laptop', kind: 'ready', revision: 1, live: true, models: 'rev-1' } } })
  await open(pooled(72), remotePip('full'))
  const reads = () => (fake.client.model as ReturnType<typeof vi.fn>).mock.calls.filter(([botId]) => botId === 'n_laptop:b_pip').length
  const before = reads()
  // The same revision again (another computer's list moved): nothing is read.
  await act(async () => useComputerProjectsStore.setState({ lists: { n_laptop: { node: 'n_laptop', kind: 'ready', revision: 2, live: true, models: 'rev-1' }, n_other: { node: 'n_other', kind: 'ready', revision: 1, live: true, models: 'x' } } }))
  await settle()
  expect(reads()).toBe(before)
  // The laptop adds a model with levels: its revision moves, and the picker lists it.
  offer = laptopOffer
  await act(async () => useComputerProjectsStore.setState({ lists: { n_laptop: { node: 'n_laptop', kind: 'ready', revision: 3, live: true, models: 'rev-2' } } }))
  await settle()
  expect(reads()).toBe(before + 1)
  // Opening the menu reads them too, as before.
  expect((await talkOptions()).some((name) => name.includes('Mythos 1'))).toBe(true)
  await settle()
  const opened = reads()
  // The laptop comes online again (a reconnect): read again.
  await act(async () => useComputersStore.setState({ statuses: { n_laptop: { kind: 'online' } as never } }))
  await settle()
  expect(reads()).toBe(opened + 1)
})