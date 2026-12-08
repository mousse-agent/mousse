import { piFacingSchema as piModelSchema } from '../../run/mcp/appTools/threadCatalogue'
import type { TurnToolListing } from '../../run/mcp/appTools/registry'

/**
 * A turn's Mousse tools as its runtime declares them (`bot_turn_usage`): how many, and their characters. Hidden
 * (catalogued) tools are never declared, so they are not counted; Pi declares each schema without `clientRequestId`.
 */
export function meterToolList(tools: readonly TurnToolListing[], pi: boolean): { count: number; chars: number } {
  const declared = tools.filter((tool) => !tool.hidden)
  const schemaOf = (tool: TurnToolListing) => (pi ? piModelSchema((tool.inputSchema ?? {}) as Record<string, unknown>) : tool.inputSchema ?? {})
  return { count: declared.length, chars: declared.reduce((sum, tool) => sum + tool.name.length + tool.description.length + JSON.stringify(schemaOf(tool)).length, 0) }
}
