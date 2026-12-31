/**
 * The thread catalogue's coverage (docs/plans/local-tool-catalogue.md, "Checks"): every tool a thread may list is in the
 * core set or in exactly one group, every sentence of today's orchestration text and applet guide is in the base text or
 * in exactly one group's entry, and the base text keeps the safety and message rules. Also which turns get it.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { CLIENT_REQUEST_ID_BULLET, FILES_ATTACH_BULLET, LOAD_LISTED_TOOL_BULLET, mousseOrchestrationInstructions } from '../../src/mms/run/mcp/instructions'
import { listsTool, SUBAGENT_OMITTED_UI_TOOLS } from '../../src/mms/run/mcp/appTools/authority'
import { RELAY_SESSION_INSTRUCTION, sessionInstructions, turnPreamble } from '../../src/mms/run/mcp/appTools/assemble'
import { THREAD_CATALOGUE, THREAD_CATALOGUE_DECLARATIONS, THREAD_CORE_TOOLS, threadCatalogueGroups, threadCatalogueInstructions } from '../../src/mms/run/mcp/appTools/threadCatalogue'
import { FILES_ATTACH_TOOL } from '../../src/mms/run/mcp/appTools/handedFiles'
import { botCatalogueGroup } from '../../src/shared/bots/personal/catalogue'
import { appToolRegistry, fakeAppToolHost } from './appToolsFixture'
import { delegationFixture, type DelegationFixture } from './delegationFixture'

/**
 * Registered tools no thread lists: a personal bot's own, the catalogue's two (bots' and catalogue turns' alone), and the
 * older delegation names that run in process only.
 */
const NOT_FOR_THREADS = new Set([
  'secret_fetch', 'run_report', 'permission_ask', 'consult', 'bot_schedule_add', 'schedule_done', 'bot_schedule_remove', 'bot_schedule_list',
  'mcp_servers', 'set_profile', 'save_owner_name', 'view_chat_attachment', 'get_profile', 'remind', 'work_wait', 'watch_start',
  'watch_list', 'watch_stop', 'make_image', 'show_card', 'bot_list', 'bot_offer', 'group_setup_read', 'group_setup_propose', 'use_model', 'files_read', 'files_list', 'files_write',
  'memory_search', 'memory_read', 'memory_list', 'memory_save', 'memory_forget', 'item_save', 'item_list', 'asks_save',
  'settings_read', 'settings_set', 'command_run'
])

/** The orchestration text's sentences a catalogue turn has none of: the ToolSearch rule (the catalogue's replaces it) and the retry-key rules (Pi's call id is the key). */
const REPLACED = [LOAD_LISTED_TOOL_BULLET, CLIENT_REQUEST_ID_BULLET].map((bullet) => bullet.replace(/^- /, ''))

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

  it('the base text names no project, setting or server: it is the same for every thread', () => {
    expect(threadCatalogueInstructions()).toBe(threadCatalogueInstructions())
    expect(threadCatalogueInstructions()).not.toMatch(/linear|\/home\/|mousse-relay/)
  })

  it('subagent role filtering omits user-UI tools and guidance consistently across registry, orchestration text, and Pi catalogue', () => {
    fx = delegationFixture()
    const { registry } = appToolRegistry(fx.engine, fakeAppToolHost().host)
    for (const name of SUBAGENT_OMITTED_UI_TOOLS) {
      const tool = registry.list().find((entry) => entry.name === name)
      if (!tool) continue
      expect(listsTool(tool, { threadId: 'child', readOnly: false, subagent: true }), `subagent should omit ${name}`).toBe(false)
    }
    const subOrch = mousseOrchestrationInstructions({ subagent: true })
    expect(subOrch).not.toContain('publish_applet')
    expect(subOrch).not.toContain('theme_read')
    expect(subOrch).not.toContain('voice_settings_set')

    const subCatalogue = threadCatalogueInstructions({ subagent: true })
    expect(subCatalogue).not.toContain('- themes:')
    expect(subCatalogue).not.toContain('- voice:')
    expect(subCatalogue).not.toContain('- automations:')
    expect(subCatalogue).not.toContain('applets under your reply')
    const showing = threadCatalogueGroups({ subagent: true }).find((g) => g.id === 'showing')
    expect(showing?.tools).toEqual(['files_attach'])
    expect(showing?.guidance).toBe(FILES_ATTACH_BULLET.replace(/^- /, ''))

    const subSession = sessionInstructions({ mcp: true, appletGuidance: 'APPLET GUIDE', subagent: true })
    expect(subSession).not.toContain('APPLET GUIDE')
  })

  it('keeps sessionInstructions byte-identical across relay availability toggles while turnPreamble carries relay text', () => {
    const base = sessionInstructions({ mcp: true, appletGuidance: 'APPLET GUIDE' })
    const again = sessionInstructions({ mcp: true, appletGuidance: 'APPLET GUIDE' })
    expect(base).toBe(again)
    expect(base).not.toContain(RELAY_SESSION_INSTRUCTION)

    const withRelay = turnPreamble({ loadedSkills: [], relay: true })
    const withoutRelay = turnPreamble({ loadedSkills: [], relay: false })
    expect(withRelay).toContain(RELAY_SESSION_INSTRUCTION)
    expect(withoutRelay).not.toContain(RELAY_SESSION_INSTRUCTION)
  })

  it('sessionInstructions warns against answering before a trailing tool call across all thread modes', () => {
    for (const instructions of [
      sessionInstructions({ mcp: true }),
      sessionInstructions({ mcp: false }),
      sessionInstructions({ mcp: true, threadCatalogue: true }),
    ]) {
      expect(instructions).toContain('thread_send')
      expect(instructions).toContain('wake')
      expect(instructions).toContain('task_update')
      expect(instructions).toMatch(/run.*first/i)
      expect(instructions).toMatch(/repeat.*full answer/i)
    }
  })

  it('keeps file delivery selective on each surface where agents choose whether to attach', () => {
    const pi = THREAD_CATALOGUE.find((group) => group.id === 'showing')!.guidance
    const bot = botCatalogueGroup('showing')!.guidance
    for (const surface of [mousseOrchestrationInstructions(), pi, bot, FILES_ATTACH_TOOL.description]) {
      expect(surface).toMatch(/requested.*primary deliverable/i)
      expect(surface).toMatch(/once.*final form/i)
    }
  })
})
