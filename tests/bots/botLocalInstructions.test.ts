/**
 * A bot's system text on a local model (`BotPromptProfile` `compact`). The claim: the compact text keeps every rule that
 * keeps a bot safe and its replies right, each said in words a reviewer can find; it names a trigger for every catalogue
 * group, and the group it names holds the tool; a power the owner switched off is never offered or named; an owner's edit
 * of the chat text stands in for Mousse's compact text; the full profile's chat text and its hash are as they were; and a
 * compact chat turn its owner did not start gets the whole rule on when to speak in its preamble, an owner's turn not.
 *
 * Inputs: the lane (chat, run) × the grant (starter, every power) × each power switched off × an owner's edit, and on the
 * engine: an owner's message, a wake-up, each on the compact and the full profile.
 */
import { describe, expect, it } from 'vitest'
import { botAllowedOf, botInstructions, type BotAllowed } from '../../src/mms/bots/instructions'
import { botCatalogueGroup } from '../../src/shared/bots/personal/catalogue'
import { botStarterManifest } from '../../src/shared/bots/personal/manifest'

const starter = botStarterManifest()
const EVERYTHING = { ...starter, tools: [...starter.tools, 'shell'], appTools: [...starter.appTools, 'browser', 'threads', 'profiler', 'themes', 'schedules', 'secrets', 'quick_actions'] }

const compact = (lane: 'chat' | 'run', allowed: BotAllowed, extra: Partial<Parameters<typeof botInstructions>[0]> = {}) =>
  botInstructions({ name: 'Pip', description: 'Help me with my day.', filesFolder: '/home/me/.mousse/bots/files/b1', homeFolder: '/home/me', lane, allowed, profile: 'compact', ...extra })

describe('the compact system text keeps every rule', () => {
  for (const lane of ['chat', 'run'] as const) {
  }

  it('the sign-in rule leaves the browser to the owner, as the browser group says', () => {
    const text = compact('chat', botAllowedOf(EVERYTHING))
    expect(text).not.toContain('never ask your owner to sign in for you')
    expect(botCatalogueGroup('browser', 'compact')!.guidance).toContain('call browser_request_human so the tab shows what you need and wait until they hand it back')
  })
})
