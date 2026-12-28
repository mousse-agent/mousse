import { BROWSER_HOST_INPUT_KEYS, BROWSER_HOST_MAX_INPUT_TEXT_LENGTH, BROWSER_HOST_MAX_URL_LENGTH, BROWSER_HOST_MAX_WHEEL_DELTA, BROWSER_TAB_ASK_MAX_LENGTH, isValidBrowserTabId, type BrowserHostInputKey } from '../../../../shared/browserHostTransport'
import { BOT_BROWSER_TOOLS } from '../../../../shared/bots/personal/manifest'
import { isWebUrl } from '../../../../shared/nativeBrowser'
import { AgentBrowserError, type AgentBrowser, type AgentBrowserAction, type AgentBrowserCaller, type AgentBrowserErrorCode, type AgentObservation } from '../../../browser/AgentBrowser'
import type { AppToolHost } from './host'
import { refused, type RefusalCode } from './refusal'
import { disabledInSettings, type AppToolTurn, type Availability, type JsonSchema, type MousseTool, type ToolCallContext, type ToolOutcome } from './types'

/**
 * The agent browser tools (docs/plans/native-browser.md): tabs Electron main holds for the caller's thread, opened,
 * observed and acted on through the profile's `AgentBrowser`. Every call acts as its credential's thread and run; no
 * argument names a thread, profile or run. A turn that only reads (a read-only mode or subagent) observes without
 * claiming a tab and never acts.
 */

const TAB_ID: JsonSchema = { type: 'string', maxLength: 64, description: 'A tab id from browser_tabs or browser_open. Omit for your current tab.' }

const OPEN_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    url: { type: 'string', maxLength: BROWSER_HOST_MAX_URL_LENGTH, description: 'An http or https address to load. Omit for a blank tab.' },
    newTab: { type: 'boolean', description: 'true keeps your current page open and loads this one beside it, to compare pages. At most four are kept.' }
  },
  additionalProperties: false
}

const TABS_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    select: { ...TAB_ID, description: 'Make this tab your current tab.' },
    close: { ...TAB_ID, description: 'Close this tab. Only one an agent opened and no person used.' }
  },
  additionalProperties: false
}

const OBSERVE_SCHEMA: JsonSchema = {
  type: 'object',
  properties: { tabId: TAB_ID },
  additionalProperties: false
}

const ACT_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    tabId: TAB_ID,
    action: {
      type: 'string',
      enum: ['click', 'scroll', 'type', 'key'],
      description: 'click at x,y; scroll by deltaY (and deltaX) at x,y (default the middle); type text (or a saved password) into the focused field; press key.'
    },
    x: { type: 'number', description: 'Pixels from the left of your last browser_observe picture.' },
    y: { type: 'number', description: 'Pixels from the top of your last browser_observe picture.' },
    deltaX: { type: 'integer', minimum: -BROWSER_HOST_MAX_WHEEL_DELTA, maximum: BROWSER_HOST_MAX_WHEEL_DELTA },
    deltaY: { type: 'integer', minimum: -BROWSER_HOST_MAX_WHEEL_DELTA, maximum: BROWSER_HOST_MAX_WHEEL_DELTA, description: 'Positive scrolls down.' },
    text: { type: 'string', minLength: 1, maxLength: BROWSER_HOST_MAX_INPUT_TEXT_LENGTH },
    secret: {
      type: 'string', minLength: 1, maxLength: 128,
      description: 'With type, instead of text: the name of a saved sign-in password (secret_request with for: {signIn}). Click the page\'s password field first. Mousse types it only into a focused password field on the site it was saved for; you never see it.'
    },
    key: { type: 'string', enum: [...BROWSER_HOST_INPUT_KEYS] }
  },
  required: ['action'],
  additionalProperties: false
}

const REQUEST_HUMAN_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    tabId: TAB_ID,
    reason: {
      type: 'string',
      minLength: 1,
      maxLength: BROWSER_TAB_ASK_MAX_LENGTH,
      description: 'Short plain request telling the person what to do in this tab.'
    }
  },
  required: ['reason'],
  additionalProperties: false
}

const CODES: Readonly<Record<AgentBrowserErrorCode, RefusalCode>> = {
  unavailable: 'unavailable',
  not_found: 'conflict',
  observe_first: 'conflict',
  person: 'conflict',
  busy: 'conflict',
  full: 'conflict',
  invalid: 'invalid_arguments',
  refused: 'scope_denied',
  cancelled: 'cancelled',
  failed: 'failed'
}

function caller(ctx: ToolCallContext): AgentBrowserCaller {
  return { threadId: ctx.caller.threadId, runId: ctx.caller.runId }
}

function tabIdOf(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (!isValidBrowserTabId(value)) throw new AgentBrowserError('invalid', 'tabId is not a tab id.')
  return value
}

function actionOf(args: Record<string, unknown>): AgentBrowserAction {
  switch (args.action) {
    case 'click':
      if (typeof args.x !== 'number' || typeof args.y !== 'number') throw new AgentBrowserError('invalid', 'click needs x and y.')
      return { kind: 'click', x: args.x, y: args.y }
    case 'scroll':
      if (typeof args.deltaY !== 'number') throw new AgentBrowserError('invalid', 'scroll needs deltaY.')
      return {
        kind: 'scroll', deltaY: args.deltaY,
        ...(typeof args.deltaX === 'number' ? { deltaX: args.deltaX } : {}),
        ...(typeof args.x === 'number' ? { x: args.x } : {}),
        ...(typeof args.y === 'number' ? { y: args.y } : {})
      }
    case 'type':
      if (args.secret !== undefined) {
        if (args.text !== undefined) throw new AgentBrowserError('invalid', 'type takes text or secret, not both.')
        if (typeof args.secret !== 'string' || !args.secret) throw new AgentBrowserError('invalid', 'secret must be the name of a saved password.')
        return { kind: 'type', secret: args.secret }
      }
      if (typeof args.text !== 'string') throw new AgentBrowserError('invalid', 'type needs text.')
      return { kind: 'type', text: args.text }
    case 'key':
      if (typeof args.key !== 'string') throw new AgentBrowserError('invalid', 'key needs key.')
      return { kind: 'key', key: args.key as BrowserHostInputKey }
    default:
      throw new AgentBrowserError('invalid', 'action must be click, scroll, type or key.')
  }
}

/** Whether this turn may act in the browser: not a read-only mode, not a read-only subagent. */
function mayAct(host: AppToolHost, turn: AppToolTurn): boolean {
  return !turn.modeFacts.readOnly && host.readOnlyThread?.(turn.threadId) !== true
}

/** What a tab showed, for the model: its page text and state, and its picture when the model can see one. */
function observed(seen: AgentObservation, ctx: ToolCallContext): ToolOutcome {
  const { image, ...rest } = seen
  const text = JSON.stringify({
    ...rest,
    ...(image ? { width: image.width, height: image.height } : {}),
    ...(ctx.turn.toolImages ? {} : { picture: 'not shown: this model cannot read images in tool results' })
  })
  return { text, ...(image && ctx.turn.toolImages ? { images: [{ data: image.data, mimeType: image.mimeType }] } : {}) }
}

async function run(work: () => Promise<ToolOutcome>): Promise<ToolOutcome> {
  try {
    return await work()
  } catch (error) {
    if (error instanceof AgentBrowserError) return refused(CODES[error.code], error.message, error.code === 'busy' || error.code === 'person' ? { retry: 'later' } : {})
    throw error
  }
}

export function browserTools(host: AppToolHost): MousseTool[] {
  const browser = (): AgentBrowser => {
    const found = host.browser?.()
    if (!found) throw new AgentBrowserError('unavailable', 'The browser is not available here.')
    return found
  }
  const gate = (name: string, acts: boolean) => (turn: AppToolTurn): Availability => {
    const found = host.browser?.()
    if (!found) return 'The browser is not available here.'
    // A bot's turn holds the browser by its grant (the registry checks it); a thread's, unless Settings turned it off.
    if (!turn.bot && !turn.trusted && !turn.settingsEnabled(name)) return disabledInSettings(name)
    if (acts && turn.modeFacts.readOnly) return 'This turn runs in a mode that only reads; it cannot act in the browser.'
    if (!found.available) return 'The browser opens once the Mousse desktop app runs on this computer.'
    return true
  }
  const common = (name: string, acts: boolean) => ({
    listed: () => Boolean(host.browser?.()),
    available: gate(name, acts),
    offered: (turn: AppToolTurn) => gate(name, acts)(turn) === true,
    describe: () => `Browser ${name.replace('browser_', '')}`
  })
  const tools: MousseTool[] = [
    {
      name: 'browser_open',
      description: 'Loads url in this thread\'s browser and reads the page as browser_observe does, so you can act on it right away. It replaces the page you opened last in this turn, and takes a new tab when that page has to stay: a person used it, something is typed there, or it is from an earlier turn. The tabs you leave close after a later turn that browses. It works with no Mousse window open; the person can watch or take a tab over.',
      inputSchema: OPEN_SCHEMA,
      access: 'actsAsCaller',
      class: 'mutation',
      ...common('browser_open', true),
      handler: (args, ctx) => run(async () => {
        const url = args.url
        if (url !== undefined && (typeof url !== 'string' || url.length > BROWSER_HOST_MAX_URL_LENGTH || !isWebUrl(url)))
          throw new AgentBrowserError('invalid', 'url must be an http or https address.')
        return observed(await browser().open(caller(ctx), url as string | undefined, {
          newTab: args.newTab === true,
          maySeeImages: ctx.turn.toolImages === true,
          signal: ctx.signal
        }), ctx)
      })
    },
    {
      name: 'browser_tabs',
      description: 'Lists the browser tabs you may use (this thread\'s), with who holds each: you, free, a person, paused after a person left, or another run. select makes a tab your current tab; close closes one, with anything you typed there.',
      inputSchema: TABS_SCHEMA,
      access: 'reads',
      class: 'read',
      ...common('browser_tabs', false),
      handler: (args, ctx) => run(async () => {
        const close = tabIdOf(args.close)
        if (close && !mayAct(host, ctx.turn)) throw new AgentBrowserError('refused', 'This turn only reads pages.')
        if (close) await browser().close(caller(ctx), close, ctx.signal)
        const select = tabIdOf(args.select)
        if (select) await browser().select(caller(ctx), select, ctx.signal)
        return { text: JSON.stringify({ tabs: await browser().tabs(caller(ctx), ctx.signal) }) }
      })
    },
    {
      name: 'browser_observe',
      description: 'Reads bounded visible page text (with what is typed in its fields) and, when this model supports images in tool results, takes a fresh picture of a tab (default your current tab) and claims it when free. Act only when actionable is true and on what the latest picture shows: x and y of browser_act are its pixels. Observe again after the page changes or a person hands the tab back.',
      inputSchema: OBSERVE_SCHEMA,
      access: 'reads',
      class: 'read',
      ...common('browser_observe', false),
      handler: (args, ctx) => run(async () => {
        return observed(await browser().observe(caller(ctx), tabIdOf(args.tabId), {
          mayAct: mayAct(host, ctx.turn),
          maySeeImages: ctx.turn.toolImages === true,
          signal: ctx.signal
        }), ctx)
      })
    },
    {
      name: 'browser_act',
      description: 'One action in a tab you hold (default your current tab), measured against your latest browser_observe picture: click, scroll, type or key.',
      inputSchema: ACT_SCHEMA,
      access: 'actsAsCaller',
      class: 'mutation',
      ...common('browser_act', true),
      handler: (args, ctx) => run(async () => {
        const action = actionOf(args)
        const done = await browser().act(caller(ctx), tabIdOf(args.tabId), action, ctx.signal)
        return { text: JSON.stringify({ done: action.kind, tabId: done.tabId, ...(done.note ? { note: done.note } : {}), next: 'Observe the tab to see the result.' }) }
      })
    },
    {
      name: 'browser_request_human',
      description: 'Asks a person to do something in a browser tab. They see your request on a card and on the tab, which is kept for them. It usually answers at once with status waiting_for_human: end your turn, and their answer brings you back. Otherwise it returns once they hand the tab back. Observe the tab again before acting.',
      inputSchema: REQUEST_HUMAN_SCHEMA,
      access: 'actsAsCaller',
      class: 'mutation',
      ...common('browser_request_human', true),
      handler: (args, ctx) => run(async () => {
        const reason = args.reason
        if (typeof reason !== 'string') throw new AgentBrowserError('invalid', 'reason must be a short text request.')
        const ask = () => browser().requestHuman(caller(ctx), tabIdOf(args.tabId), reason, ctx.signal)
        const done = await (ctx.turn.bot?.waitsForOwner ? ctx.turn.bot.waitsForOwner(ask) : ask())
        const next = done.status === 'waiting_for_human'
          ? 'End your turn now. This work resumes once the person says it is done, and you must call browser_observe before acting.'
          : 'The person handed the tab back. Observe it before acting.'
        return { text: JSON.stringify({ ...done, next }) }
      })
    }
  ]
  // A bot's permission ("use the browser") names exactly these tools.
  if (tools.some((tool) => !BOT_BROWSER_TOOLS.includes(tool.name))) throw new Error('Browser tools and BOT_BROWSER_TOOLS differ')
  return tools
}
