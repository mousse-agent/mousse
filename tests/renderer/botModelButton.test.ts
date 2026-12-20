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
  fake.client.model = vi.fn(async () => ({ computer: 'this_computer', computers: [{ id: 'this_computer', name: 'Desk' }], providers: offer, slots: shownRows })) as never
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

/** Pip, living on the owner's laptop, as `bots.remote.list` names it here. */
const remotePip = (level: 'use' | 'full') => summary('n_laptop:b_pip', { name: 'Pip', lives: { node: 'n_laptop', name: 'Laptop', level } })

/** What the laptop tells of the provider Pip talks on there: its 5-hour limit with `left` percent left. */
const told = (left: number, extra: Partial<BotTalkUsage> = {}): BotTalkUsageEvent => ({
  botId: 'n_laptop:b_pip',
  usage: { state: 'shown', provider: 'claude', limits: [{ label: '5-hour', left }], readAt: new Date().toISOString(), ...extra }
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

it('drops an expired remote usage window instead of showing its stale pre-reset percentage', async () => {
  await open(pooled(72), remotePip('use'))
  const past = new Date(Date.now() - 60_000).toISOString()
  const future = new Date(Date.now() + 3_600_000).toISOString()
  await act(async () => fake.emit.usage(told(12, {
    limits: [
      { label: '5-hour', left: 12, resetsAt: past },
      { label: 'Weekly', left: 68, resetsAt: future }
    ]
  })))
  expect(button()?.title).not.toContain('5-hour: 12%')
  expect(button()?.title).toContain('Weekly: 68% left')
  expect(ring()?.getAttribute('data-usage-level')).toBe('plenty')
  // When every window has expired, no ring or stale percent is shown.
  await act(async () => fake.emit.usage(told(12, {
    limits: [{ label: '5-hour', left: 12, resetsAt: past }]
  })))
  expect(ring()).toBeNull()
  expect(button()?.title).not.toContain('12%')
  expect(button()?.title).toContain('No usage info')
})

it('keeps the rows of the newest read of a bot\'s models when an older one answers after it', async () => {
  await open(pooled(72), remotePip('full'))
  const answers: Array<(info: unknown) => void> = []
  fake.client.model = vi.fn(() => new Promise((resolve) => answers.push(resolve))) as never
  const older = useBotsStore.getState().loadModelInfo('n_laptop:b_pip')
  const newer = useBotsStore.getState().loadModelInfo('n_laptop:b_pip')
  const info = (talk: string) => ({ computer: 'this_computer', computers: [], providers: laptopOffer, slots: { ...rows, talk: { instanceId: 'claude', model: talk } } })
  await act(async () => { answers[1]!(info(OPUS)); await newer })
  await act(async () => { answers[0]!(info(SONNET)); await older })
  expect((useBotsStore.getState().modelInfo['n_laptop:b_pip'] as { slots: typeof rows }).slots.talk.model).toBe(OPUS)
})

// ---------------------------------------------------------------------------------------------------------------
// The rows' model pickers: a bot of another computer offers that computer's models, as it lists them.

const OPUS = 'claude-opus-5-5'
/** A model only the laptop has, with levels only it lists. */
const MYTHOS = 'claude-mythos-1'
const laptopOffer = [{ id: 'claude', instanceId: 'claude', label: 'Claude', models: [{ id: SONNET, label: 'Sonnet 5.5' }, { id: OPUS, label: 'Opus 5.5' }, { id: MYTHOS, label: 'Mythos 1', efforts: ['high', 'max'] }] }]
