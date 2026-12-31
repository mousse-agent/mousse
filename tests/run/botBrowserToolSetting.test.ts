/**
 * A bot its owner allowed the browser uses the browser tools whatever the profile's tool list says (#2287, `48a8bf6bc`):
 * the owner allowing it is its setting. Every other tool, and every other turn, follows Settings → Skills & MCP.
 */
import { describe, expect, it } from 'vitest'
import { turnToolEnabled } from '../../src/mms/run/mcp/appTools/assemble'
import { BOT_BROWSER_TOOLS } from '../../src/shared/bots/personal/manifest'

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
})
