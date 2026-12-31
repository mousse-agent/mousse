/**
 * The final reply of a bot turn excludes notes before calls. Each finished row is also available to
 * the bot as it reads a follow-up and when the turn settles. The turn runs through the real
 * orchestrator on Claude Code; the runtime's events are hand-authored (they prove Mousse's side only), shaped like the
 * Claude driver's: text, a tool call, more text, and the turn's whole text as its result.
 */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { BotRoomAbort, type BotTurnDispatcher, type BotTurnSteer, type BotTurnWords } from '../../src/mms/bots/activation/dispatcher'
import { setSharedShellPath } from '../../src/mms/harness/shellPath'
import type { ClaudeSubscriptionProviderService } from '../../src/mms/harness/vendors/claude/ClaudeSubscriptionProviderService'
import { MousseMainService } from '../../src/mms/MousseMainService'
import { withBuiltInAgents } from '../../src/mms/run/testkit/harness'
import { ProviderAuthService } from '../../src/mms/providers/ProviderAuthService'
import type { RunEngine } from '../../src/mms/run/RunEngine'
import type { HeardPart } from '../../src/shared/heardReply'
import type { BotTurnPayload } from '../../src/mms/run/types'

let home: string
let main: MousseMainService

beforeAll(async () => {
  home = mkdtempSync(join(realpathSync(tmpdir()), 'mousse-bot-final-message-'))
  setSharedShellPath({ entries: [], source: 'login_shell' })
  vi.spyOn(ProviderAuthService.prototype, 'init').mockResolvedValue(undefined)
  main = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'test' })
  await main.start()
  withBuiltInAgents(main.providerInstances)
  main.settings.set({ provider: { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'opus' } })
})

afterAll(async () => {
  try {
    try { await main?.threads.flushSearchIndex() }
    finally { await main?.stop() }
  }
  finally {
    setSharedShellPath(undefined)
    vi.restoreAllMocks()
    rmSync(home, { recursive: true, force: true })
  }
})

type Chat = ClaudeSubscriptionProviderService['chat']
type Outcome = Parameters<BotTurnDispatcher['settle']>[1]

/**
 * Runs one bot dispatch whose runtime does `script`, through the profile's effect worker as any bot dispatch runs.
 * Returns what the dispatch settled with (the bot's reply) and the thread's reply rows.
 */
async function botTurn(script: (input: Parameters<Chat>[0], time: AbortController) => Promise<string>, options: { lane?: 'chat' | 'run'; events?: string[]; steer?: BotTurnSteer; unheard?: HeardPart[] } = {}): Promise<{ settled: Outcome; rows: string[]; ids: string[]; since: string[] }> {
  // `lane`: a bot's chat turn on its home thread, or its work on a thread of its own, as the engine makes them; `events`:
  // every message event of the thread, as windows and phones get them.
  const thread = options.lane ? main.threads.ensureExecutionThread(`bot-${options.lane}:${Math.random()}`, 'Bot thread', undefined, undefined, { botOwned: true }) : main.threads.createThread('Bot run')
  if (options.unheard) main.orchestrator.heardReplies.note(thread.id, options.unheard)
  const heard = (payload: { threadId?: string }) => { if (payload?.threadId === thread.id) options.events?.push(JSON.stringify(payload)) }
  for (const name of ['thread-message', 'thread-message-updated', 'thread-messages'] as const) main.orchestrator.on(name, heard)
  const scratch = mkdtempSync(join(home, 'scratch-'))
  const time = new AbortController()
  const settled: Outcome[] = []
  const dispatcher: BotTurnDispatcher = {
    prepare: (payload) => ({
      activationId: payload.activationId,
      dispatchN: payload.dispatchN,
      prompt: 'Report on this computer',
      selection: { instanceId: 'claude', model: 'opus' },
      policy: { approvals: 'grants', approve: 'host', tools: { allow: ['read', 'shell'] }, authority: { kind: 'bot', digest: 'd' } },
      authority: { time: { signal: time.signal }, appTools: new Set<string>(), check: () => ({ ok: true }), sandbox: { policy: { kind: 'open', revision: 1 }, computer: 'Laptop', runner: async () => ({ kind: 'open', revision: 1 }) } } as never,
      scratch,
      skills: [],
      history: 'none',
      ...(options.lane ? { lane: options.lane } : {}),
      ...(options.steer ? { steer: options.steer } : {})
    }),
    settle: (_payload, outcome) => { settled.push(outcome) },
    ownerOf: () => undefined,
    homeOf: (threadId) => options.lane === 'chat' && threadId === thread.id ? thread.id : options.lane === 'run' ? 'its-home' : undefined
  }
  main.orchestrator.setBotDispatcher(dispatcher)
  const chat = vi.spyOn(main.claudeSubscription, 'chat').mockImplementation((input) => script(input, time))
  const settleRun = vi.spyOn(main.personalBots!, 'settleRun')
  try {
    const runs = (main.orchestrator as unknown as { runEngine: RunEngine }).runEngine
    const sent = await runs.sendWithStart({ kind: 'send', starter: 'local', threadId: thread.id, clientRequestId: `${thread.id}:d1`, source: 'bot' },
      (runId): BotTurnPayload => ({ kind: 'bot', runId, threadId: thread.id, activationId: 'act-1', dispatchN: 1 }))
    if (sent.status !== 'accepted') throw new Error('rejected')
    await vi.waitFor(() => {
      expect(settled).toHaveLength(1)
      expect(settleRun).toHaveBeenCalledWith(sent.runId)
    }, { timeout: 20_000 })
  } finally {
    settleRun.mockRestore()
    chat.mockRestore()
    for (const name of ['thread-message', 'thread-message-updated', 'thread-messages'] as const) main.orchestrator.off(name, heard)
  }
  const replies = (main.threads.loadThreadData(thread.id).messages ?? []).filter((message) => message.role === 'assistant' && !message.kind)
  return { settled: settled[0]!, rows: replies.map((message) => message.content), ids: replies.map((message) => message.id), since: replies.map((message) => message.timestamp) }
}

const NOTE = 'Bash ate the $ signs; using a heredoc.'

/** Two notes, each before a call. */
function notesThenCalls(input: Parameters<Chat>[0]): string {
  input.onText('Checking the system.')
  input.onTool?.({ phase: 'start', callId: 'sh-1', title: 'Bash', toolName: 'Bash' })
  input.onTool?.({ phase: 'complete', callId: 'sh-1', title: 'Bash', toolName: 'Bash' })
  // Claude's frames put a blank line before each new text block, and say it is their own (`TurnFrames`).
  input.onTextSeparator?.('Checking the system.'.length, '\n\n')
  input.onText(`Checking the system.\n\n${NOTE}`)
  input.onTool?.({ phase: 'start', callId: 'sh-2', title: 'Bash', toolName: 'Bash' })
  input.onTool?.({ phase: 'complete', callId: 'sh-2', title: 'Bash', toolName: 'Bash' })
  input.onTextSeparator?.(`Checking the system.\n\n${NOTE}`.length, '\n\n')
  return `Checking the system.\n\n${NOTE}`
}

/** Every text of a thread's reply rows, as its message events sent them. */
const sent = (events: string[]) => events.flatMap((event) => [...event.matchAll(/"role":"assistant","content":("(?:[^"\\]|\\.)*")/g)].map((match) => JSON.parse(match[1]!) as string))

it.each([
  ['a marker in a code block of a chat reply', 'chat', 'Here is your Markdown.\n\n```md\n[[ask-name]] Placeholder key\n```\n\nDone.'],
  ['a work report, which never asks', 'run', 'Checked.\n[[ask-name]] Placeholder key']
] as const)('%s is kept as written, in its thread and in what it sends', async (_label, lane, whole) => {
  const events: string[] = []
  const { settled, rows } = await botTurn(async (input) => {
    input.onText(whole)
    return whole
  }, { lane, events })
  expect(settled.text).toBe(whole)
  expect(rows).toEqual([whole])
  expect(sent(events).at(-1)).toBe(whole)
}, 60_000)

it('work cut because it ran out of room hands back the reply it was writing, not its earlier notes', async () => {
  const { settled } = await botTurn(async (input, time) => {
    const whole = `${notesThenCalls(input)}\n\nSo far: the computer is called studio.`
    input.onText(whole)
    time.abort(new BotRoomAbort())
    return whole
  })
  expect(settled.text).toBe('So far: the computer is called studio.')
}, 60_000)

it('a chat turn that writes nothing after its last call hands over what it wrote before it', async () => {
  const { settled, ids } = await botTurn(async (input) => notesThenCalls(input), { lane: 'chat' })
  expect(settled).toMatchObject({ text: NOTE, messageId: ids[1] })
}, 60_000)

/** The owner's message reaching the turn as the bot's steer, read as Claude reads it: before its answer streams. */
function ownerMessage(): { steer: BotTurnSteer; replies: Array<readonly BotTurnWords[] | undefined>; read: (input: Parameters<Chat>[0], onText?: (text: string) => void) => Promise<void> } {
  let waiting = true
  const replies: Array<readonly BotTurnWords[] | undefined> = []
  const steer: BotTurnSteer = {
    attached: () => {},
    peek: () => (waiting ? 'also hetzner raised prices' : undefined),
    take: () => {
      if (!waiting) return undefined
      waiting = false
      return { text: 'also hetzner raised prices', token: 'owner-2' }
    },
    accepted: (_token, reply) => { replies.push(reply) },
    handedBack: () => {},
    compacted: () => {}
  }
  // The offer can come while `register` runs: the turn unregisters once it has read it.
  const read = async (input: Parameters<Chat>[0], onText?: (text: string) => void) => {
    let offered!: () => void
    const done = new Promise<void>((resolve) => { offered = resolve })
    const off = input.delivery!.register({
      offer: (batch) => {
        onText?.(batch.text)
        input.onSteerRead?.()
        input.delivery!.consumed(batch.token)
        offered()
      }
    })
    await done
    off()
  }
  return { steer, replies, read }
}

const TABLE = '| Host | Hourly |\n|---|---|\n| UpCloud | yes |'
const ANSWER = 'Then leave Hetzner out.'

it.each([
  ['a reply it had written goes to the owner as it stands', false],
  ['a note before a tool call stays a note', true]
] as const)('when the owner writes mid-turn, %s; the turn\'s reply is what it wrote after', async (_label, noteFirst) => {
  const owner = ownerMessage()
  const { settled, ids, since } = await botTurn(async (input) => {
    const before = noteFirst ? 'Searching the web.' : TABLE
    input.onText(before)
    if (noteFirst) {
      input.onTool?.({ phase: 'start', callId: 'web-1', title: 'web_search', toolName: 'web_search' })
      input.onTool?.({ phase: 'complete', callId: 'web-1', title: 'web_search', toolName: 'web_search' })
    }
    await owner.read(input)
    input.onTextSeparator?.(before.length, '\n\n')
    input.onText(`${before}\n\n${ANSWER}`)
    return `${before}\n\n${ANSWER}`
  }, { lane: 'chat', steer: owner.steer })
  expect(owner.replies).toEqual([[{ messageId: ids[0], text: noteFirst ? 'Searching the web.' : TABLE, since: since[0] }]])
  expect(settled.text).toBe(ANSWER)
  expect(settled.written).toEqual([...owner.replies[0]!, { messageId: ids[1], text: ANSWER, since: since[1] }])
}, 60_000)

it('a failure keeps the words it cut as an incomplete reply', async () => {
  const { settled, ids, since } = await botTurn(async (input) => {
    input.onText('The price is')
    throw new Error('provider failed')
  }, { lane: 'chat' })
  expect(settled.written).toEqual([{ messageId: ids[0], text: 'The price is', since: since[0], cut: true }])
}, 60_000)

it('what the owner did not hear of a spoken reply goes with their message mid-turn, or else with the turn, and never into the chat', async () => {
  const parts = [{ cut: 'Cut short.', missed: 'Never voiced.' }]
  const owner = ownerMessage()
  let steered = ''
  const events: string[] = []
  await botTurn(async (input) => {
    main.orchestrator.heardReplies.note(input.threadId!, parts)
    await owner.read(input, (text) => { steered = text })
    return ANSWER
  }, { lane: 'chat', steer: owner.steer, events })
  expect(steered).toContain('Never voiced.')
  expect(steered.endsWith('also hetzner raised prices')).toBe(true)
  expect(events.join('\n')).not.toContain('Never voiced.')

  const preambles: string[] = []
  await botTurn(async (input) => { preambles.push(input.turnPreamble ?? ''); return ANSWER }, { lane: 'chat', unheard: parts })
  expect(preambles).toEqual([expect.stringContaining('Never voiced.')])
}, 60_000)

// Claude Code reports these phases (`TurnFrames`), and Codex the same ones (tests/run/codexAdapter.test.ts).
it.each([['chat', 'complete', 1], ['run', 'complete', 1], ['chat', 'failed', 0]] as const)('a compaction inside a %s turn that ends %s gives the bot its memory again %d time(s)', async (lane, end, times) => {
  const phases: Array<boolean | 'compacted'> = []
  const steer: BotTurnSteer = {
    attached: () => {}, peek: () => undefined, take: () => undefined, accepted: () => {}, handedBack: () => {},
    compacted: () => { phases.push('compacted') },
    compacting: (active) => { phases.push(active) }
  }
  await botTurn(async (input) => {
    input.onCompaction?.('start')
    input.onCompaction?.(end)
    return ANSWER
  }, { lane, steer })
  expect(phases.filter((phase) => phase === 'compacted')).toHaveLength(times)
  expect(phases.filter((phase) => phase !== 'compacted')).toEqual([true, false])
}, 60_000)
