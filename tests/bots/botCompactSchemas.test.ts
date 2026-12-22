/**
 * A bot's compact prompt profile (`BotPromptProfile` `compact`): a catalogue turn on Pi declares its core tools slim
 * (`botCompactSchemas.ts`). The claim: a slim declaration only ever accepts more than the full one, so every call the
 * full schema takes (cards, several questions, servers, models) still passes Pi's check of the declaration and the
 * registry's check through `use_tool`; `tool_catalogue {"tool": ...}` gives the full declaration of a slimmed tool; a
 * slim declaration never names a tool the bot does not hold; and the `full` profile declares exactly what it did.
 *
 * Inputs: the profile (full, compact) × the bot's powers (starter; threads, questions, the run's waits and schedule)
 * × the call (an everyday form, an advanced form only the full schema names) × how it is called (directly, use_tool).
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { validateToolArguments } from '@earendil-works/pi-ai'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { createBotAuthority } from '../../src/mms/bots/authority/botAuthority'
import { botManifestDigest, compileBotThread, type CompileInput } from '../../src/mms/bots/grants/compile'
import { AppToolTurns, createAppToolRegistry, type AppToolHost, type AppToolTurn, type BotAppToolDeps, type JsonSchema, type McpCallRequest } from '../../src/mms/run/mcp/appTools'
import { BOT_THREADS_PERMISSION, botStarterManifest } from '../../src/shared/bots/personal/manifest'
import { NO_FILE_SCOPE } from '../../src/mms/bots/files/BotFileAccess'
import { appTurn, fakeAppToolHost } from '../run/appToolsFixture'
import { delegationFixture } from '../run/delegationFixture'

const THREAD = 'bot-run'
const base = mkdtempSync(join(tmpdir(), 'mousse-bot-compact-'))
afterAll(() => rmSync(base, { recursive: true, force: true }))
const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
})

const JOB: CompileInput['botTools'] = {
  workWaiting: false, escalate: true, consult: false, memory: true, scheduled: false, frontDesk: false, watcherStart: false, threads: 'read', profiler: false,
  themes: false, owner: true, tasks: true, images: false, applets: false, subagents: true, questions: false, cards: false, bots: false, catalogue: 'use_tool'
}
/** Every power that adds a core tool or a variant of one. */
const WIDE: Partial<CompileInput['botTools']> = { threads: 'all', frontDesk: true, questions: true, workWaiting: true, scheduled: true, viewAttachments: true }

async function world(opts: { compact?: boolean; wide?: boolean; timers?: boolean; chat?: boolean } = {}) {
  const starter = botStarterManifest()
  const grant = opts.wide ? { ...starter, appTools: [...starter.appTools, BOT_THREADS_PERMISSION] } : starter
  const scratch = join(base, 'scratch', Math.random().toString(36).slice(2))
  mkdirSync(scratch, { recursive: true })
  const compiled = compileBotThread({
    grant, digest: botManifestDigest(grant), thread: {}, scratch, profileHome: base,
    nativeNames: (tools) => ({ ok: true, names: [...tools] }), remaining: { deadlineMs: 600_000 },
    botTools: { ...JOB, ...(opts.wide ? WIDE : {}), ...(opts.timers ? { timers: true } : {}), ...(opts.chat ? { frontDesk: true, subagents: false } : {}), ...(opts.compact ? { promptProfile: 'compact' as const } : {}) }
  })
  if (!compiled.ok) throw new Error(compiled.error.message)
  const fx = delegationFixture({ profileHome: mkdtempSync(join(base, 'profile-')) })
  disposers.push(() => fx.dispose())
  const runRow = await fx.runningRun(THREAD)
  const fake = fakeAppToolHost({ botRole: () => 'activation' } as Partial<AppToolHost>)
  const turns = new AppToolTurns()
  const reminders: Array<Record<string, unknown>> = []
  const deps = { host: { activationOf: () => ({ botId: 'b1', activationId: 'act-1', lane: 'run' }), reminders: { add: (_bot: string, _activation: string, reminder: Record<string, unknown>) => (reminders.push(reminder), { id: 'r1', ...reminder }) } }, activity: { onAppResult: () => undefined, onAllowed: () => undefined, drain: () => [] } } as unknown as BotAppToolDeps
  const { registry } = createAppToolRegistry({ host: fake.host, engine: fx.engine, turns, bots: () => deps, botMemory: () => undefined, options: { userMcp: {} as never } })
  const authority = createBotAuthority({
    files: NO_FILE_SCOPE, activationId: 'act-1', role: 'activation', permissions: compiled.permissions, waiting: () => false,
    counters: { charge: () => ({ ok: true, count: 1 }) }, time: { deadline: () => 0, signal: new AbortController().signal }, spend: null
  })
  const runId = runRow.runId
  turns.register(appTurn({ threadId: THREAD, runId, turnToken: 'turn-1', bot: { ...authority }, approvals: 'never', piTools: true as const }) as AppToolTurn)
  const request = (): McpCallRequest => ({
    credential: { threadId: THREAD, runId, provider: 'pi', accessLevel: 'manage', binding: 'drained_turn', current: () => true },
    toolCallId: `mcp:call-${Math.random()}`,
    signal: new AbortController().signal
  })
  const call = async (name: string, args: Record<string, unknown>) => (await registry.call(name, args, request())) as { text: string; isError?: boolean }
  const declared = () => registry.listForTurn(THREAD, runId).filter((tool) => !tool.hidden)
  return { reminders, registry, call, at: { threadId: THREAD, runId }, declared, thread: () => registry.listForThread(THREAD, runId), compiled }
}

const passes = (schema: JsonSchema, name: string, args: Record<string, unknown>) => {
  try {
    validateToolArguments({ name, description: '', parameters: schema as never }, { type: 'toolCall', id: 'x', name, arguments: args as never })
    return true
  } catch {
    return false
  }
}

/** The JSON types a schema node accepts (its `type`, its consts', or its alternatives'), or undefined for any. */
function typesOf(node: Record<string, unknown>): Set<string> | undefined {
  const alternatives = (node.anyOf ?? node.oneOf) as Array<Record<string, unknown>> | undefined
  if (alternatives) {
    const all = alternatives.map(typesOf)
    return all.some((one) => !one) ? undefined : new Set(all.flatMap((one) => [...one!]))
  }
  if (node.type !== undefined) return new Set([node.type].flat().map(String).map((type) => (type === 'integer' ? 'number' : type)))
  if ('const' in node) return new Set([node.const === null ? 'null' : typeof node.const])
  return undefined
}

/** Whether `node` or anything below it has `additionalProperties: false`. */
function closed(node: unknown): boolean {
  if (!node || typeof node !== 'object') return false
  if (Array.isArray(node)) return node.some(closed)
  return Object.entries(node).some(([key, value]) => (key === 'additionalProperties' && value === false) || closed(value))
}

/** `node` without descriptions or `additionalProperties: false`, at every level. */
function bare(node: unknown): unknown {
  if (!node || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(bare)
  return Object.fromEntries(Object.entries(node).filter(([key, value]) => key !== 'description' && !(key === 'additionalProperties' && value === false)).map(([key, value]) => [key, key === 'properties' ? Object.fromEntries(Object.entries(value as object).map(([k, v]) => [k, bare(v)])) : bare(value)]))
}

it('a small model\'s memory_save names where a password goes', async () => {
  const slim = (await world({ wide: true, compact: true })).declared().find((tool) => tool.name === 'memory_save')!
  expect(Object.keys((slim.inputSchema as { properties: object }).properties)).toContain('secret')
})

describe('advanced forms on a compact turn', () => {
  const ADVANCED: Array<[string, Record<string, unknown>]> = [
    ['question_ask', { questions: [{ question: 'Which colour?', choices: ['Red', 'Blue'] }] }],
    ['question_ask', { question: 'Which one?', choices: [{ label: 'A', detail: 'first', restart: ['job_1'] }, 'B'], card: { type: 'facts', rows: [{ label: 'Price', value: '$5' }] } }],
    ['question_ask', { threadRequest: 'req-1' }],
    ['question_ask', { question: 'Go ahead?', yesNo: true, ifNoAnswer: 'default', default: 'Yes', after: 30 }],
    ['permission_ask', { permission: { server: { port: 8080 } }, reason: 'To show you the page.' }],
    ['permission_ask', { permission: { ask: 'export_memory' }, reason: 'You asked for it.' }],
    ['permission_ask', { permission: { ask: 'let_alone', scheduleId: 's1', serverId: 'm1', tool: 'upload_file' }, reason: 'It keeps asking.' }],
    ['thread_create', { kind: 'subagent', title: 'Compare', brief: 'Compare vacuums.', model: { instanceId: 'pi-local:x', model: 'qwen' } }],
    ['thread_create', { kind: 'subagent', title: 'Compare', brief: 'Compare vacuums.', slot: 'research' }],
    ['thread_send', { threadId: 't1', content: 'Use the open tab.', queue: true, attention: 'none' }],
    ['memory_save', { text: 'Likes tea', kind: 'owner', merges: ['m1'], validFrom: '2026-12-01' }],
    ['memory_save', { text: 'Wi-Fi password', kind: 'owner', secret: 'cedar-lantern 41' }]
  ]

  it.each(ADVANCED)('%s %j passes Pi\'s check of the slim declaration and the full check through use_tool', async (name, args) => {
    const w = await world({ wide: true, compact: true })
    const slim = w.declared().find((tool) => tool.name === name)!
    expect(slim).toBeDefined()
    // A direct call: Pi checks it against what it was declared.
    expect(passes(slim.inputSchema, name, args)).toBe(true)
    // The same call through use_tool: checked against the full schema, never refused for its arguments.
    const resolved = w.registry.resolveCall('use_tool', { tool: name, arguments: args }, w.at)
    expect('refused' in resolved ? resolved.refused.text : '').not.toContain('invalid_arguments')
    // And the full declaration takes it too.
    const full = (await world({ wide: true })).declared().find((tool) => tool.name === name)!
    expect(passes(full.inputSchema, name, args)).toBe(true)
  })
})

describe('a direct call of a slimmed tool on a compact turn', () => {
  // remind drops a work without its brief and saves a text-only reminder: the full schema must catch it before it runs.
  const INCOMPLETE = { text: 'Check the weather', inMinutes: 5, work: { title: 'Check weather' } }
  const COMPLETE = { text: 'Check the weather', inMinutes: 5, work: { title: 'Check weather', brief: 'Look up the weather and tell the owner.' } }

  it('refuses a work without its brief, at the gate and when it runs, with the full schema', async () => {
    const w = await world({ compact: true, timers: true })
    const gate = w.registry.resolveCall('remind', INCOMPLETE, w.at)
    expect('refused' in gate && gate.refused.text).toMatch(/invalid_arguments[\s\S]*brief[\s\S]*Arguments: \{/)
    const ran = await w.call('remind', INCOMPLETE)
    expect(ran.isError).toBe(true)
    expect(ran.text).toMatch(/invalid_arguments[\s\S]*brief[\s\S]*Arguments: \{/)
  })

  it('keeps a complete work', async () => {
    const w = await world({ compact: true, timers: true })
    await w.call('remind', COMPLETE)
    expect(w.reminders.at(-1)).toMatchObject({ work: COMPLETE.work })
  })

  it('checks a closed full schema without the turn tokens Pi\'s extension adds', async () => {
    const w = await world({ compact: true })
    const args = { group: 'memory', _mousse_turn: 'turn-1', _mousse_attempt: 'a-1' }
    const gate = w.registry.resolveCall('tool_catalogue', args, w.at)
    expect('refused' in gate ? gate.refused.text : '').toBe('')
    const ran = await w.call('tool_catalogue', args)
    expect(ran.isError).toBeFalsy()
    expect(ran.text).not.toContain('invalid_arguments')
  })
})
