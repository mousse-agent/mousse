/**
 * A Claude Code turn that runs as one query (a bot's turn, or any turn with live queries off) is done at its result:
 * the turn returns then, and the process exits behind it. The next turn on the same chat starts once it has, so two
 * processes never write one session. A process asked to resume a session that starts another one says so in the
 * turn's report (resumeLost). Bot dispatch waits for the turn's own sign-in check. The service is driven against FakeClaudeCli.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createBotAuthority } from '../src/mms/bots/authority/botAuthority'
import type { ClaudeBotTurn } from '../src/mms/harness/claude/botTurn'
import { UserQuestionService } from '../src/mms/orchestrator/UserQuestionService'
import { ClaudeSubscriptionProviderService, type ClaudeSubscriptionChatInput } from '../src/mms/harness/vendors/claude/ClaudeSubscriptionProviderService'
import type { ClaudeSubscriptionMetrics } from '../src/mms/harness/vendors/claude/metrics'
import { FakeClaudeCli, resultFrame, SESSION, textDelta, toolStart, toolUse } from './run/fakeClaudeCli'
import { NO_FILE_SCOPE } from '../src/mms/bots/files/BotFileAccess'

const dirs: string[] = []
const temp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
beforeEach(() => {
  vi.stubEnv('CLAUDE_CONFIG_DIR', temp('claude-one-shot-exit-config-'))
})
afterEach(() => {
  vi.unstubAllEnvs()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

type Reaped = 'ended' | 'killed' | 'survived'

function fixture(runAuth: () => Promise<string> = async () => JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }), reap?: () => Promise<Reaped>) {
  const home = temp('claude-one-shot-exit-')
  const binary = join(home, 'claude')
  writeFileSync(binary, 'fixture')
  chmodSync(binary, 0o755)
  mkdirSync(join(home, 'providers', 'claude-subscription'), { recursive: true })
  writeFileSync(join(home, 'providers', 'claude-subscription', 'settings.json'), JSON.stringify({ loginPolicy: 'cli', binaryPath: binary, models: [{ id: 'sonnet', label: 'Sonnet' }] }))
  const cli = new FakeClaudeCli()
  // Like the real process: it goes on for a moment after its result, until it exits or is signalled.
  cli.lingersAfterClose = true
  const service = new ClaudeSubscriptionProviderService(home, new UserQuestionService(), {
    launchConfig: () => ({ binaryPath: binary }),
    query: cli.query,
    live: false,
    ...(reap ? { reap } : {}),
    runAuth: vi.fn(runAuth)
  })
  const reports: ClaudeSubscriptionMetrics[] = []
  const chat = (extra: Partial<ClaudeSubscriptionChatInput> = {}) =>
    service.chat({ threadId: 'thread', cwd: home, model: 'sonnet', prompt: 'hi', permissionMode: 'full', onText: vi.fn(), onMetrics: (report) => reports.push(report), ...extra })
  return { home, cli, service, chat, reports }
}

it('a one-shot turn returns at its result while its process still runs, and the next turn starts once that process exited', async () => {
  const f = fixture()
  await expect(f.chat()).resolves.toBe('reply to 1')
  const first = f.cli.processes[0]
  // The turn is done; the process has not exited yet (a real one takes about half a second).
  expect(f.cli.processes).toHaveLength(1)
  expect(first.signals).toEqual([])

  let started = false
  const next = f.chat({ prompt: 'again' }).then((text) => {
    started = true
    return text
  })
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(f.cli.processes).toHaveLength(1)
  expect(started).toBe(false)

  first.end()
  await expect(next).resolves.toBe('reply to 1')
  expect(f.cli.processes).toHaveLength(2)
  f.service.stop()
})

// Whether a bot's work thread may take other work (`ProviderAdapter.threadQuiet`).
it.each([
  { outcome: 'ended' as const, quiet: true },
  { outcome: 'survived' as const, quiet: false }
])('a thread is quiet only once its process tree is confirmed gone: $outcome', async ({ outcome, quiet }) => {
  let settle!: (outcome: Reaped) => void
  const reap = vi.fn(() => new Promise<Reaped>((resolve) => { settle = resolve }))
  const f = fixture(undefined, reap)
  f.cli.pid = 4242
  expect(f.service.threadQuiet('thread')).toBe(true)
  await f.chat()
  // Answered, but still exiting; then exited, but its tree not yet confirmed gone.
  expect(f.service.threadQuiet('thread')).toBe(false)
  f.cli.processes[0].end()
  await vi.waitFor(() => expect(reap).toHaveBeenCalled())
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(f.service.threadQuiet('thread')).toBe(false)
  expect(f.service.threadQuiet('another')).toBe(true)
  settle(outcome)
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(f.service.threadQuiet('thread')).toBe(quiet)
  await f.service.stop()
})

it('a thread whose turn failed is not quiet: its process was only closed, never confirmed gone', async () => {
  const f = fixture(undefined, async () => 'ended')
  f.cli.pid = 4242
  f.cli.reply = (_message, process) => process.emit(resultFrame({ error: 'Overloaded' }))
  await expect(f.chat()).rejects.toThrow()
  f.cli.processes[0].end()
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(f.service.threadQuiet('thread')).toBe(false)
  await f.service.stop()
})

it('a process asked to resume a session that writes under another one reports the resume as lost', async () => {
  const f = fixture()
  await f.chat()
  f.service.commitConversation('thread', 'h1')
  f.cli.processes[0].end()
  expect(f.reports.at(-1)?.resumeLost).toBeUndefined()

  // The next turn resumes the saved session; the process starts a new one instead.
  f.cli.reply = (message, process) => {
    const other = { session_id: 'another-session' }
    process.emit({ ...textDelta('fresh', String(message.uuid)), ...other }, { ...resultFrame({ uuids: [String(message.uuid)], text: 'fresh' }), ...other })
  }
  await expect(f.chat({ headEntryId: 'h1', prompt: 'again' })).resolves.toBe('fresh')
  expect(f.cli.processes[1].options.resume).toBe(SESSION)
  expect(f.reports.at(-1)?.resumeLost).toBe(true)
  f.service.stop()
})

/** A bot's turn: locked to its scratch folder, with only `read` granted. */
function lockedTurn(): ClaudeBotTurn {
  const scratch = temp('claude-one-shot-exit-scratch-')
  const authority = createBotAuthority({ files: NO_FILE_SCOPE,
    activationId: 'act-1',
    role: 'activation',
    permissions: { tools: ['read'], appTools: [], mcp: [], skills: [], workspace: { roots: [scratch], access: 'write', scratch } },
    waiting: () => false,
    counters: { charge: () => ({ ok: true, count: 1 }) },
    time: { deadline: () => Number.MAX_SAFE_INTEGER, signal: new AbortController().signal },
    spend: null
  })
  return { authority, cwd: scratch, commands: { kind: 'unavailable', refusal: 'No commands here.' }, temps: [], systemPrompt: 'You are a test bot.', ledger: { start: () => 'row', commit: () => undefined, failed: () => undefined } }
}

// A bot's chat turn carries only what is new since its last one; a Claude Code session that holds none of the chat must
// get the whole pack instead, and not the thread's transcript beside it (the pack holds the recent chat).
it.each([
  { when: 'the session is gone', gone: true, prompts: ['Only what is new.', 'Whole pack.'] },
  { when: 'the chat it held is not the chat now', head: 'edited', prompts: ['Whole pack.'] },
  { when: 'its system text changed: Claude Code resumes the session under the new one', systemPrompt: 'The owner allows more now.', prompts: ['Only what is new.'] },
  { when: 'nothing changed', prompts: ['Only what is new.'] }
])('a bot turn on a saved Claude Code session: $when', async ({ gone, head, systemPrompt, prompts }) => {
  const f = fixture()
  const locked = lockedTurn()
  const cwd = locked.cwd
  await f.chat({ locked, cwd, turnPreamble: 'Whole pack one.' })
  f.service.commitConversation('thread', 'h1')
  f.cli.processes[0].end()
  f.cli.lingersAfterClose = false
  if (gone) f.cli.reply = (message, process) => {
    // Claude Code 2.1.357 asked to resume a session it does not have writes this and exits before it reads the prompt.
    if (process.options.resume) process.emit(resultFrame({ error: `No conversation found with session ID: ${SESSION}` }))
    else process.answer(String(message.uuid), 'Recovered.')
  }
  const replacement = vi.fn(() => ({ turnPreamble: 'Whole pack.', history: '' }))
  await expect(f.chat({ locked: { ...locked, ...(systemPrompt ? { systemPrompt } : {}) }, cwd, headEntryId: head ?? 'h1', history: 'The old transcript.', turnPreamble: 'Only what is new.', prompt: 'again', replacement })).resolves.toBe(gone ? 'Recovered.' : 'reply to 1')
  const sent = f.cli.processes.slice(1).map((process) => process.text(0))
  expect(sent.map((text) => ['Only what is new.', 'Whole pack.'].filter((pack) => text.includes(pack)))).toEqual(prompts.map((pack) => [pack]))
  expect(sent.join('\n')).not.toContain('The old transcript.')
  expect(replacement).toHaveBeenCalledTimes(prompts.includes('Whole pack.') ? 1 : 0)
  if (systemPrompt) {
    expect(f.cli.last.options.resume).toBe(SESSION)
    expect(JSON.stringify(f.cli.last.options.systemPrompt)).toContain(systemPrompt)
  }
  f.service.stop()
})

it.each([
  { error: `No conversation found with session ID: ${SESSION}`, processes: 3 },
  { error: 'Overloaded', processes: 2 }
])('a thread whose resumed turn ends with "$error" is sent again, in a new session with its transcript, only when the session is gone', async ({ error, processes }) => {
  const f = fixture()
  await f.chat()
  f.service.commitConversation('thread', 'h1')
  f.cli.processes[0].end()
  f.cli.lingersAfterClose = false
  f.cli.reply = (message, process) => process.options.resume ? process.emit(resultFrame({ error })) : process.answer(String(message.uuid), 'Recovered.')
  const turn = f.chat({ headEntryId: 'h1', history: 'The old transcript.', prompt: 'again' })
  if (processes === 3) await expect(turn).resolves.toBe('Recovered.')
  else await expect(turn).rejects.toThrow(error)
  expect(f.cli.processes).toHaveLength(processes)
  expect(f.cli.processes[1].options.resume).toBe(SESSION)
  if (processes === 3) {
    expect(f.cli.last.options.resume).toBeUndefined()
    expect(f.cli.last.text(0)).toContain('The old transcript.')
  }
  f.service.stop()
})

// Claude Code took the resume and began another session. It names its session (`system/init`) before the model does
// anything: a bot's turn starts over there with the whole pack. Once the model wrote or called a tool, or in an ordinary
// thread (an older Claude Code can name a new session that still holds the chat), nothing is sent again.
it.each([
  { when: 'before the model did anything', bot: true, first: [], again: true },
  { when: 'before the model did anything, after a notice of the plan\'s limits', bot: true, first: [{ type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } }], again: true },
  { when: 'after the model wrote', bot: true, first: [textDelta('Working.')], again: false },
  { when: 'after the model called a tool', bot: true, first: [toolStart('t1', 'Read'), toolUse('t1', 'Read')], again: false },
  { when: 'in an ordinary thread', bot: false, first: [], again: false }
])('another session than the one resumed, named $when: sent again: $again', async ({ bot, first, again }) => {
  const f = fixture()
  const locked = lockedTurn()
  const on = bot ? { locked, cwd: locked.cwd } : {}
  await f.chat(on)
  f.service.commitConversation('thread', 'h1')
  f.cli.processes[0].end()
  f.cli.lingersAfterClose = false
  const other = { session_id: 'another-session' }
  f.cli.reply = (message, process) => {
    if (!process.options.resume) return process.answer(String(message.uuid), 'With memory.')
    process.emit(...first.map((frame) => ({ ...frame, ...other })), { type: 'system', subtype: 'init', ...other })
    if (!again) process.emit({ ...textDelta('fresh', String(message.uuid)), ...other }, { ...resultFrame({ uuids: [String(message.uuid)], text: 'fresh' }), ...other })
  }
  const replacement = vi.fn(() => ({ turnPreamble: 'Whole pack.', history: '' }))
  const reply = await f.chat({ ...on, headEntryId: 'h1', history: 'The old transcript.', turnPreamble: 'Only what is new.', prompt: 'again', ...(bot ? { replacement } : {}) })
  expect(f.cli.processes).toHaveLength(again ? 3 : 2)
  expect(replacement).toHaveBeenCalledTimes(again ? 1 : 0)
  // Without a new start the turn says its session was lost, so the bot's next turn starts over.
  expect(f.reports.at(-1)?.resumeLost).toBe(again ? undefined : true)
  if (again) {
    expect(reply).toBe('With memory.')
    expect(f.cli.processes[1].closed).toBe(true)
    expect(f.cli.last.options.resume).toBeUndefined()
    expect(f.cli.last.text(0)).toContain('Whole pack.')
    expect(f.cli.last.text(0)).not.toMatch(/Only what is new|The old transcript/)
    expect(f.reports.some((report) => report.resumeLost)).toBe(false)
  }
  f.service.stop()
})

// The refusal can come after a tool already ran without a word written: sending the turn again would run it twice.
it('a missing session reported after the model called a tool fails the turn, and never sends it again', async () => {
  const f = fixture()
  const locked = lockedTurn()
  await f.chat({ locked, cwd: locked.cwd })
  f.service.commitConversation('thread', 'h1')
  f.cli.processes[0].end()
  f.cli.lingersAfterClose = false
  f.cli.reply = (_message, process) => process.emit(toolStart('t1', 'Read'), toolUse('t1', 'Read'), resultFrame({ error: `No conversation found with session ID: ${SESSION}` }))
  const replacement = vi.fn(() => ({ turnPreamble: 'Whole pack.', history: '' }))
  await expect(f.chat({ locked, cwd: locked.cwd, headEntryId: 'h1', prompt: 'again', replacement })).rejects.toThrow('No conversation found')
  expect(f.cli.processes).toHaveLength(2)
  expect(replacement).not.toHaveBeenCalled()
  f.service.stop()
})

it('a message that waited in the abandoned session is handed back once, not read there', async () => {
  const f = fixture()
  const locked = lockedTurn()
  await f.chat({ locked, cwd: locked.cwd })
  f.service.commitConversation('thread', 'h1')
  f.cli.processes[0].end()
  f.cli.lingersAfterClose = false
  const seen: string[] = []
  let offer: ((batch: never, trigger: never) => void) | undefined
  const delivery = {
    register: (port: { offer: typeof offer }) => { offer = port.offer; return () => { offer = undefined } },
    atBoundary: async () => undefined,
    ...Object.fromEntries(['taken', 'consumed', 'rejected', 'held', 'uncertain', 'providerOwned'].map((name) => [name, (token: string) => { seen.push(`${name} ${token}`) }]))
  }
  f.cli.reply = (message, process) => {
    if (!process.options.resume) return process.answer(String(message.uuid), 'With memory.')
    offer!({ token: 'm1', text: 'And this too.', images: [], messages: [{}], owned: [], canProceed: () => true } as never, 'mid_turn' as never)
    process.emit({ type: 'system', subtype: 'init', session_id: 'another-session' })
  }
  await expect(f.chat({ locked, cwd: locked.cwd, headEntryId: 'h1', prompt: 'again', delivery: delivery as never, replacement: () => ({ turnPreamble: 'Whole pack.', history: '' }) })).resolves.toBe('With memory.')
  expect(seen.filter((entry) => !entry.startsWith('providerOwned'))).toEqual(['rejected m1'])
  f.service.stop()
})

// An older Claude Code can give its answer in the result alone. A message that waited for the turn's end then starts a
// second query: whatever session that one names, the request is answered and is never sent again.
it.each(['First answer.', ''])('a turn answered in its result alone ("%s") is not sent again when the message after it lands in another session', async (answer) => {
  const f = fixture()
  const locked = lockedTurn()
  await f.chat({ locked, cwd: locked.cwd })
  f.service.commitConversation('thread', 'h1')
  f.cli.processes[0].end()
  f.cli.lingersAfterClose = false
  let offer: ((batch: never, trigger: never) => void) | undefined
  let waiting = true
  const none = () => undefined
  const delivery = {
    register: (port: { offer: typeof offer }) => { offer = port.offer; return none },
    atBoundary: async () => {
      if (waiting) offer!({ token: 'm1', text: 'And this too.', images: [], messages: [{}], owned: [], canProceed: () => true } as never, 'boundary' as never)
      waiting = false
    },
    taken: none, consumed: none, rejected: none, held: none, uncertain: none, providerOwned: none
  }
  f.cli.reply = (message, process) => {
    const uuids = [String(message.uuid)]
    if (f.cli.processes.length === 2) return process.emit({ type: 'system', subtype: 'init', session_id: SESSION }, resultFrame({ uuids, text: answer }))
    const other = { session_id: 'another-session' }
    process.emit({ type: 'system', subtype: 'init', ...other }, { ...textDelta('Second answer.', uuids[0]), ...other }, { ...resultFrame({ uuids, text: 'Second answer.' }), ...other })
  }
  const replacement = vi.fn(() => ({ turnPreamble: 'Whole pack.', history: '' }))
  await expect(f.chat({ locked, cwd: locked.cwd, headEntryId: 'h1', prompt: 'Do it once.', delivery: delivery as never, replacement })).resolves.toContain('Second answer.')
  expect(f.cli.processes.filter((process) => process.text(0).includes('Do it once.'))).toHaveLength(1)
  expect(f.cli.processes).toHaveLength(3)
  expect(replacement).not.toHaveBeenCalled()
  f.service.stop()
})

it('a missing session is still recovered from when a message cut the start short', async () => {
  const f = fixture()
  const locked = lockedTurn()
  await f.chat({ locked, cwd: locked.cwd })
  f.service.commitConversation('thread', 'h1')
  f.cli.processes[0].end()
  f.cli.lingersAfterClose = false
  let offer: ((batch: never, trigger: never) => void) | undefined
  const none = () => undefined
  const delivery = { register: (port: { offer: typeof offer }) => { offer = port.offer; return none }, atBoundary: async () => undefined, taken: none, consumed: none, rejected: none, held: none, uncertain: none, providerOwned: none }
  const gone = resultFrame({ error: `No conversation found with session ID: ${SESSION}` })
  f.cli.reply = (message, process) => {
    if (!process.options.resume) return process.answer(String(message.uuid), 'Recovered.')
    // Sent now, before the model did anything: it interrupts the query that is about to be refused.
    if (f.cli.processes.length === 2) offer!({ token: 'm1', text: 'And this too.', images: [], messages: [{}], owned: [], canProceed: () => true } as never, 'interrupt' as never)
    process.emit({ type: 'system', subtype: 'init', session_id: SESSION }, gone)
  }
  await expect(f.chat({ locked, cwd: locked.cwd, headEntryId: 'h1', prompt: 'again', delivery: delivery as never, replacement: () => ({ turnPreamble: 'Whole pack.', history: '' }) })).resolves.toBe('Recovered.')
  expect(f.cli.last.text(0)).toContain('Whole pack.')
  f.service.stop()
})

// The result of a background task's turn is no answer to this request.
it('a missing session is recovered from after the result of another turn', async () => {
  const f = fixture()
  const locked = lockedTurn()
  await f.chat({ locked, cwd: locked.cwd })
  f.service.commitConversation('thread', 'h1')
  f.cli.processes[0].end()
  f.cli.lingersAfterClose = false
  f.cli.reply = (message, process) => process.options.resume
    ? process.emit(resultFrame({ origin: 'task-notification', text: 'Task done.' }), resultFrame({ uuids: [String(message.uuid)], error: `No conversation found with session ID: ${SESSION}` }))
    : process.answer(String(message.uuid), 'Recovered.')
  await expect(f.chat({ locked, cwd: locked.cwd, headEntryId: 'h1', prompt: 'again', replacement: () => ({ turnPreamble: 'Whole pack.', history: '' }) })).resolves.toBe('Recovered.')
  f.service.stop()
})

it('a turn stopped as Claude Code names another session is not started again', async () => {
  const f = fixture()
  const locked = lockedTurn()
  await f.chat({ locked, cwd: locked.cwd })
  f.service.commitConversation('thread', 'h1')
  f.cli.processes[0].end()
  f.cli.lingersAfterClose = false
  const stop = new AbortController()
  f.cli.reply = (_message, process) => {
    process.emit({ type: 'system', subtype: 'init', session_id: 'another-session' })
    stop.abort(new Error('Stopped'))
  }
  await expect(f.chat({ locked, cwd: locked.cwd, headEntryId: 'h1', prompt: 'again', signal: stop.signal, replacement: () => ({ turnPreamble: 'Whole pack.', history: '' }) })).rejects.toThrow()
  expect(f.cli.processes).toHaveLength(2)
  f.service.stop()
})

const SIGNED_IN = { loggedIn: true, authMethod: 'claude.ai' }
const SIGNED_OUT = { loggedIn: false }
// The turn needs its own successful reading even if the status check last saw a sign-in.
it.each([
  { last: SIGNED_IN, now: SIGNED_IN, outcome: 'reply' },
  { last: SIGNED_IN, now: SIGNED_OUT, outcome: 'sign in' },
  { last: SIGNED_OUT, now: SIGNED_IN, outcome: 'refused before start' }
])('a bot waits for its sign-in check: last $last.loggedIn, now $now.loggedIn: $outcome', async ({ last, now, outcome }) => {
  let read!: (text: string) => void
  let began!: () => void
  const started = new Promise<void>((resolve) => { began = resolve })
  const deferred = new Promise<string>((resolve) => { read = resolve })
  let reading = false
  const f = fixture(() => {
    if (!reading) return Promise.resolve(JSON.stringify(last))
    began()
    return deferred
  })
  await f.service.status()
  reading = true
  f.cli.lingersAfterClose = false
  const turn = f.chat({ threadId: 'bot-thread', locked: lockedTurn() })
  void turn.catch(() => undefined)
  if (outcome === 'refused before start') {
    await expect(turn).rejects.toThrow(/isn't signed in/)
    expect(f.cli.processes).toHaveLength(0)
  } else {
    await started
    expect(f.cli.processes).toHaveLength(0)
    read(JSON.stringify(now))
    if (outcome === 'reply') {
      await expect(turn).resolves.toBe('reply to 1')
      expect(f.cli.processes[0]!.inputs).toHaveLength(1)
      f.cli.processes[0]!.end()
    } else {
      await expect(turn).rejects.toMatchObject({ code: 'claude_subscription_sign_in_required' })
      expect(f.cli.processes).toHaveLength(0)
    }
  }
  await f.service.stop()
})

it.each([
  { label: 'an explicitly foreign reply', send: (process: FakeClaudeCli['processes'][number]) => {
    const id = '11111111-1111-4111-8111-111111111111'
    process.emit(textDelta('another prompt', id), textDelta(' still typing'), resultFrame({ uuids: [id], text: 'another prompt still typing' }))
  } },
  { label: 'an unnamed task reply', send: (process: FakeClaudeCli['processes'][number]) => {
    process.emit(textDelta('old task text'), resultFrame({ origin: 'task-notification', text: 'old task text' }))
  } },
  { label: 'an empty unowned result', send: (process: FakeClaudeCli['processes'][number]) => {
    process.emit(resultFrame({ text: '', numTurns: 0 }))
  } }
])('resuming a one-shot ignores $label before the real answer', async ({ send }) => {
  const f = fixture()
  try {
    await f.chat()
    f.service.commitConversation('thread', 'h1')
    f.cli.processes[0].end()
    f.cli.reply = (message, process) => {
      send(process)
      // The owned result can itself carry the whole answer; any earlier text would displace it.
      process.emit(resultFrame({ uuids: [String(message.uuid)], text: 'current prompt answer' }))
    }
    const onText = vi.fn()
    await expect(f.chat({ headEntryId: 'h1', prompt: 'continue', onText })).resolves.toBe('current prompt answer')
    expect(onText.mock.calls).toEqual([['current prompt answer']])
    expect(f.cli.processes[1].options.resume).toBe(SESSION)
  } finally {
    await f.service.stop()
  }
})

it('a resumed older Claude without prompt IDs still returns and shows its answer', async () => {
  const f = fixture()
  try {
    await f.chat()
    f.service.commitConversation('thread', 'h1')
    f.cli.processes[0].end()
    f.cli.reply = (_message, process) => {
      process.emit(textDelta('legacy answer'), resultFrame({ text: 'legacy answer' }))
    }
    const onText = vi.fn()
    await expect(f.chat({ headEntryId: 'h1', prompt: 'continue', onText })).resolves.toBe('legacy answer')
    expect(onText.mock.calls).toEqual([['legacy answer']])
  } finally {
    await f.service.stop()
  }
})
