/**
 * The thread catalogue's coverage (docs/plans/local-tool-catalogue.md, "Checks"): every tool a thread may list is in the
 * core set or in exactly one group, every sentence of today's orchestration text and applet guide is in the base text or
 * in exactly one group's entry, and the base text keeps the safety and message rules. Also which turns get it.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { APPLET_GENERATION_GUIDANCE } from '../../src/shared/appletGuidance'
import { CLIENT_REQUEST_ID_BULLET, LOAD_LISTED_TOOL_BULLET, mousseOrchestrationInstructions, SECRETS_SENTENCES, THREAD_SEND_SENTENCES } from '../../src/mms/run/mcp/instructions'
import { listsTool } from '../../src/mms/run/mcp/appTools/authority'
import {
  piGuidance,
  THREAD_CATALOGUE,
  THREAD_CATALOGUE_DECLARATIONS,
  THREAD_CORE_TOOLS,
  threadCatalogueInstructions,
  toolCatalogueOn
} from '../../src/mms/run/mcp/appTools/threadCatalogue'
import { OrchestratorService } from '../../src/mms/orchestrator/OrchestratorService'
import type { LocalToolSupport } from '../../src/shared/localServers'
import { appToolRegistry, appTurn, fakeAppToolHost } from './appToolsFixture'
import { delegationFixture, type DelegationFixture } from './delegationFixture'

/**
 * Registered tools no thread lists: a personal bot's own, the catalogue's two (bots' and catalogue turns' alone), and the
 * older delegation names that run in process only.
 */
const NOT_FOR_THREADS = new Set([
  'secret_fetch', 'run_report', 'permission_ask', 'consult', 'bot_schedule_add', 'schedule_done', 'bot_schedule_remove', 'bot_schedule_list',
  'mcp_servers', 'set_profile', 'save_owner_name', 'view_chat_attachment', 'get_profile', 'set_depth', 'remind', 'work_wait', 'watch_start',
  'watch_list', 'watch_stop', 'make_image', 'show_card', 'bot_list', 'bot_offer', 'use_model', 'files_read', 'files_list', 'files_write',
  'memory_search', 'memory_read', 'memory_list', 'memory_save', 'memory_forget', 'item_save', 'item_list', 'asks_save',
  'integrate_delegation', 'create_subagents', 'integrate_subagent'
])

/** The orchestration text's sentences a catalogue turn has none of: the ToolSearch rule (the catalogue's replaces it) and the retry-key rules (Pi's call id is the key). */
const REPLACED = [LOAD_LISTED_TOOL_BULLET, CLIENT_REQUEST_ID_BULLET].map((bullet) => bullet.replace(/^- /, ''))

/** A text's sentences: split after `.`, `?` or `!` before a capital, a quote or a bracket. */
const sentences = (text: string) => text.split(/(?<=[.?!])\s+(?=[A-Z"(<[$])/).map((sentence) => sentence.trim()).filter(Boolean)

describe('the thread catalogue covers every thread tool and every sentence of the orchestration text', () => {
  let fx: DelegationFixture | undefined
  afterEach(() => {
    fx?.dispose()
    fx = undefined
  })

  it('every registered tool is in the core set or exactly one group, or no thread lists it', async () => {
    fx = delegationFixture()
    const { registry } = appToolRegistry(fx.engine, fakeAppToolHost().host)
    const catalogue = new Set(THREAD_CATALOGUE_DECLARATIONS.map((tool) => tool.name))
    for (const tool of registry.list()) {
      const groups = THREAD_CATALOGUE.filter((group) => group.tools.includes(tool.name)).map((group) => group.id)
      const core = THREAD_CORE_TOOLS.includes(tool.name)
      if (NOT_FOR_THREADS.has(tool.name) || (catalogue.has(tool.name) && !core)) {
        // Listed to no thread of any kind.
        for (const listing of [{ readOnly: false }, { readOnly: false, subagent: true }, { readOnly: true, subagent: true }])
          expect(listsTool(tool, { ...listing, threadId: 'parent' }), `${tool.name} ${JSON.stringify(listing)}`).toBe(false)
        continue
      }
      expect(groups.length + (core ? 1 : 0), `${tool.name} is in ${core ? 'the core and ' : ''}${groups.join(', ') || 'no group'}`).toBe(1)
    }
    // No group names a tool twice, and none names a core tool.
    const grouped = THREAD_CATALOGUE.flatMap((group) => group.tools)
    expect(new Set(grouped).size).toBe(grouped.length)
    expect(grouped.filter((name) => THREAD_CORE_TOOLS.includes(name))).toEqual([])
  })

  it('every sentence of the orchestration text and the applet guide is in the base text or exactly one entry', () => {
    const base = threadCatalogueInstructions()
    const entries = THREAD_CATALOGUE.map((group) => group.guidance)
    const today = mousseOrchestrationInstructions().split('\n').filter((line) => line.startsWith('- ')).map((line) => line.slice(2))
    const intro = mousseOrchestrationInstructions().split('\n')[0]!
    expect(base.startsWith(intro)).toBe(true)
    const all = [...today.flatMap(sentences), ...APPLET_GENERATION_GUIDANCE.trim().split('\n').filter(Boolean)]
    for (const sentence of all) {
      if (REPLACED.some((bullet) => bullet.includes(sentence))) {
        expect(base.includes(sentence) || entries.some((entry) => piGuidance(entry).includes(sentence)), sentence).toBe(false)
        continue
      }
      const where = [base, ...entries].filter((text) => text.includes(sentence)).length
      expect(where, sentence).toBe(1)
    }
  })

  it('the base text keeps the safety and message rules, word for word, and asks for no clientRequestId', () => {
    const base = threadCatalogueInstructions()
    for (const rule of [THREAD_SEND_SENTENCES.notices, THREAD_SEND_SENTENCES.agentMessages, SECRETS_SENTENCES.never]) expect(base).toContain(rule)
    expect(base).not.toMatch(/clientRequestId/)
    for (const group of THREAD_CATALOGUE) expect(base).toContain(`- ${group.id}: `)
    for (const group of THREAD_CATALOGUE) expect(piGuidance(group.guidance), group.id).not.toMatch(/clientRequestId/)
  })

  it('the base text names no project, setting or server: it is the same for every thread', () => {
    expect(threadCatalogueInstructions()).toBe(threadCatalogueInstructions())
    expect(threadCatalogueInstructions()).not.toMatch(/linear|\/home\/|mousse-relay/)
  })
})

describe("Pi's system prompt never names a Mousse tool", () => {
  // Pi renders a process's first forced prompt with the hidden set of that moment, and lists only tools that carry a
  // prompt snippet or guideline (docs/plans/local-tool-catalogue.md, "Facts"): a Mousse tool with one would put a hidden
  // tool's name into the fixed prompt, or change it between turns.
  it('the extension registers Mousse tools with no prompt snippet or guideline', () => {
    const source = readFileSync(join(__dirname, '../../src/mms/harness/pi/extension/index.ts'), 'utf8')
    expect(source).not.toMatch(/promptSnippet|promptGuidelines/)
  })
})

describe('which turns get the catalogue', () => {
  it('on by default: only `off` turns it off; `on`, `auto` and no setting leave it on', () => {
    expect(toolCatalogueOn({ toolCatalogue: 'on' })).toBe(true)
    expect(toolCatalogueOn({ toolCatalogue: 'auto' })).toBe(true)
    expect(toolCatalogueOn({})).toBe(true)
    expect(toolCatalogueOn(undefined)).toBe(true)
    expect(toolCatalogueOn({ toolCatalogue: 'off' })).toBe(false)
  })

  /** `OrchestratorService.threadCatalogueTurn` over a fake instance map and thread store. */
  const decide = (options: { driver?: string; config?: Record<string, unknown>; manager?: boolean; tools?: LocalToolSupport }, turn: Parameters<typeof appTurn>[0], input: { automationRun?: true; model?: string; instanceId?: string } = {}) => {
    const self = {
      harness: {
        instanceMap: { get: () => ({ driver: options.driver ?? 'pi', enabled: true, config: options.config ?? { toolCatalogue: 'on' } }) },
        // The connection's listing, as the Pi engine reads a local model's facts.
        catalog: { models: () => [{ id: 'qwen3:8b', label: 'qwen3:8b', local: { tools: options.tools ?? 'reported', images: false, loadedWindow: 32768, loaded: true } }] }
      },
      threadStore: { getThread: () => ({ automationManager: options.manager === true }) }
    }
    const method = (OrchestratorService.prototype as unknown as { threadCatalogueTurn: (turn: unknown, input: unknown) => boolean }).threadCatalogueTurn
    return method.call(self, appTurn(turn), { instanceId: options.driver === 'codex' ? 'codex' : 'pi:local-lab', model: 'qwen3:8b', ...input })
  }

  it('a thread\'s turn on a Pi connection unless its switch is off; never a bot, a definition, an automation run or the Automation manager', () => {
    const at = { threadId: 't1', runId: 'r1' }
    expect(decide({}, at)).toBe(true)
    // On by default, on a local server and a cloud one alike; `off` is the way out.
    expect(decide({ config: {} }, at)).toBe(true)
    expect(decide({ config: { toolCatalogue: 'auto' } }, at)).toBe(true)
    expect(decide({ config: {} }, at, { instanceId: 'pi:openai', model: 'gpt-5' })).toBe(true)
    expect(decide({ config: { toolCatalogue: 'off' } }, at)).toBe(false)
    expect(decide({ config: { toolCatalogue: 'off' } }, at, { instanceId: 'pi:openai', model: 'gpt-5' })).toBe(false)
    expect(decide({ driver: 'codex' }, at)).toBe(false)
    expect(decide({}, { ...at, bot: {} as never })).toBe(false)
    expect(decide({}, { ...at, definition: {} as never })).toBe(false)
    expect(decide({}, at, { automationRun: true })).toBe(false)
    expect(decide({ manager: true }, at)).toBe(false)
  })

  it('the turn line of a catalogue turn names the core tools and groups; with the catalogue off, every usable tool', () => {
    const usable = ['task_list', 'question_ask', 'thread_read', 'wake']
    const self = { usableAppTools: () => usable, appToolTurns: new Map() }
    const line = (OrchestratorService.prototype as unknown as { usableToolsLine: (turn: unknown, held: unknown, catalogue?: boolean) => { usableTools?: string[]; usableGroups?: string[] } }).usableToolsLine
    const turn = appTurn({ threadId: 't1', runId: 'r1', threadCatalogue: true })
    const on = line.call(self, turn, undefined)
    expect(on.usableTools).not.toContain('thread_read')
    expect(on.usableGroups?.length).toBeGreaterThan(0)
    // `TurnBridge.catalogueOff`'s line, for a turn found to run with no tool.
    expect(line.call(self, turn, undefined, false)).toEqual({ usableTools: usable })
  })

  it('never a Chat only local model\'s turn: Pi sends it no tool, so its text and turn line name none', () => {
    const at = { threadId: 't1', runId: 'r1' }
    expect(decide({ tools: 'none' }, at)).toBe(false)
    expect(decide({ tools: 'failed' }, at)).toBe(false)
    // Its thinking level is part of the id a turn runs.
    expect(decide({ tools: 'none' }, at, { model: 'qwen3:8b:high' })).toBe(false)
    expect(decide({ tools: 'reported' }, at)).toBe(true)
    // A model the listing does not know (a hosted one) is no local model.
    expect(decide({ tools: 'none' }, at, { model: 'gpt-5' })).toBe(true)
  })
})
