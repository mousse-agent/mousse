/**
 * Install what's missing from a card (docs/bots.md, "Command sandbox"): the packages come from the launcher the card
 * was posted for (`BotSandboxCard.entry`), as well as the work's provider and Mousse's runner, so a card of another
 * provider entry (a subagent's) gets its own command. The distribution's command is stubbed: what it types for each
 * distribution is `sandboxInstallCommand`'s own test (botSandboxSetting.test.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { missingPackages } from '../../src/mms/bots/sandbox/probe'
import type { BotSandboxSupport } from '../../src/mms/bots/sandbox/BotSandboxResolver'
import { botFixture, createBot, type BotFixture } from './botFixture'
import { STARTING_SANDBOX, sandboxOn } from './sandboxSupport'

vi.mock('../../src/mms/bots/sandbox/install', () => ({ sandboxInstallCommand: (missing: readonly string[]) => `sudo apt-get install -y ${missing.join(' ')}` }))

describe("Install what's missing, from a card of a launcher other than the work's", () => {
  let f: BotFixture
  let botId: string
  beforeEach(async () => {
    f = botFixture()
    f.host.platform = 'linux'
    // The work's entry starts; a second entry (a subagent's) misses socat, which neither the work's entry nor Mousse's runner needs.
    const second: BotSandboxSupport = { ...STARTING_SANDBOX, key: 'second', probe: async () => missingPackages(['socat'], 'Claude Code') }
    f.host.harness.botSandbox = (instanceId) => (instanceId === 'second' ? second : STARTING_SANDBOX)
    await f.bots.reconcileOnStartup()
    botId = (await createBot(f, { name: 'Pip', reply: 'Hello.' })).botId
    sandboxOn(f.store, botId)
  })
  afterEach(() => f.close())

  it("types the card's own launcher's packages", async () => {
    expect((await f.bots.service.sandboxInstall(botId, 'second')).command).toMatch(/^sudo apt-get install -y .*\bsocat\b/)
    expect((await f.bots.service.sandboxInstall(botId)).command ?? '').not.toMatch(/\bsocat\b/)
    // A launcher this computer doesn't know adds nothing.
    expect((await f.bots.service.sandboxInstall(botId, 'gone')).command ?? '').not.toMatch(/\bsocat\b/)
  })
})
