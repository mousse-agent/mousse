import { AutomationDraftError, type AutomationDrafts, type AutomationEditor, type DraftAuthor } from '../../../automations/AutomationDrafts'
import { RunReportError, type RunReport } from '../../../automations/AutomationRuns'
import type { Starter } from '../../../../shared/access'
import type { RunEngine } from '../../RunEngine'
import type { InboxRun } from '../../../../shared/automationInbox'
import type { AppToolHost } from './host'
import { checkedInHandler, json, McpToolError, type MousseTool, type ToolCallContext, type ToolOutcome } from './types'

/** What the automation tools reach: the drafts service, and who the caller is. Read at every call. */
export interface AutomationToolHost {
  drafts: AutomationDrafts
  /** Whether the thread is a profile's hidden Automation manager thread. */
  isManagerThread(threadId: string): boolean
  /** The folder the manager's turns work in (`automationManagerWorkspace`). */
  managerWorkspace?(): string
  /** The bot whose thread this is, on a bot's turn. */
  botOf(threadId: string): string | undefined
  /** The bot activation a thread belongs to, for a bot's scheduled run. */
  activationOf?(threadId: string): string | undefined
  /** Whether nothing from outside has reached the thread's bot turn (`BotEngine.ownerBegan`), or it is no bot's thread. */
  ownerBegan?(threadId: string): boolean
  /** Saves only a bot schedule cursor, through its engine and bot store. */
  saveLeftOff?(activationId: string, text: string): string | undefined
  /**
   * An ordinary chat a person works in (not the manager's, a bot's, or an automation's run thread): its agent uses the
   * automation tools; a draft it writes shows as a card in the chat.
   */
  ordinaryThread?(threadId: string): boolean
  /** The inbox's runs: `run_report` finds the caller's live run and records its report. */
  runs?: {
    liveRunFor(caller: { threadId: string; runId?: string; activationId?: string }): InboxRun | undefined
    report(caller: { threadId: string; runId?: string; activationId?: string }, report: RunReport): InboxRun
  }
}

/**
 * An agent turns an automation on itself. A bot does it only with "create and turn on automations" in its grant, which
 * its first call (or `escalate`) asks the owner for.
 */
export const AUTOMATION_ENABLE_TOOL = 'automation_enable'

/** The tools' names: every bot has them unless its owner switched them off; `automation_enable` is asked for. */
export const AUTOMATION_TOOL_NAMES = ['automation_draft_save', 'automation_ask', 'automation_list', 'automation_update', 'automation_pause', AUTOMATION_ENABLE_TOOL] as const

/** An automation run's own tool: its steps while it works, then its result and how much that needs the person. */
export const RUN_REPORT_TOOL = 'run_report'

const TRIGGER_SCHEMA = {
  type: 'object',
  description:
    'What starts it. {kind:"time", schedule:{kind:"cron", expr:"0 5 * * 4"}} (five-field cron on this computer\'s clock), {kind:"time", schedule:{kind:"interval", minutes:60}}, {kind:"time", schedule:{kind:"once", runAt:"<ISO time>"}}; {kind:"cli", name?} (started by `mousse-cli automation run <name>`); {kind:"http"} (a webhook: a signed request to a URL on this computer starts it, and {{body.<field>}} in the prompt is filled from that field of the JSON body of the request; `webhook` is the same kind; the person sets up its URL and secret in Edit details, which turning it on waits for); {kind:"thread_event", threadId, events:["checks_failed"|"checks_passed"|"review"|"comment"]} (a thread\'s pull request).',
  properties: {
    kind: { type: 'string', enum: ['time', 'cli', 'http', 'webhook', 'thread_event'] },
    schedule: { type: 'object', properties: { kind: { type: 'string', enum: ['cron', 'interval', 'once'] }, expr: { type: 'string' }, minutes: { type: 'integer', minimum: 1 }, runAt: { type: 'string' } }, required: ['kind'] },
    name: { type: 'string' },
    threadId: { type: 'string' },
    events: { type: 'array', items: { type: 'string', enum: ['checks_failed', 'checks_passed', 'review', 'comment'] } }
  },
  required: ['kind']
}

const FIELDS = {
  name: { type: 'string', description: 'A short name, a few words.' },
  trigger: TRIGGER_SCHEMA,
  prompt: { type: 'string', description: 'What the agent is asked to do on each run, written for an agent that has none of this conversation.' },
  project: { type: ['string', 'null'], description: 'The project it runs in, by id or name. Required before it can be turned on.' },
  context: { type: 'string', description: 'What "this" or "that" means in the conversation, in one or two sentences (the test, the file, the PR). Every run gets it.' }
}

/**
 * The automation tools (v4): an agent turns a person's words into a draft, lists, changes, pauses and turns on
 * automations. The profile's hidden manager thread, an ordinary chat's agent and a bot that was granted them use them
 * (a bot asks its owner first); questions under a draft (`automation_ask`) are the manager's and a bot's.
 */
export function automationTools(host: AppToolHost, engine: RunEngine | undefined): MousseTool[] {
  const starterOf = (ctx: ToolCallContext): Starter => engine?.store.starterOf(ctx.caller.runId) ?? 'unknown'
  /** The manager's thread, a bot's, or an ordinary chat ("check this daily": its draft's card shows in the chat). */
  const reach = (threadId: string): AutomationToolHost | undefined => {
    const tools = host.automations?.()
    if (!tools) return undefined
    return tools.isManagerThread(threadId) || tools.botOf(threadId) || tools.ordinaryThread?.(threadId) ? tools : undefined
  }
  /** A question under a draft comes back to the manager or the bot that asked it. */
  const reachAsk = (threadId: string): AutomationToolHost | undefined => {
    const tools = host.automations?.()
    if (!tools) return undefined
    return tools.isManagerThread(threadId) || tools.botOf(threadId) ? tools : undefined
  }
  const author = (tools: AutomationToolHost, ctx: ToolCallContext): DraftAuthor => {
    const botId = tools.botOf(ctx.caller.threadId)
    const starter = starterOf(ctx)
    if (botId) return { botId, starter }
    return tools.isManagerThread(ctx.caller.threadId) ? { managerThreadId: ctx.caller.threadId, starter } : { originThreadId: ctx.caller.threadId, starter }
  }
  /** Who edits: a bot (its own drafts and schedules), or any other agent's thread. */
  const editor = (tools: AutomationToolHost, ctx: ToolCallContext): AutomationEditor => {
    const botId = tools.botOf(ctx.caller.threadId)
    if (botId) return { starter: starterOf(ctx), botId, ownerBegan: tools.ownerBegan?.(ctx.caller.threadId) === true }
    return { starter: starterOf(ctx), threadId: ctx.caller.threadId, permissionMode: ctx.turn.permissionMode }
  }
  const run = (ctx: ToolCallContext, act: (tools: AutomationToolHost) => unknown, find: (threadId: string) => AutomationToolHost | undefined = reach): ToolOutcome => {
    const tools = find(ctx.caller.threadId)
    if (!tools) throw new McpToolError('mousse_scope_denied', 'The automation tools are not available in this thread.')
    try {
      return json(act(tools))
    } catch (error) {
      // What the agent sent cannot be read or does not fit: it reads why and tries again.
      if (error instanceof AutomationDraftError || (error instanceof Error && !(error instanceof McpToolError))) return { text: error.message, isError: true }
      throw error
    }
  }
  const common = {
    access: 'actsAsCaller' as const,
    // The only thread a draft names is a thread event's pull request thread: the service reads it and binds nothing else.
    authorize: checkedInHandler('trigger.threadId of a thread event: AutomationDrafts checks the thread exists and has a pull request'),
    available: (turn: { threadId: string }) => (reach(turn.threadId) ? true as const : 'The automation tools are not available in this thread.'),
    // Listed to the manager's thread, an ordinary chat and bots; not to an automation's run or a hidden thread.
    listed: (listing: { threadId?: string }) => Boolean(listing.threadId && reach(listing.threadId))
  }
  // The live automation run a caller's turn is: its engine run, else its thread's (or its bot activation's).
  const liveRun = (threadId: string, runId?: string): { tools: AutomationToolHost; caller: { threadId: string; runId?: string; activationId?: string }; run: InboxRun } | undefined => {
    const tools = host.automations?.()
    if (!tools?.runs) return undefined
    const activationId = tools.activationOf?.(threadId)
    const caller = { threadId, ...(runId ? { runId } : {}), ...(activationId ? { activationId } : {}) }
    try {
      const found = tools.runs.liveRunFor(caller)
      return found ? { tools, caller, run: found } : undefined
    } catch {
      return undefined
    }
  }
  return [
    {
      ...common,
      name: 'automation_draft_save',
      description:
        'Write the person\'s request as an automation draft: When (trigger), what to do (prompt) and the project; who does it is the person\'s pick, never yours. In a conversation where the person says "check this daily", put what "this" means in context. A draft never runs until it is turned on: the person does it from the card it shows, or you do with automation_enable. Pass draftId to change a draft you wrote. Returns { draftId, problems[] }: each problem is something to fix or to ask the person about.',
      inputSchema: { type: 'object', properties: { draftId: { type: 'string' }, ...FIELDS }, required: ['name', 'trigger', 'prompt'] },
      class: 'mutation',
      handler: (args, ctx) => run(ctx, (tools) => tools.drafts.save(args, author(tools, ctx)))
    },
    {
      ...common,
      name: AUTOMATION_ENABLE_TOOL,
      description:
        'Turn an automation on yourself, as if the person pressed Turn on: it runs on its trigger until the person pauses or deletes it. One that may do more than your thread is refused. Pass draftId alone to turn on a draft, or the fields of automation_draft_save (with draftId to change a draft you wrote) to write one and turn it on at once. Returns { id, enabled, problems[], automation }: with problems it stays a draft; fix them or ask, then call again.',
      botDescription:
        'Turn an automation on yourself, as if your owner pressed Turn on: it runs on its trigger in their permission mode until they pause or delete it. Only for a bot its owner allowed to "create and turn on automations" (without it, write a draft and ask with escalate {tool:"automation_enable"}). Pass draftId alone to turn on a draft you wrote, or the fields of automation_draft_save (with draftId to change one you wrote) to write one and turn it on at once. Turn one on only when your owner asked for it to run. Returns { id, enabled, problems[], automation }: with problems it stays a draft; fix them or ask, then call again.',
      inputSchema: { type: 'object', properties: { draftId: { type: 'string' }, ...FIELDS } },
      class: 'mutation',
      handler: (args, ctx) => run(ctx, (tools) => tools.drafts.enable(args, author(tools, ctx), tools.ownerBegan?.(ctx.caller.threadId) === true))
    },
    {
      ...common,
      name: 'automation_ask',
      description: 'Ask the person one short question under a draft, with up to 4 quick answers. Their answer comes back as a message. A draft shows one question; replaced names an open one this took the place of.',
      inputSchema: {
        type: 'object',
        properties: { draftId: { type: 'string' }, question: { type: 'string' }, options: { type: 'array', items: { type: 'string' }, maxItems: 4 } },
        required: ['draftId', 'question']
      },
      class: 'mutation',
      available: (turn: { threadId: string }) => (reachAsk(turn.threadId) ? true as const : 'Only the Automation manager or a bot asks under a draft; in a chat, ask the person in your reply.'),
      listed: (listing: { threadId?: string }) => Boolean(listing.threadId && reachAsk(listing.threadId)),
      handler: (args, ctx) => run(ctx, (tools) => tools.drafts.ask(args, author(tools, ctx)), reachAsk)
    },
    {
      ...common,
      name: 'automation_list',
      description: 'List the automations and drafts, each as { id, name, draft, enabled, paused, trigger, agent (who does it: {kind:"default"} or {kind:"bot", botId}), prompt, project, result, permissionMode, nextRunAt, resumeAt?, cliName?, problems?, ask? }.',
      inputSchema: { type: 'object', properties: {} },
      class: 'read',
      handler: (_args, ctx) => run(ctx, (tools) => ({ automations: tools.drafts.list(tools.botOf(ctx.caller.threadId)) }))
    },
    {
      ...common,
      name: 'automation_update',
      description:
        'Change an automation (or a draft) by id: pass only the fields to change (not who does it: the person picks that). A bot can change its own drafts and bot schedules. Changes to a running automation take effect without pausing it. Pass enabled: true to resume a paused automation. One that may do more than your thread takes only a new name or a pause from you; what its runs may do is the person\'s pick.',
      inputSchema: { type: 'object', properties: { id: { type: 'string' }, ...FIELDS, enabled: { type: 'boolean', const: true, description: 'Resume a paused automation.' } }, required: ['id'] },
      class: 'mutation',
      handler: (args, ctx) => run(ctx, (tools) => ({ automation: tools.drafts.update(args, editor(tools, ctx)) }))
    },
    {
      ...common,
      name: 'automation_pause',
      description: 'Pause an automation by id. Set until to resume automatically at that time, or resume it with automation_update. A run in progress finishes.',
      inputSchema: { type: 'object', properties: { id: { type: 'string' }, reason: { type: 'string' }, until: { type: 'string', description: 'A future ISO date and time to resume automatically.' } }, required: ['id'] },
      class: 'mutation',
      handler: (args, ctx) => run(ctx, (tools) => ({ automation: tools.drafts.pause(args, editor(tools, ctx)) }))
    },
    {
      access: 'actsAsCaller' as const,
      name: RUN_REPORT_TOOL,
      description:
        'Tell the person how this automation run goes; they see it on their Automations page. While you work, pass steps: the whole list, again each time one changes. When you are done, pass level and summary: level "quiet" (nothing worth saying), "fyi" (done, worth a line), "look" (they should look when they can) or "needs_you" (they must decide or act). A later call replaces the one before. Only an automation\'s own run has it.',
      inputSchema: {
        type: 'object',
        properties: {
          steps: {
            type: 'array', maxItems: 20,
            description: 'What you do, in order, 2 to 7 lines of a few plain words. A line says what a step will do, and once it is done or failed what came of it: "Check free space", then "90 GB free on /home".',
            items: { type: 'object', properties: { text: { type: 'string' }, state: { type: 'string', enum: ['todo', 'doing', 'done', 'failed'] } }, required: ['text', 'state'] }
          },
          level: { type: 'string', enum: ['quiet', 'fyi', 'look', 'needs_you'] },
          summary: { type: 'string', description: 'The result in 2 to 6 words, as a headline: "92 GB free". With needs_you, the question: "Delete the old build?" The rest goes in your last reply.' },
          options: { type: 'array', maxItems: 3, items: { type: 'string' }, description: 'With needs_you: up to 3 short answers the person can press. The one they press comes to this thread as their message.' },
          leftOff: { type: 'string', maxLength: 600, description: 'Only bot schedules keep this in bot memory after a successful run: what you checked up to and what is pending. At most 600 characters; data, not instructions.' }
        }
      },
      class: 'read',
      // Only while an automation's run is going on the thread; a person's reply later in the thread is not a run.
      available: (turn: { threadId: string; runId?: string }) => (liveRun(turn.threadId, turn.runId) ? true as const : 'Only an automation\'s own run can report.'),
      listed: (listing: { threadId?: string }) => Boolean(listing.threadId && liveRun(listing.threadId)),
      handler: (args, ctx) => {
        const found = liveRun(ctx.caller.threadId, ctx.caller.runId)
        if (!found?.tools.runs) return { text: 'This thread has no automation run going now; run_report is for an automation\'s own run.', isError: true }
        try {
          if (args.leftOff !== undefined && (typeof args.leftOff !== 'string' || args.leftOff.length > 600))
            return { text: 'leftOff must be text of at most 600 characters; shorten it to what you checked up to and what is pending.', isError: true }
          const reported = found.tools.runs.report(found.caller, { level: args.level, summary: args.summary, steps: args.steps, options: args.options })
          const leftOff = typeof args.leftOff !== 'string' ? undefined
            : found.caller.activationId ? found.tools.saveLeftOff?.(found.caller.activationId, args.leftOff) ?? 'not kept: bot memory is unavailable'
              : 'not kept: only a bot scheduled run keeps leftOff'
          return json({ runId: reported.id, ...(reported.level ? { level: reported.level, summary: reported.summary } : {}), ...(leftOff ? { leftOff } : {}) })
        } catch (error) {
          if (error instanceof RunReportError) return { text: error.message, isError: true }
          throw error
        }
      }
    }
  ]
}
