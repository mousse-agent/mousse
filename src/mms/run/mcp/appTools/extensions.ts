/**
 * `extension_panel_list` and `extension_panel_open` (design §5.4): an agent finds the side panels of installed
 * extensions it may summon, and opens one for its own thread or bot, with an optional payload checked against the
 * panel's `summonPayloadSchema`. Both answer `unavailable` in a turn with no eligible panel. The list stays compact by
 * default (issue #2823): schemas only on request or for one extension.
 */
import Ajv, { type ValidateFunction } from 'ajv'
import type { Tool } from '@earendil-works/pi-ai'
import { Type } from 'typebox'
import { EXTENSION_PANEL_SUMMON_PAYLOAD_MAX_BYTES } from '../../../../shared/extensions/types'
import type { ExtensionSummonablePanel, ExtensionToolHost } from './host'
import type { ToolRegistry } from './registry'
import { disabledInSettings, json, plainSchema, type MousseTool } from './types'

export const EXTENSION_PANEL_LIST_TOOL = 'extension_panel_list'
export const EXTENSION_PANEL_OPEN_TOOL = 'extension_panel_open'
export const EXTENSION_TOOL_NAMES: readonly string[] = [EXTENSION_PANEL_LIST_TOOL, EXTENSION_PANEL_OPEN_TOOL]

/** Panels per page of `extension_panel_list`. */
export const EXTENSION_PANEL_PAGE_SIZE = 20

const LIST: Tool = {
  name: EXTENSION_PANEL_LIST_TOOL,
  description:
    "List side panels of the user's installed extensions you can open for this conversation with extension_panel_open. Compact by default; pass includeSchema (or extensionId) to get each panel's payload schema.",
  parameters: Type.Object({
    cursor: Type.Optional(Type.String({ description: 'nextCursor from the previous page.' })),
    extensionId: Type.Optional(Type.String({ description: 'Only this extension (its panels come with their payload schema).' })),
    includeSchema: Type.Optional(Type.Boolean({ description: "Include each panel's payload JSON Schema." }))
  })
}

const OPEN: Tool = {
  name: EXTENSION_PANEL_OPEN_TOOL,
  description:
    "Open an extension's side panel beside this conversation (from extension_panel_list), optionally with a payload matching its schema. Returns sessionKey, and shown: false with pending: true when no Mousse window is open (it appears when one is).",
  parameters: Type.Object({
    extensionId: Type.String({ description: 'The extension id, e.g. acme-video.studio.' }),
    panelId: Type.String({ description: 'The panel id.' }),
    payload: Type.Optional(Type.Unknown({ description: "Data for the panel, matching its payload schema (at most 64 KiB)." })),
    focus: Type.Optional(Type.Boolean({ description: 'Bring it to the front (default true); false opens it quietly.' }))
  })
}

const UNAVAILABLE = 'No extension panel can be opened in this conversation.'

/** Where the tools find their host: passed in, or bound to the registry later (`bindExtensionToolHost`). */
const boundHosts = new WeakMap<object, () => ExtensionToolHost | undefined>()

/**
 * Binds the extension panels' host to a registry built before the extension services existed (the profile's MCP
 * registry is built by the orchestrator, the extension services after it).
 */
export function bindExtensionToolHost(registry: ToolRegistry, host: (() => ExtensionToolHost | undefined) | undefined): void {
  if (host) boundHosts.set(registry, host)
  else boundHosts.delete(registry)
}

const ajv = new Ajv({ allErrors: false, strict: false, allowUnionTypes: true })
const validators = new WeakMap<object, ValidateFunction>()

function validatorFor(schema: Record<string, unknown>): ValidateFunction | undefined {
  let validate = validators.get(schema)
  if (!validate) {
    try {
      validate = ajv.compile(schema)
    } catch {
      return undefined
    }
    validators.set(schema, validate)
  }
  return validate
}

/** Checks a summon payload: plain JSON, at most 64 KiB, matching the panel's schema. Returns why not, or undefined. */
export function summonPayloadProblem(panel: Pick<ExtensionSummonablePanel, 'payloadSchema'>, payload: unknown): string | undefined {
  if (payload === undefined) {
    if (!panel.payloadSchema) return undefined
    const validate = validatorFor(panel.payloadSchema)
    return validate && validate({}) ? undefined : 'This panel needs a payload; see its schema in extension_panel_list.'
  }
  let text: string | undefined
  try {
    text = JSON.stringify(payload)
  } catch {
    text = undefined
  }
  if (text === undefined) return 'The payload must be JSON.'
  if (Buffer.byteLength(text, 'utf8') > EXTENSION_PANEL_SUMMON_PAYLOAD_MAX_BYTES) return 'The payload is larger than 64 KiB.'
  if (!panel.payloadSchema) return undefined
  const validate = validatorFor(panel.payloadSchema)
  if (!validate) return 'The panel declares a schema Mousse cannot check.'
  if (validate(JSON.parse(text))) return undefined
  const first = validate.errors?.[0]
  return `The payload does not match the panel's schema${first ? `: ${first.instancePath || '/'} ${first.message ?? ''}`.trimEnd() : ''}.`
}

function page(cursor: unknown): number {
  if (cursor === undefined) return 0
  const offset = typeof cursor === 'string' && /^\d{1,6}$/.test(cursor) ? Number(cursor) : NaN
  return Number.isSafeInteger(offset) ? offset : -1
}

/** The two tools, reading their host at call time (`resolveHost`, then whatever is bound to `registry`). */
export function extensionPanelTools(resolveHost: () => ExtensionToolHost | undefined, registry: () => object | undefined): MousseTool[] {
  const hostOf = (): ExtensionToolHost | undefined => resolveHost() ?? (registry() ? boundHosts.get(registry()!)?.() : undefined)
  const base = (tool: Tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: plainSchema(tool),
    definition: () => tool,
    // A bot thread lists them only when its turn's grant holds them (given only to a bot with an eligible summonable
    // panel), so a bot without one carries no extra prompt or schema.
    listed: (listing: Parameters<NonNullable<MousseTool['listed']>>[0]) =>
      (listing.botRole ? Boolean(listing.botTurnTools?.has(tool.name)) : true) && hostOf()?.anySummonable() === true,
    available: (turn: Parameters<NonNullable<MousseTool['available']>>[0]) => {
      if (!turn.settingsEnabled(tool.name)) return disabledInSettings(tool.name)
      if (turn.bot && !turn.bot.appTools.has(tool.name)) return UNAVAILABLE
      return hostOf() ? true : UNAVAILABLE
    },
    offered: (turn: Parameters<NonNullable<MousseTool['offered']>>[0]) =>
      turn.settingsEnabled(tool.name) && (!turn.bot || turn.bot.appTools.has(tool.name)) && hostOf()?.anySummonable() === true
  })
  const list: MousseTool = {
    ...base(LIST),
    access: 'reads',
    class: 'read',
    describe: () => 'List extension panels',
    handler: async (args, ctx) => {
      const host = hostOf()
      const panels = host ? await host.summonable({ threadId: ctx.caller.threadId }) : []
      if (!panels.length) return json({ unavailable: true, reason: UNAVAILABLE })
      const extensionId = typeof args.extensionId === 'string' && args.extensionId ? args.extensionId : undefined
      const filtered = extensionId ? panels.filter((panel) => panel.extensionId === extensionId) : panels
      const offset = page(args.cursor)
      if (offset < 0) return { text: 'cursor is not one extension_panel_list returned.', isError: true }
      const withSchema = args.includeSchema === true || extensionId !== undefined
      const slice = filtered.slice(offset, offset + EXTENSION_PANEL_PAGE_SIZE)
      const next = offset + EXTENSION_PANEL_PAGE_SIZE < filtered.length ? String(offset + EXTENSION_PANEL_PAGE_SIZE) : undefined
      return json({
        panels: slice.map((panel) => ({
          extensionId: panel.extensionId,
          extension: panel.extensionName,
          panelId: panel.panelId,
          title: panel.title,
          description: panel.description,
          ...(withSchema ? (panel.payloadSchema ? { payloadSchema: panel.payloadSchema } : {}) : { takesPayload: Boolean(panel.payloadSchema) })
        })),
        ...(next ? { nextCursor: next } : {})
      })
    }
  }
  const open: MousseTool = {
    ...base(OPEN),
    access: 'actsAsCaller',
    class: 'mutation',
    // It shows a panel beside the caller's own conversation and changes nothing else.
    readOnlySafe: true,
    describe: (args) => `Open extension panel ${String(args.extensionId ?? '')}/${String(args.panelId ?? '')}`,
    handler: async (args, ctx) => {
      const host = hostOf()
      const panels = host ? await host.summonable({ threadId: ctx.caller.threadId }) : []
      if (!host || !panels.length) return json({ unavailable: true, reason: UNAVAILABLE })
      if (typeof args.extensionId !== 'string' || typeof args.panelId !== 'string') return { text: 'extensionId and panelId are required.', isError: true }
      if (args.focus !== undefined && typeof args.focus !== 'boolean') return { text: 'focus must be true or false.', isError: true }
      const panel = panels.find((candidate) => candidate.extensionId === args.extensionId && candidate.panelId === args.panelId)
      if (!panel) return { text: `No panel ${args.extensionId}/${args.panelId} can be opened here; see extension_panel_list.`, isError: true }
      const problem = summonPayloadProblem(panel, args.payload)
      if (problem) return { text: problem, isError: true }
      try {
        const result = await host.open({ threadId: ctx.caller.threadId }, {
          extensionId: panel.extensionId,
          panelId: panel.panelId,
          ...(args.payload !== undefined ? { payload: args.payload } : {}),
          ...(args.focus !== undefined ? { focus: args.focus as boolean } : {})
        })
        return json({ sessionKey: result.sessionKey, shown: result.shown, ...(result.pending ? { pending: true } : {}) })
      } catch (error) {
        return { text: error instanceof Error ? error.message : 'The panel could not be opened.', isError: true }
      }
    }
  }
  return [list, open]
}
