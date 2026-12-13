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
import { platformNeutralDigest } from './platformNeutralDigest'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { validateToolArguments } from '@earendil-works/pi-ai'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { createBotAuthority } from '../../src/mms/bots/authority/botAuthority'
import { botManifestDigest, compileBotThread, type CompileInput } from '../../src/mms/bots/grants/compile'
import { AppToolTurns, createAppToolRegistry, type AppToolHost, type AppToolTurn, type BotAppToolDeps, type JsonSchema, type McpCallRequest } from '../../src/mms/run/mcp/appTools'
import { botCompactTool } from '../../src/mms/run/mcp/appTools/botCompactSchemas'
import { BOT_COMPACT_AUTO_FOR_LOCAL, botCoreTool, botPromptProfile } from '../../src/shared/bots/personal/catalogue'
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

type World = Awaited<ReturnType<typeof world>>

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

const declaredSize = (tool: { name: string; description: string; inputSchema: JsonSchema }) => tool.name.length + tool.description.length + JSON.stringify(tool.inputSchema).length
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

describe('the switch', () => {
  it.each([
    ['on', 'pi:local-x', 'compact'],
    ['off', 'pi:local-x', 'full'],
    [undefined, 'pi:local-x', 'compact'],
    ['auto', 'pi:local-x', 'compact'],
    ['auto', 'codex', 'full'],
    [undefined, 'claude', 'full'],
    [undefined, 'pi:openrouter', 'full']
  ] as const)('toolCatalogue %s on %s is %s', (value, instanceId, profile) => {
    expect(botPromptProfile(value ? { toolCatalogue: value } : {}, instanceId)).toBe(profile)
  })

  it('is on by default for local servers', () => {
    expect(BOT_COMPACT_AUTO_FOR_LOCAL).toBe(true)
  })
})

describe('slim declarations', () => {
  it.each([false, true])('accept everything the full ones do, and no more is required (wide powers: %s)', async (wide) => {
    const full = new Map((await world({ wide })).declared().map((tool) => [tool.name, tool]))
    const slim = (await world({ wide, compact: true })).declared()
    // Compact declares its smaller core set of the tools full declares (`BOT_COMPACT_CORE_TOOLS`), nothing it does not hold.
    expect(slim.map((tool) => tool.name)).toEqual([...full.keys()].filter((name) => botCoreTool(name, 'compact')))
    for (const tool of slim.filter((one) => botCompactTool(one.name))) {
      const fullSchema = full.get(tool.name)!.inputSchema as { properties: Record<string, Record<string, unknown>>; required?: string[] }
      const schema = tool.inputSchema as { properties: Record<string, Record<string, unknown>>; required?: string[] }
      expect(closed(schema), tool.name).toBe(false)
      for (const field of schema.required ?? []) expect(fullSchema.required ?? [], `${tool.name}.${field}`).toContain(field)
      for (const [field, sub] of Object.entries(schema.properties)) {
        const source = fullSchema.properties[field]
        expect(source, `${tool.name}.${field}`).toBeDefined()
        // The full field as it is (descriptions and closed objects aside), or a looser one of the same types.
        if (JSON.stringify(bare(sub)) === JSON.stringify(bare(source))) continue
        const loose = typesOf(sub)
        const strict = typesOf(source!)
        if (!loose) continue
        expect(strict, `${tool.name}.${field}`).toBeDefined()
        for (const type of strict!) expect([...loose], `${tool.name}.${field}`).toContain(type)
      }
    }
  })

  it('each stay within 950 characters, whatever the powers', async () => {
    for (const wide of [false, true]) {
      const over = (await world({ wide, compact: true })).declared().filter((tool) => botCompactTool(tool.name) && declaredSize(tool) > 950)
      expect(over.map((tool) => `${tool.name}: ${declaredSize(tool)}`)).toEqual([])
    }
  })

  it('shrink the declared tools', async () => {
    const size = (w: World) => w.declared().reduce((sum, tool) => sum + declaredSize(tool), 0)
    expect(size(await world({ wide: true, compact: true }))).toBeLessThan(size(await world({ wide: true })) / 2)
  })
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
    ['memory_save', { text: 'Likes tea', kind: 'owner', merges: ['m1'], validFrom: '2026-12-01' }]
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

  it('tool_catalogue {"tool": ...} gives a slimmed tool\'s full declaration', async () => {
    const w = await world({ wide: true, compact: true })
    const text = (await w.call('tool_catalogue', { tool: 'question_ask' })).text
    expect(text).toContain('# question_ask')
    for (const field of ['threadRequest', 'questions', 'card', 'ifNoAnswer']) expect(text).toContain(`"${field}"`)
    expect(w.declared().find((tool) => tool.name === 'question_ask')!.inputSchema).not.toHaveProperty('properties.threadRequest')
  })

  it('Pi\'s refusal of a slimmed tool\'s arguments gets its full schema', async () => {
    const w = await world({ wide: true, compact: true })
    expect(w.registry.catalogueAnswer('memory_save', 'arguments', w.at)).toContain('"validFrom"')
  })

  it('on a full turn a core tool\'s refusal adds no schema, as before', async () => {
    const w = await world({ wide: true })
    expect(w.registry.catalogueAnswer('memory_save', 'arguments', w.at)).toBeUndefined()
  })
})

describe('the full profile', () => {
  // The default branch's at 195f35b21 (#2935 reworded thread_create's kinds), with thread_stop's words on another
  // computer's threads reworded (an agent's Stop of a named run there ends it on a thread it may change), and the voice
  // group and its tools added (#3013), and computer_list and bots naming each computer's Mousse version (#3085), platform-neutral (`platformNeutralDigest`): the full profile declares exactly what it did.
  const GOLDEN = {
    starter: '3f34475ed738c0a645eeef5e71a865c2efc66de1b7148f0c38379cf735f619fb',
    wide: 'f82f7aa4d5da823939405dcd050f9d6a5619c0719c5ef78916fa3b5eebbb2a46'
  }
  it.each([false, true])('declares exactly what it did (wide powers: %s)', async (wide) => {
    const w = await world({ wide })
    const digest = platformNeutralDigest([w.registry.listForTurn(THREAD, w.at.runId), w.thread()])
    expect(digest).toBe(wide ? GOLDEN.wide : GOLDEN.starter)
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

  it('passes a complete work through the full check', async () => {
    const w = await world({ compact: true, timers: true })
    const gate = w.registry.resolveCall('remind', COMPLETE, w.at)
    expect('refused' in gate ? gate.refused.text : '').not.toContain('invalid_arguments')
    expect((await w.call('remind', COMPLETE)).text).not.toContain('invalid_arguments')
  })

  it('leaves a tool the bot does not hold to its grant refusal, never its schema', async () => {
    const w = await world({ compact: true, timers: true })
    const ran = await w.call('permission_ask', { permission: 5 })
    expect(ran.text).not.toContain('Arguments:')
  })

  it('runs with the arguments the full check repaired: a brief given as a number keeps the reminder\'s work', async () => {
    const w = await world({ compact: true, timers: true })
    const ran = await w.call('remind', { text: 'Check the weather', inMinutes: 5, work: { title: 'Check weather', brief: 42 } })
    expect(ran.isError).toBeFalsy()
    expect(w.reminders.at(-1)).toMatchObject({ text: 'Check the weather', work: { title: 'Check weather', brief: '42' } })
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

describe('slim descriptions keep their variant\'s rules', () => {
  const slimCreate = async (opts: Parameters<typeof world>[0]) => (await world({ ...opts, compact: true })).declared().find((tool) => tool.name === 'thread_create')!.description

  it('a run\'s thread_create (its subagents) says to wait for their results before reporting, never to end the turn', async () => {
    const text = await slimCreate({})
    expect(text).toContain('Before you report, wait for the ones you need')
    expect(text).not.toContain('End your turn after starting it')
  })

  it('the chat\'s thread_create (its work) says to end the turn after starting it', async () => {
    const text = await slimCreate({ chat: true })
    expect(text).toContain('End your turn after starting it')
    expect(text).not.toContain('Before you report')
  })

  it('the chat\'s wake says a checks wake-up reports only what reported, never all passed, required checks unknown', async () => {
    const text = (await world({ chat: true, compact: true })).declared().find((tool) => tool.name === 'wake')!.description
    expect(text).toContain("On a checks wake-up, report only the checks that reported and their commit; GitHub's rollup can miss required checks, so never call checks complete or all passed (required ones: status unknown).")
    expect(text).not.toContain('read the head commit')
  })

  // That its declaration is the same with or without the owner's threads is botLocalHello.test.ts's.
  it('thread_send to the owner\'s threads points to its full declaration, and a direct send with queue passes Pi\'s check and the full one', async () => {
    const wide = await world({ wide: true, compact: true })
    const send = wide.declared().find((tool) => tool.name === 'thread_send')!
    expect(send.description).toContain('tool_catalogue {"tool": "thread_send"}')
    const args = { threadId: 't1', content: 'Use the open tab.', queue: true }
    expect(passes(send.inputSchema, 'thread_send', args)).toBe(true)
    const gate = wide.registry.resolveCall('thread_send', args, wide.at)
    expect('refused' in gate ? gate.refused.text : '').not.toContain('invalid_arguments')
  })
})
