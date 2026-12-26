/**
 * Issue #360: an undo, an edit or a fork continues Claude's own session, cut at the right turn,
 * instead of replaying the conversation as text. The service is driven against `FakeClaudeCli`; the
 * session files Claude Code would write are written by the test, the way Claude Code lays them out.
 */
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { UserQuestionService } from '../src/mms/orchestrator/UserQuestionService'
import { ClaudeSubscriptionProviderService, type ClaudeSubscriptionChatInput } from '../src/mms/harness/vendors/claude/ClaudeSubscriptionProviderService'
import { cutBefore, sessionEnd } from '../src/mms/harness/vendors/claude/sessionCuts'
import { savedClaudeSession } from './support/claudeSessions'
import { FakeClaudeCli, type FakeClaudeProcess, resultFrame, SESSION, textDelta } from './run/fakeClaudeCli'

const dirs: string[] = []
const temp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
let claudeHome = ''
beforeEach(() => {
  claudeHome = temp('claude-config-test-')
  vi.stubEnv('CLAUDE_CONFIG_DIR', claudeHome)
  writeFileSync(join(claudeHome, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'test-account' } }))
})
afterEach(() => {
  vi.unstubAllEnvs()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/**
 * Appends one turn to a session file as Claude Code writes it: the prompt under Mousse's id, an
 * attachment, the reply, and an attachment Claude Code never streams. Returns the turn's last entry.
 */
function writeTurn(home: string, sessionId: string, prompt: string, parent: string | null, folder = 'project'): string {
  const dir = join(home, 'projects', folder)
  mkdirSync(dir, { recursive: true })
  const lines = [
    { type: 'queue-operation' },
    { type: 'user', uuid: prompt, parentUuid: parent, isSidechain: false, message: { role: 'user', content: 'prompt' } },
    { type: 'attachment', uuid: `${prompt}-reminder`, parentUuid: prompt, isSidechain: false },
    { type: 'user', uuid: `${prompt}-side`, parentUuid: null, isSidechain: true },
    { type: 'assistant', uuid: `${prompt}-reply`, parentUuid: `${prompt}-reminder`, isSidechain: false },
    { type: 'attachment', uuid: `${prompt}-snapshot`, parentUuid: `${prompt}-reply`, isSidechain: false },
    { type: 'cost-state' }
  ]
  appendFileSync(join(dir, `${sessionId}.jsonl`), lines.map((line) => JSON.stringify(line)).join('\n') + '\n')
  return `${prompt}-snapshot`
}

/** An answer whose result carries usage, as Claude Code's do: the saved session gets a usage baseline. */
function measuredAnswer(process: FakeClaudeProcess, uuid: string, text = 'ok'): void {
  process.emit(textDelta(text, uuid), {
    ...resultFrame({ uuids: [uuid], text }),
    total_cost_usd: 0.1,
    modelUsage: { 'claude-sonnet-4-6': { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.1, contextWindow: 200000 } }
  })
}

function fixture(extra: Partial<ConstructorParameters<typeof ClaudeSubscriptionProviderService>[2]> = {}) {
  const home = temp('claude-cut-test-')
  const binary = join(home, 'claude')
  writeFileSync(binary, 'fixture')
  chmodSync(binary, 0o755)
  const settingsPath = join(home, 'providers', 'claude-subscription', 'settings.json')
  mkdirSync(join(home, 'providers', 'claude-subscription'), { recursive: true })
  writeFileSync(settingsPath, JSON.stringify({ loginPolicy: 'cli', binaryPath: binary, models: [{ id: 'sonnet', label: 'Sonnet' }] }))
  const cli = new FakeClaudeCli()
  /** The service of a daemon; called again, the next daemon's over the same files. */
  const serve = () => new ClaudeSubscriptionProviderService(home, new UserQuestionService(), {
    launchConfig: () => ({ binaryPath: binary }),
    query: cli.query,
    live: { noticeDelayMs: 10 },
    runAuth: vi.fn(async () => JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' })),
    ...extra
  })
  const service = serve()
  const chat = (extra: Partial<ClaudeSubscriptionChatInput> = {}) =>
    service.chat({
      threadId: 'thread', cwd: home, model: 'sonnet', prompt: 'hello', permissionMode: 'full', onText: vi.fn(),
      ...(extra.headEntryId === undefined ? { headEntryId: extra.history ? extra.history : null } : {}),
      ...extra
    })
  /** Every prompt Mousse pushed, across processes, in order. */
  const prompts = () => cli.processes.flatMap((process) => process.inputs.map((message) => String(message.uuid)))
  /** A finished turn that starts from `before` and leaves `after`, committed as the adapter commits it. */
  const turn = async (before: string, after: string, extra: Partial<ClaudeSubscriptionChatInput> = {}) => {
    const text = await chat({ history: before, ...extra })
    service.commitConversation(extra.threadId ?? 'thread', after)
    return text
  }
  const saved = (threadId = 'thread') =>
    savedClaudeSession(dirname(settingsPath), threadId) as { sessionId: string; turns?: Array<{ prompt?: string; headEntryId?: string | null }>; fork?: { from: string; at: string } } | undefined
  return { home, cli, service, serve, chat, turn, prompts, saved }
}

/** Three turns on one session, with the file Claude Code would have written for them. */
async function threeTurns(f: ReturnType<typeof fixture>, home = claudeHome) {
  await f.turn('', 'h1')
  await f.turn('h1', 'h2')
  await f.turn('h2', 'h3')
  const [p1, p2, p3] = f.prompts()
  const end1 = writeTurn(home, SESSION, p1, null)
  const end2 = writeTurn(home, SESSION, p2, end1)
  const end3 = writeTurn(home, SESSION, p3, end2)
  return { p1, p2, p3, end1, end2, end3 }
}

describe('reading a cut from a Claude Code session file', () => {
  it('cuts before a prompt at the entry it follows, and finds the end of the main chain', () => {
    const end1 = writeTurn(claudeHome, 'session', 'p1', null)
    writeTurn(claudeHome, 'session', 'p2', end1)
    appendFileSync(join(claudeHome, 'projects', 'project', 'session.jsonl'), '{"type":"user","uuid":"cut sh')
    expect(cutBefore(claudeHome, 'session', 'p2')).toBe('p1-snapshot')
    // The first prompt follows nothing: there is no cut before it.
    expect(cutBefore(claudeHome, 'session', 'p1')).toBeUndefined()
    expect(cutBefore(claudeHome, 'session', 'unknown')).toBeUndefined()
    expect(cutBefore(claudeHome, 'missing', 'p2')).toBeUndefined()
    expect(sessionEnd(claudeHome, 'session')).toBe('p2-snapshot')
    expect(sessionEnd(claudeHome, 'missing')).toBeUndefined()
  })

  it('ends the main chain at its last entry, past metadata that has an id of its own', () => {
    writeTurn(claudeHome, 'session', 'p1', null)
    const file = join(claudeHome, 'projects', 'project', 'session.jsonl')
    appendFileSync(file, [JSON.stringify({ type: 'custom-title', uuid: 'title', customTitle: 'Renamed' }), 'null', '42'].join('\n') + '\n')
    expect(sessionEnd(claudeHome, 'session')).toBe('p1-snapshot')
    expect(cutBefore(claudeHome, 'session', 'p1')).toBeUndefined()
  })
})

describe('a turn whose end the service that ran it did not see', () => {
  const ask = (home: string, prompt: string, head: string | null) => ({ threadId: 'thread', cwd: home, model: 'sonnet', prompt, permissionMode: 'full' as const, onText: vi.fn(), headEntryId: head, history: head ?? '' })

  // Its Claude Code outlives a crash of the service until the turn is done, and writes to the session it runs in.
  it('goes on in a copy of the session, from then on the thread\'s own', async () => {
    const f = fixture()
    await f.chat()
    const next = f.serve()
    next.commitConversation('thread', 'h1')
    // Compacting in place would share the file too: Mousse compacts its own copy of the history instead.
    expect(await next.compactConversation('thread', 'h1', undefined, undefined, new AbortController().signal)).toBeNull()
    await next.chat(ask(f.home, 'go on', 'h1'))
    const copy = f.cli.last.options.sessionId
    expect(f.cli.last.options).toMatchObject({ resume: SESSION, forkSession: true, sessionId: expect.any(String) })
    expect(f.cli.last.options.resumeSessionAt).toBeUndefined()
    expect(f.cli.last.text(0)).not.toContain('Previous conversation')
    expect(f.saved().sessionId).toBe(copy)
    expect(f.saved().turns).toHaveLength(2)
    next.commitConversation('thread', 'h2')
    await next.stop()

    await f.serve().chat(ask(f.home, 'and on', 'h2'))
    expect(f.cli.last.options.resume).toBe(copy)
    expect(f.cli.last.options.forkSession).toBeUndefined()
  })

  it('gets the history as text when Claude Code cannot open the session', async () => {
    const f = fixture()
    await f.chat()
    const next = f.serve()
    next.commitConversation('thread', 'h1')
    f.cli.reply = (message, process) => {
      if (process.options.resume) process.emit(resultFrame({ error: `No conversation found with session ID: ${SESSION}` }))
      else process.answer(String(message.uuid), 'from text')
    }
    expect(await next.chat(ask(f.home, 'go on', 'h1'))).toBe('from text')
    expect(f.cli.last.text(0)).toContain('Previous conversation')
  })
})

describe('an undo or an edit on a Claude thread', () => {
  it.each([
    ['an undo of the last turn', 'h2', 'p3' as const, 'end2' as const],
    ['an edit of the second message', 'h1', 'p2' as const, 'end1' as const]
  ])('%s resumes the session cut before the first left-out prompt, into a new session', async (_name, history, leftOut, cut) => {
    const f = fixture()
    const turns = await threeTurns(f)
    expect(f.saved().turns).toEqual([
      { prompt: turns.p1, headEntryId: 'h1' },
      { prompt: turns.p2, headEntryId: 'h2' },
      { prompt: turns.p3, headEntryId: 'h3' }
    ])
    await f.turn(history, 'after')
    expect(f.cli.processes).toHaveLength(2)
    expect(f.cli.processes[0].closed).toBe(true)
    const options = f.cli.last.options
    expect(options).toMatchObject({ resume: SESSION, resumeSessionAt: turns[cut], forkSession: true })
    expect(options.sessionId).toEqual(expect.any(String))
    expect(options.sessionId).not.toBe(SESSION)
    expect(f.cli.last.text(0)).not.toContain('Previous conversation')
    // The thread continues on the branch, which keeps the turns before the cut and gains this one.
    const saved = f.saved()
    expect(saved.sessionId).toBe(options.sessionId)
    expect(saved.turns?.map((turn) => turn.prompt)).toEqual([...f.prompts().slice(0, leftOut === 'p3' ? 2 : 1), f.cli.last.uuid(0)])
    // The next turn continues the branch's process without another cut.
    await f.turn('after', 'later')
    expect(f.cli.processes).toHaveLength(2)
  })

  it('a stopped turn is a turn of the session: undoing it cuts before its prompt', async () => {
    const f = fixture()
    await f.turn('', 'h1')
    f.cli.reply = undefined
    const abort = new AbortController()
    const stopped = f.chat({ history: 'h1', signal: abort.signal })
    await vi.waitFor(() => expect(f.cli.last.inputs).toHaveLength(2))
    // Claude started on the prompt, so it is in the session.
    f.cli.last.emit(textDelta('partial', f.cli.last.uuid(1)))
    await vi.waitFor(() => expect(f.cli.last.queued).toEqual([]))
    await new Promise((resolve) => setTimeout(resolve, 20))
    abort.abort()
    await expect(stopped).rejects.toThrow()
    f.service.commitConversation('thread', 'h1+stopped')
    const [p1, p2] = f.prompts()
    expect(f.saved().turns?.map((turn) => turn.prompt)).toEqual([p1, p2])
    const end1 = writeTurn(claudeHome, SESSION, p1, null)
    writeTurn(claudeHome, SESSION, p2, end1)
    f.cli.reply = (message, process) => process.answer(String(message.uuid), 'again')
    // Stop leaves the process open; an undo of the stopped message cuts the session before it.
    await f.turn('h1', 'h1+again')
    expect(f.cli.last.options).toMatchObject({ resume: SESSION, resumeSessionAt: end1, forkSession: true })
  })

  it('a session file Mousse cannot read gives the history as text, and the thread can send again', async () => {
    const f = fixture()
    await threeTurns(f)
    const file = join(claudeHome, 'projects', 'project', `${SESSION}.jsonl`)
    rmSync(file)
    // Found, but reading it fails.
    mkdirSync(file)
    await f.turn('h2', 'after')
    expect(f.cli.last.options.resumeSessionAt).toBeUndefined()
    expect(f.cli.last.text(0)).toContain('Previous conversation')
    expect(await f.chat({ history: 'after' })).toEqual(expect.stringContaining('reply to'))
  })

  it('a cut turn that ends before Claude Code made the new session keeps the session\'s turns, so the resend cuts again', async () => {
    const f = fixture()
    f.cli.reply = (message, process) => measuredAnswer(process, String(message.uuid))
    const turns = await threeTurns(f)
    let ended = false
    f.cli.reply = (message, process) => {
      if (process.options.resumeSessionAt && !ended) {
        ended = true
        process.end()
      } else measuredAnswer(process, String(message.uuid))
    }
    await expect(f.chat({ history: 'h2' })).rejects.toThrow()
    expect(ended).toBe(true)
    expect(f.saved().sessionId).toBe(SESSION)
    expect(f.saved().turns?.map((turn) => turn.prompt)).toEqual([turns.p1, turns.p2, turns.p3])
    await f.turn('h2', 'after')
    expect(f.cli.last.options).toMatchObject({ resume: SESSION, resumeSessionAt: turns.end2, forkSession: true })
    expect(f.cli.last.text(0)).not.toContain('Previous conversation')
  })

  it('when Claude Code cannot open the cut, the turn runs again once with the history as text', async () => {
    const f = fixture()
    await threeTurns(f)
    f.cli.reply = (message, process) => {
      if (process.options.resumeSessionAt) process.emit(resultFrame({ error: 'No message found with message.uuid of: gone' }))
      else process.answer(String(message.uuid), 'from text')
    }
    expect(await f.chat({ history: 'h2' })).toBe('from text')
    expect(f.cli.processes).toHaveLength(3)
    expect(f.cli.processes[1].options.resumeSessionAt).toBeDefined()
    expect(f.cli.last.options.resume).toBeUndefined()
    expect(f.cli.last.text(0)).toContain('Previous conversation')
  })

  it('runs one-shot turns cut the same way, with the prompt under Mousse\'s id', async () => {
    const f = fixture({ live: false })
    const turns = await threeTurns(f)
    expect(f.cli.processes.every((process) => process.inputs[0].uuid)).toBe(true)
    await f.turn('h2', 'after')
    expect(f.cli.last.options).toMatchObject({ resume: SESSION, resumeSessionAt: turns.end2, forkSession: true })
    expect(f.cli.last.text(0)).not.toContain('Previous conversation')
  })

  it('reads the session files of the home the entry runs with', async () => {
    const own = temp('claude-own-home-')
    writeFileSync(join(own, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'test-account' } }))
    const f = fixture({ baseEnv: () => ({ ...process.env, CLAUDE_CONFIG_DIR: own }) })
    const turns = await threeTurns(f, own)
    await f.turn('h2', 'after')
    expect(f.cli.last.options.env?.CLAUDE_CONFIG_DIR).toBe(own)
    expect(f.cli.last.options).toMatchObject({ resumeSessionAt: turns.end2, forkSession: true })
  })
})

describe('a fork of a Claude thread', () => {
  it('branches the session after the forked turn; the fork\'s first turn makes the branch and the source is untouched', async () => {
    const f = fixture()
    const turns = await threeTurns(f)
    const branch = f.service.forkConversation({ prompt: turns.p2 }, 'fork')
    expect(branch).toEqual(expect.any(String))
    expect(f.saved('fork')).toMatchObject({ sessionId: branch, fork: { from: SESSION, at: turns.end2 } })
    // Whatever history the fork's thread carries, its first turn runs on the branch.
    await f.turn('parent history', 'fork h1', { threadId: 'fork' })
    expect(f.cli.last.options).toMatchObject({ resume: SESSION, resumeSessionAt: turns.end2, forkSession: true, sessionId: branch })
    expect(f.cli.last.text(0)).not.toContain('Previous conversation')
    expect(f.saved('fork').fork).toBeUndefined()
    expect(f.saved('fork').sessionId).toBe(branch)
    // The source thread continues its own session.
    await f.turn('h3', 'h4')
    expect(f.saved().sessionId).toBe(SESSION)
    expect(f.cli.processes[0].closed).toBe(false)
  })

  // Every fork holds the turns before its cut too, and which file is read first is by chance: one id on each side.
  it.each([
    ['fork 20', 'runs a turn'],
    ['fork 3', 'runs a turn'],
    ['fork 20', 'has no session file']
  ])('forks the thread again when an earlier fork of it (%s) %s', async (earlier, state) => {
    const f = fixture()
    const turns = await threeTurns(f)
    const branch = f.service.forkConversation({ prompt: turns.p2 }, earlier)!
    await f.turn('parent history', 'fork h1', { threadId: earlier })
    let running: Promise<unknown> | undefined
    if (state === 'runs a turn') {
      const end1 = writeTurn(claudeHome, branch, turns.p1, null)
      writeTurn(claudeHome, branch, f.prompts().at(-1)!, writeTurn(claudeHome, branch, turns.p2, end1))
      const sent = f.prompts().length
      f.cli.last.onInput = null
      running = f.chat({ threadId: earlier, history: 'fork h1', prompt: 'wait here' })
      await vi.waitFor(() => expect(f.prompts()).toHaveLength(sent + 1))
    }
    expect(f.service.forkConversation({ prompt: turns.p2 }, 'again')).toEqual(expect.any(String))
    expect(f.saved('again').fork).toEqual({ from: SESSION, at: turns.end2 })
    if (running) measuredAnswer(f.cli.last, f.prompts().at(-1)!)
    await running
  })

  it('a fork of the latest turn keeps the session as it is now, so later turns of the source stay out', async () => {
    const f = fixture()
    const turns = await threeTurns(f)
    expect(f.service.forkConversation({ prompt: turns.p3 }, 'fork')).toEqual(expect.any(String))
    expect(f.saved('fork').fork).toEqual({ from: SESSION, at: turns.end3 })
  })

  it('a fork whose turn is gone, or whose session file is, uses the portable handoff; one whose history was handed over drops the branch', async () => {
    const f = fixture()
    const turns = await threeTurns(f)
    expect(f.service.forkConversation({ prompt: 'not a turn' }, 'fork')).toBeNull()
    expect(f.service.forkConversation({ prompt: turns.p1, instanceId: 'another' }, 'fork')).toBeNull()
    expect(f.service.forkConversation({ prompt: turns.p2 }, 'fork')).toEqual(expect.any(String))
    await f.turn('handed over', 'fork h1', { threadId: 'fork', historyHandedOver: true })
    expect(f.cli.last.options.resume).toBeUndefined()
    expect(f.cli.last.text(0)).toContain('Previous conversation')
    rmSync(join(claudeHome, 'projects'), { recursive: true })
    expect(f.service.forkConversation({ prompt: turns.p2 }, 'fork 2')).toBeNull()
  })

  it('a fork whose branch Claude Code cannot open fails so the resend forks again', async () => {
    const f = fixture()
    const turns = await threeTurns(f)
    f.service.forkConversation({ prompt: turns.p2 }, 'fork')
    f.cli.reply = (message, process) => process.emit(resultFrame({ error: `No conversation found with session ID: ${SESSION}` }))
    await expect(f.chat({ threadId: 'fork', history: '' })).rejects.toMatchObject({ code: 'binding_stale' })
    expect(f.saved('fork')).toBeUndefined()
  })
})
