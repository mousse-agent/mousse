/**
 * "Use the computer": one bot permission for both computer tools, asked for in plain words (escalate with the tool
 * computer), shown in the bot's About and compiled into its work. Without it a bot's turns get neither tool.
 */
import { describe, expect, it } from 'vitest'
import { compileBotThread } from '../../src/mms/bots/grants/compile'
import { BOT_COMPUTER_TOOLS, botStarterManifest } from '../../src/shared/bots/personal/manifest'

const compile = (appTools: string[]) => {
  const compiled = compileBotThread({
    grant: { ...botStarterManifest(), appTools }, digest: 'd', thread: {}, scratch: '/tmp/mousse-computer-grant-scratch', profileHome: '/tmp/mousse-computer-grant-home',
    nativeNames: (tools) => ({ ok: true, names: [...tools] }), remaining: { deadlineMs: 60_000 }
  })
  if (!compiled.ok) throw new Error(compiled.error.message)
  return compiled
}

describe('the computer permission', () => {
  it('compiles to both computer tools with it, and to neither without it', () => {
    const withComputer = compile([...botStarterManifest().appTools, 'computer'])
    for (const tool of BOT_COMPUTER_TOOLS) {
      expect(withComputer.permissions.appTools).toContain(tool)
      expect(withComputer.policy.tools!.allow).toContain(tool)
    }
    const without = compile(botStarterManifest().appTools)
    expect(without.permissions.appTools.filter((tool) => tool.startsWith('computer'))).toEqual([])
  })
})
