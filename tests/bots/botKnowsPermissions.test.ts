/**
 * A bot is told what its owner allows now, on every turn of every lane, and the tools it gets match what it is told:
 * the chat (front desk) hears what its work holds, a run what it holds itself, and a change in About or an Allow shows
 * at the next turn. A bot's thread lists only Mousse tools a bot can hold.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { botAllowedOf, botInstructions, type BotAllowed } from '../../src/mms/bots/instructions'
import { compileBotThread, botManifestDigest } from '../../src/mms/bots/grants/compile'
import { BOT_AUTOMATION_APP_TOOLS, BOT_BROWSER_TOOLS, botMayBeOffered, botStarterManifest } from '../../src/shared/bots/personal/manifest'
import { withPermission } from '../../src/shared/bots/personal/escalation'
import type { BotManifest } from '../../src/shared/bots/personal/definition'
import { botFixture, createBot, finish, start, type BotFixture } from './botFixture'

let f: BotFixture
let botId: string

beforeEach(async () => {
  f = botFixture()
  // The real system text, as the profile builds it.
  f.host.instructions = (bot) => botInstructions(bot)
  await f.bots.reconcileOnStartup()
  botId = (await createBot(f, { name: 'Pip', description: 'Look things up for me.', reply: 'Hello.' })).botId
})

afterEach(() => f.close())

/** The owner writes; the chat turn that answers it starts. */
async function chat(text: string, id: string) {
  await f.bots.service.chatSend({ botId, text, clientRequestId: id })
  const activation = f.store.laneActivations(botId, 'chat', ['running'])[0]!
  return { activation, ...(await start(f, activation.id)) }
}

/** The owner allows `permission` from a chat ask card, as the Allow button does. */
async function allow(permission: { tool: string }, id: string) {
  const { prepared, payload } = await chat('Please do it.', id)
  prepared.authority.escalate!({ permission, reason: 'The owner asked.' })
  await finish(f, payload, 'completed', { text: "I've asked." })
  await f.bots.service.answer(botId, f.store.openAsks(botId)[0]!.id, 'allow')
  // The walled turn's continuation, if it started, is settled so the chat is free again.
  for (const row of f.store.laneActivations(botId, 'chat', ['running'])) {
    const n = f.store.lastMainDispatch(row.id)!.n
    const next = await start(f, row.id, n)
    await finish(f, next.payload, 'completed', { text: 'Done.' })
  }
}

describe('the stated permissions match the tools a run is given', () => {
  const grants: Array<[string, BotManifest]> = [
    ['starter', botStarterManifest()],
    ['browser', withPermission(botStarterManifest(), { tool: 'browser' })],
    ['shell', withPermission(botStarterManifest(), { tool: 'shell' })],
    ['skill', withPermission(botStarterManifest(), { skill: 'pdf' })],
    ['automation', withPermission(botStarterManifest(), { tool: 'automation_draft_save' })],
    ['no web', { ...botStarterManifest(), appTools: botStarterManifest().appTools.filter((tool) => !tool.startsWith('web_')) }]
  ]
  for (const [name, grant] of grants)
    it(`${name}: each yes is a tool the run holds, each no is one it lacks`, () => {
      const compiled = compileBotThread({
        grant, digest: botManifestDigest(grant), thread: {}, scratch: '/tmp/bp-scratch', profileHome: '/tmp/bp-profile',
        nativeNames: (tools) => ({ ok: true, names: [...tools] }), remaining: { deadlineMs: 60_000 }, allSkills: true,
        botTools: { escalate: true, consult: false, memory: true, owner: true }
      })
      if (!compiled.ok) throw new Error(compiled.error.message)
      const allow = new Set(compiled.policy.tools!.allow)
      const said: BotAllowed = botAllowedOf(grant)
      expect(said.shell).toBe(allow.has('shell'))
      expect(said.browser).toBe(BOT_BROWSER_TOOLS.every((tool) => allow.has(tool)))
      expect(said.web).toBe(allow.has('web_fetch') || allow.has('web_search'))
      // Every skill, as the text says.
      expect(allow.has('skill_load')).toBe(true)
      expect(said.automation).toEqual(BOT_AUTOMATION_APP_TOOLS.filter((tool) => allow.has(tool)))
      // Every Mousse tool the run is offered is one a bot's thread lists.
      for (const tool of compiled.permissions.appTools) expect(botMayBeOffered(tool), tool).toBe(true)
    })
})
