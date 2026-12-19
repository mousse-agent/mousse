/**
 * A bot's catalogue turn on Pi (docs/plans/bot-context.md §15): the tools it holds beyond its core set are registered
 * hidden (callable, never declared); `tool_catalogue {"tool": ...}` gives one tool it holds with its schema; `use_tool`
 * takes its arguments left out or as a JSON string and repairs them as Pi repairs a direct call's, at the gate
 * (`resolveCall`) and when it runs (`call`) alike. A tool the bot does not hold (no grant, its power switched off) never
 * gets a schema, a declaration or a hidden registration. Off Pi (Codex), `use_tool` stays as it was.
 *
 * Inputs: the tool named (held app tool, owner MCP tool, ungranted app tool, switched-off app tool, unknown name) ×
 * its arguments (object, JSON string, left out, a number as a string, missing a required field) × the runtime (Pi, Codex).
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { createBotAuthority } from '../../src/mms/bots/authority/botAuthority'
import { botManifestDigest, compileBotThread, type CompileInput } from '../../src/mms/bots/grants/compile'
import { AppToolTurns, createAppToolRegistry, type AppToolHost, type AppToolTurn, type BotAppToolDeps, type McpCallRequest } from '../../src/mms/run/mcp/appTools'
import type { BotMcpTool } from '../../src/shared/bots/personal/authority'
import { THEME_SET_TOOL } from '../../src/mms/run/mcp/appTools/appearance'
import { BOT_THREADS_PERMISSION, botStarterManifest } from '../../src/shared/bots/personal/manifest'
import { appTurn, fakeAppToolHost } from './appToolsFixture'
import { delegationFixture } from './delegationFixture'
import { NO_FILE_SCOPE } from '../../src/mms/bots/files/BotFileAccess'

const THREAD = 'bot-run'
const base = mkdtempSync(join(tmpdir(), 'mousse-bot-catalogue-pi-'))
afterAll(() => rmSync(base, { recursive: true, force: true }))

const JOB: CompileInput['botTools'] = {
  workWaiting: false, escalate: true, consult: false, memory: true, scheduled: false, frontDesk: false, watcherStart: false, threads: 'read', profiler: false,
  themes: false, owner: true, tasks: true, images: false, applets: false, subagents: true, questions: false, cards: false, bots: false, catalogue: 'use_tool'
}

/** A tool the job does not grant (`themes: false`). */
const UNGRANTED_TOOL = THEME_SET_TOOL
const NOTES: BotMcpTool = {
  name: 'notes__search', providerName: 'notes_search', server: 'srv-notes', tool: 'search', serverName: 'Notes', description: 'Search the notes.',
  inputSchema: { type: 'object', properties: { limit: { type: 'number' } }, required: ['limit'] }
} as BotMcpTool

const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
})

async function world(opts: { pi?: boolean; off?: string[]; stillHolds?: (tool: string) => string | undefined; threads?: boolean; frontDesk?: boolean } = {}) {
  const starter = botStarterManifest()
  const grant = opts.threads ? { ...starter, appTools: [...starter.appTools, BOT_THREADS_PERMISSION] } : starter
  const scratch = join(base, 'scratch', Math.random().toString(36).slice(2))
  mkdirSync(scratch, { recursive: true })
  const compiled = compileBotThread({
    grant, digest: botManifestDigest(grant), thread: {}, scratch, profileHome: base,
    nativeNames: (tools) => ({ ok: true, names: [...tools] }), remaining: { deadlineMs: 600_000 }, botTools: { ...JOB, ...(opts.threads ? { threads: 'all' as const } : {}), ...(opts.frontDesk ? { frontDesk: true } : {}) }
  })
  if (!compiled.ok) throw new Error(compiled.error.message)
  const fx = delegationFixture({ profileHome: mkdtempSync(join(base, 'profile-')) })
  disposers.push(() => fx.dispose())
  const runRow = await fx.runningRun(THREAD)
  const fake = fakeAppToolHost({ botRole: () => 'activation' } as Partial<AppToolHost>)
  const turns = new AppToolTurns()
  const deps = { host: { activationOf: () => ({ botId: 'b1', activationId: 'act-1', lane: 'run' }) }, activity: { onAppResult: () => undefined, onAllowed: () => undefined, drain: () => [] } } as unknown as BotAppToolDeps
  const { registry } = createAppToolRegistry({ host: fake.host, engine: fx.engine, turns, bots: () => deps, botMemory: () => undefined, options: { userMcp: {} as never } })
  const authority = createBotAuthority({
    files: NO_FILE_SCOPE, activationId: 'act-1', role: 'activation', permissions: compiled.permissions, waiting: () => false,
    counters: { charge: () => ({ ok: true, count: 1 }) }, time: { deadline: () => 0, signal: new AbortController().signal }, spend: null,
    catalogueOff: () => new Set(opts.off ?? [])
  })
  const runId = runRow.runId
  turns.register(appTurn({ threadId: THREAD, runId, turnToken: 'turn-1', bot: { ...authority, mcpTools: [NOTES], ...(opts.stillHolds ? { stillHolds: opts.stillHolds } : {}) }, approvals: 'never', ...(opts.pi === false ? {} : { piTools: true as const }) }) as AppToolTurn)
  const request = (): McpCallRequest => ({
    credential: { threadId: THREAD, runId, provider: opts.pi === false ? 'codex' : 'pi', accessLevel: 'manage', binding: 'drained_turn', current: () => true },
    toolCallId: `mcp:call-${Math.random()}`,
    signal: new AbortController().signal
  })
  const call = async (name: string, args: Record<string, unknown>) => (await registry.call(name, args, request())) as { text: string; isError?: boolean }
  const at = { threadId: THREAD, runId }
  return { registry, call, at, listed: () => registry.listForTurn(THREAD, runId), granted: compiled.permissions.appTools }
}

describe('what a bot catalogue turn on Pi registers', () => {
  it('declares its core set, registers every other tool it holds hidden, and leaves an ungranted tool out entirely', async () => {
    const w = await world()
    const listed = w.listed()
    const declared = listed.filter((tool) => !tool.hidden).map((tool) => tool.name)
    const hidden = listed.filter((tool) => tool.hidden).map((tool) => tool.name)
    expect(declared).toEqual(expect.arrayContaining(['memory_search', 'tool_catalogue', 'use_tool']))
    expect(declared).not.toContain('files_read')
    expect(hidden).toContain('files_read')
    // Every hidden tool is one its grant holds; theme changes are not granted.
    for (const name of hidden) expect(w.granted).toContain(name)
    expect(listed.map((tool) => tool.name)).not.toContain(UNGRANTED_TOOL)
    // Its `use_tool` takes its arguments left out or as a string.
    const useTool = listed.find((tool) => tool.name === 'use_tool')!
    expect(useTool.inputSchema.required).toEqual(['tool'])
  })
})

describe('use_tool on a bot catalogue turn on Pi', () => {
  it('refuses an ungranted tool with its grant refusal, never its schema, whatever its arguments', async () => {
    const w = await world()
    const ran = await w.call('use_tool', { tool: UNGRANTED_TOOL, arguments: 'not json' })
    expect(ran.isError).toBe(true)
    expect(ran.text).not.toContain('Arguments:')
    expect(ran.text).not.toContain('invalid_arguments')
  })
})

describe('a tool with variants is held while any variant is', () => {
  const hidden = (w: Awaited<ReturnType<typeof world>>) => w.listed().filter((tool) => tool.hidden).map((tool) => tool.name)
  it('a bot holding only approval_respond keeps request_answer; with every variant revoked it loses it', async () => {
    const others = ['request_answer', 'answer_subagent', 'question_answer']
    const kept = await world({ threads: true, stillHolds: (tool) => (others.includes(tool) ? 'not held' : undefined) })
    expect(hidden(kept)).toContain('request_answer')
    expect((await kept.call('tool_catalogue', { tool: 'request_answer' })).text).toContain('Arguments: {')
    const lost = await world({ threads: true, stillHolds: (tool) => ([...others, 'approval_respond'].includes(tool) ? 'revoked' : undefined) })
    expect(hidden(lost)).not.toContain('request_answer')
    expect((await lost.call('tool_catalogue', { tool: 'request_answer' })).text).not.toContain('Arguments:')
  })

  it('a variant held at the start but revoked, and another live but never granted, hold nothing together', async () => {
    // The bot's grant holds `approval_respond` only; it is revoked now, while the other variants pass the live check.
    const split = await world({ threads: true, stillHolds: (tool) => (tool === 'approval_respond' ? 'revoked' : undefined) })
    expect(split.granted).not.toContain('question_answer')
    expect(hidden(split)).not.toContain('request_answer')
    expect((await split.call('tool_catalogue', { tool: 'request_answer' })).text).not.toContain('Arguments:')
  })
})

describe('a tool held through a variant registered apart', () => {
  it('a bot holding work_stop but not thread_stop has thread_stop hidden, and its use_tool call is judged as work_stop', async () => {
    const w = await world({ frontDesk: true })
    expect(w.granted).toContain('work_stop')
    expect(w.granted).not.toContain('thread_stop')
    expect(w.listed().filter((tool) => tool.hidden).map((tool) => tool.name)).toContain('thread_stop')
    // Stopping its own work resolves to the work_stop variant; the grant check that follows holds it to that variant.
    const resolved = w.registry.resolveCall('use_tool', { tool: 'thread_stop', arguments: { runId: 'w1' } }, w.at)
    expect(resolved).toMatchObject({ name: 'thread_stop', variant: 'work_stop', via: 'use_tool' })
  })

  it('a bot holding neither has no thread_stop registered', async () => {
    const w = await world()
    expect(w.granted).not.toContain('work_stop')
    expect(w.listed().map((tool) => tool.name)).not.toContain('thread_stop')
  })
})
