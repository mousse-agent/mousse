/**
 * A bot its owner allowed the browser uses the browser tools whatever the profile's tool list says (#2287, `48a8bf6bc`):
 * the owner allowing it is its setting. Every other tool, and every other turn, follows Settings → Skills & MCP.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { turnToolEnabled } from '../../src/mms/run/mcp/appTools/assemble'
import { BOT_BROWSER_TOOLS } from '../../src/shared/bots/personal/manifest'
import { MOUSSE_BUILTIN_TOOL_GROUPS, MOUSSE_BUILTIN_TOOLS } from '../../src/shared/integrations'
import { isIdempotentTool } from '../../src/mms/run/tools/idempotency'

const off = { enabled: true, enabledTools: ['web_search'] } as never

describe("the browser tools and the profile's tool list", () => {
  it('are on for a bot allowed the browser, even where the list leaves them out', () => {
    const allowed = { appTools: new Set<string>([...BOT_BROWSER_TOOLS, 'thread_create']) }
    for (const tool of BOT_BROWSER_TOOLS) {
      expect(turnToolEnabled(off, tool, allowed)).toBe(true)
      expect(turnToolEnabled(off, tool, { appTools: new Set() })).toBe(false)
      expect(turnToolEnabled(off, tool)).toBe(false)
    }
    // Nothing else rides on the grant: another granted tool still follows the list.
    expect(turnToolEnabled(off, 'thread_create', allowed)).toBe(false)
    expect(turnToolEnabled(off, 'web_search', { appTools: new Set() })).toBe(true)
  })

  it("a bot turn's own permissions decide it in the orchestrator", () => {
    const source = readFileSync(join(__dirname, '../../src/mms/orchestrator/OrchestratorService.ts'), 'utf8')
    expect(source).toContain('settingsEnabled: (name) => turnToolEnabled(this.settingsStore.get().integrations?.tools, name, bot?.authority)')
  })

  it('Settings → Skills & MCP lists only the browser tools that exist', () => {
    expect(MOUSSE_BUILTIN_TOOLS.filter((tool) => tool.group === 'browser').map((tool) => tool.id)).toEqual([...BOT_BROWSER_TOOLS])
    // Their words are the native browser's: no managed browser, session or semantic observation of the old worker.
    for (const tool of MOUSSE_BUILTIN_TOOLS.filter((entry) => entry.group === 'browser'))
      expect(tool.description, tool.id).not.toMatch(/managed browser|session|observation|host-selected/i)
    expect(MOUSSE_BUILTIN_TOOL_GROUPS.find((group) => group.id === 'browser')?.description).not.toMatch(/managed browser|host-selected/i)
    for (const gone of ['browser_screenshot', 'browser_find', 'browser_wait', 'browser_extract', 'browser_request_human'])
      expect(isIdempotentTool(gone), gone).toBe(false)
  })
})
