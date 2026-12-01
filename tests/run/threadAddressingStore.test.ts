/**
 * Thread addresses over the real thread store (docs/plans/tool-api.md §1.2 "Addressing"). The store refuses to look up
 * text that can't be a thread id ("child:Adder", "code reviewer"), so an address is never looked up as one: titles,
 * `child:`, `sibling:` and `bot:` resolve, and a name that matches nothing is the usual refusal with candidates. A bot's
 * `bot:` is judged by the Claude permission hook (`ClaudeLockedGate`) through the same resolver, with no error.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ProjectManager } from '../../src/mms/data/ProjectManager'
import { ThreadDataStore } from '../../src/mms/data/ThreadDataStore'
import { createBotAuthority } from '../../src/mms/bots/authority/botAuthority'
import { RunCounters } from '../../src/mms/harness/budget'
import { ClaudeLockedGate } from '../../src/mms/harness/claude/locked'
import { CLAUDE_MOUSSE_TOOL_PREFIX } from '../../src/mms/run/mcp/attachment'
import { BOT_SEND_TOOL } from '../../src/shared/bots/personal/botMessages'
import { appToolRegistry, appTurn, denied, fakeAppToolHost } from './appToolsFixture'
import { delegationFixture, type DelegationFixture } from './delegationFixture'
import { NO_FILE_SCOPE } from '../../src/mms/bots/files/BotFileAccess'

describe('thread addresses over the real thread store', () => {
  let fx: DelegationFixture | undefined
  let home: string | undefined
  const previousHome = process.env.MOUSSE_HOME
  afterEach(() => {
    fx?.dispose()
    fx = undefined
    if (previousHome === undefined) delete process.env.MOUSSE_HOME
    else process.env.MOUSSE_HOME = previousHome
    if (home) rmSync(home, { recursive: true, force: true })
    home = undefined
  })

  /** `parent` has subagents Adder and "code reviewer", both running; `botchat` is a personal bot's chat that may reach Pip Helper. */
  const world = async () => {
    home = mkdtempSync(join(tmpdir(), 'mousse-address-store-'))
    process.env.MOUSSE_HOME = home
    const store = new ThreadDataStore(new ProjectManager())
    fx = delegationFixture()
    const f = fx
    const parentRun = await f.runningRun('parent')
    const adder = await f.delegate(parentRun.runId, 'c1', { title: 'Adder' })
    const reviewer = await f.delegate(parentRun.runId, 'c2', { title: 'code reviewer' })
    f.engine.markStarting(adder.childRunId)
    const adderRun = f.engine.markRunning(adder.childRunId)
    f.engine.markStarting(reviewer.childRunId)
    f.engine.markRunning(reviewer.childRunId)
    const botRun = await f.runningRun('botchat')
    store.createThread('Lead', undefined, undefined, { id: 'parent', started: true })
    store.createThread('Adder', undefined, undefined, { id: adder.childThreadId, started: true })
    store.createThread('code reviewer', undefined, undefined, { id: reviewer.childThreadId, started: true })
    store.createThread('Bot chat', undefined, undefined, { id: 'botchat', started: true })
    const activationOf = vi.fn((threadId: string) => (threadId === 'botchat' ? { botId: 'bot-1', role: 'activation' } : undefined))
    const list = vi.fn(() => [{ botId: 'bot-2', name: 'Pip Helper' }])
    const fake = fakeAppToolHost({
      threadMeta: (id) => store.getThread(id),
      listThreads: () => store.listAllThreads(),
      showAgentAction: vi.fn(),
      sendToThread: vi.fn(async () => ({ runId: 'run:sent', sequence: 1, queued: false, replayed: false }))
    })
    const { registry, turns, request } = appToolRegistry(f.engine, fake.host, { bots: () => ({ host: { activationOf, bots: { list } } }) as never })
    const runs: Record<string, string> = { parent: parentRun.runId, [adder.childThreadId]: adderRun.runId }
    for (const [threadId, runId] of Object.entries(runs)) turns.register(appTurn({ threadId, runId, subagent: threadId !== 'parent' }))
    turns.register(appTurn({ threadId: 'botchat', runId: botRun.runId, bot: { appTools: new Set(['thread_send', BOT_SEND_TOOL]), role: 'activation', activationId: 'act-1' } as never }))
    const send = (from: string, thread: string) => registry.call('thread_send', { thread, content: 'hi', intent: 'note' }, request({ threadId: from, runId: runs[from] }))
    const sentTo = async (from: string, thread: string) => (JSON.parse((await send(from, thread)).text) as { threadId?: string }).threadId
    const gate = new ClaudeLockedGate({
      authority: createBotAuthority({ files: NO_FILE_SCOPE,
        activationId: 'act-1', role: 'activation', permissions: { tools: [], appTools: ['thread_send', BOT_SEND_TOOL], mcp: [], skills: [], workspace: null },
        waiting: () => false, counters: new RunCounters(), time: { deadline: () => Number.MAX_SAFE_INTEGER, signal: new AbortController().signal }, spend: null
      }),
      resolveAppCall: (name, args) => registry.resolveCall(name, args, { threadId: 'botchat', runId: botRun.runId }),
      cwd: process.cwd(), commands: { kind: 'unavailable', refusal: 'No commands here.' }, temps: [], systemPrompt: ''
    }, true)
    return { send, sentTo, gate, resolve: (name: string, args: Record<string, unknown>) => registry.resolveCall(name, args, { threadId: 'botchat', runId: botRun.runId }), activationOf, list, adder: adder.childThreadId, reviewer: reviewer.childThreadId }
  }

  it('child:<title>, sibling:<title> and a bare title with a space resolve, and an unknown name is refused with candidates', async () => {
    const { send, sentTo, adder, reviewer } = await world()
    expect(await sentTo('parent', 'child:Adder')).toBe(adder)
    expect(await sentTo('parent', 'child:code reviewer')).toBe(reviewer)
    expect(await sentTo('parent', 'code reviewer')).toBe(reviewer)
    expect(await sentTo(adder, 'sibling:code reviewer')).toBe(reviewer)
    expect(await sentTo(adder, 'sibling: Code  Reviewer')).toBe(reviewer)
    const unknown = await denied(send('parent', 'child:Nobody'))
    expect(unknown).toMatchObject({ code: 'unknown_address' })
    expect((unknown!.details.candidates as Array<{ title: string }>).map((row) => row.title)).toEqual(['Adder', 'code reviewer'])
    expect(await denied(send('parent', 'nobody here'))).toMatchObject({ code: 'unknown_address' })
  })

  it('bot:<name> on a bot turn resolves through the bot port, and the Claude permission hook judges it without failing', async () => {
    const { gate, activationOf, list, resolve } = await world()
    // Resolved through the bot port: a message to Pip Helper runs as bot_send, which this bot holds.
    expect(resolve('thread_send', { thread: 'bot:Pip Helper', content: 'hi' })).toEqual({ name: 'thread_send', variant: 'bot_send', args: { content: 'hi', bot: 'bot-2' } })
    expect(gate.preToolUse(`${CLAUDE_MOUSSE_TOOL_PREFIX}thread_send`, { thread: 'bot:Pip Helper', content: 'hi' })).toEqual({ ok: true })
    expect(activationOf).toHaveBeenCalledWith('botchat')
    expect(list).toHaveBeenCalledWith('bot-1')
    const unknown = gate.preToolUse(`${CLAUDE_MOUSSE_TOOL_PREFIX}thread_send`, { thread: 'bot:Nobody', content: 'hi' })
    expect(unknown).toMatchObject({ ok: false, reason: expect.stringContaining('You may reach: "Pip Helper"') })
  })
})
