import { describe, expect, it } from 'vitest'
import { decidePresence, presenceWithThreads, summaryPresence, type BotPresence, type BotPresenceFacts } from '../../src/shared/bots/personal/presence'
import type { BotLaunchedThread, BotSummary, BotWatcherItem, BotWorkItem } from '../../src/shared/bots/personal/chat'

/**
 * A bot's one presence (docs/plans/bot-one-person.md, "Presence" and "One live bubble"; #3620 rule 1): its state, the
 * one line to show, the lead its single live bubble stands for, and how many more things run.
 *
 * Inputs that change the outcome: paused; stuck; something waits on the owner; the internet is gone for all that runs;
 * the chat's turn (none, running, waiting for the internet); jobs (for the owner or not; running, waiting their turn,
 * waiting for the internet, held for the owner's answer, waiting for a time); threads it started (busy, on hold);
 * background commands. Interactions: a question waiting while a reply is written or a job runs (the lead stays).
 */

const at = (minute: number) => `2026-12-21T10:${String(minute).padStart(2, '0')}:00.000Z`
const job = (id: string, title: string, over: Partial<BotWorkItem> = {}): BotWorkItem => ({ id, title, status: 'running', startedAt: at(0), forOwner: true, ...over })
const thread = (threadId: string, title: string, status: BotLaunchedThread['status']): BotLaunchedThread => ({ threadId, title, status, startedAt: at(0), updatedAt: at(0) })
const watcher = (id: string, title: string): BotWatcherItem => ({ id, title, command: 'tail -f log', startedAt: at(0), until: at(30) })
const chat = { activationId: 'act_chat' }

const rows: Array<[string, Partial<BotPresenceFacts>, BotPresence]> = [
  ['nothing runs: free, nothing to say', {}, { state: 'free', line: '', more: 0 }],
  ['its chat turn answers: typing, the bubble is the reply', { chat }, { state: 'typing', line: 'Typing…', lead: { activationId: 'act_chat', kind: 'chat', line: '' }, more: 0 }],
  ['a reply while two jobs run: one bubble, +2 more', { chat, work: [job('a', 'Prices'), job('b', 'Trains')] },
    { state: 'typing', line: 'Typing…', lead: { activationId: 'act_chat', kind: 'chat', line: '' }, more: 2 }],
  ['two jobs the owner asked for: the newest leads, +1 more', { work: [job('a', 'Prices', { startedAt: at(1) }), job('b', 'Trains', { startedAt: at(5) })] },
    { state: 'working', line: 'Working on Trains', lead: { activationId: 'b', kind: 'work', line: 'Working on Trains' }, more: 1 }],
  ['a job that runs leads ahead of a newer one waiting its turn', { work: [job('a', 'Prices', { startedAt: at(1) }), job('b', 'Trains', { status: 'queued', startedAt: at(5) })] },
    { state: 'working', line: 'Working on Prices', lead: { activationId: 'a', kind: 'work', line: 'Working on Prices' }, more: 1 }],
  ['a job waiting its turn: its line shows still', { work: [job('a', 'Prices', { status: 'queued' })] },
    { state: 'working', line: 'Starting soon · Prices', lead: { activationId: 'a', kind: 'work', line: 'Starting soon · Prices', waiting: true }, more: 0 }],
  ['the internet is gone for its job: offline is the bubble’s line', { offline: true, work: [job('a', 'Prices', { status: 'waiting_for_internet' })] },
    { state: 'offline', line: 'Waiting for internet', lead: { activationId: 'a', kind: 'work', line: 'Waiting for internet', waiting: true }, more: 0 }],
  ['the internet is gone for its chat turn', { offline: true, chat: { ...chat, offline: true } },
    { state: 'offline', line: 'Waiting for internet', lead: { activationId: 'act_chat', kind: 'chat', line: 'Waiting for internet', waiting: true }, more: 0 }],
  ['a job waiting on the owner’s answer has no bubble: the question is the last message',
    { needsYou: 'Asked: Which flat?', work: [job('a', 'Flat hunt', { status: 'paused', waitsFor: 'answer' })] }, { state: 'needs_you', line: 'Asked: Which flat?', more: 0, needsYou: true }],
  ['a job at a card the owner must answer (listed as running) has no bubble and does not count as running',
    { needsYou: 'Wants to run `rm -rf build`', waitsOnOwner: ['a'], work: [job('a', 'Clean up')] }, { state: 'needs_you', line: 'Wants to run `rm -rf build`', more: 0, needsYou: true }],
  ['a question waits while a reply is written: needs you, the reply still shows', { needsYou: 'Asked: Which flat?', chat },
    { state: 'needs_you', line: 'Asked: Which flat?', lead: { activationId: 'act_chat', kind: 'chat', line: '' }, more: 0, needsYou: true }],
  ['a question waits while another job runs: needs you, that job’s bubble still shows',
    { needsYou: 'Asked: Which flat?', work: [job('a', 'Flat hunt', { status: 'paused', waitsFor: 'answer' }), job('b', 'Movers')] },
    { state: 'needs_you', line: 'Asked: Which flat?', lead: { activationId: 'b', kind: 'work', line: 'Working on Movers' }, more: 0, needsYou: true }],
  ['a job no person asked for (a schedule) works without a bubble', { work: [job('a', 'Morning digest', { forOwner: undefined, scheduled: true })] },
    { state: 'working', line: 'Working on Morning digest', more: 0 }],
  ['a thread it started keeps it working; one on hold does not count', { threads: [thread('t1', 'Fix login', 'running'), thread('t2', 'Docs', 'on_hold')] },
    { state: 'working', line: 'Managing Fix login', more: 0 }],
  ['background commands alone: free, says what it waits on', { watchers: [watcher('x1', 'Build logs'), watcher('x2', 'Deploy')] },
    { state: 'free', line: 'Waiting on Build logs', more: 1 }],
  ['a job waiting for a time or an event: free, no bubble', { work: [job('a', 'PR check', { status: 'paused', wait: { dueAt: at(30), event: null } })] },
    { state: 'free', line: 'Waiting on PR check', more: 0 }],
  ['paused beats a question, and asks nothing until resumed', { paused: 'Paused until 14:00', needsYou: 'Asked: Which flat?' }, { state: 'paused', line: 'Paused until 14:00', more: 0 }],
  ['stuck beats a question, which still waits on the owner (Needs me counts it)', { stuck: 'Needs you: Gmail sign-in expired', needsYou: 'Asked: Which flat?' },
    { state: 'stuck', line: 'Needs you: Gmail sign-in expired', more: 0, needsYou: true }]
]

describe('decidePresence', () => {
  it.each(rows)('%s', (_name, facts, expected) => {
    expect(decidePresence({ offline: false, ...facts })).toEqual(expected)
  })
})

describe('summaryPresence', () => {
  const older = (over: Partial<BotSummary>): BotSummary => ({ id: 'b', name: 'Penny', description: '', look: {} as BotSummary['look'], state: 'idle', stateText: '', unread: 0, createdAt: at(0), ...over })

  it('reads the presence a service decided', () => {
    const presence: BotPresence = { state: 'free', line: '', more: 0 }
    expect(summaryPresence(older({ presence, state: 'working', chat })).state).toBe('free')
  })

  it('decides one for a service from before presence, from its older status fields', () => {
    expect(summaryPresence(older({ state: 'needs_you', stateText: 'Asked: Which flat?', chat }))).toMatchObject({ state: 'needs_you', line: 'Asked: Which flat?', lead: { kind: 'chat' } })
    expect(summaryPresence(older({ state: 'working', stateText: 'Waiting for internet', waiting: 'internet', chat: { ...chat, offline: true } }))).toMatchObject({ state: 'offline', line: 'Waiting for internet' })
    expect(summaryPresence(older({ state: 'paused', stateText: 'Paused until 14:00' }))).toMatchObject({ state: 'paused', line: 'Paused until 14:00' })
  })

  it('an older service that says it works and lists nothing that runs still reads as working, in its words', () => {
    expect(summaryPresence(older({ state: 'working', stateText: 'Working…' }))).toEqual({ state: 'working', line: 'Working…', more: 0 })
    expect(summaryPresence(older({ state: 'working', stateText: 'Waiting for internet', waiting: 'internet' }))).toEqual({ state: 'offline', line: 'Waiting for internet', more: 0 })
  })
})

describe('presenceWithThreads', () => {
  const here = thread('t1', 'Here', 'running')
  const there = thread('nod_1:t2', 'There', 'running')

  it('a phone that keeps only the threads it reaches gets a line and a count of those', () => {
    const facts = { threads: [there, here] }
    const bot = { ...facts }
    expect(decidePresence({ offline: false, ...facts })).toMatchObject({ line: 'Managing There', more: 1 })
    expect(presenceWithThreads(decidePresence({ offline: false, ...facts }), bot, [here])).toEqual({ state: 'working', line: 'Managing Here', more: 0 })
    const asked = decidePresence({ offline: false, needsYou: 'Asked: Which flat?', ...facts })
    expect(presenceWithThreads(asked, bot, [here])).toEqual({ state: 'needs_you', line: 'Asked: Which flat?', more: 1, needsYou: true })
  })
})
