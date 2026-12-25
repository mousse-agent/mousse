/**
 * The first start after the update, on a profile an earlier build left: a job with a device's limit, or held to a stricter
 * mode than its thread's, is paused before anything else writes the jobs, and a bot that a device with Full was left out of is private.
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { MousseMainService } from '../../src/mms/MousseMainService'
import { BOT_PRIVATE_FILE } from '../../src/mms/bots/definitions/BotSwitchStore'
import type { BotDefinition } from '../../src/shared/bots/personal/definition'
import { newId } from '../../src/shared/net'

let home: string
let mms: MousseMainService | undefined
const start = async () => (mms = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'test' }))
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'update-start-')))
  vi.stubEnv('MOUSSE_HOME', home)
})
afterEach(async () => {
  await mms?.stop()
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
})

const bot = (id: string): BotDefinition => ({
  format: 2, id, name: id, description: 'A helper', role: 'Help.',
  owner: { kind: 'person', id: 'self' }, placement: { kind: 'this_computer' }, look: { colour: 'coral', accessory: 'none' },
  main: { key: 'main', title: 'Main', agent: { instructions: '' }, model: { mode: 'auto' } },
  context: [], triggers: { manual: true },
  permissions: { tools: [], appTools: [], mcp: [], skills: [], workspace: null, budget: { maxActiveMs: 60_000 }, audience: 'owner' }
})

it('pauses the jobs with a limit and makes private what a device with Full was left out of', async () => {
  const first = await start()
  const profile = first.getProfileHomeDir()
  for (const id of ['bot-shared', 'bot-picked']) first.personalBots!.createBot(bot(id))
  const full = first.threads.createThread('In Full access').id
  first.threads.updateThreadMeta(full, { permissionMode: 'full' })
  const job = (name: string, threadId?: string) => first.scheduled.createJob({ name, ...(threadId ? { threadId } : {}), prompt: 'Go.', schedule: { kind: 'interval', minutes: 60 }, starter: 'local' } as never).id
  const [held, bots, plain] = [job('Held'), job('Bot'), job('Plain')]
  const [stricter, asLoose] = [job('Stricter', full), job('As loose', full)]
  await first.stop()

  // As the earlier build left it.
  const conf = join(profile, 'mousse.conf')
  const saved = JSON.parse(readFileSync(conf, 'utf8'))
  for (const each of saved.scheduled.jobs) {
    if (each.id === stricter) each.permissionCeiling = 'ask'
    if (each.id === asLoose) each.permissionCeiling = 'full'
    if (each.id === held) each.heldTo = { botId: 'b1', node: 'n_phone', limit: 'ask' }
    if (each.id === bots) each.bot = { botId: 'bot-shared', scheduleId: 's1', createdBy: 'bot', device: { node: 'n_phone', limit: 'ask' } }
  }
  writeFileSync(conf, JSON.stringify(saved))
  const [laptop, tablet] = [newId('node'), newId('node')]
  rmSync(join(profile, 'net'), { recursive: true, force: true })
  mkdirSync(join(profile, 'net'))
  const net = new DatabaseSync(join(profile, 'net', 'net.db'))
  net.exec(readFileSync(new URL('../fixtures/net-step-2.sql', import.meta.url), 'utf8'))
  for (const node of [laptop, tablet]) {
    net.prepare("INSERT INTO net_connections VALUES(?,'connected','user',1)").run(node)
    net.prepare("INSERT INTO net_node_policy VALUES(?,0,'full',0,0,'use','launched',1,1)").run(node)
  }
  net.close()
  rmSync(join(profile, 'bots', BOT_PRIVATE_FILE), { force: true })
  writeFileSync(join(profile, 'bots', 'device-access.json'), JSON.stringify({ version: 2, bots: { 'bot-shared': { mode: 'chosen', nodes: [laptop, tablet] }, 'bot-picked': { mode: 'chosen', nodes: [laptop] } } }))

  const next = await start()
  for (const id of [held, bots]) expect(next.scheduled.getJob(id)).toMatchObject({ enabled: false, state: 'paused', pausedReason: expect.stringContaining('another device') })
  expect(next.scheduled.getJob(plain)).toMatchObject({ enabled: true })
  expect(next.scheduled.getJob(stricter)).toMatchObject({ enabled: false, state: 'paused', pausedReason: "It was held to Ask before acting. Resume it to run it in its thread's mode." })
  expect(next.scheduled.getJob(asLoose)).toMatchObject({ enabled: true })
  expect(readFileSync(conf, 'utf8')).not.toMatch(/n_phone|permissionCeiling/)
  expect(['bot-shared', 'bot-picked'].map((id) => next.botPrivacy.private(id))).toEqual([false, true])
}, 60_000)
