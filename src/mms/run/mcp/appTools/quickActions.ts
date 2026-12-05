import { describeQuickActionKind, QuickActionTools } from '../../../orchestrator/QuickActionTools'
import { PERMISSION_KEYS } from '../../../../shared/permissionKeys'
import { RUNNING_LIST_TOOL } from '../../../running/RunningRegistry'
import type { AppToolHost } from './host'
import { disabledInSettings, plainSchema, truncateForDisplay, type MousseTool } from './types'

/**
 * Agent-created quick actions: a button in the owner's Actions list. Adding one is an edit to Mousse's settings, so it asks
 * first unless the run's permission mode allows edits, as any other edit does. One that goes to the thread's project shows
 * on every computer that has the project and runs there when pressed: it asks unless the run has Full access, and its ask
 * names the project. A personal bot's call, which its owner's grant answers without asking, never goes to a project: it
 * adds the button to this computer's windows, as the grant says.
 */
export function quickActionTools(host: AppToolHost): MousseTool[] {
  const definitions = new QuickActionTools(() => undefined).getToolDefinitions()
  return definitions.map((tool): MousseTool => ({
    name: tool.name,
    description: tool.description,
    inputSchema: plainSchema(tool),
    definition: () => tool,
    access: 'changesSettings',
    class: 'mutation',
    permissionKey: PERMISSION_KEYS.mousseQuickAction,
    approvalPrompt: (args, caller) => {
      const kind = args.kind === 'send-current' || args.kind === 'send-new-chat' || args.kind === 'bash' ? args.kind : undefined
      const payload = typeof args.payload === 'string' ? args.payload : ''
      const label = typeof args.label === 'string' ? args.label.trim() : ''
      const project = host.quickActions?.projectOf(caller.threadId)
      return `Allow the agent to add the quick action "${label}"${kind ? ` (${describeQuickActionKind(kind)})` : ''}`
        + (project ? ` to the project "${project}"? It will show in the project's Actions list on every computer that has this project, and runs on whichever of them it is pressed. ` : '? ')
        + `Content: ${kind === 'bash' ? `$ ${payload}` : payload}`.slice(0, 600)
    },
    // Shared with every computer that has the project: only Full access adds it without asking.
    runsWithoutAsking: (_args, turn) => (!turn.bot && host.quickActions?.projectOf(turn.threadId) ? 'full' : 'edit'),
    // A personal bot's owner allowed "add quick actions" once: the registry holds every call of a bot's turn to that grant,
    // and nothing asks again.
    botGrantAnswers: true,
    botDescription: 'Add a quick action for your owner: a button in their Actions list that sends a message (send-current, send-new-chat) or runs a shell command (bash) when they press it. Your owner allowed "add quick actions", so nothing asks first; add one only when they ask for it, and say what you added.',
    listed: () => Boolean(host.quickActions),
    available: (turn) => (turn.settingsEnabled(tool.name) ? true : disabledInSettings(tool.name)),
    offered: (turn) => turn.settingsEnabled(tool.name) && Boolean(host.quickActions),
    describe: () => `Quick action ${tool.name}`,
    handler: async (args, ctx) => {
      const quickActions = host.quickActions
      if (!quickActions) throw new Error(`Unknown tool: ${tool.name}`)
      ctx.timeline?.record({
        kind: 'build_tool_call',
        title: `Quick action ${tool.name}`,
        summary: 'The orchestrator is creating a quick action.',
        details: [`Tool: ${tool.name}`],
        response: JSON.stringify(args, null, 2)
      }, 'start')
      ctx.markEffect?.()
      const result = await quickActions.execute(tool.name, args, ctx.signal, ctx.turn.bot ? undefined : ctx.caller.threadId)
      ctx.timeline?.record({
        kind: 'build_tool_result',
        title: `Quick action ${tool.name}`,
        summary: result.isError ? 'The quick-action tool returned an error.' : 'The quick-action tool returned successfully.',
        details: [`Tool: ${tool.name}`],
        response: truncateForDisplay(result.text)
      }, 'complete')
      return result
    }
  }))
}

/**
 * `running_list`: what runs now for the caller's folder, so an agent checks before it starts a dev server and reuses one
 * that is up. The same list as the turn's "Running now" note, read again now. Every agent has it: a thread's, a
 * subagent's (its parent's folder) and a bot's (its own folders).
 */
export function runningTools(host: AppToolHost): MousseTool[] {
  if (!host.running) return []
  const running = host.running
  return [{
    name: RUNNING_LIST_TOOL,
    description:
      'List what runs now for your folder: quick actions and commands in Mousse\'s terminals, background commands left running by ' +
      'this or another thread or by a bot, and other processes listening on a port there. Each has what started it, how long it ' +
      'has been up and its local address (http://localhost:<port>) when it listens or printed one. Call it before you start a ' +
      'dev server or another long-running command: reuse a running one instead of starting a second copy, and restart it only ' +
      'when the user asks or when it has to.',
    inputSchema: { type: 'object', properties: {} },
    access: 'actsAsCaller',
    class: 'read',
    readOnlySafe: true,
    describe: () => 'Check what is running',
    handler: async (_args, ctx) => ({ text: await running(ctx.turn) })
  }]
}
