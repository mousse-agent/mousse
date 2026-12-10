import type { Tool } from '@earendil-works/pi-ai'
import { BROWSER_AUTOMATION_TOOLS, type BrowserAutomationTool } from '../../../../shared/browser/automation'
import type { BrowserRuntimePort } from '../../../../shared/browser/runtime'
import {
  BROWSER_READ_TOOLS,
  browserToolEffect,
  dispatchBrowserTool,
  getBrowserToolDefinitions,
  resolveTrustedBrowserTarget
} from '../../../orchestrator/browser'
import type { LlmToolEvent } from '../../../harness/turnEvents'
import type { AppToolHost } from './host'
import { botUploadSource, projectUploadSource } from './browserUploads'
import { disabledInSettings, plainSchema, type AppToolTurn, type MousseTool, type ToolOutcome } from './types'

/** The runtime a turn's browser tools run on: its host's own (an agent chat's), else the profile's. */
function runtimeFor(host: AppToolHost, turn: AppToolTurn): BrowserRuntimePort | undefined {
  return turn.browserRuntime ?? host.browserRuntime?.()
}

/** Whether a browser_act call fills a saved secret (`{action: {type: 'fill', secret}}`). */
function namesSecret(args: Record<string, unknown>): boolean {
  const action = args.action
  return Boolean(action && typeof action === 'object' && !Array.isArray(action) && (action as Record<string, unknown>).secret !== undefined)
}

/** The browser tools as a turn's binding offers them (vision, backend and screenshot support). */
function turnDefinitions(host: AppToolHost, turn: AppToolTurn): Tool[] {
  const runtime = runtimeFor(host, turn)
  const binding = turn.browser
  if (!runtime || !binding || binding.mode !== 'structured') return []
  return getBrowserToolDefinitions({
    vision: binding.vision === true,
    backend: resolveTrustedBrowserTarget(runtime, binding.execution).target?.backend ?? 'electron-attached',
    screenshots: runtime.capabilities?.(binding.execution)?.screenshots
  })
}

/**
 * The host-bound browser tools. A native MCP client lists every one with the widest schema (a
 * vision binding with screenshots) so its list stays stable; the turn's binding decides at call time
 * what runs, and an in-process loop (or a runtime sent a definition turn's tools) is sent the turn's
 * own definitions.
 */
export function browserTools(host: AppToolHost): MousseTool[] {
  const listing = getBrowserToolDefinitions({ vision: true, screenshots: true })
  const perTurn = new WeakMap<AppToolTurn, Tool[]>()
  const definitions = (turn: AppToolTurn): Tool[] => {
    let tools = perTurn.get(turn)
    if (!tools) perTurn.set(turn, (tools = turnDefinitions(host, turn)))
    return tools
  }
  // In the order the pi loop has always sent them.
  const names = [...listing.map((tool) => tool.name), ...BROWSER_AUTOMATION_TOOLS.filter((name) => !listing.some((tool) => tool.name === name))]
  return names.map((name): MousseTool => {
    const listed = listing.find((tool) => tool.name === name) ?? { name, description: name, parameters: { type: 'object', properties: {} } as unknown as Tool['parameters'] }
    return {
      name,
      description: listed.description,
      inputSchema: plainSchema(listed),
      definition: (turn) => definitions(turn).find((tool) => tool.name === name) ?? listed,
      access: 'actsAsCaller',
      class: BROWSER_READ_TOOLS.has(name as BrowserAutomationTool) ? 'read' : 'mutation',
      // `browser.read` observes; `browser.act` opens, acts and changes tabs (listing them only reads).
      browserRight: (args) => browserToolEffect(name as BrowserAutomationTool, args) === 'read' ? 'browser.read' : 'browser.act',
      listed: () => Boolean(host.browserRuntime?.()),
      available: (turn) => {
        const runtime = runtimeFor(host, turn)
        if (!runtime || !turn.browser || turn.browser.mode === 'disabled')
          return runtime
            ? 'Browser tools are not bound for this turn. Root must supply a trusted execution context.'
            : 'Browser runtime is not bound. Call setBrowserRuntime before dispatching browser tools.'
        if (!turn.trusted && !turn.settingsEnabled(name)) return disabledInSettings(name)
        // A screenshot cannot reach a model without image input: the turn does not hold it, so neither the turn's
        // "usable now" line nor a call offers it.
        if (name === 'browser_screenshot' && !turn.browser.vision)
          return 'Browser screenshots require a model with image input support. Use browser_observe or browser_find instead.'
        return true
      },
      offered: (turn) => Boolean(turn.browser) && turn.settingsEnabled(name) &&
        turn.browser!.policy.allowedTools.includes(name) && definitions(turn).some((tool) => tool.name === name),
      describe: () => `Browser tool ${name}`,
      handler: async (args, ctx): Promise<ToolOutcome> => {
        const runtime = runtimeFor(host, ctx.turn)
        const binding = ctx.turn.browser
        if (!runtime || !binding) throw new Error('Browser runtime is not bound. Call setBrowserRuntime before dispatching browser tools.')
        // A saved sign-in password is a secret: typed only by a bot's turn that may use its secrets (its chat or work for
        // its owner), in its own browser. What comes back is masked with the bot's secrets, as its other tools' results are.
        if (name === 'browser_act' && namesSecret(args)) {
          if (!ctx.turn.bot) return { text: 'Only a bot types a saved password, in its own browser. Fill the field with text you were given, or ask the person.', isError: true }
          if (!ctx.turn.bot.appTools.has('secret_request')) return { text: 'A saved password is typed only in your chat or work for your owner.', isError: true }
        }
        const mask = ctx.turn.bot ? host.secrets?.()?.masker(binding.execution.threadId) : undefined
        const callEvent: LlmToolEvent = {
          kind: 'build_tool_call',
          title: `Browser tool ${name}`,
          summary: 'The assistant called a host-bound browser tool.',
          details: [`Tool: ${name}`],
          response: JSON.stringify(args, null, 2)
        }
        ctx.timeline?.record(callEvent, 'start')
        // A bot uploads what its file tools may read; a thread, files in its project folder.
        const uploads = name === 'browser_act' ? (ctx.turn.bot ? botUploadSource(ctx.turn.bot) : projectUploadSource(ctx.turn.projectPath)) : undefined
        const dispatched = await dispatchBrowserTool({ port: runtime, binding, name, args, signal: ctx.signal, ...(uploads ? { uploads } : {}) })
        const result = mask ? { ...dispatched, text: mask(dispatched.text) } : dispatched
        if (result.dispatched) ctx.markEffect?.()
        ctx.timeline?.record({
          kind: 'build_tool_result',
          title: `Browser tool ${name}`,
          summary: result.isError ? 'The browser tool returned an error.' : 'The browser tool returned successfully.',
          details: [`Tool: ${name}`],
          response: result.text
        }, 'complete')
        return {
          text: result.text,
          isError: result.isError,
          // What the browser reported once it acted is its output, not a refusal.
          ...(result.isError && result.dispatched ? { ran: true } : {}),
          ...(result.image && binding.vision ? { images: [{ data: result.image.data, mimeType: result.image.mimeType }] } : {})
        }
      }
    }
  })
}
